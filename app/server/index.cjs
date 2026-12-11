// server/index.cjs （完整覆盖 — 回退到 12API + 云雾MJ 版）
const express = require('express');
const fs = require('fs');
const path = require('path');
const { compressToLimit } = require('./compress.cjs');
const { getAppRoot, getDataDir } = require('./paths.cjs');
const { DEFAULT_PORT, DEFAULT_HOST } = require('./default-port.cjs');
const { createRecordsStore } = require('./records-store.cjs');
const { createThumbService } = require('./thumb.cjs');
const { mountCharactersApi } = require('./characters-api.cjs');
const { mountPromptsApi } = require('./prompts-api.cjs');

const app = express();
const PORT = Number(process.env.PORT) || DEFAULT_PORT;
const HOST = process.env.HOST || DEFAULT_HOST;
const APP_ROOT = getAppRoot();

const TWELVE_BASE = 'https://cdn.12ai.org';
const YUNWU_BASE = 'https://yunwu.ai';
/** 灵悟智境：GPT-Image-2 / Nano（media/generate） */
const LINGWU_BASE = 'https://api.lk888.ai';
/** 新站出图：OpenAI 兼容 /v1/images */
const XINZHAN_BASE = 'https://dubai3000.xyz';
const XINZHAN_GPT_MODEL_DEFAULT = 'gpt-image-2';
/** dacall.AI：OpenAI 兼容 /v1/images */
const DACALL_BASE = 'https://api.dacall.ai';
const DACALL_GPT_MODEL = 'gpt-image-2';
const YUNWU_GROK_MODEL = 'grok-4.2-image';

/** 云雾 Grok 4.2 上游 quality 固定为 high */
const GROK_API_QUALITY = 'high';

const GPT_IMAGE_IDS = new Set(['gpt-image-2', 'gpt-image-2.5-sunburst', 'gpt-image-2.5-flare', 'tt-image-2.5', 'tt-image-2.5-token', 'tt-image-2.5-flare-token', 'tt-image-2.5-sunburst-token']);
const GPT_IMAGE_25_IDS = new Set(['gpt-image-2.5-sunburst', 'gpt-image-2.5-flare', 'tt-image-2.5', 'tt-image-2.5-token', 'tt-image-2.5-flare-token', 'tt-image-2.5-sunburst-token']);
const GPT_QUALITIES = new Set(['auto', 'low', 'medium', 'high']);
const GPT_QUALITIES_25 = new Set(['auto', 'low', 'medium', 'high', 'xhigh', 'max']);

function isGptImageModel(modelId) {
  return GPT_IMAGE_IDS.has(modelId);
}

function isGptImage25Model(modelId) {
  return GPT_IMAGE_25_IDS.has(modelId);
}

function normalizeGptQuality(q, modelId) {
  const s = String(q || 'auto').toLowerCase();
  const allowed = isGptImage25Model(modelId) ? GPT_QUALITIES_25 : GPT_QUALITIES;
  return allowed.has(s) ? s : 'auto';
}

/** 云雾 Grok 4.2 官方支持的 aspect_ratio */
const GROK_ASPECT_RATIOS = new Set(['1:1', '3:4', '4:3', '9:16', '16:9', '2:3', '3:2', '9:19.5', '19.5:9', '9:20', '20:9', '1:2', '2:1', 'auto']);
/** 可选 size，与固定比例一一对应时使用 */
const GROK_RATIO_TO_SIZE = {
  '1:1': '960x960',
  '9:16': '720x1280',
  '16:9': '1280x720',
  '3:2': '1168x784',
  '2:3': '784x1168'
};

const MODEL_MAP = {
  'gpt-image-2': { provider: 'lingwu', model: 'gpt-image-2', format: 'gpt', dualChannel: true },
  'gpt-image-2.5-sunburst': { provider: '12api', model: 'gpt-image-2.5-sunburst', format: 'gpt', dualChannel: true },
  'gpt-image-2.5-flare': { provider: '12api', model: 'gpt-image-2.5-flare', format: 'gpt', dualChannel: true },

  'tt-image-2.5': { provider: 'lingwu', model: 'tt-image-2.5', format: 'gpt', dualChannel: true },
  'tt-image-2.5-token': { provider: 'lingwu', model: 'tt-image-2.5', format: 'gpt', dualChannel: true },
  'tt-image-2.5-flare-token': { provider: 'lingwu', model: 'tt-image-2.5', format: 'gpt', dualChannel: true },
  'tt-image-2.5-sunburst-token': { provider: 'lingwu', model: 'tt-image-2.5', format: 'gpt', dualChannel: true },
  'nano-banana-2': { provider: '12api', model: 'gemini-3.1-flash-image-preview', format: 'nano', dualChannel: true },
  'nano-banana-pro': { provider: '12api', model: 'gemini-3-pro-image-preview', format: 'nano', dualChannel: true },
  // 以下 provider 实现保留但前端已禁用，暂不可达；后续换接口再接回
  midjourney: { provider: 'yunwu-mj', disabled: true },
  'grok-4.2-image': { provider: 'yunwu-grok', model: YUNWU_GROK_MODEL, disabled: true }
};

/** 服务商：lingwu（默认）| 12api | xinzhan | dacall；GPT / Nano 按已配置 Key 选择 */
function normalizeGptChannel(channel) {
  const c = String(channel || '').toLowerCase();
  if (c === '12api' || c === 'twelve') return '12api';
  if (c === 'xinzhan' || c === 'xinzhanchutu' || c === 'dubai') return 'xinzhan';
  if (c === 'dacall' || c === 'dacall.ai' || c === 'dacallai') return 'dacall';
  if (c === 'open' || c === 'openzz' || c === 'openzzz') return 'open';
  return 'lingwu';
}

function isChannelModel(modelId) {
  if (isGptImageModel(modelId) || modelId === 'nano-banana-2' || modelId === 'nano-banana-pro') return true;
  return Object.values(CONFIG.customModels || {}).some((list) => Array.isArray(list) && list.includes(modelId));
}

const MAX_UI_COUNT = 4;

/** 与前端 UI 规则一致的任务张数 */
function resolveTaskCount(map, count) {
  if (!map) return Math.min(Math.max(Number(count) || 1, 1), MAX_UI_COUNT);
  if (map.provider === 'yunwu-mj') return 4;
  if (map.provider === 'yunwu-grok') return 1;
  return Math.min(Math.max(Number(count) || 1, 1), MAX_UI_COUNT);
}

/** 灵悟智境 GPT-Image-2 推荐尺寸（宽高比为档位；部分渠道可能降采样） */
const GPT_SIZE = {
  '1:1-1K': '1024x1024',
  '1:1-2K': '2048x2048',
  '1:1-4K': '2880x2880',
  '9:16-1K': '1088x1920',
  '9:16-2K': '1440x2560',
  '9:16-4K': '2160x3840',
  '16:9-1K': '1920x1088',
  '16:9-2K': '2560x1440',
  '16:9-4K': '3840x2160',
  '3:4-2K': '1920x2560',
  '3:4-4K': '2400x3200',
  '4:3-2K': '2560x1920',
  '4:3-4K': '3200x2400',
  '21:9-2K': '2560x1280',
  '21:9-4K': '3840x1920'
};

const GPT_SIZE_MIN_PIXELS = 655360;
const GPT_SIZE_MAX_PIXELS = 8294400;
const GPT_SIZE_MAX_EDGE = 3840;

function parseGptSizeString(raw) {
  const m = String(raw || '')
    .trim()
    .toLowerCase()
    .match(/^(\d+)\s*[x×]\s*(\d+)$/);
  if (!m) return null;
  return { w: Number(m[1]), h: Number(m[2]) };
}

function validateGptCustomSize(width, height) {
  const w = Number(width);
  const h = Number(height);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0 || !Number.isInteger(w) || !Number.isInteger(h)) {
    return { ok: false, error: '请输入有效的宽高像素（正整数）' };
  }
  if (w % 16 !== 0 || h % 16 !== 0) {
    return { ok: false, error: '宽高必须为 16 的倍数' };
  }
  const maxEdge = Math.max(w, h);
  const minEdge = Math.min(w, h);
  if (maxEdge > GPT_SIZE_MAX_EDGE) {
    return { ok: false, error: `最大边长不能超过 ${GPT_SIZE_MAX_EDGE}px` };
  }
  if (minEdge === 0 || maxEdge / minEdge > 3) {
    return { ok: false, error: '长短边比例不能超过 3:1' };
  }
  const pixels = w * h;
  if (pixels < GPT_SIZE_MIN_PIXELS || pixels > GPT_SIZE_MAX_PIXELS) {
    return {
      ok: false,
      error: `总像素须在 ${GPT_SIZE_MIN_PIXELS.toLocaleString()}～${GPT_SIZE_MAX_PIXELS.toLocaleString()} 之间`
    };
  }
  return { ok: true, size: `${w}x${h}` };
}

function resolveGptSize(ratio, resolution, customSize) {
  if (ratio === 'auto' || !resolution || resolution === '—') return 'auto';
  if (resolution === '自定义') {
    const parsed = parseGptSizeString(customSize);
    if (!parsed) throw new Error('请填写有效的自定义分辨率，格式如 2048x1536');
    const v = validateGptCustomSize(parsed.w, parsed.h);
    if (!v.ok) throw new Error(v.error);
    return v.size;
  }
  return GPT_SIZE[`${ratio}-${resolution}`] || 'auto';
}

const DATA_DIR = getDataDir();
const IMG_DIR = path.join(DATA_DIR, 'images');
const REF_DIR = path.join(DATA_DIR, 'refs');
const THUMB_DIR = path.join(DATA_DIR, 'thumbs');
const LOG_DIR = path.join(DATA_DIR, 'logs');
const GROK_LOG_FILE = path.join(LOG_DIR, 'grok-4.2-image-debug.log');
const NANO_LOG_FILE = path.join(LOG_DIR, 'nano-banana-debug.log');
const RECORDS_FILE = path.join(DATA_DIR, 'records.json');
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');

fs.mkdirSync(IMG_DIR, { recursive: true });
fs.mkdirSync(REF_DIR, { recursive: true });
fs.mkdirSync(THUMB_DIR, { recursive: true });
fs.mkdirSync(LOG_DIR, { recursive: true });
if (!fs.existsSync(RECORDS_FILE)) fs.writeFileSync(RECORDS_FILE, '[]');

const recordsStore = createRecordsStore(RECORDS_FILE);
const thumbs = createThumbService({ dataDir: DATA_DIR, imgDir: IMG_DIR, thumbDir: THUMB_DIR });

let CONFIG = { twelveKey: '', lingwuKey: '', xinzhanKey: '', dacallKey: '', openKey: '', openBase: '', xinzhanModel: XINZHAN_GPT_MODEL_DEFAULT, customModels: {} };

function resolveXinzhanModel() {
  const s = sanitizeApiKey(CONFIG.xinzhanModel);
  return s || XINZHAN_GPT_MODEL_DEFAULT;
}

