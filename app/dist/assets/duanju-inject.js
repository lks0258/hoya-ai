/**
 * duanju-inject.js — 「视频转剧本」注入式原生面板（WorxArt asar 补丁 v2）
 *
 * 方案（见 E:/skill/lapian/hoya-integration/实现步骤报告.md + 需求变更 spec）：
 *  - 不使用 iframe：点击「视频转剧本」导航后，在 hoya 主内容区直接渲染一套
 *    与 hoya 深色主题一致的原生工具面板，数据层 fetch http://127.0.0.1:8330 的
 *    FastAPI（服务端已加 CORSMiddleware）。
 *  - 导航契约不变：MutationObserver 保活插入按钮（data-hoya-duanju 防重）；
 *    点其他导航项隐藏面板（面板状态保留不销毁）；再点回来恢复。
 *  - 功能流完整移植 duanju_web/web/index.html：上传视频+可选字幕 → 参数 →
 *    /api/extract → 帧网格（分页加载）→ 台词编辑（/api/lines/{id}）→ AI 配置
 *    （localStorage 持久化）→ /api/analyze → 结果 → 导出 MD/Word/复制。
 *
 * 自包含 IIFE，无任何外部依赖。
 */
(function () {
  'use strict';

  var API = 'http://127.0.0.1:8330';
  var BUTTON_FLAG = 'data-hoya-duanju';
  var PANEL_ID = 'hoya-duanju-panel';
  var NAV_LABEL = '画布';
  var BUTTON_LABEL = '视频转剧本';
  var HEALTH_TIMEOUT_MS = 4000;
  var LS_KEY = 'duanju_ai_cfg_v1';

  // 布局：hoya 左侧导航 aside 为 m-3 + w-[88px]（左缘 12px、宽 88px），面板避开它
  var PANEL_LEFT = '112px';
  var PANEL_INSET = '12px';

  var PRESETS = {
    gemini: { baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-2.5-flash' },
    kimi: { baseUrl: 'https://api.moonshot.cn/v1', model: 'kimi-latest' },
    openai: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o' },
    anthropic: { baseUrl: 'https://api.anthropic.com/v1', model: 'claude-opus-4-20250514' },
  };

  var panel = null;
  var duanjuButton = null;
  // 工作状态（面板隐藏时不销毁）
  var JOB = null, FRAMES = [], SHOWN = 0, SCRIPT = '', LINES_ORIG = '', videoInfo = null;
  var SUB_SRC = '', SUB_INFO = null;   // 字幕来源与落盘信息（面板重建后恢复用）

  /* ================= 样式 ================= */

  var CSS = [
    '#', PANEL_ID, '{',
    'position:fixed;left:', PANEL_LEFT, ';top:', PANEL_INSET, ';right:', PANEL_INSET, ';bottom:', PANEL_INSET,
    ';display:none;flex-direction:column;z-index:40;border-radius:24px;overflow:hidden',
    ';background:rgba(10,10,10,.94);backdrop-filter:blur(16px);-webkit-backdrop-filter:blur(16px)',
    ';border:1px solid #ffffff26;box-shadow:0 0 0 1px #8b5cf633,0 24px 64px rgba(0,0,0,.5)',
    ';color:#e5e7eb;font:14px/1.6 Inter,system-ui,sans-serif;text-align:left}',
    '#', PANEL_ID, ' *{box-sizing:border-box}',
    '#', PANEL_ID, '.on{display:flex}',

    // 顶栏
    '.dj-head{display:flex;align-items:center;gap:12px;padding:14px 20px;border-bottom:1px solid #ffffff26;flex:none}',
    '.dj-head .dj-title{font-size:15px;font-weight:600;color:#e5e7eb}',
    '.dj-head .dj-sub{font-size:12px;color:#9ca3af}',
    '.dj-head .dj-space{flex:1}',
    '.dj-dot{width:8px;height:8px;border-radius:9999px;background:#22d3ee;box-shadow:0 0 8px #22d3ee}',
    '.dj-dot.bad{background:#ec4899;box-shadow:0 0 8px #ec4899}',
    '.dj-svc{font-size:12px;color:#9ca3af}',

    // 主体两栏
    '.dj-body{flex:1;display:grid;grid-template-columns:minmax(0,1.05fr) minmax(0,1fr);gap:16px;padding:16px 20px;overflow:hidden}',
    '.dj-col{overflow-y:auto;padding-right:4px}',
    '.dj-col::-webkit-scrollbar{width:8px}',
    '.dj-col::-webkit-scrollbar-thumb{background:#ffffff26;border-radius:9999px}',

    // 空态（idle）：单栏居中，避免"缩在一角"的空黑观感；抽帧成功后切两栏工作态
    '#', PANEL_ID, '.dj-idle .dj-body{display:block;overflow-y:auto}',
    '#', PANEL_ID, '.dj-idle .dj-col{overflow:visible;max-width:560px;margin:0 auto;padding-right:0}',

    // 空态流程引导卡
    '.dj-flow .dj-step{display:flex;gap:10px;align-items:flex-start;padding:10px 0;border-bottom:1px dashed #ffffff1a}',
    '.dj-flow .dj-step:last-child{border-bottom:0;padding-bottom:2px}',
    '.dj-flow .dj-n{flex:none;width:22px;height:22px;border-radius:9999px;background:#8b5cf633;color:#c4b5fd;font-size:11px;display:flex;align-items:center;justify-content:center;margin-top:2px}',
    '.dj-flow .dj-tx{font-size:13px;color:#9ca3af;line-height:1.6}',
    '.dj-flow .dj-tx b{color:#e5e7eb;font-weight:600}',

    // 卡片
    '.dj-card{background:#ffffff0d;border:1px solid #ffffff26;border-radius:1rem;padding:16px;margin-bottom:16px}',
    '.dj-card>h3{font-size:13px;font-weight:600;color:#e5e7eb;margin:0 0 12px;display:flex;align-items:center;gap:8px}',
    '.dj-card>h3 .dj-num{display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;border-radius:9999px;background:#8b5cf633;color:#c4b5fd;font-size:11px}',

    // 表单
    '.dj-row{display:flex;gap:12px;flex-wrap:wrap}',
    '.dj-row>div{flex:1;min-width:150px}',
    '.dj-field{margin-bottom:12px}',
    '.dj-field label,.dj-lbl{display:block;font-size:12px;color:#9ca3af;margin-bottom:5px}',
    '#', PANEL_ID, ' input,#', PANEL_ID, ' select,#', PANEL_ID, ' textarea{',
    'width:100%;padding:8px 10px;border:1px solid #ffffff26;border-radius:.5rem;font-size:13px;font-family:inherit',
    ';background:#ffffff0a;color:#e5e7eb;transition:border-color .15s}',
    '#', PANEL_ID, ' input::placeholder,#', PANEL_ID, ' textarea::placeholder{color:#6b7280}',
    '#', PANEL_ID, ' input:focus,#', PANEL_ID, ' select:focus,#', PANEL_ID, ' textarea:focus{outline:2px solid #8b5cf6;outline-offset:-1px;border-color:transparent}',
    '#', PANEL_ID, ' select option{background:#17181c;color:#e5e7eb}',
    '#', PANEL_ID, ' textarea{resize:vertical;min-height:70px}',
    '.dj-tip{font-size:12px;color:#9ca3af;margin-top:6px}',
    // 台词来源徽标（外挂/内嵌轨/ASR/人工）
    '.dj-badge{display:inline-block;margin-left:8px;padding:1px 8px;border-radius:9999px;font-size:11px;font-weight:500;vertical-align:middle}',
    '.dj-badge.src-srt{background:#ffffff1a;color:#e5e7eb}',
    '.dj-badge.src-embed{background:#8b5cf633;color:#c4b5fd}',
    '.dj-badge.src-whisper{background:#22d3ee1a;color:#22d3ee}',
    '.dj-badge.src-manual{background:#ec48991a;color:#ec4899}',
    '.dj-badge.src-none{background:#ffffff0d;color:#9ca3af}',
    // 字幕落盘行（SRT 下载 / 路径 / 目录设置）
    '.dj-subrow{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:10px;padding-top:10px;border-top:1px solid #ffffff14}',
    '.dj-ellipsis{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;margin-top:0}',

    // 按钮
    '#', PANEL_ID, ' button{padding:8px 18px;border-radius:9999px;border:1px solid #ffffff26;background:#ffffff0d',
    ';color:#e5e7eb;font-size:13px;font-family:inherit;cursor:pointer;transition:background .15s,border-color .15s}',
    '#', PANEL_ID, ' button:hover:not(:disabled){background:#ffffff1a;border-color:#ffffff4d}',
    '#', PANEL_ID, ' button:disabled{opacity:.45;cursor:not-allowed}',
    '#', PANEL_ID, ' button.dj-primary{background:#8b5cf6;border-color:#8b5cf6;color:#fff;box-shadow:0 4px 16px #8b5cf633}',
    '#', PANEL_ID, ' button.dj-primary:hover:not(:disabled){background:#7c3aed}',

    // 上传区
    '.dj-drop{border:2px dashed #ffffff26;border-radius:1rem;padding:26px 16px;text-align:center;cursor:pointer;transition:.15s}',
    '.dj-drop:hover,.dj-drop.dj-over{border-color:#8b5cf6;background:#8b5cf633}',
    '.dj-drop .dj-big{font-size:13px;margin-bottom:4px;color:#e5e7eb}',
    '.dj-drop .dj-hint{font-size:12px;color:#6b7280}',
    '.dj-hide{display:none!important}',

    // 状态消息 / pill
    '.dj-msg{padding:9px 12px;border-radius:.5rem;font-size:13px;margin-top:10px;word-break:break-word}',
    '.dj-msg.dj-err{background:rgba(236,72,153,.12);color:#ec4899}',
    '.dj-msg.dj-ok{background:rgba(34,211,238,.1);color:#22d3ee}',
    '.dj-msg.dj-warn{background:rgba(236,72,153,.07);color:#f9a8d4}',
    '.dj-msg.dj-info{background:rgba(139,92,246,.12);color:#c4b5fd}',
    '.dj-pill{display:inline-block;padding:2px 10px;border-radius:9999px;font-size:11px;background:#8b5cf633;color:#c4b5fd}',
    '.dj-pill.dj-ok{background:rgba(34,211,238,.12);color:#22d3ee}',
    '.dj-pill.dj-err{background:rgba(236,72,153,.12);color:#ec4899}',

    // 统计与进度
    '.dj-stats{display:flex;gap:16px;flex-wrap:wrap;font-size:12px;color:#9ca3af;margin-bottom:12px}',
    '.dj-stats b{color:#e5e7eb;font-weight:600}',
    '.dj-bar{height:4px;background:#ffffff0d;border-radius:9999px;overflow:hidden;margin:10px 0}',
    '.dj-bar>i{display:block;height:100%;width:0;background:#8b5cf6;border-radius:9999px;transition:width .3s}',

    // 帧网格
    '.dj-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(132px,1fr));gap:8px}',
    '.dj-shot{position:relative;border:1px solid #ffffff26;border-radius:.5rem;overflow:hidden;background:#000;cursor:zoom-in;transition:border-color .15s}',
    '.dj-shot:hover{border-color:#8b5cf6}',
    '.dj-shot img{width:100%;display:block}',
    '.dj-shot .dj-t{position:absolute;left:5px;top:5px;background:rgba(0,0,0,.75);color:#e5e7eb;font-size:10px;padding:1px 6px;border-radius:.25rem;font-family:ui-monospace,Consolas,monospace}',

    // 输出
    'pre.dj-out{white-space:pre-wrap;word-break:break-word;background:#ffffff0a;border:1px solid #ffffff26;border-radius:.5rem',
    ';padding:14px;font-family:ui-monospace,"Cascadia Code",Consolas,monospace;font-size:12px;line-height:1.7',
    ';max-height:420px;overflow:auto;color:#e5e7eb;margin:0}',

    // 加载中
    '.dj-spin{display:inline-block;width:12px;height:12px;border:2px solid #ffffff26;border-top-color:#8b5cf6;border-radius:9999px;animation:dj-spin .7s linear infinite;vertical-align:-2px;margin-right:6px}',
    '@keyframes dj-spin{to{transform:rotate(360deg)}}',

    // 窄窗口（hoya 最小宽 1100px）：两栏改单栏竖排
    '@media (max-width:1280px){',
    '#', PANEL_ID, ' .dj-body{display:block;overflow-y:auto}',
    '#', PANEL_ID, ' .dj-col{overflow:visible;max-width:720px;margin:0 auto;padding-right:0}',
    '}',

    // lightbox
    '.dj-lb{position:fixed;inset:0;background:rgba(0,0,0,.9);display:none;align-items:center;justify-content:center;z-index:1000;padding:24px;cursor:zoom-out}',
    '.dj-lb.on{display:flex}',
    '.dj-lb img{max-width:100%;max-height:100%;border-radius:.5rem}',
    '.dj-lb .dj-cap{position:absolute;bottom:18px;left:0;right:0;text-align:center;color:#e5e7eb;font-size:13px}',

    // 导航按钮选中态
    'button[', BUTTON_FLAG, '][data-active="1"]{background:rgba(255,255,255,.12)}',
    'button[', BUTTON_FLAG, ']:hover{background:rgba(255,255,255,.08)}',
  ].join('');

  /* ================= 工具 ================= */

  function $(id) { return document.getElementById(id); }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }

  function setMsg(el, html, kind) {
    var d = typeof el === 'string' ? $(el) : el;
    if (!d) return;
    d.innerHTML = html ? '<div class="dj-msg dj-' + kind + '">' + html + '</div>' : '';
  }

  function absUrl(u) {
    if (!u) return '';
    if (/^https?:/i.test(u)) return u;
    return API + (u.charAt(0) === '/' ? u : '/' + u);
  }

  function loadCfg() {
    try { return JSON.parse(localStorage.getItem(LS_KEY) || '{}'); } catch (e) { return {}; }
  }
  function saveCfg(patch) {
    var cfg = loadCfg();
    for (var k in patch) cfg[k] = patch[k];
    try { localStorage.setItem(LS_KEY, JSON.stringify(cfg)); } catch (e) { /* 忽略 */ }
  }

  /* ================= 面板 DOM ================= */

  function panelHtml() {
    return [
      '<div class="dj-head">',
      '  <span class="dj-dot" id="dj-svcdot"></span>',
      '  <span class="dj-title">视频转剧本</span>',
      '  <span class="dj-sub">本地抽帧 · 逐帧喂 AI · 直出剧本。视频不出本机。</span>',
      '  <span class="dj-space"></span>',
      '  <span class="dj-svc" id="dj-svctxt">检测服务中…</span>',
      '</div>',
      '<div class="dj-body">',

      // 左栏：上传/参数/抽帧/帧网格
      '<div class="dj-col" id="dj-left">',
      '  <div class="dj-card">',
      '    <h3><span class="dj-num">1</span>选择视频</h3>',
      '    <div class="dj-drop" id="dj-drop">',
      '      <div class="dj-big" id="dj-dropbig">把视频文件拖到这里，或点击选择</div>',
      '      <div class="dj-hint">支持 mp4 / mkv / mov 等，HEVC 可直接解</div>',
      '    </div>',
      '    <input type="file" id="dj-file" accept="video/*" class="dj-hide" />',
      '    <div id="dj-filenm" class="dj-tip"></div>',
      '    <div class="dj-row dj-field" style="margin-top:14px">',
      '      <div>',
      '        <label>外挂字幕（可选）</label>',
      '        <input type="file" id="dj-srt" accept=".srt,.ass,.txt,.vtt" />',
      '        <div class="dj-tip">有现成字幕文件就选上（优先用它）；没有也行，会自动提取内嵌轨或 Whisper 转写</div>',
      '      </div>',
      '      <div>',
      '        <label>抽帧密度（帧/秒）</label>',
      '        <select id="dj-fps">',
      '          <option value="1">1 fps — 快速概览</option>',
      '          <option value="2" selected>2 fps — 推荐</option>',
      '          <option value="3">3 fps — 细密</option>',
      '        </select>',
      '      </div>',
      '      <div>',
      '        <label>台词来源</label>',
      '        <select id="dj-srcmode">',
      '          <option value="auto" selected>自动识别（推荐）</option>',
      '          <option value="srt">只用外挂字幕文件</option>',
      '          <option value="embed">只用内嵌字幕轨</option>',
      '          <option value="asr">只用 Whisper 转写</option>',
      '          <option value="none">不要台词</option>',
      '        </select>',
      '        <div class="dj-tip">首次提取方式；之后可在右侧台词卡随时换来源重取（不用重抽帧）</div>',
      '      </div>',
      '    </div>',
      '    <div class="dj-field" id="dj-asrbox">',
      '      <label>Whisper 提示词（填剧名+行业词提准同音字）</label>',
      '      <input id="dj-asrprompt" value="短剧、职场、逆袭、总裁、闺蜜、婆婆、误会、离婚、怀孕、医院、办公室、餐厅、酒吧" />',
      '    </div>',
      '    <div><button class="dj-primary" id="dj-btnExtract">开始抽帧</button></div>',
      '    <div class="dj-bar dj-hide" id="dj-exbar"><i id="dj-exbarfill"></i></div>',
      '    <div id="dj-exmsg"></div>',
      '  </div>',

      '  <div class="dj-card dj-hide" id="dj-cardFrames">',
      '    <h3><span class="dj-num">2</span>抽帧结果</h3>',
      '    <div class="dj-stats" id="dj-frstats"></div>',
      '    <div class="dj-grid" id="dj-fgrid"></div>',
      '    <div style="margin-top:12px;display:flex;gap:8px;align-items:center">',
      '      <button id="dj-btnMore">加载更多帧</button>',
      '      <span class="dj-tip" id="dj-fcount"></span>',
      '    </div>',
      '  </div>',
      '</div>',

      // 右栏：空态引导 / 台词 / AI 配置 / 生成 / 导出
      '<div class="dj-col" id="dj-right">',
      '  <div class="dj-card" id="dj-cardEmpty">',
      '    <h3><span class="dj-num">☰</span>使用流程</h3>',
      '    <div class="dj-flow">',
      '      <div class="dj-step"><span class="dj-n">1</span><span class="dj-tx">在<b>左侧</b>选择视频（可选字幕）、设好参数，点「<b>开始抽帧</b>」</span></div>',
      '      <div class="dj-step"><span class="dj-n">2</span><span class="dj-tx">抽帧完成后：左侧出现<b>帧网格</b>，这里出现<b>台词校对</b>与 <b>AI 配置</b></span></div>',
      '      <div class="dj-step"><span class="dj-n">3</span><span class="dj-tx">填好 AI 接口信息，生成<b>剧本成稿</b>，导出 Markdown / Word</span></div>',
      '    </div>',
      '    <div class="dj-tip" style="margin-top:10px">视频全程不出本机：抽帧与转写在本地完成，仅帧图送给你自己填的 AI 接口。</div>',
      '  </div>',

      '  <div class="dj-card dj-hide" id="dj-cardLines">',
      '    <h3><span class="dj-num">✎</span>台词转写（可编辑校对）<span class="dj-badge dj-hide" id="dj-srcbadge"></span></h3>',
      '    <div class="dj-msg dj-info" style="margin:0 0 10px">Whisper 转写的同音字错误直接在这里改，改完点保存，出剧本时就按你改的为准。</div>',
      '    <textarea id="dj-linesEdit" style="min-height:200px;font-family:ui-monospace,Consolas,monospace"></textarea>',
      '    <div style="margin-top:8px;display:flex;gap:8px;align-items:center;flex-wrap:wrap">',
      '      <button class="dj-primary" id="dj-btnSaveLines">保存修改（按此版出剧本）</button>',
      '      <button id="dj-btnResetLines">撤销修改</button>',
      '      <span class="dj-tip" id="dj-linesHint"></span>',
      '    </div>',
      '    <div id="dj-linesmsg"></div>',
      // —— 换来源重取台词（帧不动，只重取台词）——
      '    <div class="dj-subrow">',
      '      <div class="dj-field" style="flex:none">',
      '        <label>换来源重取台词（帧不动）</label>',
      '        <select id="dj-refsrc">',
      '          <option value="auto">自动识别</option>',
      '          <option value="embed">只用内嵌字幕轨</option>',
      '          <option value="asr">只用 Whisper 转写</option>',
      '          <option value="srt">外挂字幕文件（重新上传）</option>',
      '          <option value="none">清除台词</option>',
      '        </select>',
      '      </div>',
      '      <div class="dj-field dj-hide" id="dj-refsrtbox" style="flex:none">',
      '        <label>字幕文件</label>',
      '        <input type="file" id="dj-refsrt" accept=".srt,.ass,.txt,.vtt" />',
      '      </div>',
      '      <div class="dj-field dj-hide" id="dj-refmodelbox" style="flex:none">',
      '        <label>识别精度</label>',
      '        <select id="dj-refmodel"></select>',
      '      </div>',
      '      <div style="display:flex;align-items:flex-end"><button id="dj-btnRefreshLines">重新提取</button></div>',
      '    </div>',
      '    <div id="dj-refmsg"></div>',
      // —— 字幕落盘（SRT 外挂字幕功能）——
      '    <div class="dj-subrow">',
      '      <button id="dj-btnSrt">下载 SRT</button>',
      '      <button id="dj-btnSubPath">复制字幕路径</button>',
      '      <span class="dj-tip dj-ellipsis" id="dj-subdir"></span>',
      '    </div>',
      '    <div class="dj-row dj-field" style="margin-top:8px">',
      '      <div style="flex:2"><label>字幕保存目录（留空 = 默认）</label>',
      '        <input id="dj-subcfg" placeholder="例如 E:\\视频转剧本\\字幕" /></div>',
      '      <div style="flex:none;display:flex;align-items:flex-end"><button id="dj-btnSubcfg">保存目录</button></div>',
      '    </div>',
      '    <div id="dj-subcfgmsg"></div>',
      '  </div>',

      '  <div class="dj-card dj-hide" id="dj-cardAi">',
      '    <h3><span class="dj-num">3</span>AI 接口</h3>',
      '    <div class="dj-msg dj-info" style="margin:0 0 10px">密钥只存在本机浏览器（localStorage），不写入服务器、不随项目保存。</div>',
      '    <div class="dj-row dj-field">',
      '      <div>',
      '        <label>服务商</label>',
      '        <select id="dj-prov">',
      '          <option value="gemini">Gemini (支持读图)</option>',
      '          <option value="kimi">Kimi (支持读图)</option>',
      '          <option value="openai">OpenAI (支持读图)</option>',
      '          <option value="anthropic">Claude (支持读图)</option>',
      '          <option value="custom">自定义 / 12api / new-api 网关</option>',
      '        </select>',
      '      </div>',
      '      <div>',
      '        <label>模型</label>',
      '        <input id="dj-model" value="gemini-2.5-flash" />',
      '        <div class="dj-tip">必须是支持读图（vision）的模型</div>',
      '      </div>',
      '    </div>',
      '    <div class="dj-row dj-field">',
      '      <div style="flex:2">',
      '        <label>接口地址 baseUrl</label>',
      '        <input id="dj-baseUrl" value="https://generativelanguage.googleapis.com/v1beta/openai" />',
      '      </div>',
      '      <div>',
      '        <label>API Key</label>',
      '        <input id="dj-apiKey" type="password" placeholder="粘贴你的密钥" />',
      '      </div>',
      '    </div>',
      '    <div class="dj-row dj-field">',
      '      <div>',
      '        <label>剧本格式</label>',
      '        <select id="dj-style">',
      '          <option value="jubenti">剧本体（编号分镜版）</option>',
      '          <option value="wenxue">文学剧本</option>',
      '          <option value="both">两份都要</option>',
      '        </select>',
      '      </div>',
      '      <div>',
      '        <label>每块时长（秒）</label>',
      '        <select id="dj-chunk">',
      '          <option value="60">60 秒 — 更稳</option>',
      '          <option value="90" selected>90 秒 — 推荐</option>',
      '          <option value="120">120 秒 — 更快</option>',
      '        </select>',
      '        <div class="dj-tip">调小更准但调用次数多</div>',
      '      </div>',
      '    </div>',
      '    <div class="dj-field">',
      '      <label>额外要求（可选）</label>',
      '      <textarea id="dj-notes" placeholder="例如：多写对手戏的情绪细节；女主出场处标注服装颜色"></textarea>',
      '    </div>',
      '    <div><button class="dj-primary" id="dj-btnRun">上传 AI，生成剧本</button></div>',
      '    <div id="dj-aimsg"></div>',
      '  </div>',

      '  <div class="dj-card dj-hide" id="dj-cardOut">',
      '    <h3><span class="dj-num">4</span>剧本成稿</h3>',
      '    <div id="dj-outmsg"></div>',
      '    <pre class="dj-out" id="dj-out"></pre>',
      '    <div style="margin-top:12px;display:flex;gap:8px;flex-wrap:wrap">',
      '      <button id="dj-btnMd">下载 Markdown</button>',
      '      <button id="dj-btnDocx">下载 Word</button>',
      '      <button id="dj-btnCopy">复制全文</button>',
      '    </div>',
      '  </div>',
      '</div>',
      '</div>',

      // lightbox（面板外层，盖住全屏）
      '<div class="dj-lb" id="dj-lb"><img id="dj-lbi" alt=""><div class="dj-cap" id="dj-lbc"></div></div>',
    ].join('');
  }

  function ensurePanel() {
    if (panel && panel.isConnected) return panel;
    if (!$('dj-style-hoya-duanju')) {
      var st = document.createElement('style');
      st.id = 'dj-style-hoya-duanju';
      st.textContent = CSS;
      document.head.appendChild(st);
    }
    panel = document.createElement('div');
    panel.id = PANEL_ID;
    panel.innerHTML = panelHtml();
    document.body.appendChild(panel);
    bindPanel();
    restoreCfg();
    syncLayoutState();
    return panel;
  }

  /* 布局状态同步：未抽帧 = 空态（单栏居中 + 流程引导卡）；已抽帧 = 两栏工作态。
   * 面板因 React 重渲染被移除后由 ensurePanel 重建，此处保证重建后状态不丢。 */
  function syncLayoutState() {
    if (!panel) return;
    var empty = $('dj-cardEmpty');
    if (JOB) {
      panel.classList.remove('dj-idle');
      if (empty) empty.classList.add('dj-hide');
      $('dj-cardFrames').classList.remove('dj-hide');
      $('dj-cardLines').classList.remove('dj-hide');
      $('dj-cardAi').classList.remove('dj-hide');
      if (SCRIPT) $('dj-cardOut').classList.remove('dj-hide');
      if (SUB_SRC) applySubtitle(SUB_SRC, SUB_INFO);   // 面板重建后恢复来源徽标/字幕信息
    } else {
      panel.classList.add('dj-idle');
      if (empty) empty.classList.remove('dj-hide');
    }
  }

  /* ================= 服务健康检测 ================= */

  function checkHealth() {
    return new Promise(function (resolve) {
      var done = false;
      var timer = setTimeout(function () { if (!done) { done = true; resolve(false); } }, HEALTH_TIMEOUT_MS);
      fetch(API + '/api/health', { mode: 'cors', cache: 'no-store' })
        .then(function (r) { if (!done) { done = true; clearTimeout(timer); resolve(r.ok); } })
        .catch(function () { if (!done) { done = true; clearTimeout(timer); resolve(false); } });
    });
  }

  function refreshServiceStatus() {
    var dot = $('dj-svcdot'), txt = $('dj-svctxt');
    if (!dot || !txt) return;
    txt.textContent = '检测服务中…';
    checkHealth().then(function (ok) {
      dot.className = ok ? 'dj-dot' : 'dj-dot bad';
      txt.textContent = ok ? '本地服务已就绪' : '服务未就绪，请重启应用';
    });
  }

  /* ================= 面板交互绑定 ================= */

  function bindPanel() {
    // —— 上传 ——
    var drop = $('dj-drop'), fileInput = $('dj-file');
    drop.addEventListener('click', function () { fileInput.click(); });
    fileInput.addEventListener('change', function (e) {
      var f = e.target.files[0]; if (f) pickFile(f);
    });
    ['dragenter', 'dragover'].forEach(function (t) {
      drop.addEventListener(t, function (e) { e.preventDefault(); drop.classList.add('dj-over'); });
    });
    ['dragleave', 'drop'].forEach(function (t) {
      drop.addEventListener(t, function (e) { e.preventDefault(); drop.classList.remove('dj-over'); });
    });
    drop.addEventListener('drop', function (e) {
      var f = e.dataTransfer.files[0]; if (f) pickFile(f);
    });

    $('dj-srcmode').addEventListener('change', function () {
      // 提示词框：只有「不要台词」时隐藏（自动识别可能走 Whisper，需要它）
      $('dj-asrbox').classList.toggle('dj-hide', $('dj-srcmode').value === 'none');
    });

    $('dj-btnExtract').addEventListener('click', doExtract);
    $('dj-btnMore').addEventListener('click', function () { loadFrames(false); });

    // —— lightbox ——
    $('dj-lb').addEventListener('click', closeLightbox);
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && $('dj-lb').classList.contains('on')) {
        e.stopPropagation();
        closeLightbox();
      }
    });

    // —— 台词 ——
    $('dj-btnSaveLines').addEventListener('click', saveLines);
    $('dj-btnResetLines').addEventListener('click', function () {
      $('dj-linesEdit').value = LINES_ORIG;
      setMsg('dj-linesmsg', '已撤销未保存的修改（服务器上仍是之前保存的版本）', 'info');
    });

    // —— 换来源重取台词 ——
    $('dj-refsrc').addEventListener('change', syncRefFields);
    $('dj-btnRefreshLines').addEventListener('click', refreshLines);
    loadAsrModels();

    // —— 字幕落盘（SRT 下载 / 路径复制 / 目录设置）——
    $('dj-btnSrt').addEventListener('click', downloadSrt);
    $('dj-btnSubPath').addEventListener('click', copySubPath);
    $('dj-btnSubcfg').addEventListener('click', saveSubtitleCfg);
    loadSubtitleCfg();

    // —— AI 配置 ——
    $('dj-prov').addEventListener('change', function () {
      var p = PRESETS[$('dj-prov').value];
      if (p) { $('dj-baseUrl').value = p.baseUrl; $('dj-model').value = p.model; }
      persistAiCfg();
    });
    ['dj-baseUrl', 'dj-model', 'dj-apiKey', 'dj-style', 'dj-chunk', 'dj-notes'].forEach(function (id) {
      $(id).addEventListener('change', persistAiCfg);
    });

    // —— 生成 / 导出 ——
    $('dj-btnRun').addEventListener('click', doAnalyze);
    $('dj-btnMd').addEventListener('click', function () { doExport('md'); });
    $('dj-btnDocx').addEventListener('click', function () { doExport('docx'); });
    $('dj-btnCopy').addEventListener('click', doCopy);
  }

  function persistAiCfg() {
    saveCfg({
      prov: $('dj-prov').value,
      baseUrl: $('dj-baseUrl').value,
      model: $('dj-model').value,
      apiKey: $('dj-apiKey').value,
      style: $('dj-style').value,
      chunk: $('dj-chunk').value,
    });
  }

  function restoreCfg() {
    var cfg = loadCfg();
    if (cfg.prov && $('dj-prov').querySelector('option[value="' + cfg.prov + '"]')) {
      $('dj-prov').value = cfg.prov;
    }
    if (cfg.baseUrl) $('dj-baseUrl').value = cfg.baseUrl;
    if (cfg.model) $('dj-model').value = cfg.model;
    if (cfg.apiKey) $('dj-apiKey').value = cfg.apiKey;
    if (cfg.style && $('dj-style').querySelector('option[value="' + cfg.style + '"]')) {
      $('dj-style').value = cfg.style;
    }
    if (cfg.chunk && $('dj-chunk').querySelector('option[value="' + cfg.chunk + '"]')) {
      $('dj-chunk').value = cfg.chunk;
    }
  }

  function pickFile(f) {
    $('dj-dropbig').textContent = f.name;
    $('dj-filenm').textContent = '已选择：' + f.name + '（' + (f.size / 1048576).toFixed(1) + ' MB）';
  }

  /* ================= 抽帧（两段式：上传即返 jobId → 轮询 /api/progress） ================= */

  var extractPollTimer = null;

  function stopExtractPoll() {
    if (extractPollTimer) { clearInterval(extractPollTimer); extractPollTimer = null; }
  }

  function setExtractBar(show, pct) {
    var bar = $('dj-exbar'), fill = $('dj-exbarfill');
    if (!bar) return;
    bar.classList.toggle('dj-hide', !show);
    if (fill) fill.style.width = (pct || 0) + '%';
  }

  function doExtract() {
    var fileInput = $('dj-file');
    var f = fileInput.files && fileInput.files[0];
    if (!f) { setMsg('dj-exmsg', '请先选择视频文件', 'err'); return; }
    var mode = $('dj-srcmode').value;
    var srtFile = $('dj-srt').files[0];
    if (mode === 'srt' && !srtFile) {
      setMsg('dj-exmsg', '台词来源选了「只用外挂字幕文件」，请先选择字幕文件（或改用「自动识别」）', 'err');
      return;
    }
    if (mode === 'none' && srtFile) {
      setMsg('dj-exmsg', '选了「不要台词」但上传了字幕文件——请把台词来源改为「自动识别」', 'err');
      return;
    }
    var btn = $('dj-btnExtract');
    btn.disabled = true;
    stopExtractPoll();
    setExtractBar(true, 0);
    setMsg('dj-exmsg', '<span class="dj-spin"></span>正在上传视频…', 'info');
    var t0 = Date.now();

    var fd = new FormData();
    fd.append('video', f);
    fd.append('fps', $('dj-fps').value);
    fd.append('wantStrips', 'true');
    fd.append('wait', 'false'); // 两段式：上传+ffprobe 后立即返回 jobId
    fd.append('sourceMode', mode);
    if (srtFile) fd.append('srt', srtFile);
    // 自动模式且没传外挂文件时允许兜底 Whisper；asr 模式必定转写
    if (mode === 'asr' || (mode === 'auto' && !srtFile)) fd.append('useAsr', 'true');
    if (mode !== 'none') fd.append('asrPrompt', $('dj-asrprompt').value);

    fetch(API + '/api/extract', { method: 'POST', body: fd })
      .then(function (r) {
        return r.json().then(function (j) {
          if (!r.ok) throw new Error(j.detail || '抽帧失败');
          return j;
        });
      })
      .then(function (j) {
        JOB = j.jobId;
        syncLayoutState();
        var total = j.framesTotal || 0;
        setMsg('dj-exmsg', '<span class="dj-spin"></span>正在抽帧 0/' + total + '（0%）', 'info');
        startExtractPoll(total, t0);
      })
      .catch(function (e) {
        setExtractBar(false, 0);
        setMsg('dj-exmsg', '抽帧失败：' + esc(e.message), 'err');
        btn.disabled = false;
      });
  }

  function startExtractPoll(total, t0) {
    var btn = $('dj-btnExtract');
    var fails = 0;
    extractPollTimer = setInterval(function () {
      fetch(API + '/api/progress/' + JOB, { cache: 'no-store' })
        .then(function (r) {
          if (!r.ok) throw new Error('HTTP ' + r.status);
          return r.json();
        })
        .then(function (p) {
          fails = 0;
          var secs = Math.round((Date.now() - t0) / 1000);
          if (p.status === 'error') {
            stopExtractPoll();
            setExtractBar(false, 0);
            setMsg('dj-exmsg', '抽帧失败：' + esc(p.error || '未知错误'), 'err');
            btn.disabled = false;
            return;
          }
          if (p.status === 'ready') {
            stopExtractPoll();
            setExtractBar(false, 0);
            var srcMap = { srt: '外挂字幕', embed: '内嵌字幕轨', whisper: 'Whisper 转写', none: '无台词' };
            setMsg('dj-exmsg',
              '完成：<b>' + (p.framesTotal || total) + '</b> 帧 · ' + secs + ' 秒' +
              ' · 台词与 AI 配置已就绪（来源：' + (srcMap[p.linesSource] || '见右侧') + '）', 'ok');
            applySubtitle(p.linesSource, p.subtitle);
            syncLayoutState();
            loadFrames(true);
            loadLines();
            btn.disabled = false;
            return;
          }
          var phase = p.phase || 'extracting';
          if (phase === 'extracting') {
            var done = p.framesDone || 0;
            var tot = p.framesTotal || total || 0;
            var pct = p.pct || (tot ? Math.min(100, Math.round(done * 100 / tot)) : 0);
            setExtractBar(true, pct);
            setMsg('dj-exmsg', '<span class="dj-spin"></span>正在抽帧 ' + done + '/' + tot + '（' + pct + '%）', 'info');
          } else if (phase === 'subs') {
            setExtractBar(true, 100);
            setMsg('dj-exmsg', '<span class="dj-spin"></span>正在提取字幕条… 已用时 ' + secs + ' 秒', 'info');
          } else if (phase === 'embed') {
            setExtractBar(true, 100);
            setMsg('dj-exmsg', '<span class="dj-spin"></span>检测到内嵌字幕轨，正在提取… 已用时 ' + secs + ' 秒', 'info');
          } else if (phase === 'lines') {
            setExtractBar(true, 100);
            setMsg('dj-exmsg', '<span class="dj-spin"></span>正在转写台词…（首次需下载模型，请耐心等待）已用时 ' + secs + ' 秒', 'info');
          }
        })
        .catch(function () {
          // 偶发网络抖动容忍；连续失败（约 3 秒）才报错
          if (++fails >= 6) {
            stopExtractPoll();
            setExtractBar(false, 0);
            setMsg('dj-exmsg', '进度查询失败：本地服务无响应，请重启应用后重试', 'err');
            btn.disabled = false;
          }
        });
    }, 500);
  }

  /* ================= 字幕落盘（SRT 外挂字幕功能） ================= */

  var SRC_LABEL = {
    srt: '外挂字幕', embed: '内嵌字幕轨', whisper: 'Whisper 识别',
    manual: '人工校对', none: '无台词',
  };

  // 更新来源徽标 + SRT 下载按钮 + 字幕目录显示
  function applySubtitle(src, sub) {
    SUB_SRC = src || '';
    SUB_INFO = sub || null;
    var badge = $('dj-srcbadge');
    if (badge) {
      var label = SRC_LABEL[src] || '';
      if (label) {
        badge.textContent = label;
        badge.className = 'dj-badge src-' + (SRC_LABEL[src] ? src : 'none');
        badge.classList.remove('dj-hide');
      } else {
        badge.classList.add('dj-hide');
      }
    }
    var srtBtn = $('dj-btnSrt');
    var pathBtn = $('dj-btnSubPath');
    var dirTip = $('dj-subdir');
    var has = !!(sub && sub.mainPath);
    if (srtBtn) srtBtn.classList.toggle('dj-hide', !has);
    if (pathBtn) pathBtn.classList.toggle('dj-hide', !has);
    if (dirTip) {
      dirTip.textContent = has ? ('字幕目录：' + (sub.dir || '')) : '';
      dirTip.title = has ? (sub.dir || '') : '';
    }
  }

  // 显示当前字幕保存目录设置（首次打开面板时拉一次）
  function loadSubtitleCfg() {
    fetch(API + '/api/settings', { cache: 'no-store' })
      .then(function (r) { return r.json(); })
      .then(function (s) {
        var inp = $('dj-subcfg');
        if (inp) {
          inp.placeholder = '默认：' + (s.subtitleDir || '');
          if (s.isCustom) inp.value = s.subtitleDir || '';
        }
      })
      .catch(function () { /* 设置读取失败不打扰用户 */ });
  }

  function saveSubtitleCfg() {
    var v = $('dj-subcfg').value.trim();
    setMsg('dj-subcfgmsg', '<span class="dj-spin"></span>保存中…', 'info');
    fetch(API + '/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subtitleDir: v }),
    })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        setMsg('dj-subcfgmsg', '已保存，字幕将保存到：' + esc(j.effectiveSubtitleDir || ''), 'ok');
        loadSubtitleCfg();
      })
      .catch(function (e) {
        setMsg('dj-subcfgmsg', '保存失败：' + esc(e.message), 'err');
      });
  }

  function downloadSrt() {
    if (!JOB) return;
    fetch(API + '/api/srt/' + JOB)
      .then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.blob();
      })
      .then(function (blob) {
        var a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = (videoInfo && videoInfo.name ? videoInfo.name : 'subtitle') + '.srt';
        document.body.appendChild(a);
        a.click();
        setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
      })
      .catch(function (e) {
        setMsg('dj-linesmsg', '下载 SRT 失败：' + esc(e.message), 'err');
      });
  }

  function copySubPath() {
    var t = $('dj-subdir');
    var p = (t && (t.title || t.textContent.replace(/^字幕目录：/, ''))) || '';
    if (!p) return;
    try {
      navigator.clipboard.writeText(p).then(function () {
        setMsg('dj-linesmsg', '字幕目录已复制：' + esc(p), 'ok');
      });
    } catch (e) {
      setMsg('dj-linesmsg', '复制失败，请手动查看路径', 'err');
    }
  }

  /* ================= 换来源重取台词 ================= */

  var ASR_MODELS = null;

  function loadAsrModels() {
    fetch(API + '/api/asr-models', { cache: 'no-store' })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        ASR_MODELS = j;
        var sel = $('dj-refmodel');
        if (!sel) return;
        sel.innerHTML = (j.models || []).map(function (m) {
          var tag = m.builtin ? '（已内置·离线）' : (m.ready ? '（已下载）' : '（首次使用将下载）');
          return '<option value="' + m.key + '"' + (m.key === j.default ? ' selected' : '') + '>'
            + esc(m.label) + ' ' + esc(m.size) + tag + '</option>';
        }).join('');
      })
      .catch(function () { /* 档位读取失败时保持空，不影响重取 */ });
  }

  function syncRefFields() {
    var mode = $('dj-refsrc').value;
    $('dj-refsrtbox').classList.toggle('dj-hide', mode !== 'srt');
    $('dj-refmodelbox').classList.toggle('dj-hide', !(mode === 'asr' || mode === 'auto'));
  }

  function refreshLines() {
    if (!JOB) { setMsg('dj-refmsg', '请先抽帧。', 'err'); return; }
    var mode = $('dj-refsrc').value;
    var srtFile = $('dj-refsrt').files && $('dj-refsrt').files[0];
    if (mode === 'srt' && !srtFile) {
      setMsg('dj-refmsg', '选了「外挂字幕文件」，请先选择字幕文件', 'err');
      return;
    }
    var btn = $('dj-btnRefreshLines');
    btn.disabled = true;
    var tips = { auto: '正在自动提取台词…', embed: '正在提取内嵌字幕轨…',
                 asr: '正在转写（首次用该档位需下载模型，请耐心等待）…',
                 srt: '正在导入外挂字幕…', none: '正在清除台词…' };
    setMsg('dj-refmsg', '<span class="dj-spin"></span>' + (tips[mode] || '处理中…'), 'info');

    var fd = new FormData();
    fd.append('sourceMode', mode);
    fd.append('subtitleTrack', '-1');
    fd.append('asrModel', $('dj-refmodel') ? $('dj-refmodel').value : 'small');
    fd.append('asrPrompt', $('dj-asrprompt') ? $('dj-asrprompt').value : '');
    if (srtFile) fd.append('srt', srtFile);

    fetch(API + '/api/lines/refresh/' + JOB, { method: 'POST', body: fd })
      .then(function (r) {
        return r.json().then(function (j) {
          if (!r.ok) throw new Error(j.detail || '重取失败');
          return j;
        });
      })
      .then(function (j) {
        setMsg('dj-refmsg', '已重新提取：' + (SRC_LABEL[j.linesSource] || j.linesSource)
          + '，共 ' + j.lineCount + ' 条。可在上方校对。', 'ok');
        applySubtitle(j.linesSource, j.subtitle);
        if (j.segments && j.segments.length) {
          var txt = j.segments.map(function (s) {
            var a = fmtTime(s.start), b = fmtTime(s.end);
            return '[' + a + ' → ' + b + '] ' + s.text;
          }).join('\n');
          $('dj-linesEdit').value = txt;
          LINES_ORIG = txt;
        } else {
          $('dj-linesEdit').value = '';
          LINES_ORIG = '';
        }
        updateLineHint(j.linesSource);
      })
      .catch(function (e) {
        setMsg('dj-refmsg', '重取失败：' + esc(e.message), 'err');
      })
      .then(function () { btn.disabled = false; });
  }

  function fmtTime(sec) {
    var s = Math.max(0, Math.floor(sec || 0));
    var m = Math.floor(s / 60);
    var h = Math.floor(m / 60);
    function p(n) { return (n < 10 ? '0' : '') + n; }
    return p(h) + ':' + p(m % 60) + ':' + p(s % 60);
  }

  /* ================= 帧网格 ================= */

  function loadFrames(reset) {
    if (reset) { FRAMES = []; SHOWN = 0; $('dj-fgrid').innerHTML = ''; }
    var off = FRAMES.length;
    fetch(API + '/api/job/' + JOB + '?offset=' + off + '&limit=60')
      .then(function (r) { return r.json(); })
      .then(function (j) {
        if (j.status !== 'ready') {
          setMsg('dj-exmsg', '任务状态：' + (j.status || '未知') + (j.error ? '，' + esc(j.error) : ''), 'err');
          return;
        }
        if (reset) {
          videoInfo = j.videoInfo || {};
          $('dj-frstats').innerHTML =
            '<span>视频 <b>' + esc(j.videoName) + '</b></span>' +
            '<span>时长 <b>' + (videoInfo.duration || 0).toFixed(1) + '</b> 秒</span>' +
            '<span>原始 <b>' + videoInfo.width + '×' + videoInfo.height + '</b> (' + esc(videoInfo.codec || '') + ')</span>' +
            '<span id="dj-lineStat">台词 <b>' + j.lineCount + '</b> 条</span>';
        }
        j.frames.forEach(function (f) { FRAMES.push(f); });
        var g = $('dj-fgrid');
        FRAMES.slice(SHOWN).forEach(function (f) {
          var d = document.createElement('div');
          d.className = 'dj-shot';
          d.innerHTML = '<img loading="lazy" src="' + esc(absUrl(f.url)) + '" alt=""><span class="dj-t">' + f.t.toFixed(2) + 's</span>';
          d.addEventListener('click', function () { zoom(f); });
          g.appendChild(d);
        });
        SHOWN = FRAMES.length;
        $('dj-fcount').textContent = '已显示 ' + SHOWN + ' / ' + j.frameTotal + ' 帧';
        $('dj-btnMore').classList.toggle('dj-hide', SHOWN >= j.frameTotal);
      })
      .catch(function (e) { setMsg('dj-exmsg', '加载帧失败：' + esc(e.message), 'err'); });
  }

  function zoom(f) {
    $('dj-lbi').src = absUrl(f.url);
    $('dj-lbc').textContent = f.t.toFixed(2) + ' 秒';
    $('dj-lb').classList.add('on');
  }
  function closeLightbox() { $('dj-lb').classList.remove('on'); }

  /* ================= 台词编辑 ================= */

  function loadLines() {
    fetch(API + '/api/lines/' + JOB)
      .then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      })
      .then(function (j) {
        if (!j.count) { $('dj-cardLines').classList.add('dj-hide'); return; }
        $('dj-cardLines').classList.remove('dj-hide');
        LINES_ORIG = j.segments.map(function (s) {
          return '[' + String(s.start).padStart(6) + 's → ' + String(s.end).padStart(6) + 's]  ' + s.text;
        }).join('\n');
        $('dj-linesEdit').value = LINES_ORIG;
        updateLineHint(j.source);
      })
      .catch(function (e) { setMsg('dj-linesmsg', '台词加载失败：' + esc(e.message), 'err'); });
  }

  function updateLineHint(src) {
    var labelMap = {
      srt: '外挂字幕（权威，一般不用改）',
      embed: '内嵌字幕轨（视频自带，一般较准）',
      whisper: 'Whisper 转写（建议对照画面改同音字）',
      manual: '已人工校对（按此版出剧本）',
      none: '无台词',
    };
    $('dj-linesHint').textContent = '当前来源：' + (labelMap[src] || src);
  }

  function saveLines() {
    var btn = $('dj-btnSaveLines');
    btn.disabled = true;
    fetch(API + '/api/lines/' + JOB, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: $('dj-linesEdit').value }),
    })
      .then(function (r) {
        return r.json().then(function (j) {
          if (!r.ok) throw new Error(j.detail || '保存失败');
          return j;
        });
      })
      .then(function (j) {
        setMsg('dj-linesmsg', '已保存 ' + j.count + ' 条。之后生成剧本就按你改的这版为准（逐字原则）。', 'ok');
        updateLineHint('manual');
        applySubtitle('manual', j.subtitle || SUB_INFO);   // 徽标转「人工校对」并刷新 SRT 信息
        var ls = $('dj-lineStat');
        if (ls) ls.innerHTML = '台词 <b>' + j.count + '</b> 条（已校对）';
      })
      .catch(function (e) { setMsg('dj-linesmsg', '保存失败：' + esc(e.message), 'err'); })
      .then(function () { btn.disabled = false; });
  }

  /* ================= 生成剧本 ================= */

  function doAnalyze() {
    if (!JOB) { setMsg('dj-aimsg', '请先抽帧', 'err'); return; }
    if (!$('dj-apiKey').value.trim()) { setMsg('dj-aimsg', '请填 API Key', 'err'); return; }
    persistAiCfg();

    var btn = $('dj-btnRun');
    btn.disabled = true;
    var dur = (videoInfo && videoInfo.duration) || 0;
    var n = Math.max(1, Math.ceil(dur / Number($('dj-chunk').value)));
    var t0 = Date.now();
    setMsg('dj-aimsg',
      '<span class="dj-spin"></span>正在分 ' + n + ' 块上传分析…每块都要模型读图，总耗时约 ' + (n * 20) + ' 秒起（已用时 <span id="dj-aitime">0</span> 秒）', 'info');
    var timer = setInterval(function () {
      var el = $('dj-aitime');
      if (el) el.textContent = String(Math.round((Date.now() - t0) / 1000));
      else clearInterval(timer);
    }, 1000);

    var fd = new FormData();
    fd.append('job_id', JOB);
    fd.append('req', JSON.stringify({
      ai: {
        baseUrl: $('dj-baseUrl').value.trim(),
        apiKey: $('dj-apiKey').value.trim(),
        model: $('dj-model').value.trim(),
        timeoutSeconds: 900,
      },
      style: $('dj-style').value,
      extraNotes: $('dj-notes').value,
      chunkSeconds: Number($('dj-chunk').value),
    }));

    fetch(API + '/api/analyze', { method: 'POST', body: fd })
      .then(function (r) {
        return r.json().then(function (j) {
          if (!r.ok) throw new Error(j.detail || '生成失败');
          return j;
        });
      })
      .then(function (j) {
        clearInterval(timer);
        SCRIPT = j.script;
        var m = '完成：共 ' + j.chunkCount + ' 块' + (j.merged ? '，已合并为整集剧本' : '（单块，无需合并）');
        if (j.errors && j.errors.length) {
          m += '<br>部分块失败：<br>' + j.errors.map(esc).join('<br>');
        }
        setMsg('dj-aimsg', m, j.errors && j.errors.length ? 'warn' : 'ok');
        $('dj-out').textContent = SCRIPT;
        $('dj-cardOut').classList.remove('dj-hide');
        setMsg('dj-outmsg', '', '');
        $('dj-cardOut').scrollIntoView({ behavior: 'smooth', block: 'start' });
      })
      .catch(function (e) {
        clearInterval(timer);
        setMsg('dj-aimsg', '生成失败：' + esc(e.message), 'err');
      })
      .then(function () { btn.disabled = false; });
  }

  /* ================= 导出 ================= */

  function doExport(fmt) {
    if (!SCRIPT) return;
    var btn = fmt === 'md' ? $('dj-btnMd') : $('dj-btnDocx');
    var label = btn.textContent;
    btn.disabled = true;
    btn.textContent = '导出中…';
    var fd = new FormData();
    fd.append('job_id', JOB || '');
    fd.append('script', SCRIPT);
    fd.append('fmt', fmt);
    fetch(API + '/api/export', { method: 'POST', body: fd })
      .then(function (r) {
        if (!r.ok) return r.text().then(function (t) { throw new Error(t.slice(0, 200)); });
        return r.blob();
      })
      .then(function (blob) {
        var url = URL.createObjectURL(blob);
        var a = document.createElement('a');
        a.href = url;
        a.download = (JOB ? '剧本' : '') + (fmt === 'docx' ? '.docx' : '.md');
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(function () { URL.revokeObjectURL(url); }, 5000);
      })
      .catch(function (e) { setMsg('dj-outmsg', '导出失败：' + esc(e.message), 'err'); })
      .then(function () { btn.disabled = false; btn.textContent = label; });
  }

  function doCopy() {
    navigator.clipboard.writeText(SCRIPT)
      .then(function () { setMsg('dj-outmsg', '已复制全文', 'ok'); })
      .catch(function () { setMsg('dj-outmsg', '复制失败，请手动选中复制', 'err'); });
  }

  /* ================= 显隐控制 ================= */

  function showPanel() {
    ensurePanel();
    panel.classList.add('on');
    setActive(true);
    refreshServiceStatus();
  }

  function hidePanel() {
    if (panel) panel.classList.remove('on'); // 面板保留不销毁，状态不丢
    setActive(false);
  }

  function setActive(active) {
    if (duanjuButton) {
      if (active) duanjuButton.setAttribute('data-active', '1');
      else duanjuButton.removeAttribute('data-active');
    }
  }

  /* ================= 导航按钮注入 ================= */

  function findCanvasButton() {
    var buttons = document.querySelectorAll('button');
    for (var i = 0; i < buttons.length; i++) {
      var b = buttons[i];
      if (b.hasAttribute(BUTTON_FLAG)) continue;
      if (b.textContent.trim() === NAV_LABEL) return b;
    }
    return null;
  }

  function relabelClone(clone) {
    var walker = document.createTreeWalker(clone, NodeFilter.SHOW_TEXT, null);
    var node;
    while ((node = walker.nextNode())) {
      if (node.nodeValue.trim() === NAV_LABEL) {
        node.nodeValue = BUTTON_LABEL;
        return true;
      }
    }
    return false;
  }

  function injectButton() {
    var existing = document.querySelector('button[' + BUTTON_FLAG + ']');
    if (existing && existing.isConnected) {
      var canvas = findCanvasButton();
      if (canvas && canvas.nextElementSibling !== existing) canvas.after(existing);
      duanjuButton = existing;
      return true;
    }
    var canvasBtn = findCanvasButton();
    if (!canvasBtn) return false;

    var clone = canvasBtn.cloneNode(true);
    clone.setAttribute(BUTTON_FLAG, '1');
    clone.removeAttribute('id');
    if (!relabelClone(clone)) return false;
    canvasBtn.after(clone);
    duanjuButton = clone;
    return true;
  }

  /* ================= 点击委托（捕获阶段） ================= */

  function onDocumentClick(event) {
    var target = event.target;
    if (!(target instanceof Element)) return;

    var myBtn = target.closest('button[' + BUTTON_FLAG + ']');
    if (myBtn) {
      event.preventDefault();
      event.stopPropagation();
      if (panel && panel.classList.contains('on')) hidePanel();
      else showPanel();
      return;
    }

    // 点击其他导航按钮：若面板开着则收起（面板状态保留）
    if (panel && panel.classList.contains('on')) {
      var navBtn = target.closest('nav button, aside button');
      if (navBtn && !navBtn.hasAttribute(BUTTON_FLAG)) {
        hidePanel();
      }
    }
  }

  /* ================= MutationObserver 保活 ================= */

  function startObserver() {
    var observer = new MutationObserver(function () {
      injectButton();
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
    ensurePanel();
    injectButton();
    startObserver();
    document.addEventListener('click', onDocumentClick, true);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
})();
