/**
 * canvas-inject.js — 「画布」按钮 hook + open-canvas overlay（WorxArt asar 补丁）
 *
 * 设计（集成方案报告 3.5 章）：
 *  - 只 hook 本体不克隆：找到 textContent==='画布' 的导航按钮后打
 *    data-hoya-canvas-target 标记；duanju-inject 继续克隆它自己的按钮，两者零冲突。
 *  - 懒加载：首次点击画布才动态加载 canvas-panel.css + canvas-bundle.js（ESM import），
 *    不拖慢 hoya 启动。
 *  - 捕获阶段拦截：点击画布按钮时 preventDefault + stopPropagation，
 *    React 收不到事件 → 原生占位视图不渲染。
 *  - 优雅降级：overlay/bundle 加载失败时移除自身标记并放行原生点击。
 *  - 状态保留：点其他导航只 display:none 隐藏 overlay，React 树不销毁。
 *
 * 加载顺序约束：本文件必须在 duanju-inject.js 之后加载（index.html 已保证）。
 *
 * 自包含 IIFE，无任何外部依赖。
 */
(function () {
  'use strict';

  var NAV_LABEL = '画布';
  var MY_FLAG = 'data-hoya-canvas-target';
  var DUANJU_FLAG = 'data-hoya-duanju';
  var PANEL_ID = 'hoya-canvas-panel';
  var MOUNT_ID = 'hoya-canvas-mount';
  var DUANJU_PANEL_ID = 'hoya-duanju-panel';
  // 注意：必须用根绝对路径。动态 import() 在经典脚本里按「脚本自身 URL」解析相对路径，
  // 用 './assets/...' 会变成 /assets/assets/...（hoya 的 index.html 自身也用 /assets/... 绝对路径）
  var CSS_HREF = '/assets/canvas-panel.css';
  var BUNDLE_URL = '/assets/canvas-bundle.js';
  var LOG = '[hoya-canvas]';

  // 加载状态机：idle -> loading -> ready / failed
  var state = 'idle';
  var panel = null;
  var mountEl = null;
  var loadingHint = null;
  var canvasButton = null;

  /* ================= overlay 外壳样式 ================= */

  // 面板自身的壳样式内联注入（canvas-panel.css 是 bundle 的前缀化样式，懒加载）
  var SHELL_CSS = [
    '#', PANEL_ID, '{',
    'position:fixed;left:112px;top:12px;right:12px;bottom:12px;',
    'z-index:40;display:none;border-radius:24px;overflow:hidden;',
    'background:#0b0d10;color:#f3f4f6;',
    'font-family:Inter,ui-sans-serif,system-ui,sans-serif}',
    '#', PANEL_ID, '.on{display:flex;flex-direction:column}',
    // 顶栏
    '#', PANEL_ID, ' .hoya-canvas-head{',
    'flex:none;display:flex;align-items:center;gap:10px;',
    'padding:10px 16px;border-bottom:1px solid rgba(255,255,255,.08)}',
    '#', PANEL_ID, ' .hoya-canvas-dot{width:8px;height:8px;border-radius:9999px;',
    'background:#8b5cf6;box-shadow:0 0 8px #8b5cf6}',
    '#', PANEL_ID, ' .hoya-canvas-title{font-size:14px;font-weight:600;color:#f3f4f6}',
    '#', PANEL_ID, ' .hoya-canvas-sub{font-size:12px;color:#9ca3af}',
    '#', PANEL_ID, ' .hoya-canvas-space{flex:1}',
    '#', PANEL_ID, ' .hoya-canvas-close{',
    'width:28px;height:28px;border-radius:9999px;border:1px solid rgba(255,255,255,.12);',
    'background:rgba(255,255,255,.06);color:#e5e7eb;font-size:13px;cursor:pointer;',
    'display:flex;align-items:center;justify-content:center}',
    '#', PANEL_ID, ' .hoya-canvas-close:hover{background:rgba(255,255,255,.12)}',
    // mount 容器：必须给 xyflow 确定高度，否则 .react-flow{height:100%} 塌陷
    '#', PANEL_ID, ' .hoya-canvas-body{flex:1;min-height:0;position:relative;display:flex;flex-direction:column}',
    '#', MOUNT_ID, '{flex:1;min-height:0;position:relative}',
    // 加载提示
    '#', PANEL_ID, ' .hoya-canvas-loading{',
    'position:absolute;inset:0;display:flex;flex-direction:column;gap:10px;',
    'align-items:center;justify-content:center;color:#9ca3af;font-size:13px}',
    '#', PANEL_ID, ' .hoya-canvas-spin{',
    'width:22px;height:22px;border-radius:9999px;border:2px solid rgba(255,255,255,.15);',
    'border-top-color:#8b5cf6;animation:hoya-canvas-spin .8s linear infinite}',
    '@keyframes hoya-canvas-spin{to{transform:rotate(360deg)}}',
  ].join('');

  function injectShellStyle() {
    if (document.getElementById('hoya-canvas-shell-style')) return;
    var st = document.createElement('style');
    st.id = 'hoya-canvas-shell-style';
    st.textContent = SHELL_CSS;
    document.head.appendChild(st);
  }

  /* ================= overlay 构建 ================= */

  function ensurePanel() {
    if (panel && panel.isConnected) return;
    panel = document.getElementById(PANEL_ID);
    if (panel) return;

    panel = document.createElement('div');
    panel.id = PANEL_ID;

    var head = document.createElement('div');
    head.className = 'hoya-canvas-head';
    head.innerHTML =
      '<span class="hoya-canvas-dot"></span>' +
      '<span class="hoya-canvas-title">画布</span>' +
      '<span class="hoya-canvas-sub">open-canvas</span>' +
      '<span class="hoya-canvas-space"></span>';
    var close = document.createElement('button');
    close.className = 'hoya-canvas-close';
    close.type = 'button';
    close.title = '关闭画布';
    close.textContent = '✕';
    close.addEventListener('click', function () {
      hidePanel();
    });
    head.appendChild(close);

    var body = document.createElement('div');
    body.className = 'hoya-canvas-body';
    mountEl = document.createElement('div');
    mountEl.id = MOUNT_ID;
    body.appendChild(mountEl);

    loadingHint = document.createElement('div');
    loadingHint.className = 'hoya-canvas-loading';
    loadingHint.innerHTML = '<span class="hoya-canvas-spin"></span><span>画布加载中…</span>';
    body.appendChild(loadingHint);

    panel.appendChild(head);
    panel.appendChild(body);
    document.body.appendChild(panel);
  }

  function showPanel() {
    ensurePanel();
    panel.classList.add('on');
    // 与 duanju 面板互斥（正常情况下 duanju 自己的导航隐藏逻辑已处理，这里兜底）
    var dj = document.getElementById(DUANJU_PANEL_ID);
    if (dj && dj.classList.contains('on')) {
      dj.classList.remove('on');
      var djBtn = document.querySelector('button[' + DUANJU_FLAG + ']');
      if (djBtn) djBtn.removeAttribute('data-active');
    }
  }

  function hidePanel() {
    if (panel) panel.classList.remove('on'); // 状态保留，React 树不销毁
  }

  /* ================= 懒加载 bundle ================= */

  function loadCss() {
    if (document.querySelector('link[data-hoya-canvas-css]')) return;
    var link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = CSS_HREF;
    link.setAttribute('data-hoya-canvas-css', '1');
    document.head.appendChild(link);
  }

  /**
   * 加载 bundle 并挂到 mountEl。
   *
   * 2026-10-16 阶段1尾巴：不再预取最近画布，直接进 list 视图。
   * list 自己会 GET /api/canvas 拉列表、点卡片/新建时再 GET 详情或 POST 新建。
   * studio 内部的「返回」由 bundle 自己处理（回 list），只有 list 的「关闭」
   * 按钮才会调 onExit → hidePanel。
   */
  function loadBundle() {
    if (state !== 'idle') return Promise.resolve();
    state = 'loading';
    loadCss();
    ensurePanel();
    if (loadingHint) loadingHint.style.display = '';
    return import(BUNDLE_URL)
      .then(function (mod) {
        if (!mod || typeof mod.mount !== 'function') {
          throw new Error('bundle 缺少 mount 导出');
        }
        try {
          mod.mount(mountEl, { onExit: hidePanel });
          console.info(LOG, 'bundle 挂载完成（list 视图）', mod.version || '');
        } catch (mountErr) {
          console.error(LOG, 'mount 失败:', mountErr && mountErr.message ? mountErr.message : mountErr);
          throw mountErr;
        }
        state = 'ready';
        if (loadingHint) loadingHint.style.display = 'none';
      })
      .catch(function (e) {
        // 优雅降级：移除标记，放行原生点击
        state = 'failed';
        console.error(LOG, 'bundle 加载失败，画布按钮回退原生行为:', e && e.message ? e.message : e);
        if (canvasButton) {
          canvasButton.removeAttribute(MY_FLAG);
          canvasButton = null;
        }
        hidePanel();
      });
  }

  /* ================= 导航按钮 hook（只标记不克隆） ================= */

  /** 找到原生「画布」按钮；排除 duanju 的克隆（克隆可能携带本组件标记） */
  function findCanvasButton() {
    var buttons = document.querySelectorAll('button');
    for (var i = 0; i < buttons.length; i++) {
      var b = buttons[i];
      if (b.hasAttribute(DUANJU_FLAG)) continue; // duanju 克隆，绝不能碰
      if (b.textContent.trim() === NAV_LABEL) return b;
    }
    return null;
  }

  function markButton() {
    var b = findCanvasButton();
    if (!b) return false;
    if (!b.hasAttribute(MY_FLAG)) b.setAttribute(MY_FLAG, '1');
    canvasButton = b;
    // duanju 克隆画布按钮时会连带克隆本组件的标记，清理掉，保持 DOM 语义干净
    var clones = document.querySelectorAll('button[' + MY_FLAG + '][' + DUANJU_FLAG + ']');
    for (var i = 0; i < clones.length; i++) {
      clones[i].removeAttribute(MY_FLAG);
    }
    return true;
  }

  /* ================= 点击委托（捕获阶段） ================= */

  function onDocumentClick(event) {
    var target = event.target;
    if (!(target instanceof Element)) return;

    var myBtn = target.closest('[' + MY_FLAG + ']');
    // duanju 克隆画布按钮时会连带克隆本组件的标记 —— 必须排除，否则点「视频转剧本」会被误拦截
    if (myBtn && myBtn.hasAttribute(DUANJU_FLAG)) myBtn = null;

    if (myBtn) {
      if (state === 'failed') return; // 加载失败：放行原生点击（标记已移除，此分支兜底）
      event.preventDefault();
      event.stopPropagation();
      if (panel && panel.classList.contains('on')) {
        hidePanel();
        return;
      }
      showPanel();
      if (state === 'idle') loadBundle(); // 首次点击懒加载
      return;
    }

    // 点击其他导航按钮：若 overlay 开着则收起（React 树保留）
    if (panel && panel.classList.contains('on')) {
      var navBtn = target.closest('nav button, aside button');
      if (navBtn && !navBtn.hasAttribute(MY_FLAG)) {
        hidePanel();
      }
    }
  }

  /* ================= MutationObserver 保活 ================= */

  function startObserver() {
    var observer = new MutationObserver(function () {
      markButton();
      if (panel && !panel.isConnected && panel.classList.contains('on')) {
        ensurePanel();
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
  }

  function boot() {
    if (!document.body) {
      document.addEventListener('DOMContentLoaded', boot, { once: true });
      return;
    }
    injectShellStyle();
    markButton();
    startObserver();
    document.addEventListener('click', onDocumentClick, true);
  }

  boot();
})();