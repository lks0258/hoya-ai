/**
 * characters-inject.js — v3.1 角色一致性库注入面板（WorxArt 第三代）
 *
 * 设计（自包含 IIFE，无外部依赖，风格对齐 W 品牌）：
 *  - 角色条：注入到生成视图「参考图」区上方（锚点：含「张参考图…可拖入/粘贴」的标题），
 *    下拉选择当前角色 + 管理入口；仅生成视图显示（MutationObserver 保活）。
 *  - 生图联动：hook window.fetch，POST /api/generate 时自动注入 characterId
 *    （localStorage 持久化）；服务端并入定妆图 refs 与锚点词，前端零侵入。
 *  - 管理面板：全屏 overlay（避开 88px 左导航），角色卡列表 + 新建/编辑/删除 +
 *    定妆图上传（≤8 张），操作后同步刷新下拉。
 */
(function () {
  'use strict';

  var LS_SEL = 'worxart.char.selected';
  var API = '/api/characters';
  var BAR_ID = 'hoya-char-bar';
  var PANEL_ID = 'hoya-char-panel';
  var MAX_REFS = 8;

  var state = {
    chars: [],
    selected: localStorage.getItem(LS_SEL) || '',
    loading: false,
  };

  /* ============ 工具 ============ */

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function toast(msg, ok) {
    var t = document.getElementById('hoya-char-toast');
    if (t) t.remove();
    t = document.createElement('div');
    t.id = 'hoya-char-toast';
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

  function loadChars() {
    if (state.loading) return Promise.resolve();
    state.loading = true;
    return api('GET', API)
      .then(function (list) {
        state.chars = Array.isArray(list) ? list : [];
        // 所选角色被删除时自动回落
        if (state.selected && !state.chars.some(function (c) { return c.id === state.selected; })) {
          state.selected = '';
          localStorage.removeItem(LS_SEL);
        }
      })
      .catch(function () { /* 静默 */ })
      .then(function () { state.loading = false; });
  }

  /* ============ fetch hook：生图请求自动带 characterId ============ */

  var origFetch = window.fetch;
  window.fetch = function (input, init) {
    try {
      var url = typeof input === 'string' ? input : (input && input.url) || '';
      if (
        url.indexOf('/api/generate') > -1 && url.indexOf('/api/generate') === url.length - '/api/generate'.length &&
        init && init.method === 'POST' && typeof init.body === 'string' && state.selected
      ) {
        var b = JSON.parse(init.body);
        if (b && !b.characterId) {
          b.characterId = state.selected;
          init = Object.assign({}, init, { body: JSON.stringify(b) });
          return origFetch.call(this, input, init);
        }
      }
    } catch (e) { /* 非 JSON body 等场景直接放行 */ }
    return origFetch.apply(this, arguments);
  };

  /* ============ 样式 ============ */

  var CSS =
    '#' + BAR_ID + '{display:flex;align-items:center;gap:8px;width:100%;margin:0 0 8px;padding:8px 10px;' +
    '  background:#1b1c22;border:1px solid #2c2e36;border-radius:12px;font-size:13px;color:#e5e7eb;}' +
    '#' + BAR_ID + ' .hoya-char-label{display:inline-flex;align-items:center;gap:6px;font-weight:600;color:#c4b5fd;white-space:nowrap;}' +
    '#' + BAR_ID + ' .hoya-char-dot{width:18px;height:18px;border-radius:6px;background:linear-gradient(135deg,#8b5cf6,#ff5ccb);display:inline-block;}' +
    '#' + BAR_ID + ' select{flex:1;background:#24252c;color:#e5e7eb;border:1px solid #34363f;border-radius:8px;padding:6px 8px;font-size:13px;outline:none;}' +
    '#' + BAR_ID + ' button{background:#2c2e36;color:#e5e7eb;border:1px solid #3d3f49;border-radius:8px;padding:6px 12px;font-size:13px;cursor:pointer;white-space:nowrap;}' +
    '#' + BAR_ID + ' button:hover{background:#3a3c46;}' +
    '#' + PANEL_ID + '{position:fixed;left:112px;top:12px;right:12px;bottom:12px;z-index:99990;' +
    '  background:#16171c;border:1px solid #2c2e36;border-radius:16px;color:#e5e7eb;' +
    '  display:flex;flex-direction:column;overflow:hidden;box-shadow:0 20px 60px rgba(0,0,0,.55);}' +
    '#' + PANEL_ID + ' .hoya-cp-head{display:flex;align-items:center;justify-content:space-between;padding:14px 18px;border-bottom:1px solid #2c2e36;}' +
    '#' + PANEL_ID + ' .hoya-cp-title{font-size:15px;font-weight:700;color:#c4b5fd;}' +
    '#' + PANEL_ID + ' .hoya-cp-body{flex:1;overflow-y:auto;padding:16px 18px;}' +
    '#' + PANEL_ID + ' .hoya-cp-card{background:#1d1e25;border:1px solid #2f313a;border-radius:14px;padding:14px;margin-bottom:12px;}' +
    '#' + PANEL_ID + ' .hoya-cp-name{font-size:14px;font-weight:700;}' +
    '#' + PANEL_ID + ' .hoya-cp-anchor{font-size:12px;color:#9ca3af;margin-top:4px;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;}' +
    '#' + PANEL_ID + ' .hoya-cp-refs{display:flex;gap:6px;margin-top:10px;flex-wrap:wrap;}' +
    '#' + PANEL_ID + ' .hoya-cp-ref{position:relative;width:52px;height:52px;border-radius:10px;overflow:hidden;border:1px solid #3a3c46;background:#24252c;}' +
    '#' + PANEL_ID + ' .hoya-cp-ref img{width:100%;height:100%;object-fit:cover;}' +
    '#' + PANEL_ID + ' .hoya-cp-ref .hoya-cp-x{position:absolute;top:0;right:0;width:16px;height:16px;line-height:14px;text-align:center;' +
    '  background:rgba(127,29,29,.9);color:#fff;font-size:11px;border-radius:0 0 0 8px;cursor:pointer;}' +
    '#' + PANEL_ID + ' .hoya-cp-acts{display:flex;gap:8px;margin-top:12px;flex-wrap:wrap;}' +
    '#' + PANEL_ID + ' button.hoya-cp-btn{background:#2c2e36;color:#e5e7eb;border:1px solid #3d3f49;border-radius:9px;padding:6px 14px;font-size:13px;cursor:pointer;}' +
    '#' + PANEL_ID + ' button.hoya-cp-btn:hover{background:#3a3c46;}' +
    '#' + PANEL_ID + ' button.hoya-cp-btn.primary{background:linear-gradient(135deg,#8b5cf6,#c262f7);border:none;color:#fff;font-weight:600;}' +
    '#' + PANEL_ID + ' button.hoya-cp-btn.danger{background:#3b1d23;border-color:#7f1d1d;color:#fca5a5;}' +
    '#' + PANEL_ID + ' button.hoya-cp-btn.on{outline:2px solid #8b5cf6;}' +
    '#' + PANEL_ID + ' input.hoya-cp-in,#' + PANEL_ID + ' textarea.hoya-cp-in{width:100%;background:#24252c;color:#e5e7eb;' +
    '  border:1px solid #34363f;border-radius:9px;padding:8px 10px;font-size:13px;outline:none;margin-top:8px;box-sizing:border-box;}' +
    '#' + PANEL_ID + ' textarea.hoya-cp-in{resize:vertical;min-height:52px;}' +
    '#' + PANEL_ID + ' .hoya-cp-hint{font-size:12px;color:#6b7280;margin-top:6px;}';
  var styleEl = null;
  function ensureStyle() {
    if (styleEl) return;
    styleEl = document.createElement('style');
    styleEl.textContent = CSS;
    document.head.appendChild(styleEl);
  }

  /* ============ 角色条 ============ */

  function findAnchor() {
    var els = document.querySelectorAll('div,span,p,label,h1,h2,h3,h4,h5,h6');
    for (var i = 0; i < els.length; i++) {
      var t = (els[i].textContent || '').trim();
      if (t.length < 48 && /张参考图/.test(t) && t.indexOf('可拖入') > -1) {
        // 取最深匹配（避免命中整页容器）
        var deepest = els[i];
        for (var j = 0; j < els.length; j++) {
          if (els[j] !== deepest && deepest.contains(els[j])) {
            var tt = (els[j].textContent || '').trim();
            if (tt.length < 48 && /张参考图/.test(tt) && tt.indexOf('可拖入') > -1) deepest = els[j];
          }
        }
        return deepest;
      }
    }
    return null;
  }

  function renderBarOptions() {
    var bar = document.getElementById(BAR_ID);
    if (!bar) return;
    var sel = bar.querySelector('select');
    if (!sel) return;
    var cur = state.selected;
    var html = '<option value="">不使用角色</option>';
    state.chars.forEach(function (c) {
      html += '<option value="' + esc(c.id) + '"' + (c.id === cur ? ' selected' : '') + '>' +
        esc(c.name) + '（' + (c.refs || []).length + ' 图）</option>';
    });
    sel.innerHTML = html;
    sel.value = cur;
  }

  function buildBar() {
    var bar = document.createElement('div');
    bar.id = BAR_ID;
    bar.innerHTML =
      '<span class="hoya-char-label"><span class="hoya-char-dot"></span>角色一致性</span>' +
      '<select title="选择角色后，生图自动挂载定妆图与角色锚点词"><option value="">不使用角色</option></select>' +
      '<button class="hoya-char-mgr">管理角色</button>';
    var sel = bar.querySelector('select');
    sel.addEventListener('change', function () {
      state.selected = sel.value || '';
      if (state.selected) localStorage.setItem(LS_SEL, state.selected);
      else localStorage.removeItem(LS_SEL);
      toast(state.selected ? '已选择角色，生图将自动挂载' : '已取消角色挂载', true);
    });
    bar.querySelector('.hoya-char-mgr').addEventListener('click', function () {
      openPanel();
    });
    return bar;
  }

  var ensuring = false;
  /** 把 leaf 锚点向上爬到「包含提示词框的列容器」的直接子级，保证条插在主列顶层而非小标题行内 */
  function blockAnchor(anchor) {
    var el = anchor;
    while (el && el.parentElement && el.parentElement !== document.body) {
      if (el.parentElement.querySelector('textarea')) return el;
      el = el.parentElement;
    }
    return anchor;
  }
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
    // 位置稳定判定：只要本条在锚点之前且同级（中间可隔其他注入条，如提示词工坊条），不再移动，
    // 避免与其它注入脚本的 MutationObserver 互相挤位引发 DOM 抖动
    if (bar && bar.parentNode === anchor.parentNode &&
        (anchor.compareDocumentPosition(bar) & Node.DOCUMENT_POSITION_PRECEDING)) {
      bar.style.display = '';
      renderBarOptions();
      ensuring = false;
      return;
    }
    if (bar) bar.remove();
    var newBar = buildBar();
    anchor.parentNode.insertBefore(newBar, anchor);
    loadChars().then(function () { renderBarOptions(); });
    ensuring = false;
  }

  /* ============ 管理面板 ============ */

  function openPanel() {
    if (document.getElementById(PANEL_ID)) return;
    ensureStyle();
    var p = document.createElement('div');
    p.id = PANEL_ID;
    document.body.appendChild(p);
    renderPanel();
  }

  function closePanel() {
    var p = document.getElementById(PANEL_ID);
    if (p) p.remove();
  }

  function renderPanel(editId) {
    var p = document.getElementById(PANEL_ID);
    if (!p) return;
    var edit = editId ? state.chars.find(function (c) { return c.id === editId; }) : null;
    var html = '';
    html += '<div class="hoya-cp-head"><div class="hoya-cp-title">角色一致性库（' + state.chars.length + '）</div>' +
      '<div style="display:flex;gap:8px;">' +
      '<button class="hoya-cp-btn primary" id="hoya-cp-new">＋ 新建角色</button>' +
      '<button class="hoya-cp-btn" id="hoya-cp-close">关闭</button></div></div>';
    html += '<div class="hoya-cp-body">';

    if (edit) {
      html += '<div class="hoya-cp-card" id="hoya-cp-editor" data-id="' + esc(edit.id) + '">' +
        '<div class="hoya-cp-name">编辑角色</div>' +
        '<input class="hoya-cp-in" id="hoya-cp-f-name" placeholder="角色名（必填）" value="' + esc(edit.name) + '">' +
        '<textarea class="hoya-cp-in" id="hoya-cp-f-anchor" placeholder="角色锚点词（每次生图自动拼在提示词前，描述固定外形特征）">' + esc(edit.promptAnchor || '') + '</textarea>' +
        '<textarea class="hoya-cp-in" id="hoya-cp-f-notes" placeholder="备注（可选）">' + esc(edit.notes || '') + '</textarea>' +
        '<div class="hoya-cp-refs">';
      (edit.refs || []).forEach(function (u, i) {
        html += '<div class="hoya-cp-ref"><img src="' + esc(u) + '" title="' + esc((edit.refNames || [])[i] || '') + '">' +
          '<span class="hoya-cp-x" data-idx="' + (i + 1) + '">×</span></div>';
      });
      html += '</div>' +
        '<input type="file" id="hoya-cp-f-file" accept="image/png,image/jpeg,image/webp" multiple style="display:none">' +
        '<div class="hoya-cp-acts">' +
        '<button class="hoya-cp-btn primary" id="hoya-cp-save">保存</button>' +
        '<button class="hoya-cp-btn" id="hoya-cp-upload">上传定妆图（' + (edit.refs || []).length + '/' + MAX_REFS + '）</button>' +
        '<button class="hoya-cp-btn" id="hoya-cp-cancel">取消</button></div>' +
        '<div class="hoya-cp-hint">定妆图建议：正面定妆、侧面、全身服装各一张；生成时与提示词一起发给模型做角色一致性参考。</div>' +
        '</div>';
    }

    if (!state.chars.length && !edit) {
      html += '<div style="text-align:center;color:#6b7280;padding:60px 0;font-size:14px;">还没有角色卡。<br>新建角色 → 上传定妆图 → 写锚点词，生图时一键挂载。</div>';
    }

    state.chars.forEach(function (c) {
      if (edit && edit.id === c.id) return;
      html += '<div class="hoya-cp-card" data-id="' + esc(c.id) + '">' +
        '<div style="display:flex;justify-content:space-between;align-items:center;">' +
        '<div class="hoya-cp-name">' + esc(c.name) + (state.selected === c.id ? ' <span style="color:#c4b5fd;font-size:12px;">● 当前</span>' : '') + '</div>' +
        '<div style="font-size:12px;color:#6b7280;">' + (c.refs || []).length + ' 张定妆图</div></div>' +
        '<div class="hoya-cp-anchor">' + esc(c.promptAnchor || '（未设置锚点词）') + '</div>' +
        '<div class="hoya-cp-refs">';
      (c.refs || []).forEach(function (u, i) {
        html += '<div class="hoya-cp-ref"><img src="' + esc(u) + '" title="' + esc((c.refNames || [])[i] || '') + '"></div>';
      });
      html += '</div><div class="hoya-cp-acts">' +
        '<button class="hoya-cp-btn' + (state.selected === c.id ? ' on' : '') + '" data-act="use" data-id="' + esc(c.id) + '">' +
        (state.selected === c.id ? '取消挂载' : '挂载为当前') + '</button>' +
        '<button class="hoya-cp-btn" data-act="edit" data-id="' + esc(c.id) + '">编辑</button>' +
        '<button class="hoya-cp-btn danger" data-act="del" data-id="' + esc(c.id) + '">删除</button>' +
        '</div></div>';
    });

    html += '</div>';
    p.innerHTML = html;

    document.getElementById('hoya-cp-close').addEventListener('click', closePanel);
    document.getElementById('hoya-cp-new').addEventListener('click', function () {
      api('POST', API, { name: '新角色' }).then(function (card) {
        state.chars.unshift(card);
        renderPanel(card.id);
      }).catch(function (e) { toast(e.message, false); });
    });

    if (edit) {
      document.getElementById('hoya-cp-save').addEventListener('click', function () {
        api('PATCH', API + '/' + edit.id, {
          name: document.getElementById('hoya-cp-f-name').value,
          promptAnchor: document.getElementById('hoya-cp-f-anchor').value,
          notes: document.getElementById('hoya-cp-f-notes').value,
        }).then(function (card) {
          var i = state.chars.findIndex(function (c) { return c.id === card.id; });
          if (i >= 0) state.chars[i] = card;
          toast('已保存', true);
          renderPanel();
        }).catch(function (e) { toast(e.message, false); });
      });
      document.getElementById('hoya-cp-cancel').addEventListener('click', function () { renderPanel(); });
      document.getElementById('hoya-cp-upload').addEventListener('click', function () {
        document.getElementById('hoya-cp-f-file').click();
      });
      document.getElementById('hoya-cp-f-file').addEventListener('change', function (ev) {
        var files = Array.prototype.slice.call(ev.target.files || []);
        if (!files.length) return;
        var room = MAX_REFS - (edit.refs || []).length;
        if (files.length > room) toast('最多还可上传 ' + room + ' 张', false);
        files.slice(0, room).forEach(function (f) {
          var rd = new FileReader();
          rd.onload = function () {
            api('POST', API + '/' + edit.id + '/refs', { image: rd.result })
              .then(function (card) {
                var i = state.chars.findIndex(function (c) { return c.id === card.id; });
                if (i >= 0) state.chars[i] = card;
                renderPanel(edit.id);
              })
              .catch(function (e) { toast(e.message, false); });
          };
          rd.readAsDataURL(f);
        });
      });
      p.querySelectorAll('.hoya-cp-x').forEach(function (x) {
        x.addEventListener('click', function () {
          api('DELETE', API + '/' + edit.id + '/refs/' + x.getAttribute('data-idx'))
            .then(function (card) {
              var i = state.chars.findIndex(function (c) { return c.id === card.id; });
              if (i >= 0) state.chars[i] = card;
              renderPanel(edit.id);
            })
            .catch(function (e) { toast(e.message, false); });
        });
      });
    }

    p.querySelectorAll('button[data-act]').forEach(function (btn) {
      var id = btn.getAttribute('data-id');
      var act = btn.getAttribute('data-act');
      if (act === 'edit') {
        btn.addEventListener('click', function () { renderPanel(id); });
      } else if (act === 'use') {
        btn.addEventListener('click', function () {
          state.selected = state.selected === id ? '' : id;
          if (state.selected) localStorage.setItem(LS_SEL, state.selected);
          else localStorage.removeItem(LS_SEL);
          renderPanel();
          renderBarOptions();
        });
      } else if (act === 'del') {
        btn.addEventListener('click', function () {
          var card = state.chars.find(function (c) { return c.id === id; });
          if (!confirm('删除角色「' + (card ? card.name : id) + '」及其定妆图？')) return;
          api('DELETE', API + '/' + id).then(function () {
            if (state.selected === id) {
              state.selected = '';
              localStorage.removeItem(LS_SEL);
            }
            return loadChars().then(function () { renderPanel(); renderBarOptions(); toast('已删除', true); });
          }).catch(function (e) { toast(e.message, false); });
        });
      }
    });
  }

  /* ============ 保活 ============ */

  function tick() { ensureBar(); }
  var mo = new MutationObserver(function () { requestAnimationFrame(tick); });
  function start() {
    mo.observe(document.body, { childList: true, subtree: true });
    tick();
  }
  if (document.body) start();
  else document.addEventListener('DOMContentLoaded', start);
})();