function configStatus() {
  return {
    hasTwelve: !!CONFIG.twelveKey && String(CONFIG.twelveKey).trim() !== '1',
    hasLingwu: !!CONFIG.lingwuKey,
    hasXinzhan: !!CONFIG.xinzhanKey,
    hasDacall: !!CONFIG.dacallKey,
    hasOpen: !!CONFIG.openKey,
    openBase: sanitizeApiKey(CONFIG.openBase || ''),
    xinzhanModel: resolveXinzhanModel(),
    customModels: CONFIG.customModels || {},
  };
}

/** 仅做边缘清理；含 …/中文的 Key 必须整段重贴，不能静默删字符（会变成残缺 Key） */
function sanitizeApiKey(raw) {
  return String(raw || '')
    .replace(/^\uFEFF/, '')
    .replace(/\u00A0/g, ' ')
    .trim();
}

function findNonAsciiIndex(s) {
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) > 127) return i;
  }
  return -1;
}

function assertHeaderSafeApiKey(key, label) {
  const s = sanitizeApiKey(key);
  if (!s) throw new Error(`未配置${label}，请点右上角设置填写`);
  const bad = findNonAsciiIndex(s);
  if (bad >= 0) {
    const code = s.charCodeAt(bad);
    const hint = code === 8230 ? '省略号…' : `码点 ${code}`;
    throw new Error(
      `${label} 第 ${bad + 1} 位含非法字符（${hint}）。常见原因：从浏览器/DevTools 复制了被截断的 Key。请到灵悟控制台重新复制完整 Key 后保存。`,
    );
  }
  return s;
}

function lingwuAuthHeaders(extra) {
  const key = assertHeaderSafeApiKey(CONFIG.lingwuKey, '灵悟智境 Key');
  return { Authorization: `Bearer ${key}`, ...(extra || {}) };
}

function xinzhanAuthHeaders(extra) {
  const key = assertHeaderSafeApiKey(CONFIG.xinzhanKey, '新站出图 Key');
  return { Authorization: `Bearer ${key}`, ...(extra || {}) };
}

function dacallAuthHeaders(extra) {
  const key = assertHeaderSafeApiKey(CONFIG.dacallKey, 'dacall.AI Key');
  return { Authorization: `Bearer ${key}`, ...(extra || {}) };
}

function openAuthHeaders(extra) {
  const key = assertHeaderSafeApiKey(CONFIG.openKey, 'Open 中转 Key');
  return { Authorization: `Bearer ${key}`, ...(extra || {}) };
}

/** Open 中转 Base URL：可配置；末尾 / 去重；为空时回退 api.openai.com */
function openBaseUrl() {
  let s = sanitizeApiKey(CONFIG.openBase || '').replace(/\/+$/, '');
  return s || 'https://api.openai.com';
}

/** 拼接 /v1 下的 API 路径；Base URL 已含 /v1 时不重复拼接 */
function openApiUrl(pathAfterV1) {
  const base = openBaseUrl();
  return /\/v1$/.test(base) ? base + pathAfterV1 : base + '/v1' + pathAfterV1;
}

function loadConfig() {
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf-8'));
    if (typeof raw.twelveKey === 'string') CONFIG.twelveKey = sanitizeApiKey(raw.twelveKey);
    if (typeof raw.lingwuKey === 'string') CONFIG.lingwuKey = sanitizeApiKey(raw.lingwuKey);
    if (typeof raw.xinzhanKey === 'string') CONFIG.xinzhanKey = sanitizeApiKey(raw.xinzhanKey);
    if (typeof raw.dacallKey === 'string') CONFIG.dacallKey = sanitizeApiKey(raw.dacallKey);
    if (typeof raw.openKey === 'string') CONFIG.openKey = sanitizeApiKey(raw.openKey);
    if (typeof raw.openBase === 'string') CONFIG.openBase = sanitizeApiKey(raw.openBase);
    if (typeof raw.xinzhanModel === 'string' && raw.xinzhanModel.trim()) {
      CONFIG.xinzhanModel = sanitizeApiKey(raw.xinzhanModel);
    }
    if (raw.customModels && typeof raw.customModels === 'object') {
      const cm = {};
      for (const ch of ['lingwu', '12api', 'xinzhan', 'dacall', 'open']) {
        const arr = raw.customModels[ch];
        if (Array.isArray(arr)) {
          cm[ch] = [...new Set(arr.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim()))].slice(0, 50);
        }
      }
      CONFIG.customModels = cm;
    }
  } catch {}
}
function saveConfig() {
  let existing = {};
  try {
    existing = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf-8'));
  } catch {}
  // 保留文件中其它字段（如历史 yunwuKey），应用侧不再读写
  fs.writeFileSync(
    CONFIG_FILE,
    JSON.stringify(
      {
        ...existing,
        twelveKey: CONFIG.twelveKey,
        lingwuKey: CONFIG.lingwuKey,
        xinzhanKey: CONFIG.xinzhanKey,
        dacallKey: CONFIG.dacallKey,
        openKey: CONFIG.openKey,
        openBase: sanitizeApiKey(CONFIG.openBase || ''),
        xinzhanModel: resolveXinzhanModel(),
        customModels: CONFIG.customModels || {},
      },
      null,
      2,
    ),
  );
}
loadConfig();

app.use(express.json({ limit: '50mb' }));

function readRecords() {
  return recordsStore.get();
}
function writeRecords(list) {
  recordsStore.setAll(list);
}
function updateRecord(id, patch) {
  const cur = recordsStore.find(id);
  // 已取消的任务不再被后台出图结果覆盖
  if (cur && cur.status === 'cancelled' && patch && patch.status && patch.status !== 'cancelled') {
    return;
  }
  recordsStore.update(id, patch);
}
function appendImage(id, localUrl) {
  const cur = recordsStore.find(id);
  if (cur && cur.status === 'cancelled') return;
  recordsStore.appendImage(id, localUrl);
  thumbs.warmThumbs(localUrl);
}
function appendImageWithOrigin(id, localUrl, originUrl) {
  const cur = recordsStore.find(id);
  if (cur && cur.status === 'cancelled') return;
  recordsStore.appendImageWithOrigin(id, localUrl, originUrl);
  thumbs.warmThumbs(localUrl);
}

(function recoverStale() {
  const list = readRecords();
  let changed = false;
  list.forEach((r) => {
    if (r.status === 'generating') {
      r.status = 'failed';
      r.error = '服务重启，任务中断';
      changed = true;
    }
  });
  if (changed) writeRecords(list);
})();

