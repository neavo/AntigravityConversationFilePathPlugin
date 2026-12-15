#!/usr/bin/env node
// ConversationFilePath — 极简 Sidecar 守护进程（零第三方依赖）
// 通过本机 Electron CDP 端口向 Antigravity 主窗口注入会话菜单项，并响应打开路径与复制路径请求。

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url); // 当前入口脚本绝对路径
const __dirname = path.dirname(__filename); // 当前脚本所在目录

export const BINDING_NAME = '__agConvFilePathCall'; // CDP 注册给主窗口的回调函数名
const SAFE_CID_RE = /^[A-Za-z0-9_-]{8,128}$/; // 会话 ID 白名单：天然排除 .、/、\，杜绝路径穿越
const POLL_INTERVAL_MS = 3000; // 扫描新窗口与重连的轮询间隔
const ACTION_DEBOUNCE_MS = 500; // 同一会话同一动作的防抖窗口
const FALLBACK_CDP_PORT = 9222; // 端口文件缺失时的默认调试端口

// 校验会话 ID 格式是否安全合法
export function isValidConversationId(raw) {
  return typeof raw === 'string' && SAFE_CID_RE.test(raw.trim());
}

// 获取当前用户默认的 Antigravity 数据根目录
export function getDefaultAntigravityDir(homeDir = os.homedir()) {
  return path.join(path.resolve(homeDir), '.gemini', 'antigravity');
}

// 获取当前平台 Electron 写入的 DevToolsActivePort 路径
export function getPortFilePath({ platform = process.platform, env = process.env, homeDir = os.homedir() } = {}) {
  const appData =
    platform === 'darwin'
      ? path.join(homeDir, 'Library', 'Application Support')
      : platform === 'win32'
        ? env.APPDATA || path.join(homeDir, 'AppData', 'Roaming')
        : env.XDG_CONFIG_HOME || path.join(homeDir, '.config');
  return path.join(appData, 'Antigravity', 'DevToolsActivePort');
}

/**
 * 解析目标对话的本地落盘位置：
 * 1. brain/<id>/.system_generated/logs/transcript_full.jsonl（完整明文对话记录，优先高亮选中）
 * 2. brain/<id>/.system_generated/logs/transcript.jsonl（精简明文记录回退，高亮选中）
 * 3. conversations/<id>.db（活跃对话主库，高亮选中）
 * 4. conversations_archive/<id>.db（归档对话库，高亮选中）
 * 5. brain/<id>/（尚未生成日志文件时的工作目录，直接打开）
 * 6. conversations/（兜底打开对话存储根目录）
 */
export function resolveConversationTarget(
  conversationId,
  antigravityDir = getDefaultAntigravityDir(),
  fsImpl = fs
) {
  const cid = String(conversationId || '').trim();
  if (!isValidConversationId(cid)) return null;

  const base = path.resolve(antigravityDir);
  const logsDir = path.join(base, 'brain', cid, '.system_generated', 'logs'); // 明文对话日志目录
  const candidates = [
    { mode: 'select', targetPath: path.join(logsDir, 'transcript_full.jsonl') }, // 完整明文对话记录
    { mode: 'select', targetPath: path.join(logsDir, 'transcript.jsonl') }, // 精简明文对话记录
    { mode: 'select', targetPath: path.join(base, 'conversations', `${cid}.db`) }, // 活跃对话主库
    { mode: 'select', targetPath: path.join(base, 'conversations_archive', `${cid}.db`) }, // 归档对话库
    { mode: 'open', targetPath: path.join(base, 'brain', cid) }, // 对话工作目录
    { mode: 'open', targetPath: path.join(base, 'conversations') }, // 存储根目录兜底
  ];

  for (const candidate of candidates) {
    try {
      const stat = fsImpl.statSync(candidate.targetPath);
      if (candidate.mode === 'select' && stat.isFile()) return candidate;
      if (candidate.mode === 'open' && stat.isDirectory()) return candidate;
    } catch {} // 目标尚未生成时继续检查下一级回退路径
  }
  return null;
}

/**
 * 构造跨平台文件管理器启动命令。
 * Windows 下 windowsHide 必须为 false，否则 explorer.exe 新窗口可能被 SW_HIDE 隐藏；
 * 含空格路径需保留 /select,"path" 原始引号，避免 Node 将整个参数包成 "/select,..." 导致失效。
 */
