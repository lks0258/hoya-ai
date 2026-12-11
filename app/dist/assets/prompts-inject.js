/**
 * prompts-inject.js — v3.2 提示词工坊注入面板（WorxArt 第三代）
 *
 * 设计（自包含 IIFE，风格对齐 W 品牌，与 characters-inject 并存不挤位）：
 *  - 入口条：注入到生成视图「参考图」标题前（角色条之后），「提示词工坊」按钮。
 *  - 面板：模板列表（插槽语法 {槽名}）+ 片段库（运镜/景别/光影/氛围）+ 组装预览
 *    + 一键应用到提示词框（React 兼容 native setter + input 事件）。
 *  - {角色} 槽可引用角色卡（下拉选择，组装时服务端填入角色名；一致性仍由
 *    characterId 挂载机制负责）。
 *  - 旧版 localStorage 模板（hoya.templates.v3/v2/v1）首次打开面板时自动导入去重。
 */
(function () {
  'use strict';

  var API = '/api/prompts';
  var LS_MIGRATED = 'worxart.prompts.imported';
  var BAR_ID = 'hoya-ws-bar';
  var PANEL_ID = 'hoya-ws-panel';

  var state = {
    templates: [],
    snippets: [],
    tplId: '',
    values: {},     // slot -> string | {characterId}
    lastSlot: '',   // 片段插入目标槽
  };

  /* ============ 工具 ============ */

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function toast(msg, ok) {
    var t = document.getElementById('hoya-ws-toast');
    if (t) t.remove();
    t = document.createElement('div');
    t.id = 'hoya-ws-toast';
    t.textContent = msg;
    t.style.cssText =
      'position:fixed;left:50%;bottom:28px;transform:translateX(-50%);z-index:2147483647;' +
      'padding:10px 18px;border-radius:12px;font-size:13px;color:#e5e7eb;' +
      'background:' + (ok === false ? '#7f1d1d' : '#312e46') + ';border:1px solid #4b4663;' +
      'box-shadow:0 8px 24px rgba(0,0,0,.45);transition:opacity .25s;';
    document.body.appendChild(t);
    setTimeout(function () { t.style.opacity = '0'; }, 2200);
    setTimeout(function () { t.remove(); }, 2600);
  }

  function api(method, url, body) {
    var opt = { method: method, headers: {} };
    if (body !== undefined) {
      opt.headers['Content-Type'] = 'application/json';
      opt.body = JSON.stringify(body);
    }
    return fetch(url, opt).then(function (r) {
      return r.json().then(function (j) {
        if (!r.ok) throw new Error(j && j.error ? j.error : '请求失败 ' + r.status);
        return j;
      });
    });
  }

  function loadAll() {
    return api('GET', API + '/all').then(function (j) {
      state.templates = j.templates || [];
      state.snippets = j.snippets || [];
      if (!state.tplId && state.templates.length) state.tplId = state.templates[0].id;
      // 当前模板被删时回落
      if (state.tplId && !state.templates.some(function (t) { return t.id === state.tplId; })) {
        state.tplId = state.templates.length ? state.templates[0].id : '';
        state.values = {};
      }
    });
  }

  function slotsOf(body) {
    var out = [], seen = {};
    String(body || '').replace(/\{([^{}\n]{1,12})\}/g, function (m, k) {
      if (!seen[k]) { seen[k] = 1; out.push(k); }
      return m;
    });
    return out;
  }

  /* ============ 旧模板迁移 ============ */

  function migrateLegacy() {
    if (localStorage.getItem(LS_MIGRATED) === '1') return Promise.resolve();
    var legacy = [];
    ['hoya.templates.v3', 'hoya.templates.v2', 'hoya.templates.v1'].forEach(function (k) {
      try {
        var arr = JSON.parse(localStorage.getItem(k) || '[]');
        if (Array.isArray(arr)) legacy = legacy.concat(arr);
      } catch (e) { /* 忽略坏数据 */ }
    });
    if (!legacy.length) {
      localStorage.setItem(LS_MIGRATED, '1');
      return Promise.resolve();
    }
    return api('POST', API + '/import', { templates: legacy })
      .then(function (r) {
        localStorage.setItem(LS_MIGRATED, '1');
        toast('已从旧版导入 ' + r.imported + ' 个模板（去重跳过 ' + r.skipped + '）', true);
      })
      .catch(function (e) { toast('旧模板导入失败：' + e.message, false); });
  }

  /* ============ 应用到提示词框 ============ */

  function findPromptTextarea() {
    var tas = document.querySelectorAll('textarea');
    var best = null, bestW = 0, first = null;
    tas.forEach(function (ta) {
      if (ta.closest('#' + PANEL_ID) || ta.closest('#hoya-char-panel') || ta.closest('#hoya-cp-editor')) return;
      if (!first) first = ta;
      var rect = ta.getBoundingClientRect();
      if (rect.width > bestW && rect.width > 200) { best = ta; bestW = rect.width; }
    });
    return best || first;
  }

  /** 把 leaf 锚点向上爬到「包含提示词框的列容器」的直接子级，保证条插在主列顶层而非小标题行内 */
  function blockAnchor(anchor) {
    var el = anchor;
    while (el && el.parentElement && el.parentElement !== document.body) {
      if (el.parentElement.querySelector('textarea')) return el;
      el = el.parentElement;
    }
    return anchor;
  }

  function applyToPrompt(text) {
    var ta = findPromptTextarea();
    if (!ta) { toast('未找到提示词输入框（请停留在生成页）', false); return false; }
    var setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
    setter.call(ta, text);
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  }

  /* ============ 样式 ============ */

  var CSS =
    '#' + BAR_ID + '{display:flex;align-items:center;gap:8px;width:100%;margin:0 0 8px;padding:6px 10px;' +
    '  background:#1b1c22;border:1px solid #2c2e36;border-radius:12px;font-size:13px;color:#e5e7eb;}' +
    '#' + BAR_ID + ' .hoya-ws-label{display:inline-flex;align-items:center;gap:6px;font-weight:600;color:#f0abfc;white-space:nowrap;}' +
    '#' + BAR_ID + ' .hoya-ws-dot{width:18px;height:18px;border-radius:6px;background:linear-gradient(135deg,#c262f7,#ff5ccb);display:inline-block;}' +
    '#' + BAR_ID + ' button{background:#2c2e36;color:#e5e7eb;border:1px solid #3d3f49;border-radius:8px;padding:5px 14px;font-size:13px;cursor:pointer;white-space:nowrap;}' +
    '#' + BAR_ID + ' button:hover{background:#3a3c46;}' +
    '#' + PANEL_ID + '{position:fixed;left:112px;top:12px;right:12px;bottom:12px;z-index:99991;' +
    '  background:#16171c;border:1px solid #2c2e36;border-radius:16px;color:#e5e7eb;' +
    '  display:flex;flex-direction:column;overflow:hidden;box-shadow:0 20px 60px rgba(0,0,0,.55);}' +
    '#' + PANEL_ID + ' .hoya-ws-head{display:flex;align-items:center;justify-content:space-between;padding:14px 18px;border-bottom:1px solid #2c2e36;}' +
    '#' + PANEL_ID + ' .hoya-ws-title{font-size:15px;font-weight:700;color:#f0abfc;}' +
    '#' + PANEL_ID + ' .hoya-ws-body{flex:1;display:flex;overflow:hidden;}' +
    '#' + PANEL_ID + ' .hoya-ws-left{width:300px;border-right:1px solid #2c2e36;overflow-y:auto;padding:14px;flex-shrink:0;}' +
    '#' + PANEL_ID + ' .hoya-ws-right{flex:1;overflow-y:auto;padding:16px 18px;}' +
    '#' + PANEL_ID + ' .hoya-ws-card{background:#1d1e25;border:1px solid #2f313a;border-radius:12px;padding:12px;margin-bottom:10px;}' +
    '#' + PANEL_ID + ' .hoya-ws-tpl{cursor:pointer;}' +
    '#' + PANEL_ID + ' .hoya-ws-tpl.on{border-color:#c262f7;background:#241d2e;}' +
    '#' + PANEL_ID + ' .hoya-ws-name{font-size:13px;font-weight:700;}' +
    '#' + PANEL_ID + ' .hoya-ws-prev{font-size:12px;color:#9ca3af;margin-top:4px;white-space:pre-wrap;word-break:break-all;' +
    '  display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;}' +
    '#' + PANEL_ID + ' button.hoya-ws-btn{background:#2c2e36;color:#e5e7eb;border:1px solid #3d3f49;border-radius:9px;padding:6px 14px;font-size:13px;cursor:pointer;}' +
    '#' + PANEL_ID + ' button.hoya-ws-btn:hover{background:#3a3c46;}' +
    '#' + PANEL_ID + ' button.hoya-ws-btn.primary{background:linear-gradient(135deg,#c262f7,#ff5ccb);border:none;color:#fff;font-weight:600;}' +
    '#' + PANEL_ID + ' button.hoya-ws-btn.danger{background:#3b1d23;border-color:#7f1d1d;color:#fca5a5;}' +
    '#' + PANEL_ID + ' button.hoya-ws-chip{background:#241d2e;color:#e9d5ff;border:1px solid #4b3b63;border-radius:999px;padding:4px 10px;font-size:12px;cursor:pointer;margin:0 6px 6px 0;}' +
    '#' + PANEL_ID + ' button.hoya-ws-chip:hover{background:#332647;}' +
    '#' + PANEL_ID + ' input.hoya-ws-in,#' + PANEL_ID + ' textarea.hoya-ws-in,#' + PANEL_ID + ' select.hoya-ws-in{width:100%;background:#24252c;color:#e5e7eb;' +
    '  border:1px solid #34363f;border-radius:9px;padding:8px 10px;font-size:13px;outline:none;box-sizing:border-box;}' +
    '#' + PANEL_ID + ' textarea.hoya-ws-in{resize:vertical;}' +
    '#' + PANEL_ID + ' .hoya-ws-slotrow{margin-bottom:10px;}' +
    '#' + PANEL_ID + ' .hoya-ws-slotlabel{font-size:12px;color:#c4b5fd;margin-bottom:4px;font-weight:600;}' +
    '#' + PANEL_ID + ' .hoya-ws-preview{background:#101116;border:1px dashed #3d3f49;border-radius:12px;padding:12px;font-size:13px;' +
    '  white-space:pre-wrap;word-break:break-all;color:#d1d5db;min-height:64px;}' +
    '#' + PANEL_ID + ' .hoya-ws-miss{color:#fbbf24;font-size:12px;margin-top:6px;}';
  var styleEl = null;
  function ensureStyle() {
    if (styleEl) return;
    styleEl = document.createElement('style');
    styleEl.textContent = CSS;
    document.head.appendChild(styleEl);
  }

  /* ============ 入口条 ============ */

  function findAnchor() {
    var els = document.querySelectorAll('div,span,p,label,h1,h2,h3,h4,h5,h6');
    var deepest = null;
    for (var i = 0; i < els.length; i++) {
      var t = (els[i].textContent || '').trim();
      if (t.length < 48 && /张参考图/.test(t) && t.indexOf('可拖入') > -1) {
        if (!deepest || deepest.contains(els[i])) deepest = els[i];
      }
    }
    return deepest;
  }

  function buildBar() {
    var bar = document.createElement('div');
    bar.id = BAR_ID;
    bar.innerHTML =
      '<span class="hoya-ws-label"><span class="hoya-ws-dot"></span>提示词工坊</span>' +
      '<button class="hoya-ws-open">打开工坊</button>';
    bar.querySelector('.hoya-ws-open').addEventListener('click', function () {
      openPanel();
    });
    return bar;
  }

  var ensuring = false;
  function ensureBar() {
    if (ensuring) return;
    ensuring = true;
    var leaf = findAnchor();
    if (!leaf) {
      var bar = document.getElementById(BAR_ID);
      if (bar) bar.style.display = 'none';
      ensuring = false;
      return;
    }
    ensureStyle();
    var anchor = blockAnchor(leaf);
    var bar = document.getElementById(BAR_ID);
    if (bar && bar.parentNode === anchor.parentNode &&
        (anchor.compareDocumentPosition(bar) & Node.DOCUMENT_POSITION_PRECEDING)) {
      bar.style.display = '';
      ensuring = false;
      return;
    }
    if (bar) bar.remove();
    anchor.parentNode.insertBefore(buildBar(), anchor);
    ensuring = false;
  }

  /* ============ 管理面板 ============ */

  function openPanel() {
    if (document.getElementById(PANEL_ID)) return;
    ensureStyle();
    var p = document.createElement('div');
    p.id = PANEL_ID;
    document.body.appendChild(p);
    migrateLegacy()
      .then(function () { return refreshCharacters(); })
      .then(function () { return loadAll(); })
      .then(function () { renderPanel(); })
      .catch(function (e) { toast(e.message, false); });
    renderPanel(); // 先渲染骨架（数据加载后重渲染）
  }

  function closePanel() {
    var p = document.getElementById(PANEL_ID);
    if (p) p.remove();
  }

  function currentTpl() {
    return state.templates.find(function (t) { return t.id === state.tplId; }) || null;
  }

  function renderPanel(editorId) {
    var p = document.getElementById(PANEL_ID);
    if (!p) return;
    var tpl = currentTpl();
    var edit = editorId ? state.templates.find(function (t) { return t.id === editorId; }) : null;

    var html = '<div class="hoya-ws-head"><div class="hoya-ws-title">提示词工坊（' + state.templates.length + ' 模板 · ' + state.snippets.length + ' 片段）</div>' +
      '<div style="display:flex;gap:8px;">' +
      '<button class="hoya-ws-btn primary" id="hoya-ws-newtpl">＋ 新建模板</button>' +
      '<button class="hoya-ws-btn" id="hoya-ws-newsnip">＋ 新建片段</button>' +
      '<button class="hoya-ws-btn" id="hoya-ws-close">关闭</button></div></div>';

    html += '<div class="hoya-ws-body"><div class="hoya-ws-left">';
    state.templates.forEach(function (t) {
      html += '<div class="hoya-ws-card hoya-ws-tpl' + (t.id === state.tplId && !edit ? ' on' : '') + '" data-tpl="' + esc(t.id) + '">' +
        '<div class="hoya-ws-name">' + esc(t.name) + (t.builtin ? ' <span style="color:#6b7280;font-size:11px;">内置</span>' : '') + '</div>' +
        '<div class="hoya-ws-prev">' + esc(t.body) + '</div></div>';
    });
    html += '</div><div class="hoya-ws-right">';

    if (edit) {
      // 模板编辑器
      html += '<div class="hoya-ws-card"><div class="hoya-ws-name">编辑模板</div>' +
        '<input class="hoya-ws-in" id="hoya-ws-f-name" placeholder="模板名" value="' + esc(edit.name) + '" style="margin-top:8px;">' +
        '<textarea class="hoya-ws-in" id="hoya-ws-f-body" placeholder="模板内容，用 {槽名} 作占位，如 {角色}，{场景}，{镜头语言}" style="margin-top:8px;min-height:72px;">' + esc(edit.body) + '</textarea>' +
        '<div style="margin-top:8px;">' +
        '<button class="hoya-ws-chip" data-insert="{角色}">+角色</button>' +
        '<button class="hoya-ws-chip" data-insert="{场景}">+场景</button>' +
        '<button class="hoya-ws-chip" data-insert="{镜头语言}">+镜头语言</button>' +
        '<button class="hoya-ws-chip" data-insert="{风格}">+风格</button></div>' +
        '<div class="hoya-ws-acts" style="margin-top:10px;display:flex;gap:8px;">' +
        '<button class="hoya-ws-btn primary" id="hoya-ws-save">保存</button>' +
        '<button class="hoya-ws-btn" id="hoya-ws-cancel">取消</button>' +
        (edit.builtin ? '' : '<button class="hoya-ws-btn danger" id="hoya-ws-del">删除模板</button>') +
        '</div></div>';
    } else if (tpl) {
      // 组装区
      var slots = slotsOf(tpl.body);
      html += '<div class="hoya-ws-card"><div class="hoya-ws-name">' + esc(tpl.name) + ' — 插槽填值</div>';
      slots.forEach(function (k) {
        var v = state.values[k];
        var isChar = k === '角色';
        html += '<div class="hoya-ws-slotrow"><div class="hoya-ws-slotlabel">{ ' + esc(k) + ' }</div>';
        if (isChar) {
          var selId = v && typeof v === 'object' ? v.characterId : '';
          html += '<select class="hoya-ws-in" data-slot-char="' + esc(k) + '">' +
            '<option value="">（手输文字）</option>';
          getCharactersSync().forEach(function (c) {
            html += '<option value="' + esc(c.id) + '"' + (c.id === selId ? ' selected' : '') + '>' + esc(c.name) + '</option>';
          });
          html += '</select>';
          var show = selId ? 'display:none;' : '';
          html += '<input class="hoya-ws-in" data-slot="' + esc(k) + '" value="' + esc(typeof v === 'string' ? v : '') + '" placeholder="或直接输入角色描述" style="margin-top:6px;' + show + '">';
        } else {
          html += '<input class="hoya-ws-in" data-slot="' + esc(k) + '" value="' + esc(typeof v === 'string' ? v : '') + '" placeholder="填入 ' + esc(k) + '…">';
        }
        html += '</div>';
      });
      // 片段库
      html += '<div class="hoya-ws-slotlabel" style="margin-top:6px;">片段库（点击填入最近聚焦的槽）</div>';
      var cats = {};
      state.snippets.forEach(function (s) { (cats[s.category || '自定义'] = cats[s.category || '自定义'] || []).push(s); });
      Object.keys(cats).sort().forEach(function (cat) {
        html += '<div style="margin:6px 0 2px;font-size:12px;color:#8b5cf6;">' + esc(cat) + '</div><div>';
        cats[cat].forEach(function (s) {
          html += '<button class="hoya-ws-chip" data-snip="' + esc(s.id) + '" title="' + esc(s.text) + '">' + esc(s.name) + '</button>';
        });
        html += '</div>';
      });
      html += '</div>';
      html += '<div class="hoya-ws-card"><div class="hoya-ws-name">组装预览</div>' +
        '<div class="hoya-ws-preview" id="hoya-ws-preview">（点击下方「组装预览」生成）</div>' +
        '<div class="hoya-ws-miss" id="hoya-ws-miss"></div>' +
        '<div class="hoya-ws-acts" style="margin-top:10px;display:flex;gap:8px;">' +
        '<button class="hoya-ws-btn" id="hoya-ws-compose">组装预览</button>' +
        '<button class="hoya-ws-btn primary" id="hoya-ws-apply">应用到提示词</button></div>' +
        '<div class="hoya-ws-hint" style="font-size:12px;color:#6b7280;margin-top:8px;">应用后仍可在提示词框微调；角色一致性请在角色条挂载角色卡（定妆图与锚点词自动注入）。</div>' +
        '</div>';
    } else {
      html += '<div style="text-align:center;color:#6b7280;padding:60px 0;font-size:14px;">左侧选择一个模板开始组装。</div>';
    }

    html += '</div></div>';
    p.innerHTML = html;

    // ---- 公共事件 ----
    document.getElementById('hoya-ws-close').addEventListener('click', closePanel);
    document.getElementById('hoya-ws-newtpl').addEventListener('click', function () {
      api('POST', API + '/templates', { name: '新模板', body: '{角色}，{场景}，{镜头语言}，{风格}' })
        .then(function (t) { state.templates.unshift(t); state.tplId = t.id; state.values = {}; renderPanel(t.id); })
        .catch(function (e) { toast(e.message, false); });
    });
    document.getElementById('hoya-ws-newsnip').addEventListener('click', function () {
      // Electron 不支持 window.prompt()，用内联表单
      var body = p.querySelector('.hoya-ws-right');
      if (body.querySelector('#hoya-ws-sniped')) return;
      var form = document.createElement('div');
      form.id = 'hoya-ws-sniped';
      form.className = 'hoya-ws-card';
      form.style.marginTop = '10px';
      form.innerHTML =
        '<div class="hoya-ws-name">新建片段</div>' +
        '<input class="hoya-ws-in" id="hoya-ws-s-name" placeholder="片段名（如：希区柯克变焦）" style="margin-top:8px;">' +
        '<textarea class="hoya-ws-in" id="hoya-ws-s-text" placeholder="片段内容（如：滑动变焦，背景拉伸畸变的眩晕感）" style="margin-top:8px;min-height:52px;"></textarea>' +
        '<input class="hoya-ws-in" id="hoya-ws-s-cat" placeholder="分类（运镜/景别/光影/氛围/自定义）" value="自定义" style="margin-top:8px;">' +
        '<div style="display:flex;gap:8px;margin-top:10px;">' +
        '<button class="hoya-ws-btn primary" id="hoya-ws-s-save">保存片段</button>' +
        '<button class="hoya-ws-btn" id="hoya-ws-s-cancel">取消</button></div>';
      body.insertBefore(form, body.firstChild);
      form.querySelector('#hoya-ws-s-cancel').addEventListener('click', function () { form.remove(); });
      form.querySelector('#hoya-ws-s-save').addEventListener('click', function () {
        api('POST', API + '/snippets', {
          name: form.querySelector('#hoya-ws-s-name').value,
          text: form.querySelector('#hoya-ws-s-text').value,
          category: form.querySelector('#hoya-ws-s-cat').value,
        }).then(function (s) {
          state.snippets.push(s);
          renderPanel();
          toast('片段已添加', true);
        }).catch(function (e) { toast(e.message, false); });
      });
    });
    p.querySelectorAll('[data-tpl]').forEach(function (el) {
      el.addEventListener('click', function () {
        state.tplId = el.getAttribute('data-tpl');
        state.values = {};
        renderPanel();
      });
    });

    if (edit) {
      var bodyTa = document.getElementById('hoya-ws-f-body');
      p.querySelectorAll('[data-insert]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          var token = btn.getAttribute('data-insert');
          bodyTa.value += (bodyTa.value && !bodyTa.value.endsWith('\n') ? '，' : '') + token;
          bodyTa.dispatchEvent(new Event('input', { bubbles: true }));
        });
      });
      document.getElementById('hoya-ws-save').addEventListener('click', function () {
        api('PATCH', API + '/templates/' + edit.id, {
          name: document.getElementById('hoya-ws-f-name').value,
          body: document.getElementById('hoya-ws-f-body').value,
        }).then(function (t) {
          var i = state.templates.findIndex(function (x) { return x.id === t.id; });
          if (i >= 0) state.templates[i] = t;
          toast('已保存', true);
          renderPanel();
        }).catch(function (e) { toast(e.message, false); });
      });
      document.getElementById('hoya-ws-cancel').addEventListener('click', function () { renderPanel(); });
      var delBtn = document.getElementById('hoya-ws-del');
      if (delBtn) delBtn.addEventListener('click', function () {
        if (!confirm('删除模板「' + edit.name + '」？')) return;
        api('DELETE', API + '/templates/' + edit.id).then(function () {
          return loadAll().then(function () { renderPanel(); toast('已删除', true); });
        }).catch(function (e) { toast(e.message, false); });
      });
      return;
    }

    if (!tpl) return;

    // ---- 组装区事件 ----
    p.querySelectorAll('[data-slot]').forEach(function (inp) {
      inp.addEventListener('focus', function () { state.lastSlot = inp.getAttribute('data-slot'); });
      inp.addEventListener('input', function () {
        state.values[inp.getAttribute('data-slot')] = inp.value;
      });
    });
    p.querySelectorAll('[data-slot-char]').forEach(function (sel) {
      sel.addEventListener('change', function () {
        var k = sel.getAttribute('data-slot-char');
        var inp = p.querySelector('[data-slot="' + k + '"]');
        if (sel.value) {
          state.values[k] = { characterId: sel.value };
          if (inp) inp.style.display = 'none';
        } else {
          state.values[k] = '';
          if (inp) inp.style.display = '';
        }
      });
    });
    p.querySelectorAll('[data-snip]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var s = state.snippets.find(function (x) { return x.id === btn.getAttribute('data-snip'); });
        if (!s) return;
        var k = state.lastSlot || (slotsOf(tpl.body)[0] || '');
        if (!k) return;
        var cur = state.values[k];
        var base = typeof cur === 'string' && cur.trim() ? cur.trim() + '，' : '';
        state.values[k] = base + s.text;
        var inp = p.querySelector('[data-slot="' + k + '"]');
        if (inp) { inp.value = state.values[k]; inp.dispatchEvent(new Event('input', { bubbles: true })); }
        toast('「' + s.name + '」已填入 {' + k + '}', true);
      });
    });

    var composeTimer = null;
    function doCompose() {
      api('POST', API + '/compose', { templateId: tpl.id, values: state.values })
        .then(function (r) {
          document.getElementById('hoya-ws-preview').textContent = r.prompt;
          document.getElementById('hoya-ws-miss').textContent =
            r.missing.length ? '未填写的槽：' + r.missing.map(function (m) { return '{' + m + '}'; }).join('、') + '（将保留原样）' : '';
        })
        .catch(function (e) { toast(e.message, false); });
    }
    function scheduleCompose() {
      if (composeTimer) clearTimeout(composeTimer);
      composeTimer = setTimeout(doCompose, 400);
    }
    document.getElementById('hoya-ws-compose').addEventListener('click', doCompose);
    document.getElementById('hoya-ws-apply').addEventListener('click', function () {
      // 应用时当场组装最新值，不依赖预览状态
      api('POST', API + '/compose', { templateId: tpl.id, values: state.values })
        .then(function (r) {
          if (r.missing.length && !confirm('还有未填写的槽：' + r.missing.map(function (m) { return '{' + m + '}'; }).join('、') + '，将保留 {槽名} 原样。仍要应用吗？')) return;
          if (applyToPrompt(r.prompt)) {
            toast('已应用到提示词', true);
            closePanel();
          }
        })
        .catch(function (e) { toast(e.message, false); });
    });
    // 插槽变化后自动预览（防抖 400ms）
    p.querySelectorAll('[data-slot],[data-slot-char]').forEach(function (el) {
      el.addEventListener('input', scheduleCompose);
      el.addEventListener('change', scheduleCompose);
    });
    p.querySelectorAll('[data-snip]').forEach(function (btn) {
      btn.addEventListener('click', scheduleCompose);
    });
  }

  /* ============ 角色卡列表（compose 角色槽下拉） ============ */

  var charsCache = null;
  function getCharactersSync() {
    return charsCache || [];
  }
  function refreshCharacters() {
    return fetch('/api/characters').then(function (r) { return r.json(); }).then(function (list) {
      charsCache = Array.isArray(list) ? list : [];
    }).catch(function () { charsCache = []; });
  }

  /* ============ 保活 ============ */

  function tick() { ensureBar(); }
  var mo = new MutationObserver(function () { requestAnimationFrame(tick); });
  function start() {
    mo.observe(document.body, { childList: true, subtree: true });
    tick();
    refreshCharacters();
  }
  if (document.body) start();
  else document.addEventListener('DOMContentLoaded', start);
})();