function saveRef(dataUri, baseName, idx) {
  const m = String(dataUri).match(/^data:image\/(\w+);base64,(.+)$/);
  if (!m) return null;
  const ext = m[1].replace('jpeg', 'jpg');
  fs.writeFileSync(path.join(REF_DIR, `ref-${baseName}-${idx}.${ext}`), Buffer.from(m[2], 'base64'));
  return `/data/refs/ref-${baseName}-${idx}.${ext}`;
}
function toPureBase64(u) {
  const s = String(u);
  // data URI：取 base64, 后面
  const i = s.indexOf('base64,');
  if (i >= 0) return s.slice(i + 'base64,'.length);
  // 本地参考图路径 /data/refs/xxx：读文件转 base64
  if (s.startsWith('/data/')) {
    try {
      const f = path.join(DATA_DIR, s.replace(/^\/data\//, ''));
      return fs.readFileSync(f).toString('base64');
    } catch (e) {
      console.error('读取本地参考图失败:', s, e.message);
      return '';
    }
  }
  // 其它 data: 前缀
  if (s.startsWith('data:')) {
    const c = s.indexOf(',');
    if (c >= 0) return s.slice(c + 1);
  }
  return s;
}

// 把各平台的报错翻译成中文友好提示
function friendlyError(raw) {
  const s = String(raw || '');
  const low = s.toLowerCase();

  // 内容审核类
  if (low.includes('image_unsafe') || low.includes('appear to be unsafe')) return '内容被安全审核拦截：生成结果可能不安全，请修改提示词或更换参考图后重试。';
  if (low.includes('prohibited use policy') || low.includes('filtered out') || low.includes('violated'))
    return '内容违反平台使用政策，已被过滤。请调整提示词（去掉敏感描述）后重试。';
  if (low.includes('content blocked') || low.includes('safety') || low.includes('content policy')) return '内容被安全策略拦截，请修改提示词后重试。';
  if (low.includes('no_image') || low.includes('did not produce an image')) return '模型未能生成图片，可能是提示词触发限制，请换个说法或重试。';

  // 账户/额度类（须先于认证类：recharge 文案里常含 “api key”，勿误判为 Key 无效）
  if (
    low.includes('recharge_required') ||
    low.includes('no completed recharge') ||
    (low.includes('recharge') && low.includes('open api'))
  ) {
    return '灵悟智境开放 API 需先在官网完成任意金额充值后才能使用（站内聊天不受影响）。充值成功后 Key 会自动生效，无需重配。';
  }
  if (low.includes('quota') || low.includes('balance') || low.includes('余额') || low.includes('insufficient')) return '账户余额或额度不足，请充值后重试。';
  if (low.includes('无可用渠道') || low.includes('no available') || low.includes('distributor')) return '该模型暂无可用渠道，请稍后重试。';
  if (low.includes('负载') || low.includes('overload') || low.includes('saturat') || low.includes('busy')) return '平台当前繁忙（上游负载已满），请稍后重试。';
  if (low.includes('rate limit') || low.includes('too many') || low.includes('429')) return '请求过于频繁，请稍后再试。';

  // 认证类
  if (low.includes('401') || low.includes('unauthorized') || low.includes('api key') || low.includes('令牌') || low.includes('token'))
    return 'API Key 无效或未配置，请在右上角设置中检查 Key。';
  if (low.includes('403') || low.includes('forbidden')) return '请求被拒绝（403），可能是内容审核或权限问题。';

  // 网络/超时类
  if (low.includes('fetch failed') || low.includes('network') || low.includes('econn') || low.includes('socket')) return '网络请求失败，可能是图片过大或网络波动，请重试。';
  if (low.includes('超时') || low.includes('timeout')) return '任务超时：生成时间过长，请重试或降低分辨率/数量。';

  // 参考图类
  if (low.includes('base64') || low.includes('decode')) return '参考图处理失败，请重新上传参考图后重试。';

  // 兜底：原样返回（截断过长的）
  return s.length > 120 ? s.slice(0, 120) + '…' : s || '生成失败';
}

/** 可自动重试：繁忙 / 网络 / 限流 / 超时 */
function isRetryableError(raw) {
  const s = String(raw || '');
  const low = s.toLowerCase();
  const tip = friendlyError(s);
  if (
    tip.includes('平台当前繁忙') ||
    tip.includes('网络请求失败') ||
    tip.includes('请求过于频繁') ||
    tip.includes('任务超时')
  ) {
    return true;
  }
  if (low.includes('负载') || low.includes('overload') || low.includes('saturat') || low.includes('busy')) return true;
  if (low.includes('fetch failed') || low.includes('network') || low.includes('econn') || low.includes('socket')) return true;
  if (low.includes('rate limit') || low.includes('too many') || low.includes('429')) return true;
  if (low.includes('超时') || low.includes('timeout')) return true;
  return false;
}

const RETRY_DELAYS_MS = [5_000, 30_000, 60_000];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRecordCancelled(id) {
  const cur = recordsStore.find(id);
  return !!(cur && cur.status === 'cancelled');
}

/** 可中断的延迟：取消或结束时提前返回 false */
async function sleepInterruptible(ms, recId) {
  const step = 500;
  let left = ms;
  while (left > 0) {
    if (isRecordCancelled(recId)) return false;
    const t = Math.min(step, left);
    await sleep(t);
    left -= t;
  }
  return !isRecordCancelled(recId);
}

async function downloadImage(url, baseName, idx) {
  const res = await fetch(url);
  if (!res.ok) throw new Error('下载图片失败 ' + res.status);
  const raw = Buffer.from(await res.arrayBuffer());
  const extHint = (url.split('?')[0].match(/\.(png|jpe?g|webp)$/i)?.[1] || 'png').toLowerCase();
  const { buffer, ext } = await compressToLimit(raw, extHint);
  const fileName = `${baseName}-${idx}.${ext.replace('jpeg', 'jpg')}`;
  fs.writeFileSync(path.join(IMG_DIR, fileName), buffer);
  const localUrl = `/data/images/${fileName}`;
  thumbs.warmThumbs(localUrl);
  return localUrl;
}

/* ===== 12API Nano（Gemini Flash / Pro Image）===== */
/** 文档：aspect_ratio 与 image_size 独立；image_size 控制清晰度 512|1K|2K|4K */
const NANO_ASPECT_RATIOS = new Set(['1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9']);
const LINGWU_NANO2_ASPECT_RATIOS = new Set([...NANO_ASPECT_RATIOS, '1:4', '4:1', '1:8', '8:1']);
const NANO_IMAGE_SIZES = new Set(['512', '1K', '2K', '4K']);
const LINGWU_NANO2_IMAGE_SIZES = new Set(['0.5K', '1K', '2K', '4K']);
const NANO_RATIO_HINTS = {
  '1:1': '【画面必须为正方形，宽高比严格 1:1】',
  '2:3': '【竖向构图，宽高比 2:3】',
  '3:2': '【横向构图，宽高比 3:2】',
  '3:4': '【竖向构图，宽高比 3:4】',
  '4:3': '【横向构图，宽高比 4:3】',
  '4:5': '【竖向构图，宽高比 4:5】',
  '5:4': '【横向构图，宽高比 5:4】',
  '9:16': '【竖屏构图，宽高比 9:16】',
  '16:9': '【宽屏构图，宽高比 16:9】',
  '21:9': '【超宽屏构图，宽高比 21:9】',
  '1:4': '【超竖屏构图，宽高比 1:4】',
  '4:1': '【超横屏构图，宽高比 4:1】',
  '1:8': '【极竖屏构图，宽高比 1:8】',
  '8:1': '【极横屏构图，宽高比 8:1】'
};

function augmentNanoPrompt(prompt, aspect) {
  const p = String(prompt || '').trim();
  const hint = NANO_RATIO_HINTS[aspect];
  if (!hint) return p;
  if (!p) return hint;
  if (p.includes(hint)) return p;
  return `${p} ${hint}`.trim();
}

function normalizeNanoAspect(ratio, { lingwuNano2 = false } = {}) {
  const r = String(ratio || '1:1').trim();
  if (!r || r === 'auto' || r === '自适应' || r === '—') return '1:1';
  const set = lingwuNano2 ? LINGWU_NANO2_ASPECT_RATIOS : NANO_ASPECT_RATIOS;
  return set.has(r) ? r : '1:1';
}

function normalizeNanoImageSize(resolution, modelId, { lingwu = false } = {}) {
  const raw = String(resolution || '1K').trim();
  let size = raw.replace(/px$/i, '');
  if (/^0\.5k$/i.test(size) || size === '512') size = lingwu ? '0.5K' : '512';
  else {
    size = size.toUpperCase();
    if (!['1K', '2K', '4K', '512'].includes(size) && size !== '0.5K') size = '1K';
  }
  if (lingwu && modelId === 'nano-banana-2') {
    if (size === '512') size = '0.5K';
    if (!LINGWU_NANO2_IMAGE_SIZES.has(size)) size = '1K';
    return size;
  }
  if (size === '0.5K') size = '512';
  if (!NANO_IMAGE_SIZES.has(size)) size = '1K';
  if (modelId === 'nano-banana-pro' && size === '512') size = '1K';
  return size;
}

function buildNanoApiInput({ prompt, ratio, resolution, images, modelId }) {
  const aspect = normalizeNanoAspect(ratio);
  const input = {
    prompt: augmentNanoPrompt(prompt, aspect),
    aspect_ratio: aspect,
    image_size: normalizeNanoImageSize(resolution, modelId)
  };
  if (images?.length) input.images = images;
  return input;
}

function refUriToDataUrlOrHttp(uri) {
  const s = String(uri || '');
  if (!s) return null;
  if (s.startsWith('http://') || s.startsWith('https://') || s.startsWith('data:')) return s;
  if (s.startsWith('/data/')) {
    try {
      const f = path.join(DATA_DIR, s.replace(/^\/data\//, ''));
      const buf = fs.readFileSync(f);
      const ext = path.extname(f).slice(1).toLowerCase() || 'png';
      const mime =
        ext === 'jpg' || ext === 'jpeg'
          ? 'image/jpeg'
          : ext === 'webp'
            ? 'image/webp'
            : ext === 'gif'
              ? 'image/gif'
              : 'image/png';
      return `data:${mime};base64,${buf.toString('base64')}`;
    } catch (e) {
      console.error('读取参考图失败:', s, e.message);
      return null;
    }
  }
  return null;
}

function summarizeNanoInput(input) {
  const prompt = input.prompt || '';
  return {
    prompt: prompt.length > 240 ? prompt.slice(0, 240) + '…' : prompt,
    aspect_ratio: input.aspect_ratio,
    image_size: input.image_size,
    n: input.n,
    refCount: input.images?.length || 0,
    refs: input.images?.length ? input.images.map((img, i) => ({ i, base64Length: String(img).length, preview: String(img).slice(0, 32) + '…' })) : undefined
  };
}

function logNanoDebug(recId, stage, data) {
  try {
    const line = ['', '='.repeat(72), `[${new Date().toISOString()}] taskId=${recId} stage=${stage}`, JSON.stringify(data, null, 2)].join('\n');
    fs.appendFileSync(NANO_LOG_FILE, line + '\n', 'utf-8');
  } catch (e) {
    console.error('Nano 调试日志写入失败:', e.message);
  }
}

/** 从 Gemini 风格 candidates 中提取 inline base64 */
function extractInlineDataFromCandidates(sj) {
  const items = [];
  const candidates = sj?.candidates || sj?.data?.candidates;
  if (!Array.isArray(candidates)) return items;
  for (const c of candidates) {
    const parts = c?.content?.parts;
    if (!Array.isArray(parts)) continue;
    for (const part of parts) {
      const inline = part?.inlineData || part?.inline_data;
      if (inline?.data) items.push({ b64_json: inline.data });
    }
  }
  return items;
}

/** OpenAI 风格 { data: [{ url | b64_json }] }（文档示例可能与 task_id 流并存） */
function extractOpenAiImageItems(sj) {
  const data = sj?.data;
  if (!Array.isArray(data) || !data.length) return [];
  return data.filter((d) => d && (d.url || d.b64_json));
}

/** 从 media 响应中尽量抽出图片结果（同步 / 轮询终态通用） */
function extractLingwuMediaItems(sj) {
  const resultUrl = sj?.result_url || sj?.resultUrl;
  if (resultUrl) return [{ url: resultUrl }];
  const openai = extractOpenAiImageItems(sj);
  if (openai.length) return openai;
  const inline = extractInlineDataFromCandidates(sj);
  if (inline.length) return inline;
  return [];
}

/**
 * 灵悟智境统一媒体任务：POST /v1/media/generate → 轮询 /v1/media/status
 * 兼容同步 result_url / OpenAI data[] / candidates，以及异步 task_id
 */
async function runLingwuMediaOnce(body, { recId, batchIndex, logFn } = {}) {
  const auth = lingwuAuthHeaders();
  const log = typeof logFn === 'function' ? logFn : () => {};

  log(recId, 'lingwu-api-request', {
    endpoint: `${LINGWU_BASE}/v1/media/generate`,
    batchIndex,
    model: body.model,
    paramsSummary: {
      size: body.params?.size,
      quality: body.params?.quality,
      n: body.params?.n,
      aspectRatio: body.params?.aspectRatio,
      imageSize: body.params?.imageSize,
      refCount: Array.isArray(body.params?.images) ? body.params.images.length : 0,
      thinkingLevel: body.params?.thinkingLevel,
    },
  });

  const submit = await fetch(`${LINGWU_BASE}/v1/media/generate`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const sj = await submit.json().catch(() => ({}));
  if (!submit.ok) {
    const code = typeof sj.error === 'object' && sj.error?.code ? String(sj.error.code) : '';
    const detail =
      typeof sj.error === 'string'
        ? sj.error
        : sj.error?.message || sj.message || sj.status || JSON.stringify(sj);
    const msg = [code, detail].filter(Boolean).join(': ') || `提交失败 ${submit.status}`;
    log(recId, 'lingwu-api-error', { batchIndex, status: submit.status, response: sj });
    throw new Error(msg);
  }

  const synced = extractLingwuMediaItems(sj);
  if (synced.length) {
    log(recId, 'lingwu-api-response', { batchIndex, mode: 'sync', count: synced.length });
    return synced;
  }

  const taskId = sj.task_id ?? sj.taskId ?? sj.id ?? sj.data?.task_id ?? sj.data?.taskId;
  if (taskId == null || taskId === '') {
    log(recId, 'lingwu-api-error', { batchIndex, message: '未返回 task_id', response: sj });
    throw new Error('未返回任务ID');
  }

  for (let i = 0; i < 120; i++) {
    await new Promise((r) => setTimeout(r, 3000));
    const q = await fetch(`${LINGWU_BASE}/v1/media/status?task_id=${encodeURIComponent(String(taskId))}`, {
      headers: auth,
    });
    const qj = await q.json().catch(() => ({}));
    const isFinal = qj.is_final === true || qj.is_final === 'true' || qj.isFinal === true;
    const state = String(qj.state || '').toLowerCase();
    if (isFinal || state === 'success' || state === 'failed') {
      if (state === 'failed' || (isFinal && state && state !== 'success')) {
        log(recId, 'lingwu-api-error', { batchIndex, taskId, response: qj });
        throw new Error(qj.error || qj.status || '任务失败');
      }
      const items = extractLingwuMediaItems(qj);
      if (!items.length) {
        log(recId, 'lingwu-api-error', { batchIndex, taskId, message: '无图片', response: qj });
        throw new Error('任务完成但未返回图片');
      }
      log(recId, 'lingwu-api-response', {
        batchIndex,
        taskId,
        state,
        count: items.length,
        resultUrl: items[0]?.url ? String(items[0].url).slice(0, 120) : undefined,
      });
      return items;
    }
  }
  throw new Error('任务超时');
}

/** 灵悟智境 Nano：组装 params 后走 media/generate */
async function runLingwuNanoOnce(payload, recId, batchIndex) {
  const params = {
    aspectRatio: payload.aspectRatio,
    imageSize: payload.imageSize,
  };
  if (Array.isArray(payload.images) && payload.images.length) {
    params.images = payload.images.slice(0, 14);
  }
  if (payload.thinkingLevel) params.thinkingLevel = payload.thinkingLevel;

  return runLingwuMediaOnce(
    {
      model: payload.model,
      prompt: String(payload.prompt || '').trim(),
      params,
    },
    { recId, batchIndex, logFn: logNanoDebug },
  );
}

/* ===== 12API：单张 ===== */
async function run12APIOnce(model, input, logCtx) {
  if (!CONFIG.twelveKey) throw new Error('未配置 12API Key，请点右上角设置填写');
  if (logCtx?.format === 'nano') {
    logNanoDebug(logCtx.recId, 'api-request', {
      endpoint: `${TWELVE_BASE}/v1/task/submit`,
      method: 'POST',
      model,
      batchIndex: logCtx.batchIndex,
      body: { model, input: summarizeNanoInput(input) }
    });
  }
  if (input.images?.length) {
    console.log('发给12API的图片开头:', String(input.images[0]).slice(0, 30));
  }
  const submit = await fetch(`${TWELVE_BASE}/v1/task/submit`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${CONFIG.twelveKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, input })
  });
  const sj = await submit.json().catch(() => ({}));
  if (!submit.ok) {
    const msg = typeof sj.error === 'string' ? sj.error : sj.error?.message || sj.message || JSON.stringify(sj);
    if (logCtx?.format === 'nano') {
      logNanoDebug(logCtx.recId, 'api-error', { batchIndex: logCtx.batchIndex, message: msg, status: submit.status, response: sj });
    }
    throw new Error(msg || `提交失败 ${submit.status}`);
  }
  const taskId = sj.id;
  if (!taskId) throw new Error('未返回任务ID');
  for (let i = 0; i < 200; i++) {
    await new Promise((r) => setTimeout(r, 3000));
    const q = await fetch(`${TWELVE_BASE}/v1/task/${taskId}`, { headers: { Authorization: `Bearer ${CONFIG.twelveKey}` } });
    const qj = await q.json().catch(() => ({}));
    if (qj.status === 'completed' || qj.status === 'partial_completed') {
      if (logCtx?.format === 'nano') {
        logNanoDebug(logCtx.recId, 'api-response', {
          batchIndex: logCtx.batchIndex,
          taskId,
          status: qj.status,
          outputCount: (qj.outputs || []).length
        });
      }
      return qj.outputs || [];
    }
    if (qj.status === 'failed') {
      const msg = typeof qj.error === 'string' ? qj.error : qj.error?.message || JSON.stringify(qj.error) || '任务失败';
      if (logCtx?.format === 'nano') {
        logNanoDebug(logCtx.recId, 'api-error', { batchIndex: logCtx.batchIndex, taskId, message: msg, response: qj });
      }
      throw new Error(msg);
    }
  }
  throw new Error('任务超时');
}

/* ===== 云雾 GPT-Image-2（文档：POST /v1/images/generations）===== */
const YUNWU_GPT_MODEL = 'gpt-image-2';
const YUNWU_GPT_FORMATS = new Set(['png', 'jpeg', 'webp']);

function buildYunwuGptBody({ prompt, size, quality, n, format }) {
  const fmt = YUNWU_GPT_FORMATS.has(format) ? format : 'png';
  return {
    model: YUNWU_GPT_MODEL,
    prompt: String(prompt || '').trim().slice(0, 1000),
    n: Math.min(Math.max(Number(n) || 1, 1), 10),
    size: size || 'auto',
    quality: normalizeGptQuality(quality),
    format: fmt
  };
}

async function runYunwuGpt(payload, recId) {
  if (!CONFIG.yunwuKey) throw new Error('未配置云雾 Key，请点右上角设置填写');
  const body = buildYunwuGptBody(payload);
  const auth = { Authorization: `Bearer ${CONFIG.yunwuKey}` };
  const refUris = Array.isArray(payload.refUris) ? payload.refUris.filter(Boolean) : [];

  let data;
  if (refUris.length) {
    const form = new FormData();
    form.append('model', body.model);
    form.append('prompt', body.prompt);
    form.append('n', String(body.n));
    form.append('size', body.size);
    form.append('quality', body.quality);
    form.append('format', body.format);
    for (const uri of refUris.slice(0, 5)) {
      const { buffer, mime, filename } = refUriToBuffer(uri);
      form.append('image', new Blob([buffer], { type: mime }), filename);
    }
    console.log(`[yunwu-gpt] edits task=${recId} n=${body.n} size=${body.size} refs=${refUris.length}`);
    const response = await fetch(`${YUNWU_BASE}/v1/images/edits`, { method: 'POST', headers: auth, body: form });
    data = await parseGrokImageResponse(response);
  } else {
    console.log(`[yunwu-gpt] generations task=${recId}`, { n: body.n, size: body.size, quality: body.quality, format: body.format });
    const response = await fetch(`${YUNWU_BASE}/v1/images/generations`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    data = await parseGrokImageResponse(response);
  }
  return data;
}

/* ===== 灵悟智境 GPT-Image-2（主路径：/v1/media/generate → /v1/media/status）===== */
const LINGWU_GPT_MODEL = 'gpt-image-2';

function logLingwuGptDebug(recId, stage, data) {
  console.log(`[lingwu-gpt] task=${recId} ${stage}`, data && typeof data === 'object' ? JSON.stringify(data).slice(0, 500) : data);
}

async function runLingwuGpt(payload, recId) {
  const params = {
    size: payload.size || 'auto',
    quality: normalizeGptQuality(payload.quality, payload.model),
    n: 1, // 灵悟文档示例与实测均为 n=1
  };
  const images = (Array.isArray(payload.refUris) ? payload.refUris : [])
    .map(refUriToDataUrlOrHttp)
    .filter(Boolean)
    .slice(0, 14);
  if (images.length) params.images = images;

  return runLingwuMediaOnce(
    {
      model: payload.model || LINGWU_GPT_MODEL,
      prompt: String(payload.prompt || '').trim(),
      params,
    },
    { recId, logFn: logLingwuGptDebug },
  );
}

/* ===== 新站出图 GPT-Image-2（OpenAI 兼容：/v1/images/generations · /v1/images/edits）===== */
function logXinzhanGptDebug(recId, stage, data) {
  console.log(`[xinzhan-gpt] task=${recId} ${stage}`, data && typeof data === 'object' ? JSON.stringify(data).slice(0, 500) : data);
}

async function runXinzhanGptOnce(payload, recId, batchIndex) {
  const auth = xinzhanAuthHeaders();
  const model = payload.model || resolveXinzhanModel();
  const body = {
    model,
    prompt: String(payload.prompt || '').trim(),
    n: 1,
    size: payload.size && payload.size !== 'auto' ? payload.size : '1024x1024',
    quality: normalizeGptQuality(payload.quality),
  };
  const refUris = Array.isArray(payload.refUris) ? payload.refUris.filter(Boolean) : [];

  let data;
  if (refUris.length) {
    const form = new FormData();
    form.append('model', body.model);
    form.append('prompt', body.prompt);
    form.append('n', String(body.n));
    form.append('size', body.size);
    form.append('quality', body.quality);
    for (let i = 0; i < refUris.length; i++) {
      const { buffer, mime, filename } = refUriToBuffer(refUris[i]);
      const ext = (filename.split('.').pop() || 'png').replace(/[^a-z0-9]/gi, '') || 'png';
      form.append('image', new Blob([buffer], { type: mime }), `ref-${i}.${ext}`);
    }
    logXinzhanGptDebug(recId, 'api-request-edits', {
      batchIndex,
      model: body.model,
      size: body.size,
      quality: body.quality,
      refs: refUris.length,
    });
    const response = await fetch(`${XINZHAN_BASE}/v1/images/edits`, { method: 'POST', headers: auth, body: form });
    data = await parseGrokImageResponse(response);
  } else {
    logXinzhanGptDebug(recId, 'api-request-generations', {
      batchIndex,
      model: body.model,
      size: body.size,
      quality: body.quality,
    });
    const response = await fetch(`${XINZHAN_BASE}/v1/images/generations`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    data = await parseGrokImageResponse(response);
  }
  logXinzhanGptDebug(recId, 'api-response', {
    batchIndex,
    count: Array.isArray(data) ? data.length : 0,
  });
  return data;
}

/* ===== dacall.AI GPT-Image-2（OpenAI 兼容：/v1/images/generations · /v1/images/edits）===== */
function logDacallGptDebug(recId, stage, data) {
  console.log(`[dacall-gpt] task=${recId} ${stage}`, data && typeof data === 'object' ? JSON.stringify(data).slice(0, 500) : data);
}

async function runDacallGptOnce(payload, recId, batchIndex) {
  const auth = dacallAuthHeaders();
  const model = payload.model || DACALL_GPT_MODEL;
  const body = {
    model,
    prompt: String(payload.prompt || '').trim(),
    n: 1,
    size: payload.size || 'auto',
    quality: normalizeGptQuality(payload.quality, model),
  };
  const refUris = Array.isArray(payload.refUris) ? payload.refUris.filter(Boolean) : [];

  let data;
  if (refUris.length) {
    const form = new FormData();
    form.append('model', body.model);
    form.append('prompt', body.prompt);
    form.append('n', String(body.n));
    form.append('size', body.size);
    form.append('quality', body.quality);
    for (let i = 0; i < refUris.length; i++) {
      const { buffer, mime, filename } = refUriToBuffer(refUris[i]);
      const ext = (filename.split('.').pop() || 'png').replace(/[^a-z0-9]/gi, '') || 'png';
      form.append('image', new Blob([buffer], { type: mime }), `ref-${i}.${ext}`);
    }
    logDacallGptDebug(recId, 'api-request-edits', {
      batchIndex,
      model: body.model,
      size: body.size,
      quality: body.quality,
      refs: refUris.length,
    });
    const response = await fetch(`${DACALL_BASE}/v1/images/edits`, { method: 'POST', headers: auth, body: form });
    data = await parseGrokImageResponse(response);
  } else {
    logDacallGptDebug(recId, 'api-request-generations', {
      batchIndex,
      model: body.model,
      size: body.size,
      quality: body.quality,
    });
    const response = await fetch(`${DACALL_BASE}/v1/images/generations`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    data = await parseGrokImageResponse(response);
  }
  logDacallGptDebug(recId, 'api-response', {
    batchIndex,
    count: Array.isArray(data) ? data.length : 0,
  });
  return data;
}

/* ===== Open 中转（OpenAI 兼容 /v1/images，Base URL 可配置）===== */
function logOpenGptDebug(recId, stage, data) {
  console.log(`[open-gpt] task=${recId} ${stage}`, data && typeof data === 'object' ? JSON.stringify(data).slice(0, 500) : data);
}

async function runOpenGptOnce(payload, recId, batchIndex) {
  const auth = openAuthHeaders();
  const model = payload.model || DACALL_GPT_MODEL;
  const body = {
    model,
    prompt: String(payload.prompt || '').trim(),
    n: 1,
    size: payload.size || 'auto',
    quality: normalizeGptQuality(payload.quality, model),
  };
  const refUris = Array.isArray(payload.refUris) ? payload.refUris.filter(Boolean) : [];
  let data;
  if (refUris.length) {
    const form = new FormData();
    form.append('model', body.model);
    form.append('prompt', body.prompt);
    form.append('n', String(body.n));
    form.append('size', body.size);
    form.append('quality', body.quality);
    for (let i = 0; i < refUris.length; i++) {
      const { buffer, mime, filename } = refUriToBuffer(refUris[i]);
      const ext = (filename.split('.').pop() || 'png').replace(/[^a-z0-9]/gi, '') || 'png';
      form.append('image', new Blob([buffer], { type: mime }), `ref-${i}.${ext}`);
    }
    logOpenGptDebug(recId, 'api-request-edits', { batchIndex, model: body.model, base: openBaseUrl(), size: body.size, quality: body.quality, refs: refUris.length });
    const response = await fetch(openApiUrl('/images/edits'), { method: 'POST', headers: auth, body: form });
    data = await parseGrokImageResponse(response);
  } else {
    logOpenGptDebug(recId, 'api-request-generations', { batchIndex, model: body.model, base: openBaseUrl(), size: body.size, quality: body.quality });
    const response = await fetch(openApiUrl('/images/generations'), {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    data = await parseGrokImageResponse(response);
  }
  logOpenGptDebug(recId, 'api-response', { batchIndex, count: Array.isArray(data) ? data.length : 0 });
  return data;
}

/* ===== 云雾 MJ ===== */
const mjHeaders = () => ({ Authorization: `Bearer ${CONFIG.yunwuKey}`, 'Content-Type': 'application/json' });
async function mjPollTask(taskId, maxTries = 200) {
  for (let i = 0; i < maxTries; i++) {
    await new Promise((r) => setTimeout(r, 3000));
    const q = await fetch(`${YUNWU_BASE}/mj/task/${taskId}/fetch`, { headers: mjHeaders() });
    const qj = await q.json().catch(() => ({}));
    if (qj.status === 'SUCCESS') return qj;
    if (qj.status === 'FAILURE') throw new Error(qj.failReason || '任务失败');
  }
  throw new Error('任务超时');
}
async function mjSubmitAction(customId, taskId) {
  const r = await fetch(`${YUNWU_BASE}/mj/submit/action`, {
    method: 'POST',
    headers: mjHeaders(),
    body: JSON.stringify({ chooseSameChannel: true, customId, taskId })
  });
  const j = await r.json().catch(() => ({}));
  if (j.code !== 1 && j.code !== 21 && j.code !== 22) throw new Error(j.description || `action 失败 ${r.status}`);
  if (!j.result) throw new Error('action 未返回任务ID');
  return j.result;
}
async function runMidjourney(payload, onImage) {
  if (!CONFIG.yunwuKey) throw new Error('未配置云雾 Key，请点右上角设置填写');
  const { botType, prompt, base64Array } = payload;
  const body = { botType, prompt };
  if (Array.isArray(base64Array) && base64Array.length) body.base64Array = base64Array;
  const submit = await fetch(`${YUNWU_BASE}/mj/submit/imagine`, { method: 'POST', headers: mjHeaders(), body: JSON.stringify(body) });
  const sj = await submit.json().catch(() => ({}));
  if (sj.code !== 1 && sj.code !== 21 && sj.code !== 22) throw new Error(sj.description || sj.error || `提交失败 ${submit.status}`);
  const taskId = sj.result;
  if (!taskId) throw new Error('未返回任务ID');
  const grid = await mjPollTask(taskId);
  const buttons = Array.isArray(grid.buttons) ? grid.buttons : [];
  const ups = buttons.filter((b) => /::upsample::/.test(b.customId) && /^U[1-4]$/.test(b.label)).sort((a, b) => a.label.localeCompare(b.label));
  if (ups.length === 0) {
    if (grid.imageUrl) await onImage(grid.imageUrl);
    return { taskId, failed: grid.imageUrl ? 0 : 1 };
  }
  let failed = 0;
  for (const btn of ups) {
    try {
      const newId = await mjSubmitAction(btn.customId, taskId);
      const done = await mjPollTask(newId);
      if (done.imageUrl) await onImage(done.imageUrl);
      else failed++;
    } catch (e) {
      console.error(`${btn.label} 放大失败:`, e.message);
      failed++;
    }
  }
  return { taskId, failed };
}

/* ===== 云雾 Grok Image ===== */
const GROK_RATIO_HINTS = {
  '1:1': '【画面必须为正方形，宽高比严格 1:1】',
  '3:4': '【竖向构图，宽高比 3:4】',
  '4:3': '【横向构图，宽高比 4:3】',
  '9:16': '【竖屏构图，宽高比 9:16】',
  '16:9': '【宽屏构图，宽高比 16:9】',
  '2:3': '【竖向构图，宽高比 2:3】',
  '3:2': '【横向构图，宽高比 3:2】',
  '9:19.5': '【竖屏构图，宽高比 9:19.5】',
  '19.5:9': '【超宽屏构图，宽高比 19.5:9】',
  '9:20': '【竖屏构图，宽高比 9:20】',
  '20:9': '【超宽屏构图，宽高比 20:9】',
  '1:2': '【竖向构图，宽高比 1:2】',
  '2:1': '【横向构图，宽高比 2:1】',
};

function buildGrokPromptForApi(prompt, aspect) {
  const base = String(prompt || '').trim();
  if (!aspect || aspect === 'auto') return base.slice(0, 1000);
  const hint = GROK_RATIO_HINTS[aspect];
  if (!hint) return base.slice(0, 1000);
  if (base.includes(hint)) return base.slice(0, 1000);
  const maxBase = Math.max(0, 1000 - hint.length - 1);
  const trimmed = base.length > maxBase ? base.slice(0, maxBase) : base;
  const full = trimmed ? `${trimmed} ${hint}` : hint;
  return full.slice(0, 1000);
}

function normalizeGrokAspect(ratio) {
  const raw = Array.isArray(ratio) ? (ratio.find((v) => v != null && v !== '') ?? ratio[0]) : ratio;
  const r = raw && raw !== '自适应' && raw !== '—' ? String(raw).trim() : 'auto';
  return GROK_ASPECT_RATIOS.has(r) ? r : 'auto';
}

function normalizeGrokResolution(resolution) {
  const raw = Array.isArray(resolution) ? (resolution.find((v) => v != null && v !== '') ?? resolution[0]) : resolution;
  const r = String(raw || '1k')
    .toLowerCase()
    .replace(/\s/g, '');
  return r === '2k' ? '2k' : '1k';
}

/** 云雾 Grok：generations 用 size 控制像素；4.2 另支持 aspect_ratio / resolution / quality（固定 high） */
function buildGrokApiBody({ prompt, n, ratio, resolution }) {
  const aspect = normalizeGrokAspect(ratio);
  const res = normalizeGrokResolution(resolution);
  const promptText = buildGrokPromptForApi(prompt, aspect);

  const body = {
    model: YUNWU_GROK_MODEL,
    prompt: promptText,
    response_format: 'url',
    n: 1,
    aspect_ratio: aspect,
    resolution: res,
    quality: GROK_API_QUALITY
  };

  const size = GROK_RATIO_TO_SIZE[aspect];
  if (size) body.size = size;

  return body;
}

/** 提交阶段已组好 body 时直接复用，避免二次 build 丢失 prompt 强化 */
function grokPayloadToApiBody(payload) {
  if (payload?.model === YUNWU_GROK_MODEL && typeof payload.prompt === 'string') {
    const body = {
      model: payload.model,
      prompt: payload.prompt,
      response_format: payload.response_format || 'url',
      n: 1,
      aspect_ratio: payload.aspect_ratio ?? normalizeGrokAspect(payload.ratio),
      resolution: payload.resolution ?? '1k',
      quality: GROK_API_QUALITY
    };
    if (payload.size) body.size = payload.size;
    else {
      const size = GROK_RATIO_TO_SIZE[body.aspect_ratio];
      if (size) body.size = size;
    }
    return body;
  }
  return buildGrokApiBody({
    prompt: payload.prompt,
    n: payload.n,
    ratio: payload.ratio ?? payload.aspect_ratio,
    resolution: payload.resolution
  });
}

function appendGrokFormBody(form, body) {
  form.append('model', body.model);
  form.append('prompt', body.prompt);
  form.append('response_format', body.response_format);
  form.append('n', String(body.n));
  form.append('aspect_ratio', body.aspect_ratio);
  form.append('resolution', body.resolution);
  form.append('quality', body.quality);
  if (body.size) form.append('size', body.size);
}

function summarizeGrokRef(refUri) {
  if (!refUri) return null;
  const s = String(refUri);
  if (s.startsWith('data:')) {
    const m = s.match(/^data:([^;]+);base64,(.+)$/);
    return {
      type: 'data-uri',
      mime: m ? m[1] : 'unknown',
      base64Length: m ? m[2].length : s.length,
      preview: s.slice(0, 80) + '…'
    };
  }
  if (s.startsWith('/data/')) {
    const f = path.join(DATA_DIR, s.replace(/^\/data\//, ''));
    let size = 0;
    try {
      size = fs.statSync(f).size;
    } catch {}
    return { type: 'local-path', path: s, fileSize: size };
  }
  return { type: 'other', preview: s.slice(0, 120) };
}

function logGrokDebug(recId, stage, data) {
  try {
    const line = ['', '='.repeat(72), `[${new Date().toISOString()}] taskId=${recId} stage=${stage}`, JSON.stringify(data, null, 2)].join('\n');
    fs.appendFileSync(GROK_LOG_FILE, line + '\n', 'utf-8');
  } catch (e) {
    console.error('Grok 调试日志写入失败:', e.message);
  }
}

function refUriToBuffer(uri) {
  const s = String(uri);
  if (s.startsWith('data:')) {
    const m = s.match(/^data:([^;]+);base64,(.+)$/);
    if (!m) throw new Error('参考图格式无效');
    const ext = m[1].includes('jpeg') || m[1].includes('jpg') ? 'jpg' : m[1].includes('webp') ? 'webp' : 'png';
    return { buffer: Buffer.from(m[2], 'base64'), mime: m[1], filename: `ref.${ext}` };
  }
  if (s.startsWith('/data/')) {
    const f = path.join(DATA_DIR, s.replace(/^\/data\//, ''));
    if (!fs.existsSync(f)) throw new Error('参考图不存在');
    const ext = path.extname(f).slice(1) || 'png';
    const mime = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : ext === 'webp' ? 'image/webp' : 'image/png';
    return { buffer: fs.readFileSync(f), mime, filename: path.basename(f) };
  }
  throw new Error('不支持的参考图');
}

async function parseGrokImageResponse(response) {
  const j = await response.json().catch(() => ({}));
  if (!response.ok) {
    const code = typeof j.error === 'object' && j.error?.code ? String(j.error.code) : '';
    const detail =
      j.error?.message || j.message || (typeof j.error === 'string' ? j.error : JSON.stringify(j));
    const msg = [code, detail].filter(Boolean).join(': ') || `请求失败 ${response.status}`;
    throw new Error(msg);
  }
  const data = j.data;
  if (!Array.isArray(data) || !data.length) throw new Error('未返回图片');
  return data;
}

async function saveGrokImageItem(item, baseName, idx) {
  if (item.url) return downloadImage(item.url, baseName, idx);
  if (item.b64_json) {
    const raw = Buffer.from(item.b64_json, 'base64');
    const { buffer, ext } = await compressToLimit(raw, 'png');
    const fileName = `${baseName}-${idx}.${ext.replace('jpeg', 'jpg')}`;
    fs.writeFileSync(path.join(IMG_DIR, fileName), buffer);
    const localUrl = `/data/images/${fileName}`;
    thumbs.warmThumbs(localUrl);
    return localUrl;
  }
  throw new Error('无效的图片结果');
}

async function runYunwuGrok(payload, recId) {
  if (!CONFIG.yunwuKey) throw new Error('未配置云雾 Key，请点右上角设置填写');
  const { refUri } = payload;
  const body = grokPayloadToApiBody(payload);
  const auth = { Authorization: `Bearer ${CONFIG.yunwuKey}` };

  let data;
  if (refUri) {
    const { buffer, mime, filename } = refUriToBuffer(refUri);
    const form = new FormData();
    appendGrokFormBody(form, body);
    form.append('image', new Blob([buffer], { type: mime }), filename);
    logGrokDebug(recId, 'api-request-edits', {
      endpoint: `${YUNWU_BASE}/v1/images/edits`,
      method: 'POST',
      contentType: 'multipart/form-data',
      fields: {
        ...body,
        image: { filename, mime, byteSize: buffer.length }
      },
      ref: summarizeGrokRef(refUri)
    });
    const response = await fetch(`${YUNWU_BASE}/v1/images/edits`, { method: 'POST', headers: auth, body: form });
    data = await parseGrokImageResponse(response);
  } else {
    logGrokDebug(recId, 'api-request-generations', {
      endpoint: `${YUNWU_BASE}/v1/images/generations`,
      method: 'POST',
      contentType: 'application/json',
      body
    });
    const response = await fetch(`${YUNWU_BASE}/v1/images/generations`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    data = await parseGrokImageResponse(response);
  }
  logGrokDebug(recId, 'api-response', {
    resultCount: Array.isArray(data) ? data.length : 0,
    items: (data || []).map((item, i) => ({
      index: i,
      hasUrl: !!item.url,
      url: item.url || undefined,
      hasB64: !!item.b64_json,
      b64Length: item.b64_json ? String(item.b64_json).length : 0
    }))
  });
  return data;
}

async function processTaskOnce(rec, map, payload) {
  const provider = payload.__provider || map.provider;

  if (provider === 'yunwu-gpt') {
    const items = await runYunwuGpt(payload, rec.id);
    for (let i = 0; i < items.length; i++) {
      appendImage(rec.id, await saveGrokImageItem(items[i], `${rec.id}-0`, i));
    }
    updateRecord(rec.id, { status: 'completed', error: undefined });
    return;
  }

  if (provider === 'lingwu') {
    const items = await runLingwuGpt(payload, rec.id);
    for (let i = 0; i < items.length; i++) {
      appendImage(rec.id, await saveGrokImageItem(items[i], `${rec.id}-0`, i));
    }
    updateRecord(rec.id, { status: 'completed', error: undefined });
    return;
  }

  if (provider === 'xinzhan') {
    const count = payload.__count || 1;
    let failed = 0;
    let lastErr = '';
    await Promise.all(
      Array.from({ length: count }).map(async (_, k) => {
        try {
          const items = await runXinzhanGptOnce(payload, rec.id, k);
          if (!items.length) {
            failed++;
            lastErr = '未返回图片';
            return;
          }
          for (let i = 0; i < items.length; i++) {
            appendImage(rec.id, await saveGrokImageItem(items[i], `${rec.id}-${k}`, i));
          }
        } catch (e) {
          console.error(`新站出图 第${k + 1}张失败:`, e.message);
          lastErr = e.message;
          failed++;
        }
      }),
    );
    const imgs = readRecords().find((r) => r.id === rec.id)?.images || [];
    if (imgs.length === 0) {
      throw new Error(lastErr || '生成失败');
    }
    updateRecord(rec.id, {
      status: failed > 0 ? 'partial' : 'completed',
      error: failed > 0 ? `${failed} 张失败：${friendlyError(lastErr)}` : undefined,
    });
    return;
  }

  if (provider === 'dacall') {
    const count = payload.__count || 1;
    let failed = 0;
    let lastErr = '';
    await Promise.all(
      Array.from({ length: count }).map(async (_, k) => {
        try {
          const items = await runDacallGptOnce(payload, rec.id, k);
          if (!items.length) {
            failed++;
            lastErr = '未返回图片';
            return;
          }
          for (let i = 0; i < items.length; i++) {
            appendImage(rec.id, await saveGrokImageItem(items[i], `${rec.id}-${k}`, i));
          }
        } catch (e) {
          console.error(`dacall.AI 第${k + 1}张失败:`, e.message);
          lastErr = e.message;
          failed++;
        }
      }),
    );
    const imgs = readRecords().find((r) => r.id === rec.id)?.images || [];
    if (imgs.length === 0) {
      throw new Error(lastErr || '生成失败');
    }
    updateRecord(rec.id, {
      status: failed > 0 ? 'partial' : 'completed',
      error: failed > 0 ? `${failed} 张失败：${friendlyError(lastErr)}` : undefined,
    });
    return;
  }

  if (provider === 'open') {
    const count = payload.__count || 1;
    let failed = 0;
    let lastErr = '';
    await Promise.all(
      Array.from({ length: count }).map(async (_, k) => {
        try {
          const items = await runOpenGptOnce(payload, rec.id, k);
          if (!items.length) {
            failed++;
            lastErr = '未返回图片';
            return;
          }
          for (let i = 0; i < items.length; i++) {
            appendImage(rec.id, await saveGrokImageItem(items[i], `${rec.id}-${k}`, i));
          }
        } catch (e) {
          console.error(`Open 中转 第${k + 1}张失败:`, e.message);
          lastErr = e.message;
          failed++;
        }
      }),
    );
    const imgs = readRecords().find((r) => r.id === rec.id)?.images || [];
    if (imgs.length === 0) {
      throw new Error(lastErr || '生成失败');
    }
    updateRecord(rec.id, {
      status: failed > 0 ? 'partial' : 'completed',
      error: failed > 0 ? `${failed} 张失败：${friendlyError(lastErr)}` : undefined,
    });
    return;
  }

  if (provider === 'lingwu-nano') {
    const count = payload.__count || 1;
    let failed = 0;
    let lastErr = '';
    await Promise.all(
      Array.from({ length: count }).map(async (_, k) => {
        try {
          const items = await runLingwuNanoOnce(payload, rec.id, k);
          if (!items.length) {
            failed++;
            lastErr = '未返回图片';
            return;
          }
          for (let i = 0; i < items.length; i++) {
            appendImage(rec.id, await saveGrokImageItem(items[i], `${rec.id}-${k}`, i));
          }
        } catch (e) {
          console.error(`灵悟 Nano 第${k + 1}张失败:`, e.message);
          lastErr = e.message;
          failed++;
        }
      })
    );
    const imgs = readRecords().find((r) => r.id === rec.id)?.images || [];
    if (imgs.length === 0) {
      throw new Error(lastErr || '生成失败');
    }
    updateRecord(rec.id, {
      status: failed > 0 ? 'partial' : 'completed',
      error: failed > 0 ? `${failed} 张失败：${friendlyError(lastErr)}` : undefined,
    });
    return;
  }

  if (provider === 'yunwu-grok') {
    const items = await runYunwuGrok(payload, rec.id);
    for (let i = 0; i < items.length; i++) {
      appendImage(rec.id, await saveGrokImageItem(items[i], `${rec.id}-0`, i));
    }
    updateRecord(rec.id, { status: 'completed', error: undefined });
    return;
  }

  if (provider === 'yunwu-mj') {
    const res = await runMidjourney(payload, async (url) => {
      try {
        const local = await downloadImage(url, `${rec.id}-${Math.random().toString(36).slice(2, 8)}`, 0);
        appendImageWithOrigin(rec.id, local, url);
      } catch (e) {
        console.error('MJ 保存失败:', e.message);
      }
    });
    const imgs = readRecords().find((r) => r.id === rec.id)?.images || [];
    if (imgs.length === 0) {
      throw new Error(res.failed ? '四张放大全部失败' : '未返回图片');
    }
    updateRecord(rec.id, {
      status: res.failed > 0 ? 'partial' : 'completed',
      error: res.failed > 0 ? `${res.failed} 张放大失败` : undefined,
      mjTaskId: res.taskId
    });
    return;
  }

  // 12API：并发 count 个单图
  const count = payload.__count || 1;
  const baseInput = { ...payload };
  delete baseInput.__count;
  delete baseInput.__provider;
  let failed = 0;
  let lastErr = '';
  await Promise.all(
    Array.from({ length: count }).map(async (_, k) => {
      try {
        const logCtx = map.format === 'nano' ? { format: 'nano', recId: rec.id, batchIndex: k } : undefined;
        const outputs = await run12APIOnce(map.model, { ...baseInput, n: 1 }, logCtx);
        if (!outputs.length) {
          failed++;
          lastErr = '未返回图片';
          return;
        }
        for (let i = 0; i < outputs.length; i++) {
          appendImage(rec.id, await downloadImage(outputs[i], `${rec.id}-${k}`, i));
        }
      } catch (e) {
        console.error(`第${k + 1}张失败:`, e.message);
        lastErr = e.message;
        failed++;
      }
    })
  );
  const imgs = readRecords().find((r) => r.id === rec.id)?.images || [];
  if (imgs.length === 0) {
    throw new Error(lastErr || '生成失败');
  }
  updateRecord(rec.id, {
    status: failed > 0 ? 'partial' : 'completed',
    error: failed > 0 ? `${failed} 张失败：${friendlyError(lastErr)}` : undefined
  });
}

async function processTask(rec, map, payload) {
  const maxRetries = RETRY_DELAYS_MS.length; // 3 次重试：5s → 30s → 60s
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (isRecordCancelled(rec.id)) return;
    try {
      await processTaskOnce(rec, map, payload);
      return;
    } catch (e) {
      console.error(`任务失败(尝试 ${attempt + 1}/${maxRetries + 1}):`, e.message);
      if ((payload.__provider || map.provider) === 'yunwu-grok') {
        logGrokDebug(rec.id, 'api-error', { message: e.message, stack: e.stack, attempt });
      }
      if (isRecordCancelled(rec.id)) return;

      const canRetry = isRetryableError(e.message) && attempt < maxRetries;
      if (!canRetry) {
        updateRecord(rec.id, { status: 'failed', error: friendlyError(e.message) });
        return;
      }

      const delay = RETRY_DELAYS_MS[attempt];
      const tip = friendlyError(e.message).replace(/。$/, '');
      updateRecord(rec.id, {
        status: 'generating',
        error: `${tip}，${Math.round(delay / 1000)}s 后自动重试（${attempt + 1}/${maxRetries}）`
      });
      const ok = await sleepInterruptible(delay, rec.id);
      if (!ok) return;
      // 开始下一轮前清掉提示，避免成功后残留
      updateRecord(rec.id, { error: undefined });
    }
  }
}


app.post('/api/probe-models', async (req, res) => {
  const channel = String((req.body || {}).channel || '');
  const keyMap = { lingwu: CONFIG.lingwuKey, '12api': CONFIG.twelveKey, xinzhan: CONFIG.xinzhanKey, dacall: CONFIG.dacallKey, open: CONFIG.openKey };
  const key = sanitizeApiKey(keyMap[channel] || '');
  if (!key || key === '1') return res.status(400).json({ error: '请先保存该渠道的有效 API Key 再探测' });
  const imgKw = /(image|dall|flux|seedream|seededit|nano|banana|mj|midjourney|stable|sd3|sdxl|kolors|cogview|irag|wanx|qwen-image|grok-image|gpt-image|imagen|recraft|ideogram|photon|luma)/i;
  try {
    let models = [];
    if (channel === 'lingwu') {
      const r = await fetch(LINGWU_BASE + '/v1/media/models?type=image', { headers: { Authorization: `Bearer ${key}` } });
      if (!r.ok) throw new Error('探测失败 (' + r.status + ')');
      const j = await r.json();
      const arr = j.models || j.data || [];
      models = arr
        .map((m) => ({ id: String(m.name || m.id || ''), name: String(m.display_name || m.name || m.id || '') }))
        .filter((m) => m.id);
    } else {
      const bases = { '12api': TWELVE_BASE, xinzhan: XINZHAN_BASE, dacall: DACALL_BASE };
      const probeUrl = channel === 'open' ? openApiUrl('/models') : bases[channel] + '/v1/models';
      const r = await fetch(probeUrl, { headers: { Authorization: `Bearer ${key}` } });
      if (!r.ok) throw new Error('探测失败 (' + r.status + ')，该渠道可能不支持模型列表');
      const j = await r.json();
      const arr = j.data || j.models || [];
      let ids = arr.map((m) => (typeof m === 'string' ? m : m.id || m.name)).filter(Boolean);
      let hit = ids.filter((id) => imgKw.test(id));
      if (!hit.length) hit = ids;
      models = hit.map((id) => ({ id, name: id }));
    }
    res.json({ models });
  } catch (e) {
    res.status(400).json({ error: e.message || '探测失败' });
  }
});

app.get('/api/config', (_req, res) => res.json(configStatus()));
app.post('/api/config', (req, res) => {
  const { twelveKey, lingwuKey, xinzhanKey, dacallKey, openKey, openBase, xinzhanModel } = req.body || {};
  try {
    if (typeof twelveKey === 'string' && twelveKey.trim()) {
      const k = sanitizeApiKey(twelveKey);
      if (findNonAsciiIndex(k) >= 0) {
        return res.status(400).json({ error: '12API Key 含非法字符（如…），请重新复制完整 Key' });
      }
      CONFIG.twelveKey = k;
    }
    if (typeof lingwuKey === 'string' && lingwuKey.trim()) {
      const k = sanitizeApiKey(lingwuKey);
      if (findNonAsciiIndex(k) >= 0) {
        return res.status(400).json({
          error: '灵悟智境 Key 含非法字符（如省略号…）。请勿从浏览器 Network 截断预览复制，请到灵悟控制台复制完整 Key',
        });
      }
      CONFIG.lingwuKey = k;
    }
    if (typeof xinzhanKey === 'string' && xinzhanKey.trim()) {
      const k = sanitizeApiKey(xinzhanKey);
      if (findNonAsciiIndex(k) >= 0) {
        return res.status(400).json({ error: '新站出图 Key 含非法字符（如…），请重新复制完整 Key' });
      }
      CONFIG.xinzhanKey = k;
    }
    if (typeof dacallKey === 'string' && dacallKey.trim()) {
      const k = sanitizeApiKey(dacallKey);
      if (findNonAsciiIndex(k) >= 0) {
        return res.status(400).json({ error: 'dacall.AI Key 含非法字符（如…），请重新复制完整 Key' });
      }
      CONFIG.dacallKey = k;
    }
    if (typeof openKey === 'string' && openKey.trim()) {
      const k = sanitizeApiKey(openKey);
      if (findNonAsciiIndex(k) >= 0) {
        return res.status(400).json({ error: 'Open 中转 Key 含非法字符（如…），请重新复制完整 Key' });
      }
      CONFIG.openKey = k;
    }
    if (typeof openBase === 'string') {
      const bs = sanitizeApiKey(openBase).replace(/\/+$/, '');
      if (bs) {
        if (/\s/.test(bs) || !/^https?:\/\//i.test(bs)) {
          return res.status(400).json({ error: 'Open 中转 Base URL 需以 http:// 或 https:// 开头' });
        }
        CONFIG.openBase = bs;
      } else {
        CONFIG.openBase = '';
      }
    }
    if (typeof xinzhanModel === 'string') {
      const m = sanitizeApiKey(xinzhanModel);
      if (m) {
        if (/\s/.test(m) || findNonAsciiIndex(m) >= 0) {
          return res.status(400).json({ error: '新站出图模型名含非法字符或空格，请填写模型广场中的公开模型 ID' });
        }
        CONFIG.xinzhanModel = m;
      } else {
        CONFIG.xinzhanModel = XINZHAN_GPT_MODEL_DEFAULT;
      }
    }
    if (req.body && req.body.customModels && typeof req.body.customModels === 'object') {
      const cm = {};
      for (const ch of ['lingwu', '12api', 'xinzhan', 'dacall', 'open']) {
        const arr = req.body.customModels[ch];
        if (Array.isArray(arr)) {
          cm[ch] = [...new Set(arr.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim()))].slice(0, 50);
        }
      }
      CONFIG.customModels = cm;
    }
    saveConfig();
    res.json(configStatus());
  } catch (e) {
    res.status(400).json({ error: e.message || '保存失败' });
  }
});

/** 批量并发时 Date.now() 会撞 id，导致前端 key 冲突、列表重影 */
let lastRecordId = 0;
function nextRecordId() {
  let id = Date.now();
  if (id <= lastRecordId) id = lastRecordId + 1;
  lastRecordId = id;
  return id;
}

app.post('/api/generate', (req, res) => {
  // 角色一致性注入（v3.1）：characterId 存在时，定妆图并入参考图、锚点词并入提示词。
  // 在解构前改写 req.body，下游所有 provider 分支（gpt/nano/mj/grok）自动生效。
  if (req.body?.characterId) {
    const ch = charactersStore.find(String(req.body.characterId));
    if (ch) {
      const bodyRefs = Array.isArray(req.body.refImages) ? req.body.refImages : [];
      const bodyNames = Array.isArray(req.body.refNames) ? req.body.refNames : [];
      const chRefs = (ch.refs || []).filter((u) => typeof u === 'string' && u);
      const chNames = (ch.refNames && ch.refNames.length === chRefs.length)
        ? ch.refNames
        : chRefs.map((u, i) => `${ch.name}-定妆${i + 1}`);
      req.body.refImages = [...chRefs, ...bodyRefs].slice(0, 14);
      req.body.refNames = [...chNames, ...bodyNames].slice(0, 14);
      req.body.refCount = req.body.refImages.length;
      if (ch.promptAnchor) {
        req.body.prompt = `${ch.promptAnchor.trim()}\n${String(req.body.prompt || '').trim()}`.trim();
      }
      req.body.characterName = ch.name;
    }
  }
  const { modelId, modelName, gradient, prompt, templatePrompt, templateTip, templateName, ratio, resolution, gptCustomSize, quality, version, count, refImages, refNames, refCount, mjParams, skipGenerate, channel, characterName } = req.body;
  const gptChannelRaw = isChannelModel(modelId) ? normalizeGptChannel(channel) : undefined;
  let gptChannel = gptChannelRaw;
  if (isGptImage25Model(modelId)) {
    gptChannel = gptChannelRaw === 'lingwu' ? 'lingwu' : gptChannelRaw === 'dacall' ? 'dacall' : gptChannelRaw === 'open' ? 'open' : '12api';
  } else if ((gptChannelRaw === 'xinzhan' || gptChannelRaw === 'dacall') && modelId !== 'gpt-image-2') {
    gptChannel = 'lingwu';
  }
  if (gptChannel === '12api') {
    const tk = String(CONFIG.twelveKey || '').trim();
    if (!tk || tk === '1') gptChannel = 'lingwu';
  }
  let map = MODEL_MAP[modelId];
  if (!map) {
    for (const [ch, list] of Object.entries(CONFIG.customModels || {})) {
      if (Array.isArray(list) && list.includes(modelId)) {
        map = { provider: ch, model: modelId, format: 'gpt', dualChannel: true };
        break;
      }
    }
  }
  if (map && !MODEL_MAP[modelId] && map.format === 'gpt'
      && (map.provider === '12api' || map.provider === 'xinzhan' || map.provider === 'dacall' || map.provider === 'open')) {
    // 自定义模型按探测时所属渠道路由，修复非 lingwu 渠道被误路到 lingwu 的问题
    gptChannel = map.provider;
    if (gptChannel === '12api') {
      const tkc = String(CONFIG.twelveKey || '').trim();
      if (!tkc || tkc === '1') gptChannel = 'lingwu';
    }
  }
  const id = nextRecordId();
  const asCancelled = !!skipGenerate;

  const refs = [];
  const names = [];
  if (Array.isArray(refImages)) {
    refImages.forEach((uri, i) => {
      const origName = (Array.isArray(refNames) && refNames[i]) || '';
      if (typeof uri === 'string' && uri.startsWith('data:')) {
        const u = saveRef(uri, id, i);
        if (u) {
          refs.push(u);
          names.push(origName || u.split('/').pop());
        }
      } else if (typeof uri === 'string') {
        refs.push(uri);
        names.push(origName || uri.split('/').pop());
      }
    });
  }

  const taskCount = resolveTaskCount(map, count);
  const disabled = !!(map && map.disabled);
  let status = 'generating';
  let error;
  if (asCancelled) {
    status = 'cancelled';
  } else if (!map || disabled) {
    status = 'failed';
    error = !map ? '该模型尚未接入：' + modelId : '原服务商已下线，待接入新接口';
  }
  const rec = {
    id,
    modelId,
    modelName,
    gradient,
    ratio,
    resolution,
    version,
    prompt,
    templateName: templateName || undefined,
    templateTip: templateTip || undefined,
    templatePrompt: templatePrompt || undefined,
    gptCustomSize: gptCustomSize || undefined,
    quality: isGptImageModel(modelId) ? normalizeGptQuality(quality, modelId) : undefined,
    channel: gptChannel,
    refCount: refCount || 0,
    refs,
    refNames: names,
    characterName: characterName || undefined,
    count: modelId === 'gpt-image-2' && gptChannel === 'lingwu' ? 1 : taskCount,
    images: [],
    status,
    error,
    favorite: false,
    createdAt: id,
    mjParams: mjParams || undefined
  };
  recordsStore.prepend(rec);
  res.json(rec);
  if (asCancelled || !map || disabled) return;

  const apiPrompt = templatePrompt
    ? `${String(prompt || '').trim()}\n${String(templatePrompt).trim()}`.trim()
    : prompt;

  let payload;
  if (map.format === 'gpt') {
    const size = resolveGptSize(ratio, resolution, gptCustomSize);
    const q = normalizeGptQuality(quality, modelId);
    if (gptChannel === '12api') {
      const images = (Array.isArray(refImages) ? refImages : []).map(toPureBase64).filter(Boolean);
      payload = {
        __provider: '12api',
        prompt: apiPrompt,
        quality: q,
        size,
        __count: taskCount,
      };
      if (images.length) payload.images = images;
    } else if (gptChannel === 'xinzhan') {
      const refUris = Array.isArray(refImages) ? refImages.filter((u) => typeof u === 'string' && u) : [];
      payload = {
        __provider: 'xinzhan',
        ...(MODEL_MAP[modelId] ? {} : { model: modelId }),
        prompt: apiPrompt,
        quality: q,
        size,
        __count: taskCount,
        refUris,
      };
    } else if (gptChannel === 'dacall') {
      const refUris = Array.isArray(refImages) ? refImages.filter((u) => typeof u === 'string' && u) : [];
      payload = {
        __provider: 'dacall',
        model: modelId,
        prompt: apiPrompt,
        quality: q,
        size,
        __count: taskCount,
        refUris,
      };
    } else if (gptChannel === 'open') {
      const refUris = Array.isArray(refImages) ? refImages.filter((u) => typeof u === 'string' && u) : [];
      payload = {
        __provider: 'open',
        model: modelId,
        prompt: apiPrompt,
        quality: q,
        size,
        __count: taskCount,
        refUris,
      };
    } else {
      const refUris = Array.isArray(refImages) ? refImages.filter((u) => typeof u === 'string' && u) : [];
      payload = {
        __provider: 'lingwu',
        model: (map && map.model) || modelId,
        prompt: apiPrompt,
        quality: q,
        size,
        n: 1, // 灵悟智境当前仅支持 n=1
        refUris,
      };
    }
  } else if (map.format === 'nano') {
    if (gptChannel === 'lingwu') {
      const aspectRatio = normalizeNanoAspect(ratio, { lingwuNano2: modelId === 'nano-banana-2' });
      const imageSize = normalizeNanoImageSize(resolution, modelId, { lingwu: true });
      const images = (Array.isArray(refImages) ? refImages : [])
        .map(refUriToDataUrlOrHttp)
        .filter(Boolean)
        .slice(0, 14);
      payload = {
        __provider: 'lingwu-nano',
        __count: taskCount,
        model: map.model,
        prompt: augmentNanoPrompt(apiPrompt, aspectRatio),
        aspectRatio,
        imageSize,
        images,
        thinkingLevel: modelId === 'nano-banana-2' ? 'minimal' : undefined,
      };
      logNanoDebug(id, 'lingwu-submit-payload', {
        modelId,
        upstreamModel: map.model,
        aspectRatio,
        imageSize,
        taskCount,
        refCount: images.length,
      });
    } else {
      const images = (Array.isArray(refImages) ? refImages : []).map(toPureBase64).filter(Boolean);
      const nanoInput = buildNanoApiInput({ prompt: apiPrompt, ratio, resolution, images, modelId });
      payload = { ...nanoInput, __count: taskCount, __provider: '12api' };
      logNanoDebug(id, 'submit-payload', {
        modelId,
        upstreamModel: map.model,
        uiRatio: ratio,
        uiResolution: resolution,
        taskCount,
        apiInput: summarizeNanoInput({ ...nanoInput, n: 1 }),
        normalized: {
          aspect_ratio: nanoInput.aspect_ratio,
          image_size: nanoInput.image_size,
          note: resolution !== nanoInput.image_size ? `UI 分辨率 ${resolution} → API image_size ${nanoInput.image_size}` : undefined
        }
      });
    }
  } else if (map.provider === 'yunwu-mj') {
    // 保留实现；当前 map.disabled 已在上方拦截，正常不可达
    const isNiji = version === 'Niji7';
    const botType = isNiji ? 'NIJI_JOURNEY' : 'MID_JOURNEY';
    const versionFlag = isNiji ? '--niji 7' : '--v 7';
    const mp = mjParams || {};
    const flags = [];
    if (mp.sref) flags.push(`--sref ${mp.sref}`);
    if (ratio && ratio !== '自适应') flags.push(`--ar ${ratio}`);
    flags.push(versionFlag);
    if (mp.stylize != null && Number(mp.stylize) !== 100) flags.push(`--s ${mp.stylize}`);
    if (mp.weird != null && Number(mp.weird) !== 0) flags.push(`--w ${mp.weird}`);
    if (mp.chaos != null && Number(mp.chaos) !== 0) flags.push(`--c ${mp.chaos}`);
    if (mp.seed) flags.push(`--seed ${mp.seed}`);
    const fullPrompt = `${apiPrompt} ${flags.join(' ')}`.replace(/\s+/g, ' ').trim();
    console.log('MJ完整prompt:', fullPrompt);
    const base64Array = (Array.isArray(refImages) ? refImages : []).filter((u) => typeof u === 'string' && u.startsWith('data:')).slice(0, 4);
    payload = { __provider: 'yunwu-mj', botType, prompt: fullPrompt, base64Array };
  } else if (map.provider === 'yunwu-grok') {
    // 保留实现；当前 map.disabled 已在上方拦截，正常不可达
    const refList = Array.isArray(refImages) ? refImages : [];
    const grokBody = buildGrokApiBody({
      prompt: apiPrompt,
      n: taskCount,
      ratio,
      resolution
    });
    payload = {
      __provider: 'yunwu-grok',
      ...grokBody,
      ratio,
      refUri: refList[0] || null
    };
    logGrokDebug(id, 'submit-payload', {
      modelId,
      modelName,
      userPrompt: prompt,
      templateName: templateName || undefined,
      templatePrompt: templatePrompt || undefined,
      apiPrompt,
      promptForApi: grokBody.prompt,
      aspect_ratio: grokBody.aspect_ratio,
      resolution: grokBody.resolution,
      size: grokBody.size,
      quality: grokBody.quality,
      n: grokBody.n,
      hasRef: !!payload.refUri,
      ref: summarizeGrokRef(payload.refUri)
    });
  } else {
    updateRecord(id, { status: 'failed', error: '未知路由：' + modelId });
    return;
  }

  processTask(rec, map, payload);
});

app.get('/api/records', (_req, res) => res.json(readRecords()));

/** 增量轮询：仅返回指定 id 或仍在 generating 的任务，避免整表传输 */
app.get('/api/records/poll', (req, res) => {
  const ids = String(req.query.ids || '')
    .split(',')
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n) && n > 0);
  const idSet = new Set(ids);
  const list = readRecords();
  const items = list.filter((r) => idSet.has(r.id) || r.status === 'generating');
  res.json({ revision: recordsStore.getRevision(), items });
});

app.get('/api/thumb', async (req, res) => {
  const src = String(req.query.src || '');
  const w = Math.min(1280, Math.max(64, Number(req.query.w) || 512));
  if (!src.startsWith('/data/images/')) return res.status(400).json({ error: '无效路径' });
  try {
    const file = await thumbs.ensureThumb(src, w);
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.setHeader('Content-Type', 'image/webp');
    res.sendFile(file);
  } catch {
    res.status(404).json({ error: '缩略图不可用' });
  }
});

app.delete('/api/records/:id', (req, res) => {
  const id = Number(req.params.id);
  const rec = recordsStore.find(id);
  if (rec) {
    const urls = [...(rec.images || []), ...(rec.refs || [])];
    thumbs.removeThumbsForImageUrls(rec.images || []);
    urls.forEach((u) => {
      const f = path.join(DATA_DIR, u.replace(/^\/data\//, ''));
      if (fs.existsSync(f)) {
        try {
          fs.unlinkSync(f);
        } catch {}
      }
    });
  }
  recordsStore.remove(id);
  res.json({ ok: true });
});
app.patch('/api/records/:id', (req, res) => {
  const id = Number(req.params.id);
  recordsStore.update(id, req.body || {});
  res.json({ ok: true });
});

app.get('/api/download', async (req, res) => {
  const rel = String(req.query.path || '');
  if (!rel.startsWith('/data/images/')) return res.status(400).json({ error: '无效路径' });
  const filePath = path.join(DATA_DIR, rel.replace(/^\/data\//, ''));
  if (!filePath.startsWith(IMG_DIR) || !fs.existsSync(filePath)) return res.status(404).json({ error: '文件不存在' });
  try {
    const raw = fs.readFileSync(filePath);
    const ext = path.extname(filePath).slice(1) || 'png';
    const { buffer, ext: outExt } = await compressToLimit(raw, ext);
    const outExtNorm = outExt.replace('jpeg', 'jpg');
    let baseName = path.basename(filePath, path.extname(filePath));
    const wantName = String(req.query.name || '').trim();
    if (wantName) {
      // 仅取安全文件名主体，扩展名以压缩结果为准
      const stem = path.basename(wantName).replace(/\.[^.]+$/, '').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '').trim().slice(0, 80);
      if (stem) baseName = stem;
    }
    const name = `${baseName}.${outExtNorm}`;
    const ascii = name.replace(/[^\x20-\x7E]/g, '_') || `image.${outExtNorm}`;
    const encoded = encodeURIComponent(name).replace(/['()]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
    res.setHeader('Content-Disposition', `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`);
    res.setHeader('Content-Type', outExtNorm === 'jpg' ? 'image/jpeg' : outExtNorm === 'webp' ? 'image/webp' : 'image/png');
    res.send(buffer);
  } catch (e) {
    res.status(500).json({ error: e.message || '下载失败' });
  }
});

app.use('/data/images', express.static(IMG_DIR));
app.use('/data/refs', express.static(REF_DIR));

// 角色一致性库（v3.1）：CRUD + 定妆图静态托管，须在下方 DIST 静态托管与 SPA 兜底路由之前挂载
const { store: charactersStore } = mountCharactersApi(app, { dataDir: DATA_DIR });

// 提示词工坊（v3.2）：插槽模板 + 片段库 + 组装接口
mountPromptsApi(app, { dataDir: DATA_DIR, charactersStore });

const DIST = path.join(APP_ROOT, 'dist');
if (fs.existsSync(DIST)) {
  app.use(express.static(DIST));
  app.get('*', (_req, res) => res.sendFile(path.join(DIST, 'index.html')));
}

const server = app.listen(PORT, HOST, () => console.log(`hoya AI server: http://localhost:${PORT}`));
server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\n端口 ${PORT} 已被占用，hoya AI 可能已在运行。`);
    console.error(`请直接访问 http://localhost:${PORT}`);
    console.error(`或执行：npm run stop  释放端口后再启动\n`);
    if (process.versions.electron) throw err;
    process.exit(1);
  }
  if (err.code === 'EACCES') {
    console.error(`\n端口 ${PORT} 无法绑定（${HOST}:${PORT}）。`);
    console.error('常见原因：Windows 保留了该端口段（Hyper-V / WSL 等）。');
    console.error('可执行 netsh interface ipv4 show excludedportrange protocol=tcp 查看保留范围。');
    console.error(`请换一个端口启动，例如：set PORT=18989 && npm start\n`);
    if (process.versions.electron) throw err;
    process.exit(1);
  }
  throw err;
});

module.exports = { server };
