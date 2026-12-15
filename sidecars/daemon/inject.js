// ConversationFilePath — Antigravity 原生会话菜单注入脚本（经典脚本格式，支持幂等重注入）
(function () {
  'use strict';

  const BINDING_NAME = '__agConvFilePathCall'; // CDP 注册的主窗口回调名
  const CLEANUP_KEY = '__agConvFilePathCleanup'; // 挂载在 window 的幂等清理入口
  const RESOLVED_KEY = '__agConvFilePathResolved'; // 后端回传实际解析路径的窗口入口
  const ITEM_ATTR = 'data-ag-reveal-item'; // 已注入菜单项标记，值为动作名（open / copy）
  const OWNED_ATTR = 'data-ag-reveal-owned'; // 插件创建节点统一标记，便于停用时彻底清理
  const TOOLTIP_ATTR = 'data-ag-reveal-tooltip'; // 路径悬浮提示节点标记
  const SAFE_CID_RE = /^[A-Za-z0-9_-]{8,128}$/; // 合法会话 ID 白名单（排除 . 与路径分隔符）
  const URL_CID_RE = /\/c\/([^/?#]+)/; // 会话路由匹配模式
  const TRIGGER_TTL_MS = 2500; // 最近一次菜单触发源会话 ID 的有效窗口

  // 菜单项矢量图标路径（24x24 Lucide 线性风格）
  const ICON_PATHS = {
    open: ['M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z'], // 文件夹图标
    copy: [
      'M9 9h10a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2z',
      'M5 15H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v1',
    ], // 复制图标
  };

  // 重注入前先卸载旧实例，避免残留监听器和重复菜单项
  try {
    if (typeof window[CLEANUP_KEY] === 'function') window[CLEANUP_KEY]();
  } catch {}

  // 原生会话操作菜单的跨语种语义指纹：命中任意 2 组即确认为目标菜单，避免误插无关下拉菜单
  const SESSION_MENU_GROUPS = [
    /^(?:重命名|重新命名|rename\b)/i, // 重命名组
    /^(?:取消)?(?:置顶|置頂|固定)|^(?:un)?pin\b/i, // 置顶组
    /^(?:标记为未读|标为已读|標記為未讀|標為已讀|mark\s+as\s+(?:un)?read\b)/i, // 已读状态组
    /^(?:取消)?(?:归档|歸檔|封存)|^(?:un)?archive\b/i, // 归档组
    /^(?:派生会话|派生會話|分屏|分割畫面|fork\b|split\b)/i, // 派生与分屏组
    /^(?:删除|刪除|delete\b)/i, // 删除组
  ];

  const pathCache = new Map(); // 会话 ID -> 最近解析出的实际目标路径
  const pendingResolve = new Set(); // 已发出但尚未回包的会话 ID，避免同一菜单重复请求
  let lastTriggerCid = ''; // 最近一次触发菜单前命中的会话 ID（覆盖左侧历史会话行）
  let lastTriggerAt = 0; // 记录 lastTriggerCid 的时间戳
  let scanScheduled = false; // 微任务合并扫描标志
  let destroyed = false; // 插件实例是否已被卸载
  let tooltipEl = null; // 当前正在显示的悬浮路径提示元素
  let activeHover = null; // 当前鼠标悬停的菜单项状态 { item, cid }

  // 清洗并校验会话 ID，兼容路由片段与 URL 编码
  const safeCid = (raw) => {
    if (!raw) return '';
    let s = String(raw).trim();
    const match = URL_CID_RE.exec(s);
    if (match?.[1]) s = match[1];
    try {
      s = decodeURIComponent(s);
    } catch {}
    return SAFE_CID_RE.test(s) ? s : '';
  };

  // 按当前界面语言返回两个菜单项的文案（简繁中文与英文默认）
  const getLabels = () => {
    const raw = String(
      document.documentElement?.getAttribute('data-ag-cs-lang') ||
        document.documentElement?.lang ||
        navigator.language ||
        'en'
    )
      .trim()
      .toLowerCase()
      .replace(/_/g, '-');
    if (/^zh-(tw|hant|hk|mo)/.test(raw)) {
      return { open: '開啟對話檔案路徑', copy: '複製對話檔案路徑' }; // 繁体中文
    }
    if (/^zh/.test(raw)) {
      return { open: '打开对话文件路径', copy: '复制对话文件路径' }; // 简体中文
    }
    return { open: 'Open Conversation File Path', copy: 'Copy Conversation File Path' }; // 英文及其他默认
  };

  // 从单个容器节点提取会话 ID（依次检查节点属性、后代属性与会话链接）
  const readCidFromNode = (node) => {
    if (!node) return '';
    const inner = node.querySelector?.('[data-cascade-id],[data-conversation-id]'); // 兼容属性挂在子元素的情况
    return (
      safeCid(node.getAttribute?.('data-cascade-id')) ||
      safeCid(node.getAttribute?.('data-conversation-id')) ||
      safeCid(inner?.getAttribute?.('data-cascade-id')) ||
      safeCid(inner?.getAttribute?.('data-conversation-id')) ||
      safeCid(node.querySelector?.('a[href]')?.getAttribute?.('href'))
    );
  };

  // 从事件触发元素向上回溯，优先命中左侧会话行，再退化到带 ID 的会话容器
  const readCidFromElement = (el) => {
    if (!el || typeof el.closest !== 'function') return '';
    return (
      readCidFromNode(el.closest('[data-testid="conversation-row-sidebar"]')) ||
      readCidFromNode(el.closest('[data-cascade-id],[data-conversation-id]')) ||
      readCidFromNode(el.closest('[data-testid="conversation-view"]'))
    );
  };

  // 解析当前弹出菜单对应的目标会话 ID（触发源优先，其次当前 URL、左侧选中行、主会话视图）
  const resolveTargetConversationId = () => {
    if (lastTriggerCid && Date.now() - lastTriggerAt <= TRIGGER_TTL_MS) return lastTriggerCid;
    return (
      safeCid(location.href) ||
      readCidFromNode(document.querySelector('[data-testid="conversation-row-sidebar"][data-selected="true"]')) ||
      readCidFromNode(document.querySelector('[data-testid="conversation-view"]'))
    );
  };

  // 判断弹出菜单是否为 Antigravity 原生会话操作菜单，排除第三方自定义菜单及无关下拉菜单
  const isSessionOperationMenu = (menuEl) => {
    if (!menuEl || menuEl.getAttribute('role') !== 'menu') return false;
    if (menuEl.classList.contains('ag-cs-ctx-menu') || menuEl.classList.contains('ag-cs-diff-ctx-menu')) {
      return false; // 跳过 Obsidian Prism 等第三方自定义右键菜单
    }

    const items = menuEl.querySelectorAll('[role="menuitem"]:not([' + OWNED_ATTR + '="1"])');
    if (items.length < 2) return false;

    const hit = new Set(); // 已命中的语义组下标
    for (const item of items) {
      const text = String(item.textContent || '').replace(/\s+/g, ' ').trim();
      if (!text) continue;
      for (let i = 0; i < SESSION_MENU_GROUPS.length; i++) {
        if (!hit.has(i) && SESSION_MENU_GROUPS[i].test(text)) {
          hit.add(i);
          if (hit.size >= 2) return true;
        }
      }
    }
    return false;
  };

  // 构造与原生图标像素一致的 SVG，显式锁定宽高避免在 flex 容器中被撑爆
  const createMenuIcon = (sampleItem, pathDs) => {
    const NS = 'http://www.w3.org/2000/svg'; // SVG 命名空间
    const svg = document.createElementNS(NS, 'svg');
    const sampleSvg = sampleItem?.querySelector('svg');
    const rect = sampleSvg?.getBoundingClientRect?.();
    const size = rect && rect.width >= 10 && rect.width <= 24 ? Math.round(rect.width) : 15; // 复用原生渲染尺寸，兜底 15px
    const sizePx = size + 'px';

    const cls = sampleSvg?.getAttribute('class');
    if (cls) svg.setAttribute('class', cls);
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.75');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    svg.style.cssText =
      'width:' + sizePx + ';height:' + sizePx + ';min-width:' + sizePx + ';min-height:' + sizePx + ';flex:0 0 auto;';

    for (const d of pathDs) {
      const pathEl = document.createElementNS(NS, 'path');
      pathEl.setAttribute('d', d);
      svg.appendChild(pathEl);
    }
    return svg;
  };

  // 销毁当前悬浮路径提示并清空悬停态
  const hideTooltip = () => {
    activeHover = null;
    try {
      tooltipEl?.remove();
    } catch {}
    tooltipEl = null;
  };

  // 紧贴原菜单左右边沿计算提示定位：右侧放得下时向右展开，放不下时自动向左展开
  const positionTooltip = (tip, item) => {
    const margin = 12; // 距视口边缘的安全留白
    const gap = 8; // 提示框与菜单边缘的水平间距
    const vw = window.innerWidth || document.documentElement?.clientWidth || 1280;
    const vh = window.innerHeight || document.documentElement?.clientHeight || 800;
    const menuRect = item.closest?.('[role="menu"]')?.getBoundingClientRect?.();
    const itemRect = item.getBoundingClientRect?.();
    const anchor = menuRect && menuRect.width > 0 ? menuRect : itemRect;
    if (!anchor) return;

    const tipRect = tip.getBoundingClientRect?.();
    const w = tipRect?.width > 0 ? tipRect.width : 420;
    const h = tipRect?.height > 0 ? tipRect.height : 34;

    const spaceRight = vw - anchor.right - gap - margin; // 原菜单右侧剩余可用宽度
    const spaceLeft = anchor.left - gap - margin; // 原菜单左侧剩余可用宽度
    const openRight = spaceRight >= w || spaceRight >= spaceLeft; // 优先按完整容纳侧展开，空间不足时选更宽一侧
    const rawLeft = openRight ? anchor.right + gap : anchor.left - gap - w;
    const left = Math.round(Math.max(margin, Math.min(rawLeft, Math.max(margin, vw - w - margin))));

    const centerY = itemRect && itemRect.height > 0 ? itemRect.top + itemRect.height / 2 : anchor.top + h / 2;
    const top = Math.round(Math.max(margin, Math.min(centerY - h / 2, Math.max(margin, vh - h - margin))));

    tip.setAttribute('data-side', openRight ? 'right' : 'left');
    tip.style.left = left + 'px';
    tip.style.top = top + 'px';
  };

  // 在悬停菜单项旁边展示完整目标文件路径
  const showPathTooltip = (item, targetPath) => {
    if (destroyed || !document.body || !item || !targetPath) return;
    if (item.isConnected === false) return; // 菜单已卸载时不再渲染孤儿提示

    try {
      tooltipEl?.remove();
    } catch {}

    const tip = document.createElement('div');
    tip.setAttribute('role', 'tooltip');
    tip.setAttribute(TOOLTIP_ATTR, '1');
    tip.setAttribute(OWNED_ATTR, '1');
    tip.setAttribute('translate', 'no'); // 防止翻译插件篡改路径文本
    tip.setAttribute('data-ag-no-i18n', '1');
    tip.textContent = String(targetPath);
    tip.style.cssText =
      'position:fixed;z-index:2147483647;pointer-events:none;max-width:min(520px,calc(100vw - 24px));' +
      'padding:6px 10px;border-radius:6px;background:rgba(24,24,27,0.95);color:#e4e4e7;' +
      'border:1px solid rgba(255,255,255,0.14);box-shadow:0 8px 24px rgba(0,0,0,0.35);' +
      'backdrop-filter:blur(8px);font-size:11.5px;line-height:1.4;word-break:break-all;' +
      'font-family:ui-monospace,SFMono-Regular,Consolas,monospace;';

    document.body.appendChild(tip);
    positionTooltip(tip, item);
    tooltipEl = tip;
  };

  // 派发 Escape 键关闭原生 Radix 菜单
  const closeMenu = () => {
    hideTooltip();
    try {
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true, cancelable: true })
      );
    } catch {}
  };

  // 调用 CDP 暴露给主窗口的原生回调，交由本地 Sidecar 执行打开、复制或路径解析
  const invokeAction = (action, conversationId) => {
    const fn = window[BINDING_NAME];
    if (typeof fn !== 'function') return;
    try {
      fn(JSON.stringify({ action, conversationId }));
    } catch {}
  };

  // 请求后端解析目标路径（同一会话在途去重，避免预解析与悬停重复发 RPC）
  const requestResolve = (cid) => {
    if (!cid || pendingResolve.has(cid)) return;
    pendingResolve.add(cid);
    invokeAction('resolve', cid);
  };

  // 构建单个原生风格菜单项并绑定悬停路径提示与防丢失触发事件
  const createMenuItem = (sampleItem, { action, label, cid }) => {
    const item = document.createElement('div');
    item.setAttribute('role', 'menuitem');
    item.setAttribute('tabindex', '-1');
    item.setAttribute(ITEM_ATTR, action);
    item.setAttribute(OWNED_ATTR, '1');
    item.setAttribute('translate', 'no'); // 阻止浏览器及第三方插件二次机翻菜单文案
    item.setAttribute('data-ag-no-i18n', '1'); // 阻止 Obsidian Prism 界面翻译覆盖文案
    if (sampleItem?.className) item.className = sampleItem.className;
    else item.style.cssText = 'display:flex;align-items:center;gap:8px;padding:6px 10px;cursor:pointer;border-radius:6px;';

    item.appendChild(createMenuIcon(sampleItem, ICON_PATHS[action]));
    const labelSpan = document.createElement('span');
    labelSpan.textContent = label;
    labelSpan.style.cssText = 'white-space:nowrap;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;';
    item.appendChild(labelSpan);

    const onEnter = () => {
      item.setAttribute('data-highlighted', '');
      activeHover = { item, cid };
      const cached = pathCache.get(cid);
      if (cached) showPathTooltip(item, cached);
      else requestResolve(cid); // 缓存未命中时向后端即时查询路径
    };
    const onLeave = () => {
      item.removeAttribute('data-highlighted');
      if (activeHover?.item === item) hideTooltip();
    };

    let fired = false; // 单次菜单生命周期防重标志
    const trigger = () => {
      if (fired) return;
      fired = true;
      hideTooltip();
      invokeAction(action, cid);
      setTimeout(closeMenu, 0); // 异步关闭，确保同步 CDP Binding 先完成投递
    };

    item.addEventListener('pointerenter', onEnter);
    item.addEventListener('focus', onEnter);
    item.addEventListener('pointerleave', onLeave);
    item.addEventListener('blur', onLeave);
    // Radix 菜单可能在 pointerdown/mousedown 失焦时提前卸载自定义节点，左键按下即触发并阻断冒泡
    item.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0) return;
      ev.preventDefault();
      ev.stopPropagation();
      trigger();
    });
    item.addEventListener('mousedown', (ev) => {
      if (ev.button !== 0) return;
      ev.preventDefault();
      ev.stopPropagation();
    });
    item.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      trigger();
    });
    item.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        ev.stopPropagation();
        trigger();
      }
    });
    return item;
  };

  // 向目标原生会话菜单底部追加分隔线及“打开对话文件路径 / 复制对话文件路径”两项
  const enhanceMenu = (menuEl) => {
    if (destroyed || !menuEl || menuEl.querySelector('[' + ITEM_ATTR + ']')) return;
    if (!isSessionOperationMenu(menuEl)) return;

    const cid = resolveTargetConversationId();
    if (!cid) return;

    const nativeItems = Array.from(menuEl.querySelectorAll('[role="menuitem"]:not([' + OWNED_ATTR + '="1"])'));
    // 取首个无子菜单的普通原生项作样式模板，避免沾染“删除”危险态或子菜单布局
    const sampleItem = nativeItems.find((el) => !el.hasAttribute('aria-haspopup')) || nativeItems[0];
    const container = nativeItems[nativeItems.length - 1]?.parentElement || sampleItem?.parentElement || menuEl;
    if (!container) return;

    const sep = document.createElement('div');
    sep.setAttribute('role', 'separator');
    sep.setAttribute(OWNED_ATTR, '1');
    const sampleSep = menuEl.querySelector('[role="separator"]:not([' + OWNED_ATTR + '="1"])');
    if (sampleSep?.className) sep.className = sampleSep.className;
    else sep.style.cssText = 'height:1px;margin:4px 0;background:currentColor;opacity:0.12;';

    const labels = getLabels();
    container.appendChild(sep);
    container.appendChild(createMenuItem(sampleItem, { action: 'open', label: labels.open, cid }));
    container.appendChild(createMenuItem(sampleItem, { action: 'copy', label: labels.copy, cid }));
    // 菜单展开时预先查询最新落盘路径，保证悬停瞬间零延迟弹出提示
    requestResolve(cid);
  };

  // 扫描当前文档中所有已打开的原生菜单并按需增强，同时在菜单关闭时清理悬浮提示
  const scanMenus = () => {
    scanScheduled = false;
    if (destroyed) return;
    if (activeHover && activeHover.item?.isConnected === false) hideTooltip();
    for (const menu of document.querySelectorAll('[role="menu"]')) enhanceMenu(menu);
  };

  // 将同帧内的多次 DOM 变更合并为一次微任务扫描
  const scheduleScan = () => {
    if (destroyed || scanScheduled) return;
    scanScheduled = true;
    queueMicrotask(scanMenus);
  };

  // 被动捕获打开菜单前的点击/右键目标，精准记录左侧历史会话行的 ID
  const recordTrigger = (ev) => {
    const target = ev?.target?.nodeType === 1 ? ev.target : ev?.target?.parentElement;
    if (!target || target.closest?.('[role="menu"]')) return; // 忽略菜单内部交互，避免覆盖触发源
    hideTooltip();
    const cid = readCidFromElement(target);
    if (cid) {
      lastTriggerCid = cid;
      lastTriggerAt = Date.now();
    } else if (target.closest?.('[aria-haspopup="menu"],button')) {
      lastTriggerCid = ''; // 点击顶栏 ⋮ 等非会话行按钮时清除旧行记忆，回退读取当前打开会话
      lastTriggerAt = 0;
    }
  };

  // 监听菜单节点增删，及时增强新弹出菜单并在菜单卸载时清理提示
  const observer = new MutationObserver((mutations) => {
    for (const m of mutations) {
      if (m.removedNodes.length > 0 && activeHover && activeHover.item?.isConnected === false) {
        hideTooltip();
      }
      for (const node of m.addedNodes) {
        if (node.nodeType === 1) {
          scheduleScan();
          return;
        }
      }
    }
  });

  // 启动监听并尝试增强已打开的菜单
  const startObserve = () => {
    if (destroyed || !document.body) return;
    observer.observe(document.body, { childList: true, subtree: true });
    scheduleScan();
  };

  document.addEventListener('pointerdown', recordTrigger, { capture: true, passive: true });
  document.addEventListener('contextmenu', recordTrigger, { capture: true, passive: true });
  document.addEventListener('keydown', recordTrigger, { capture: true, passive: true });
  window.addEventListener('blur', hideTooltip);

  if (document.body) startObserve();
  else document.addEventListener('DOMContentLoaded', startObserve, { once: true });

  // 接收后端回传的实际目标路径：更新缓存并在当前正悬停于该会话菜单项时立即刷新提示
  window[RESOLVED_KEY] = (cid, targetPath) => {
    pendingResolve.delete(cid);
    if (destroyed || !cid || !targetPath) return;
    if (pathCache.size > 64) pathCache.clear(); // 防止长时间运行无限增长
    pathCache.set(cid, String(targetPath));
    if (activeHover?.cid === cid) showPathTooltip(activeHover.item, targetPath);
  };

  // 暴露幂等清理函数，供重注入与 Sidecar 退出时无痕卸载
  window[CLEANUP_KEY] = () => {
    destroyed = true;
    hideTooltip();
    pathCache.clear();
    pendingResolve.clear();
    observer.disconnect();
    document.removeEventListener('pointerdown', recordTrigger, { capture: true });
    document.removeEventListener('contextmenu', recordTrigger, { capture: true });
    document.removeEventListener('keydown', recordTrigger, { capture: true });
    window.removeEventListener('blur', hideTooltip);
    for (const el of document.querySelectorAll('[' + OWNED_ATTR + '="1"]')) {
      try {
        el.remove();
      } catch {}
    }
    try {
      delete window[RESOLVED_KEY];
      delete window[CLEANUP_KEY];
    } catch {}
  };
})();
