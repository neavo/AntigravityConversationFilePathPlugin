import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const __dirname = path.dirname(fileURLToPath(import.meta.url)); // 测试文件所在目录
const INJECT_SOURCE = fs.readFileSync(path.join(__dirname, 'inject.js'), 'utf8'); // 待测前端注入脚本原文

// 轻量 DOM 节点桩，仅实现 inject.js 依赖的选择器匹配、事件派发与树操作
class MiniElement {
  constructor(tagName, attrs = {}, text = '') {
    this.nodeType = 1;
    this.tagName = tagName.toUpperCase();
    this.attrs = new Map(Object.entries(attrs));
    this.children = [];
    this.parentElement = null;
    this.listeners = new Map();
    this.style = { cssText: '' };
    this._text = text;
    this.classList = {
      contains: (cls) => this.className.split(/\s+/).includes(cls),
    };
  }

  get className() {
    return this.attrs.get('class') || '';
  }

  set className(val) {
    this.attrs.set('class', String(val || ''));
  }

  get textContent() {
    return this._text || this.children.map((c) => c.textContent).join('');
  }

  set textContent(val) {
    this._text = String(val ?? '');
  }

  setAttribute(k, v) {
    this.attrs.set(k, String(v));
  }

  getAttribute(k) {
    return this.attrs.has(k) ? this.attrs.get(k) : null;
  }

  hasAttribute(k) {
    return this.attrs.has(k);
  }

  removeAttribute(k) {
    this.attrs.delete(k);
  }

  appendChild(child) {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  remove() {
    if (!this.parentElement) return;
    const idx = this.parentElement.children.indexOf(this);
    if (idx >= 0) this.parentElement.children.splice(idx, 1);
    this.parentElement = null;
  }

  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(fn);
  }

  removeEventListener(type, fn) {
    this.listeners.get(type)?.delete(fn);
  }

  dispatchEvent(ev) {
    for (const fn of this.listeners.get(ev.type) || []) fn(ev);
  }

  // 支持本脚本使用的属性、标签与 :not(...) 组合选择器
  matches(selector) {
    return selector
      .split(',')
      .map((s) => s.trim())
      .some((part) => {
        if (part === 'svg') return this.tagName === 'SVG';
        if (part === 'button') return this.tagName === 'BUTTON';
        if (part === 'a[href]') return this.tagName === 'A' && this.hasAttribute('href');
        const notMatch = /^(.*):not\(\[([^=\]]+)="([^"]*)"\]\)$/.exec(part);
        if (notMatch) {
          if (this.getAttribute(notMatch[2]) === notMatch[3]) return false;
          return this.matches(notMatch[1]);
        }
        const attrPairs = [...part.matchAll(/\[([^=\]]+)(?:="([^"]*)")?\]/g)];
        if (attrPairs.length === 0) return false;
        return attrPairs.every(([, k, v]) => (v === undefined ? this.hasAttribute(k) : this.getAttribute(k) === v));
      });
  }

  closest(selector) {
    for (let cur = this; cur; cur = cur.parentElement) {
      if (cur.matches(selector)) return cur;
    }
    return null;
  }

