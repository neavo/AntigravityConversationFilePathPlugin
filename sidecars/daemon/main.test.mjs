import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  buildCopyCommand,
  buildRevealCommand,
  isAntigravityPageTarget,
  isValidConversationId,
  resolveConversationTarget,
} from './main.mjs';

// 校验会话 ID 白名单能拦截路径穿越与非法字符
test('isValidConversationId 拦截路径穿越与非法字符', () => {
  assert.equal(isValidConversationId('11111111-2222-3333-4444-555555555555'), true);
  assert.equal(isValidConversationId('../evil'), false);
  assert.equal(isValidConversationId('11111111/../../etc'), false);
  assert.equal(isValidConversationId('short'), false);
  assert.equal(isValidConversationId(''), false);
});

// 验证对话存储路径按 transcript_full.jsonl -> transcript.jsonl -> .db -> archive .db -> brain目录 -> conversations目录 顺序回退
test('resolveConversationTarget 优先定位完整版 transcript_full.jsonl 并按顺序回退', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'conv-file-path-test-'));
  try {
    const cid = '11111111-2222-3333-4444-555555555555';
    const logsDir = path.join(tmp, 'brain', cid, '.system_generated', 'logs');
    fs.mkdirSync(path.join(tmp, 'conversations'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'conversations_archive'), { recursive: true });

    // 仅存在 conversations 目录时兜底打开目录
    assert.deepEqual(resolveConversationTarget(cid, tmp), {
      mode: 'open',
      targetPath: path.join(tmp, 'conversations'),
    });

    // 存在 brain/<id> 时优先于根目录打开工作目录
    fs.mkdirSync(logsDir, { recursive: true });
    assert.deepEqual(resolveConversationTarget(cid, tmp), {
      mode: 'open',
      targetPath: path.join(tmp, 'brain', cid),
    });

    // 存在归档 .db 时优先高亮选中归档文件
    const archiveDb = path.join(tmp, 'conversations_archive', `${cid}.db`);
    fs.writeFileSync(archiveDb, '');
    assert.deepEqual(resolveConversationTarget(cid, tmp), {
      mode: 'select',
      targetPath: archiveDb,
    });

    // 存在活跃 .db 时优先于归档库选中
    const activeDb = path.join(tmp, 'conversations', `${cid}.db`);
    fs.writeFileSync(activeDb, '');
    assert.deepEqual(resolveConversationTarget(cid, tmp), {
      mode: 'select',
      targetPath: activeDb,
    });

    // 存在 transcript.jsonl 时优先于 .db 选中精简明文记录
    const compactJsonl = path.join(logsDir, 'transcript.jsonl');
    fs.writeFileSync(compactJsonl, '');
    assert.deepEqual(resolveConversationTarget(cid, tmp), {
      mode: 'select',
      targetPath: compactJsonl,
    });

    // 存在 transcript_full.jsonl 时最高优先选中完整明文记录
    const fullJsonl = path.join(logsDir, 'transcript_full.jsonl');
    fs.writeFileSync(fullJsonl, '');
    assert.deepEqual(resolveConversationTarget(cid, tmp), {
      mode: 'select',
      targetPath: fullJsonl,
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// 验证 Windows 下 explorer.exe 不隐藏窗口，且正确处理无空格与含空格路径参数
test('buildRevealCommand 在 Windows 正确区分无空格与含空格路径且不隐藏窗口', () => {
  const plain = buildRevealCommand(
    { mode: 'select', targetPath: 'C:\\Users\\alice\\.gemini\\antigravity\\conversations\\id-12345678.db' },
    'win32'
  );
  assert.equal(plain.command, 'explorer.exe');
  assert.deepEqual(plain.args, ['/select,C:\\Users\\alice\\.gemini\\antigravity\\conversations\\id-12345678.db']);
  assert.equal(plain.options.windowsHide, false);
  assert.equal(plain.options.windowsVerbatimArguments, undefined);

  const spaced = buildRevealCommand(
    { mode: 'select', targetPath: 'C:\\Users\\demo user\\.gemini\\antigravity\\conversations\\id-12345678.db' },
    'win32'
  );
  assert.equal(spaced.command, 'explorer.exe');
  assert.deepEqual(spaced.args, ['/select,"C:\\Users\\demo user\\.gemini\\antigravity\\conversations\\id-12345678.db"']);
  assert.equal(spaced.options.windowsHide, false);
  assert.equal(spaced.options.windowsVerbatimArguments, true);
});

// 验证剪贴板写入命令在 Windows 使用隐藏窗口与 UTF-8 管道，在 macOS 使用 pbcopy
test('buildCopyCommand 正确构造跨平台剪贴板命令', () => {
  const winCmd = buildCopyCommand('win32');
  assert.equal(winCmd.command, 'powershell.exe');
  assert.equal(winCmd.options.windowsHide, true);
  assert.equal(winCmd.options.stdio[0], 'pipe');
  assert.match(winCmd.args.join(' '), /UTF8.*Set-Clipboard/);

  const macCmd = buildCopyCommand('darwin');
  assert.equal(macCmd.command, 'pbcopy');
});

// 验证 CDP 页面过滤放行主窗口并排除 DevTools 与插件页面
test('isAntigravityPageTarget 仅放行 Antigravity 主窗口页面', () => {
  assert.equal(
    isAntigravityPageTarget({
      type: 'page',
      url: 'vscode-file://vscode-app/index.html',
      title: 'Antigravity',
      webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/1',
    }),
    true
  );
  assert.equal(
    isAntigravityPageTarget({
      type: 'page',
      url: 'devtools://devtools/bundled/inspector.html',
      title: 'DevTools',
      webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/2',
    }),
    false
  );
  assert.equal(
    isAntigravityPageTarget({
      type: 'page',
      url: 'plugin://swarm--swarm_board-1/',
      title: 'Swarm',
      webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/3',
    }),
    false
  );
});