export function buildRevealCommand(resolved, platform = process.platform) {
  if (!resolved?.targetPath) return null;
  const target = path.resolve(resolved.targetPath);

  if (platform === 'win32') {
    const cleanTarget = target.replace(/"/g, '');
    if (resolved.mode === 'select') {
      const hasSpace = /\s/.test(cleanTarget); // 路径含空格时切到原始引号模式
      return {
        command: 'explorer.exe',
        args: [hasSpace ? `/select,"${cleanTarget}"` : `/select,${cleanTarget}`],
        options: {
          detached: true,
          stdio: 'ignore',
          windowsHide: false,
          ...(hasSpace ? { windowsVerbatimArguments: true } : {}),
        },
      };
    }
    return {
      command: 'explorer.exe',
      args: [cleanTarget],
      options: { detached: true, stdio: 'ignore', windowsHide: false },
    };
  }

  if (platform === 'darwin') {
    return {
      command: 'open',
      args: resolved.mode === 'select' ? ['-R', target] : [target],
      options: { detached: true, stdio: 'ignore' },
    };
  }

  return {
    command: 'xdg-open',
    args: [resolved.mode === 'select' ? path.dirname(target) : target],
    options: { detached: true, stdio: 'ignore' },
  };
}

/**
 * 构造跨平台系统剪贴板写入命令（通过 stdin 传入 UTF-8 纯文本，避免参数转义与中文乱码）。
 * Windows 使用 Set-Clipboard 而非 clip.exe，确保中文路径与无尾部换行符均正确写入。
 */
export function buildCopyCommand(platform = process.platform) {
  if (platform === 'win32') {
    return {
      command: 'powershell.exe',
      args: [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '[Console]::InputEncoding=[Text.Encoding]::UTF8; Set-Clipboard -Value ([Console]::In.ReadToEnd())',
      ],
      options: { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true },
    };
  }
  if (platform === 'darwin') {
    return { command: 'pbcopy', args: [], options: { stdio: ['pipe', 'ignore', 'ignore'] } };
  }
  return { command: 'xclip', args: ['-selection', 'clipboard'], options: { stdio: ['pipe', 'ignore', 'ignore'] } };
}

// 过滤 CDP 页面列表，仅附着 Antigravity 主窗口，排除 DevTools、插件 iframe 与 Launchpad
export function isAntigravityPageTarget(target) {
  if (!target || target.type !== 'page' || !target.webSocketDebuggerUrl) return false;
  const url = String(target.url || '').trim();
  const title = String(target.title || '').trim();
  if (!url) return false;

  const low = url.toLowerCase();
  if (
    /^(?:devtools|data|about|chrome|chrome-extension|edge|blob|plugin):/.test(low) ||
    /^(?:untitled|launchpad)$/i.test(title) ||
    /\/launchpad(?:\.html)?(?:[?#]|$)/i.test(low)
  ) {
    return false;
  }

  if (low.startsWith('vscode-file://') || low.startsWith('app://') || low.startsWith('file://')) {
    return low.startsWith('file://') ? /workbench|antigravity/i.test(low) || /\bantigravity\b/i.test(title) : true;
  }

  const localMatch = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(\/[^?#]*)?/i.exec(url);
  if (!localMatch || /^\/(?:viewer|sandbox|stream|api)(?:\/|$)/i.test(localMatch[1] || '/')) return false;
  return /\bantigravity\b/i.test(title) || (low.startsWith('https://') && (!title || /^127\.0\.0\.1/.test(title)));
}

// 在本地文件管理器中打开或选中目标对话存储文件
function openInFileManager(conversationId) {
  const resolved = resolveConversationTarget(conversationId);
  const cmd = buildRevealCommand(resolved);
  if (!cmd) {
    console.error('[ConversationFilePath] Target not found for conversation:', conversationId);
    return false;
  }

  console.log(`[ConversationFilePath] Open (${resolved.mode}): ${resolved.targetPath}`);
  try {
    const child = spawn(cmd.command, cmd.args, cmd.options);
    child.on('error', (err) => console.error('[ConversationFilePath] Spawn error:', err?.message || err));
    child.unref(); // 脱离父进程生命周期，不阻塞守护进程退出
    return true;
  } catch (err) {
    console.error('[ConversationFilePath] Failed to open file manager:', err?.message || err);
    return false;
  }
}

// 将目标对话的实际落盘绝对路径写入系统剪贴板
function copyTargetPathToClipboard(conversationId) {
  const resolved = resolveConversationTarget(conversationId);
  if (!resolved?.targetPath) {
    console.error('[ConversationFilePath] Target not found for copy:', conversationId);
    return false;
  }

  const target = path.resolve(resolved.targetPath);
  const cmd = buildCopyCommand();
  console.log(`[ConversationFilePath] Copy: ${target}`);
  try {
    const child = spawn(cmd.command, cmd.args, cmd.options);
    child.on('error', (err) => console.error('[ConversationFilePath] Clipboard error:', err?.message || err));
    child.stdin.end(target, 'utf8');
    return true;
  } catch (err) {
    console.error('[ConversationFilePath] Failed to copy path:', err?.message || err);
    return false;
  }
}

// 查询指定本地 CDP 端口上的所有可附着 Antigravity 页面
async function listTargets(port) {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) });
  if (!res.ok) return [];
  const data = await res.json();
  return Array.isArray(data) ? data.filter(isAntigravityPageTarget) : [];
}

// 按环境变量 -> DevToolsActivePort -> 默认端口顺序发现正在运行的 CDP 端口
async function discoverCdpPort() {
  const candidates = [];
  const envPort = Number(process.env.ANTIGRAVITY_CDP_PORT);
  if (Number.isInteger(envPort) && envPort >= 1 && envPort <= 65535) candidates.push(envPort);

  try {
    const firstLine = fs.readFileSync(getPortFilePath(), 'utf8').split(/\r?\n/, 1)[0]?.trim();
    const filePort = Number(firstLine);
    if (Number.isInteger(filePort) && filePort >= 1 && filePort <= 65535 && !candidates.includes(filePort)) {
      candidates.push(filePort);
    }
  } catch {} // 端口文件不存在时继续探测默认端口

  if (!candidates.includes(FALLBACK_CDP_PORT)) candidates.push(FALLBACK_CDP_PORT);

  for (const port of candidates) {
    try {
      const targets = await listTargets(port);
      if (targets.length > 0) return { port, targets };
    } catch {} // 当前候选端口未监听时尝试下一个
  }
  return null;
}

// 单个 Antigravity 窗口页面的 CDP 会话：负责脚本注入、主 frame 上下文鉴权与回调分发
class PageSession {
  constructor(target, injectSource, onClose) {
    this.id = target.id; // CDP target 唯一标识
    this.title = target.title || ''; // 页面标题，用于日志定位
    this.wsUrl = target.webSocketDebuggerUrl; // CDP WebSocket 调试地址
    this.injectSource = injectSource; // 待注入的前端菜单脚本源码
    this.onClose = onClose; // 连接关闭时的清理回调
    this.ws = null; // 底层 WebSocket 连接实例
    this.nextMsgId = 1; // CDP JSON-RPC 自增请求 ID
    this.pending = new Map(); // 在途 CDP 请求回调表
    this.mainFrameId = ''; // 顶层主 frame ID，用于拦截子 iframe 越权调用
    this.trustedContextIds = new Set(); // 已认证的主 frame 默认执行上下文 ID 集合
    this.lastActionAt = 0; // 上次成功响应动作的时间戳（防抖用）
    this.lastActionKey = ''; // 上次成功响应的 action:cid 键（防抖用）
  }

  // 建立 WebSocket 连接并挂载生命周期监听
  connect() {
    this.ws = new WebSocket(this.wsUrl);
    this.ws.addEventListener('open', () => {
      this.bootstrap().catch((err) => console.error('[ConversationFilePath] Bootstrap failed:', err?.message || err));
    });
    this.ws.addEventListener('message', (ev) => this.handleMessage(String(ev.data || '')));
    this.ws.addEventListener('close', () => this.cleanupLocal());
    this.ws.addEventListener('error', () => {}); // 错误由后续 close 事件统一收口重连
  }

  // 发送单条 CDP 命令并等待响应（超时 5 秒自动释放）
  send(method, params = {}) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error('WebSocket not open'));
    const id = this.nextMsgId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, 5000);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  // 初始化 CDP 域、绑定主窗口回调并完成当前页与新文档双重注入
  async bootstrap() {
    await this.send('Page.enable');
    const tree = await this.send('Page.getFrameTree');
    this.mainFrameId = tree?.frameTree?.frame?.id || '';
    await this.send('Runtime.enable');
    await this.send('Runtime.addBinding', { name: BINDING_NAME });
    await this.send('Page.addScriptToEvaluateOnNewDocument', { source: this.injectSource });
    await this.send('Runtime.evaluate', { expression: this.injectSource, awaitPromise: false });
    console.log(`[ConversationFilePath] Attached page "${this.title}" (mainFrame=${this.mainFrameId})`);
  }

  // 处理来自 CDP 的响应与事件，维护主 frame 信任上下文表并分发合法回调
  handleMessage(raw) {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }

    if (typeof msg.id === 'number' && this.pending.has(msg.id)) {
      const entry = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) entry.reject(new Error(msg.error.message || 'CDP error'));
      else entry.resolve(msg.result);
      return;
    }

    if (msg.method === 'Page.frameNavigated' && msg.params?.frame && !msg.params.frame.parentId) {
      this.mainFrameId = msg.params.frame.id || this.mainFrameId; // 顶层导航时同步主 frame ID
      return;
    }

    if (msg.method === 'Runtime.executionContextCreated') {
      const ctx = msg.params?.context;
      if (ctx && ctx.auxData?.isDefault !== false && (!this.mainFrameId || ctx.auxData?.frameId === this.mainFrameId)) {
        this.trustedContextIds.add(ctx.id);
      }
      return;
    }

    if (msg.method === 'Runtime.executionContextDestroyed') {
      this.trustedContextIds.delete(msg.params?.executionContextId);
      return;
    }

    if (msg.method === 'Runtime.executionContextsCleared') {
      this.trustedContextIds.clear();
      return;
    }

    if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === BINDING_NAME) {
      // 安全边界（Fail-Closed）：仅放行顶层主 frame 默认世界发起的调用，拒绝子 iframe 越权触发本地命令
      if (this.mainFrameId && !this.trustedContextIds.has(msg.params.executionContextId)) {
        console.error(`[ConversationFilePath] Rejected binding from untrusted context ${msg.params.executionContextId}`);
        return;
      }
      this.handleBindingPayload(msg.params.payload);
    }
  }

  // 解析前端传入载荷：即时响应路径查询，对打开/复制动作按 action:cid 防抖后执行
  handleBindingPayload(rawPayload) {
    let data;
    try {
      data = JSON.parse(String(rawPayload || ''));
    } catch {
      return;
    }
    if (!data || !isValidConversationId(data.conversationId)) return;

    if (data.action === 'resolve') {
      const resolved = resolveConversationTarget(data.conversationId);
      if (resolved?.targetPath) this.sendResolvedPath(data.conversationId, path.resolve(resolved.targetPath));
      return;
    }

    if (data.action !== 'open' && data.action !== 'copy') return;

    const actionKey = `${data.action}:${data.conversationId}`;
    const now = Date.now();
    if (actionKey === this.lastActionKey && now - this.lastActionAt < ACTION_DEBOUNCE_MS) return;
    this.lastActionKey = actionKey;
    this.lastActionAt = now;

    if (data.action === 'copy') copyTargetPathToClipboard(data.conversationId);
    else openInFileManager(data.conversationId);
  }

  // 将解析出的真实目标路径回传给主窗口，供菜单悬停提示使用
  sendResolvedPath(conversationId, targetPath) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const expr = `window.__agConvFilePathResolved && window.__agConvFilePathResolved(${JSON.stringify(conversationId)}, ${JSON.stringify(targetPath)});`;
    this.send('Runtime.evaluate', { expression: expr, awaitPromise: false }).catch(() => {});
  }

  // 停用或窗口关闭前通知前端卸载注入节点，再关闭连接
  async teardownAndClose() {
    try {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        await this.send('Runtime.evaluate', {
          expression: 'window.__agConvFilePathCleanup && window.__agConvFilePathCleanup();',
        }).catch(() => {});
      }
    } finally {
      try {
        this.ws?.close();
      } catch {}
      this.cleanupLocal();
    }
  }

  // 释放本地在途请求与状态，通知守护进程移除会话引用
  cleanupLocal() {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error('Session closed'));
    }
    this.pending.clear();
    this.trustedContextIds.clear();
    if (this.onClose) {
      const cb = this.onClose;
      this.onClose = null;
      cb(this.id);
    }
  }
}