  querySelectorAll(selector) {
    const out = [];
    const walk = (node) => {
      for (const child of node.children) {
        if (child.matches(selector)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
}

// 构造隔离的模拟浏览器上下文并执行真实 inject.js
function mountInjectSandbox({ href = 'https://127.0.0.1/c/11111111-1111-1111-1111-111111111111', lang = 'zh-CN' } = {}) {
  const body = new MiniElement('body');
  const docEl = new MiniElement('html', { lang });
  const docListeners = new Map();
  const winListeners = new Map();
  let observerCb = null;
  const bindingCalls = [];

  const document = {
    body,
    documentElement: docEl,
    createElement: (tag) => new MiniElement(tag),
    createElementNS: (_ns, tag) => new MiniElement(tag),
    querySelector: (sel) => body.querySelector(sel),
    querySelectorAll: (sel) => body.querySelectorAll(sel),
    addEventListener: (type, fn) => {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener: (type, fn) => docListeners.get(type)?.delete(fn),
    dispatchEvent: (ev) => {
      for (const fn of docListeners.get(ev.type) || []) fn(ev);
    },
  };

  class FakeMutationObserver {
    constructor(cb) {
      observerCb = cb;
    }
    observe() {}
    disconnect() {
      observerCb = null;
    }
  }

  const sandbox = {
    window: null,
    innerWidth: 1440,
    innerHeight: 900,
    document,
    location: { href },
    navigator: { language: lang },
    MutationObserver: FakeMutationObserver,
    KeyboardEvent: class {
      constructor(type, init) {
        Object.assign(this, { type }, init);
      }
    },
    addEventListener: (type, fn) => {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener: (type, fn) => winListeners.get(type)?.delete(fn),
    queueMicrotask: (fn) => fn(), // 同步执行微任务，保证断言确定性
    setTimeout: (fn) => fn(),
    Date,
    Map,
    Set,
    Array,
    String,
    Math,
    JSON,
    RegExp,
    decodeURIComponent,
  };
  sandbox.window = sandbox;
  sandbox.__agConvFilePathCall = (payload) => bindingCalls.push(JSON.parse(payload));

  vm.runInNewContext(INJECT_SOURCE, sandbox);

  // 模拟向页面挂载菜单并触发 MutationObserver
  const mountNode = (node) => {
    body.appendChild(node);
    observerCb?.([{ addedNodes: [node], removedNodes: [] }]);
  };

  return { sandbox, document, body, bindingCalls, mountNode };
}

// 构造包含指定菜单项文本的模拟 [role="menu"]
function buildMenu(labels, extraClass = '') {
  const menu = new MiniElement('div', { role: 'menu', ...(extraClass ? { class: extraClass } : {}) });
  for (const label of labels) {
    const item = new MiniElement('div', { role: 'menuitem', class: 'native-item' });
    const icon = new MiniElement('svg', { class: 'lucide' });
    icon.getBoundingClientRect = () => ({ width: 14, height: 14 }); // 模拟原生 14px SVG
    item.appendChild(icon);
    item.appendChild(new MiniElement('span', {}, label));
    menu.appendChild(item);
  }
  return menu;
}

test('仅向原生会话菜单注入打开与复制 2 项并锁定 SVG 尺寸，排除无关菜单与第三方菜单', () => {
  const { body, mountNode } = mountInjectSandbox();

  // 1. 原生会话菜单应精确注入 open 与 copy 两项并锁定图标为原生 14px
  const sessionMenu = buildMenu(['重命名', '置顶此会话 Alt+Shift+P', '归档']);
  mountNode(sessionMenu);
  const injected = sessionMenu.querySelectorAll('[data-ag-reveal-item]');
  assert.equal(injected.length, 2);
  assert.deepEqual(
    injected.map((el) => el.getAttribute('data-ag-reveal-item')),
    ['open', 'copy']
  );
  for (const item of injected) {
    const svg = item.querySelector('svg');
    assert.equal(svg.getAttribute('width'), '14');
    assert.equal(svg.getAttribute('height'), '14');
    assert.match(svg.style.cssText, /flex:0 0 auto/);
  }

  // 2. 无关下拉菜单（如复制子菜单）与 Obsidian Prism 自定义菜单不应被误插
  const copyMenu = buildMenu(['复制链接', '复制会话 ID']);
  const prismMenu = buildMenu(['重命名', '归档'], 'ag-cs-ctx-menu');
  mountNode(copyMenu);
  mountNode(prismMenu);
  assert.equal(copyMenu.querySelector('[data-ag-reveal-item]'), null);
  assert.equal(prismMenu.querySelector('[data-ag-reveal-item]'), null);
  assert.equal(body.querySelectorAll('[data-ag-reveal-item]').length, 2);
});

test('左侧会话行触发优先于当前 URL，悬停路径提示支持左右自适应展开，且点击防重与卸载无残留', () => {
  const rowCid = '22222222-2222-2222-2222-222222222222';
  const expectedPath = 'C:\\Users\\alice\\.gemini\\antigravity\\brain\\22222222\\transcript_full.jsonl';
  const { sandbox, document, body, bindingCalls, mountNode } = mountInjectSandbox({
    href: 'https://127.0.0.1/c/11111111-1111-1111-1111-111111111111',
  });

  // 模拟点击左侧历史会话行的 ⋮ 按钮后再弹出菜单
  const row = new MiniElement('div', { 'data-testid': 'conversation-row-sidebar', 'data-cascade-id': rowCid });
  const moreBtn = new MiniElement('button', { 'aria-haspopup': 'menu' });
  row.appendChild(moreBtn);
  body.appendChild(row);
  document.dispatchEvent({ type: 'pointerdown', target: moreBtn });

  const menu = buildMenu(['Rename', 'Archive', 'Delete']);
  mountNode(menu);

  const openItem = menu.querySelector('[data-ag-reveal-item="open"]');
  const copyItem = menu.querySelector('[data-ag-reveal-item="copy"]');
  assert.ok(openItem);
  assert.ok(copyItem);
  // 菜单展开时自动预解析路径
  assert.deepEqual(bindingCalls, [{ action: 'resolve', conversationId: rowCid }]);

  // 1. 左侧会话菜单（右侧空间充足）悬停时，路径提示应向右展开
  menu.getBoundingClientRect = () => ({ left: 160, right: 360, top: 80, width: 200, height: 220 });
  openItem.getBoundingClientRect = () => ({ left: 168, right: 352, top: 210, width: 184, height: 32 });
  openItem.dispatchEvent({ type: 'pointerenter' });
  sandbox.__agConvFilePathResolved(rowCid, expectedPath);

  const rightTip = body.querySelector('[data-ag-reveal-tooltip="1"]');
  assert.ok(rightTip);
  assert.equal(rightTip.textContent, expectedPath);
  assert.equal(rightTip.getAttribute('data-side'), 'right');
  assert.equal(rightTip.style.left, '368px');

  // 2. 右上角顶栏菜单（右侧空间不足）悬停时，路径提示应自动向左展开
  menu.getBoundingClientRect = () => ({ left: 1180, right: 1380, top: 48, width: 200, height: 220 });
  copyItem.getBoundingClientRect = () => ({ left: 1188, right: 1372, top: 220, width: 184, height: 32 });
  copyItem.dispatchEvent({ type: 'pointerenter' });

  const leftTip = body.querySelector('[data-ag-reveal-tooltip="1"]');
  assert.ok(leftTip);
  assert.equal(leftTip.getAttribute('data-side'), 'left');
  assert.equal(leftTip.style.left, '752px'); // 1180 - 8 - 420 = 752

  // 移出菜单项后提示应立即消失
  copyItem.dispatchEvent({ type: 'pointerleave' });
  assert.equal(body.querySelector('[data-ag-reveal-tooltip="1"]'), null);

  // 3. 连续派发 pointerdown 与 click，每项应仅触发一次且携带左侧历史会话行 ID
  const noopEv = { button: 0, preventDefault() {}, stopPropagation() {} };
  openItem.dispatchEvent({ type: 'pointerdown', ...noopEv });
  openItem.dispatchEvent({ type: 'click', ...noopEv });
  copyItem.dispatchEvent({ type: 'pointerdown', ...noopEv });
  copyItem.dispatchEvent({ type: 'click', ...noopEv });
  assert.deepEqual(bindingCalls, [
    { action: 'resolve', conversationId: rowCid },
    { action: 'open', conversationId: rowCid },
    { action: 'copy', conversationId: rowCid },
  ]);

  // 调用清理函数后应彻底移除全部插件创建的节点与全局入口
  sandbox.__agConvFilePathCleanup();
  assert.equal(body.querySelectorAll('[data-ag-reveal-owned="1"]').length, 0);
  assert.equal(sandbox.__agConvFilePathResolved, undefined);
});