// 启动常驻守护循环：定期同步 Antigravity 窗口会话，并在收到退出信号时无痕清理
function startDaemon() {
  const injectSource = fs.readFileSync(path.join(__dirname, 'inject.js'), 'utf8'); // 启动时读取一次注入脚本
  const sessions = new Map(); // 已附着页面会话表（target.id -> PageSession）
  let stopped = false; // 守护进程是否已进入退出流程
  let timer = null; // 轮询定时器句柄

  // 扫描当前存活窗口，清理失效会话并为新窗口建立 CDP 附着
  const syncOnce = async () => {
    if (stopped) return;
    try {
      const found = await discoverCdpPort();
      if (!found) return;

      const activeIds = new Set(found.targets.map((t) => t.id));
      for (const [id, session] of sessions) {
        if (!activeIds.has(id)) {
          sessions.delete(id);
          session.teardownAndClose().catch(() => {});
        }
      }

      for (const target of found.targets) {
        if (sessions.has(target.id)) continue;
        const session = new PageSession(target, injectSource, (closedId) => {
          if (sessions.get(closedId) === session) sessions.delete(closedId);
        });
        sessions.set(target.id, session);
        session.connect();
      }
    } catch {}
  };

  // 优雅退出：卸载所有已附着页面上的菜单脚本后结束进程
  const shutdown = async () => {
    if (stopped) return;
    stopped = true;
    if (timer) clearInterval(timer);
    await Promise.allSettled([...sessions.values()].map((s) => s.teardownAndClose()));
    sessions.clear();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  syncOnce();
  timer = setInterval(syncOnce, POLL_INTERVAL_MS);
}

// 仅作为主脚本直接执行时启动守护进程，允许测试文件按需导入纯函数
const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isMain) startDaemon();
