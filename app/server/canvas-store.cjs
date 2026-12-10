/**
 * canvas-store.cjs — 画布文档 JSON 原子持久化
 *
 * 数据落盘位置：<HOYA_DATA_DIR>/canvas/open-canvas-db.json
 * 媒体上传目录：<HOYA_DATA_DIR>/canvas/uploads/{images,videos,audio}/
 *
 * 设计要点：
 *  1. 路径全部来自 HOYA_DATA_DIR（复用 paths.cjs），禁止 process.cwd()
 *     —— hoya 从快捷方式启动时 cwd 可能是 C:\Windows\System32。
 *  2. 原子写：mkdir -> 写临时文件 -> rename，避免断电/崩溃写坏 JSON。
 *  3. 内存缓存 + 串行化写入队列，避免并发请求交叉写导致丢更新。
 *
 * 数据结构对齐 open-canvas 的 shared/models/local-canvas-store.ts：
 *   { version: 1, canvases: CanvasDocumentRecord[], runs: CanvasNodeRunRecord[] }
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { getDataDir } = require('./paths.cjs');

/** 与 open-canvas shared/lib/canvas/validation.ts 的 CANVAS_GRAPH_LIMITS 保持一致 */
const CANVAS_GRAPH_LIMITS = { maxNodes: 200, maxEdges: 400 };

/** 各类型媒体的扩展名白名单，防止上传可执行文件 */
const MEDIA_EXT_WHITELIST = {
  images: new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp', '.avif']),
  videos: new Set(['.mp4', '.webm', '.mov', '.m4v']),
  audio: new Set(['.mp3', '.wav', '.ogg', '.m4a', '.aac', '.flac']),
};

/** 媒体类型 -> MIME，便于静态托管与前端 <img>/<video> 正确解析 */
const MIME_BY_EXT = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.m4v': 'video/x-m4v',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
};

/** 上传体积上限，对齐 open-canvas 的 images=10MB / videos=50MB */
const MAX_UPLOAD_BYTES = {
  images: 10 * 1024 * 1024,
  videos: 50 * 1024 * 1024,
  audio: 50 * 1024 * 1024,
};

const CANVAS_NODE_TYPES = new Set(['text', 'note', 'image', 'video', 'audio']);
const DEFAULT_CANVAS_TITLE = 'Untitled canvas';

function nowIso() {
  return new Date().toISOString();
}

function randomId() {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return crypto.randomBytes(16).toString('hex');
}

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

/* ------------------------------------------------------------------ *
 * 图模型工具（移植自 shared/lib/canvas/types.ts，保持行为一致）
 * ------------------------------------------------------------------ */

function createEmptyCanvasGraph() {
  return { version: 1, viewport: { x: 0, y: 0, zoom: 1 }, nodes: [], edges: [] };
}

function normalizeCanvasPosition(value) {
  const position = isRecord(value) ? value : {};
  return { x: Number(position.x || 0), y: Number(position.y || 0) };
}

function normalizeCanvasHandle(value) {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function isCanvasLeftHandleId(handleId) {
  return Boolean(handleId) && handleId !== 'right';
}

/** 统一连线方向：left 类 handle 出发的边需要翻转 source/target */
function normalizeSerializedCanvasEdgeDirection(edge) {
  const edgeWithHandles = {
    ...edge,
    sourceHandle: edge.sourceHandle || 'right',
    targetHandle: edge.targetHandle || 'left',
  };

  if (isCanvasLeftHandleId(edgeWithHandles.sourceHandle) && !isCanvasLeftHandleId(edgeWithHandles.targetHandle)) {
    return {
      ...edgeWithHandles,
      source: edgeWithHandles.target,
      target: edgeWithHandles.source,
      sourceHandle: edgeWithHandles.targetHandle,
      targetHandle: edgeWithHandles.sourceHandle,
    };
  }

  return edgeWithHandles;
}

/** 宽松归一化：用于读取历史数据，剔除脏数据而不抛错 */
function normalizeCanvasGraph(value) {
  const nodes = Array.isArray(value && value.nodes)
    ? value.nodes
        .filter((node) => Boolean(node && node.id) && CANVAS_NODE_TYPES.has(node.type))
        .map((node) => ({
          id: String(node.id),
          type: node.type,
          position: normalizeCanvasPosition(node.position),
          width: isFiniteNumber(node.width) ? node.width : undefined,
          height: isFiniteNumber(node.height) ? node.height : undefined,
          data: isRecord(node.data) ? node.data : {},
        }))
    : [];

  const edges = Array.isArray(value && value.edges)
    ? (() => {
        const seenConnectionKeys = new Set();
        return value.edges
          .filter(
            (edge) =>
              Boolean(edge && edge.id) && typeof edge.source === 'string' && typeof edge.target === 'string',
          )
          .map((edge) =>
            normalizeSerializedCanvasEdgeDirection({
              id: String(edge.id),
              source: edge.source,
              target: edge.target,
              sourceHandle: normalizeCanvasHandle(edge.sourceHandle),
              targetHandle: normalizeCanvasHandle(edge.targetHandle),
              type: typeof edge.type === 'string' && edge.type !== 'smoothstep' ? edge.type : 'default',
              data: isRecord(edge.data) ? edge.data : undefined,
            }),
          )
          .filter((edge) => {
            const key = `${edge.source}|${edge.sourceHandle}|${edge.target}|${edge.targetHandle}`;
            if (seenConnectionKeys.has(key)) return false;
            seenConnectionKeys.add(key);
            return true;
          });
      })()
    : [];

  return { version: 1, viewport: normalizeViewport(value && value.viewport), nodes, edges };
}

function normalizeViewport(value) {
  const viewport = isRecord(value) ? value : {};
  return {
    x: Number.isFinite(Number(viewport.x)) ? Number(viewport.x) : 0,
    y: Number.isFinite(Number(viewport.y)) ? Number(viewport.y) : 0,
    zoom: Number.isFinite(Number(viewport.zoom)) && Number(viewport.zoom) > 0 ? Number(viewport.zoom) : 1,
  };
}

/** 生成列表页预览摘要（对齐 summarizeCanvasGraph） */
function summarizeCanvasGraph(graph) {
  let heroNodeType = null;
  let heroTitle = null;
  let heroMedia = null;
  let textSnippet = null;

  for (let index = graph.nodes.length - 1; index >= 0; index -= 1) {
    const node = graph.nodes[index];
    const data = isRecord(node.data) ? node.data : {};

    if (!textSnippet && (node.type === 'text' || node.type === 'note')) {
      let nextText = '';
      if (node.type === 'text') {
        nextText = String(data.plainText || '').trim() || String(data.prompt || '').trim();
      } else {
        nextText = String(data.noteHtml || '')
          .replace(/<[^>]*>/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();
      }
      if (nextText) textSnippet = nextText.slice(0, 160);
    }

    if (!heroMedia && node.type === 'image' && isRecord(data.image) && data.image.url) {
      heroNodeType = 'image';
      heroTitle = typeof data.title === 'string' ? data.title : null;
      heroMedia = data.image;
    }

    if (!heroMedia && node.type === 'video' && isRecord(data.video) && data.video.url) {
      heroNodeType = 'video';
      heroTitle = typeof data.title === 'string' ? data.title : null;
      heroMedia = data.video;
    }

    if (heroMedia && textSnippet) break;
  }

  return {
    nodeCount: graph.nodes.length,
    // note 节点只计入总数，不单独统计
    imageCount: graph.nodes.filter((node) => node.type === 'image').length,
    videoCount: graph.nodes.filter((node) => node.type === 'video').length,
    audioCount: graph.nodes.filter((node) => node.type === 'audio').length,
    heroNodeType,
    heroTitle,
    heroMedia,
    textSnippet,
  };
}

/* ------------------------------------------------------------------ *
 * 校验（移植自 shared/lib/canvas/validation.ts 的 parseCanvasGraphPayload）
 * ------------------------------------------------------------------ */

function detectCanvasGraphCycle(graph) {
  const adjacency = new Map();
  const visitState = new Map();

  for (const node of graph.nodes) {
    adjacency.set(node.id, []);
    visitState.set(node.id, 0);
  }

  for (const edge of graph.edges) {
    const targets = adjacency.get(edge.source);
    if (!targets) continue;
    targets.push(edge.target);
  }

  // 显式栈版 DFS，避免深图递归爆栈
  const walk = (startId) => {
    const stack = [{ id: startId, index: 0 }];
    visitState.set(startId, 1);
    while (stack.length > 0) {
      const frame = stack[stack.length - 1];
      const targets = adjacency.get(frame.id) || [];
      if (frame.index >= targets.length) {
        visitState.set(frame.id, 2);
        stack.pop();
        continue;
      }
      const nextId = targets[frame.index];
      frame.index += 1;
      const state = visitState.get(nextId) || 0;
      if (state === 1) return true;
      if (state === 2) continue;
      visitState.set(nextId, 1);
      stack.push({ id: nextId, index: 0 });
    }
    return false;
  };

  for (const node of graph.nodes) {
    if (visitState.get(node.id) === 0 && walk(node.id)) return true;
  }
  return false;
}

function parseSerializedNode(value) {
  if (!isRecord(value)) return { ok: false, code: 'invalid_graph', message: 'canvas node payload is invalid' };
  if (typeof value.id !== 'string' || !value.id.trim()) {
    return { ok: false, code: 'invalid_graph', message: 'canvas node id is required' };
  }
  if (!CANVAS_NODE_TYPES.has(value.type)) {
    return { ok: false, code: 'invalid_node_type', message: 'canvas node type is invalid' };
  }
  if (!isRecord(value.position)) {
    return { ok: false, code: 'invalid_graph', message: 'canvas node position is required' };
  }
  const x = Number(value.position.x);
  const y = Number(value.position.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    return { ok: false, code: 'invalid_graph', message: 'canvas node position is invalid' };
  }
  if (value.width !== undefined && !isFiniteNumber(value.width)) {
    return { ok: false, code: 'invalid_graph', message: 'canvas node width is invalid' };
  }
  if (value.height !== undefined && !isFiniteNumber(value.height)) {
    return { ok: false, code: 'invalid_graph', message: 'canvas node height is invalid' };
  }
  if (value.data !== undefined && !isRecord(value.data)) {
    return { ok: false, code: 'invalid_graph', message: 'canvas node data is invalid' };
  }
  return {
    ok: true,
    node: {
      id: value.id,
      type: value.type,
      position: { x, y },
      width: value.width,
      height: value.height,
      data: value.data,
    },
  };
}

function parseSerializedEdge(value) {
  if (!isRecord(value)) return { ok: false, code: 'invalid_graph', message: 'canvas edge payload is invalid' };
  if (typeof value.id !== 'string' || !value.id.trim()) {
    return { ok: false, code: 'invalid_graph', message: 'canvas edge id is required' };
  }
  if (typeof value.source !== 'string' || !value.source.trim()) {
    return { ok: false, code: 'invalid_graph', message: 'canvas edge source is required' };
  }
  if (typeof value.target !== 'string' || !value.target.trim()) {
    return { ok: false, code: 'invalid_graph', message: 'canvas edge target is required' };
  }
  if (value.type !== undefined && typeof value.type !== 'string') {
    return { ok: false, code: 'invalid_graph', message: 'canvas edge type is invalid' };
  }
  if (value.sourceHandle !== undefined && typeof value.sourceHandle !== 'string') {
    return { ok: false, code: 'invalid_graph', message: 'canvas edge source handle is invalid' };
  }
  if (value.targetHandle !== undefined && typeof value.targetHandle !== 'string') {
    return { ok: false, code: 'invalid_graph', message: 'canvas edge target handle is invalid' };
  }
  if (value.data !== undefined && !isRecord(value.data)) {
    return { ok: false, code: 'invalid_graph', message: 'canvas edge data is invalid' };
  }
  return {
    ok: true,
    edge: normalizeSerializedCanvasEdgeDirection({
      id: value.id,
      source: value.source,
      target: value.target,
      sourceHandle: value.sourceHandle || 'right',
      targetHandle: value.targetHandle || 'left',
      type: value.type,
      data: value.data,
    }),
  };
}

function validateCanvasGraph(graph) {
  if (graph.nodes.length > CANVAS_GRAPH_LIMITS.maxNodes) {
    return {
      ok: false,
      code: 'invalid_graph',
      message: `canvas node count exceeds ${CANVAS_GRAPH_LIMITS.maxNodes}`,
    };
  }
  if (graph.edges.length > CANVAS_GRAPH_LIMITS.maxEdges) {
    return {
      ok: false,
      code: 'invalid_graph',
      message: `canvas edge count exceeds ${CANVAS_GRAPH_LIMITS.maxEdges}`,
    };
  }

  const nodeIds = new Set();
  for (const node of graph.nodes) {
    if (nodeIds.has(node.id)) {
      return { ok: false, code: 'invalid_graph', message: 'duplicate canvas node id detected' };
    }
    nodeIds.add(node.id);
  }

  const edgeIds = new Set();
  for (const edge of graph.edges) {
    if (edgeIds.has(edge.id)) {
      return { ok: false, code: 'invalid_graph', message: 'duplicate canvas edge id detected' };
    }
    edgeIds.add(edge.id);
    if (!nodeIds.has(edge.source) || !nodeIds.has(edge.target)) {
      return { ok: false, code: 'invalid_graph', message: 'canvas edge references missing node' };
    }
    if (edge.source === edge.target) {
      return { ok: false, code: 'graph_cycle_detected', message: 'canvas edge cannot target itself' };
    }
  }

  if (detectCanvasGraphCycle(graph)) {
    return { ok: false, code: 'graph_cycle_detected', message: 'canvas graph contains a cycle' };
  }

  return { ok: true, graph };
}

function parseCanvasGraphPayload(value) {
  if (!isRecord(value)) {
    return { ok: false, code: 'invalid_graph', message: 'canvas graph payload is invalid' };
  }
  if (value.version !== undefined && value.version !== 1) {
    return { ok: false, code: 'invalid_graph', message: 'canvas graph version is invalid' };
  }
  if (!isRecord(value.viewport)) {
    return { ok: false, code: 'invalid_graph', message: 'canvas viewport is required' };
  }
  const viewportX = Number(value.viewport.x);
  const viewportY = Number(value.viewport.y);
  const viewportZoom = Number(value.viewport.zoom);
  if (!Number.isFinite(viewportX) || !Number.isFinite(viewportY) || !Number.isFinite(viewportZoom)) {
    return { ok: false, code: 'invalid_graph', message: 'canvas viewport is invalid' };
  }
  if (!Array.isArray(value.nodes) || !Array.isArray(value.edges)) {
    return { ok: false, code: 'invalid_graph', message: 'canvas graph nodes or edges are invalid' };
  }

  const nodes = [];
  for (const item of value.nodes) {
    const parsedNode = parseSerializedNode(item);
    if (!parsedNode.ok) return parsedNode;
    nodes.push(parsedNode.node);
  }

  const edges = [];
  for (const item of value.edges) {
    const parsedEdge = parseSerializedEdge(item);
    if (!parsedEdge.ok) return parsedEdge;
    edges.push(parsedEdge.edge);
  }

  return validateCanvasGraph({
    version: 1,
    viewport: { x: viewportX, y: viewportY, zoom: viewportZoom },
    nodes,
    edges,
  });
}

/* ------------------------------------------------------------------ *
 * Store
 * ------------------------------------------------------------------ */

function createEmptyDb() {
  return { version: 1, canvases: [], runs: [] };
}

function createCanvasDocument(title) {
  const now = nowIso();
  const graph = createEmptyCanvasGraph();
  return {
    id: randomId(),
    title: title || DEFAULT_CANVAS_TITLE,
    status: 'active',
    revision: 1,
    preview: summarizeCanvasGraph(graph),
    lastOpenedAt: now,
    createdAt: now,
    updatedAt: now,
    graph,
  };
}

/** 读库时的归一化：修复历史脏数据并重算 preview */
function normalizeDb(parsed) {
  const canvases = Array.isArray(parsed && parsed.canvases)
    ? parsed.canvases
        .filter((canvas) => isRecord(canvas) && typeof canvas.id === 'string' && canvas.id)
        .map((canvas) => {
          const graph = normalizeCanvasGraph(canvas.graph);
          return {
            id: canvas.id,
            title: typeof canvas.title === 'string' && canvas.title.trim() ? canvas.title : DEFAULT_CANVAS_TITLE,
            status: typeof canvas.status === 'string' ? canvas.status : 'active',
            revision: Number.isInteger(canvas.revision) && canvas.revision >= 1 ? canvas.revision : 1,
            preview: summarizeCanvasGraph(graph),
            lastOpenedAt: typeof canvas.lastOpenedAt === 'string' ? canvas.lastOpenedAt : null,
            createdAt: typeof canvas.createdAt === 'string' ? canvas.createdAt : null,
            updatedAt: typeof canvas.updatedAt === 'string' ? canvas.updatedAt : null,
            graph,
          };
        })
    : [];

  return {
    version: 1,
    canvases,
    runs: Array.isArray(parsed && parsed.runs) ? parsed.runs.filter(isRecord) : [],
  };
}

/** 列表排序：updatedAt 倒序，无值时回退 createdAt */
function sortCanvases(canvases) {
  return [...canvases].sort((a, b) => {
    const left = new Date(b.updatedAt || b.createdAt || 0).getTime();
    const right = new Date(a.updatedAt || a.createdAt || 0).getTime();
    return left - right;
  });
}

/** 列表接口只回摘要，不带完整 graph，避免大画布拖垮传输 */
function toSummary(canvas) {
  return {
    id: canvas.id,
    title: canvas.title,
    status: canvas.status,
    revision: canvas.revision,
    preview: canvas.preview,
    lastOpenedAt: canvas.lastOpenedAt,
    createdAt: canvas.createdAt,
    updatedAt: canvas.updatedAt,
  };
}

/**
 * 创建画布存储。
 * @param {{ dataDir?: string }} [options] dataDir 缺省回落到 HOYA_DATA_DIR
 */
function createCanvasStore(options = {}) {
  const dataDir = options.dataDir || getDataDir();
  const canvasDir = path.join(dataDir, 'canvas');
  const dbFile = path.join(canvasDir, 'open-canvas-db.json');
  const uploadsDir = path.join(canvasDir, 'uploads');
  const uploadDirs = {
    images: path.join(uploadsDir, 'images'),
    videos: path.join(uploadsDir, 'videos'),
    audio: path.join(uploadsDir, 'audio'),
  };

  /** 内存缓存，避免每次请求都读盘 */
  let cache = null;
  /** 写入串行队列：保证 read-modify-write 不交叉 */
  let writeChain = Promise.resolve();

  function ensureDirs() {
    fs.mkdirSync(canvasDir, { recursive: true });
    for (const dir of Object.values(uploadDirs)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  function ensureDbFile() {
    ensureDirs();
    if (!fs.existsSync(dbFile)) {
      writeDbSync(createEmptyDb());
    }
  }

  /** 原子写：临时文件 + rename */
  function writeDbSync(db) {
    ensureDirs();
    const tempFile = `${dbFile}.${process.pid}.${Date.now()}.tmp`;
    try {
      fs.writeFileSync(tempFile, JSON.stringify(db, null, 2), 'utf-8');
      fs.renameSync(tempFile, dbFile);
    } catch (e) {
      // 失败时清理临时文件，避免残留
      try {
        if (fs.existsSync(tempFile)) fs.unlinkSync(tempFile);
      } catch {}
      console.error('open-canvas-db.json 写入失败:', e.message);
      throw e;
    }
  }

  function readDb() {
    if (cache) return cache;
    try {
      const raw = JSON.parse(fs.readFileSync(dbFile, 'utf-8'));
      cache = normalizeDb(raw);
    } catch {
      cache = createEmptyDb();
    }
    return cache;
  }

  /**
   * 串行化的 read-modify-write。
   * @param {(db: object) => any} updater
   * @returns {Promise<any>} updater 的返回值
   */
  function updateDb(updater) {
    const run = writeChain.then(async () => {
      const db = readDb();
      const result = await updater(db);
      cache = db;
      writeDbSync(db);
      return result;
    });
    // 单个请求失败不能拖垮后续队列
    writeChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /* ---------------- 画布文档 ---------------- */

  function listCanvases() {
    return sortCanvases(readDb().canvases).map(toSummary);
  }

  function findCanvasById(id) {
    return readDb().canvases.find((item) => item.id === id) || null;
  }

  function createCanvas(title) {
    return updateDb((db) => {
      const canvas = createCanvasDocument(title);
      db.canvases.unshift(canvas);
      return canvas;
    });
  }

  function touchCanvasOpenedAt(id) {
    return updateDb((db) => {
      const canvas = db.canvases.find((item) => item.id === id) || null;
      if (!canvas) return null;
      canvas.lastOpenedAt = nowIso();
      return canvas;
    });
  }

  function renameCanvas(id, title) {
    return updateDb((db) => {
      const canvas = db.canvases.find((item) => item.id === id) || null;
      if (!canvas) return null;
      canvas.title = title;
      canvas.updatedAt = nowIso();
      return canvas;
    });
  }

  /** 删除画布并级联清理其 runs；列表空时补一张空白画布（对齐 open-canvas 行为） */
  function deleteCanvas(id) {
    return updateDb((db) => {
      const nextCanvases = db.canvases.filter((item) => item.id !== id);
      const deleted = nextCanvases.length !== db.canvases.length;
      if (!deleted) return false;
      db.canvases = nextCanvases;
      db.runs = db.runs.filter((item) => item.canvasId !== id);
      if (db.canvases.length === 0) {
        db.canvases.push(createCanvasDocument());
      }
      return true;
    });
  }

  /**
   * 带乐观锁的图保存。
   * @returns {Promise<null | {ok: false, canvas: object} | {ok: true, canvas: object}>}
   *   null 表示画布不存在；ok=false 表示 revision 冲突
   */
  function updateCanvasGraph({ id, revision, graph }) {
    return updateDb((db) => {
      const canvas = db.canvases.find((item) => item.id === id) || null;
      if (!canvas) return null;
      if (canvas.revision !== revision) return { ok: false, canvas };
      const nextUpdatedAt = nowIso();
      canvas.graph = graph;
      canvas.preview = summarizeCanvasGraph(graph);
      canvas.revision += 1;
      canvas.updatedAt = nextUpdatedAt;
      return { ok: true, canvas };
    });
  }

  /* ---------------- runs（阶段 2 执行节点的扩展位） ---------------- */

  function findRun({ canvasId, runId }) {
    return readDb().runs.find((item) => item.canvasId === canvasId && item.id === runId) || null;
  }

  function createRun(run) {
    return updateDb((db) => {
      const now = nowIso();
      const nextRun = { ...run, id: randomId(), createdAt: now, updatedAt: now };
      db.runs.unshift(nextRun);
      return nextRun;
    });
  }

  function updateRun({ canvasId, runId, patch }) {
    return updateDb((db) => {
      const run = db.runs.find((item) => item.canvasId === canvasId && item.id === runId) || null;
      if (!run) return null;
      Object.assign(run, patch || {}, { updatedAt: nowIso() });
      return run;
    });
  }

  /* ---------------- 媒体上传 ---------------- */

  /**
   * 保存上传的媒体文件。
   * @param {{ kind: string, filename: string, buffer: Buffer }} input
   * @returns {{ url: string, assetId: string, mimeType: string, size: number, storedName: string }}
   */
  function saveUpload({ kind, filename, buffer }) {
    if (!Object.prototype.hasOwnProperty.call(uploadDirs, kind)) {
      throw new Error('不支持的媒体类型');
    }

    const rawExt = path.extname(String(filename || '')).toLowerCase();
    const ext = MEDIA_EXT_WHITELIST[kind].has(rawExt) ? rawExt : '';
    if (!ext) {
      throw new Error(`不支持的文件类型：${rawExt || '(无扩展名)'}`);
    }

    const size = Buffer.isBuffer(buffer) ? buffer.length : 0;
    const maxBytes = MAX_UPLOAD_BYTES[kind];
    if (size <= 0) throw new Error('文件内容为空');
    if (size > maxBytes) {
      throw new Error(`文件超过 ${Math.round(maxBytes / 1024 / 1024)}MB 上限`);
    }

    ensureDirs();
    // 文件名由服务端生成，不透传用户提供的名字（防目录穿越 / 非法字符）
    const storedName = `${Date.now()}_${randomId().replace(/-/g, '').slice(0, 12)}${ext}`;
    const target = path.join(uploadDirs[kind], storedName);
    fs.writeFileSync(target, buffer);

    return {
      url: `/data/canvas/uploads/${kind}/${storedName}`,
      assetId: storedName,
      mimeType: MIME_BY_EXT[ext] || 'application/octet-stream',
      size,
      storedName,
    };
  }

  /** 删除画布时清理其媒体文件，避免 uploads 目录无限膨胀 */
  function deleteUploadsForUrls(urls) {
    let removed = 0;
    for (const url of urls || []) {
      const match = /^\/data\/canvas\/uploads\/(images|videos|audio)\/([A-Za-z0-9_\-.]+)$/.exec(
        String(url || ''),
      );
      if (!match) continue;
      const dir = uploadDirs[match[1]];
      // 双重校验：文件名必须是目录下的直接子文件
      const filePath = path.join(dir, path.basename(match[2]));
      if (!filePath.startsWith(dir + path.sep)) continue;
      try {
        if (fs.existsSync(filePath)) {
          fs.unlinkSync(filePath);
          removed += 1;
        }
      } catch {}
    }
    return removed;
  }

  /** 从画布 graph 中收集所有本地媒体 URL */
  function collectMediaUrls(canvas) {
    const urls = [];
    for (const node of (canvas && canvas.graph && canvas.graph.nodes) || []) {
      const data = isRecord(node.data) ? node.data : {};
      for (const key of ['image', 'video', 'audio']) {
        if (isRecord(data[key]) && typeof data[key].url === 'string') {
          urls.push(data[key].url);
        }
      }
    }
    return urls;
  }

  ensureDbFile();

  return {
    dataDir,
    canvasDir,
    dbFile,
    uploadsDir,
    uploadDirs,
    // 路径与校验工具，供 canvas-api.cjs 复用
    parseCanvasGraphPayload,
    normalizeCanvasGraph,
    summarizeCanvasGraph,
    toSummary,
    sortCanvases,
    mediaKinds: Object.keys(uploadDirs),
    maxUploadBytes: MAX_UPLOAD_BYTES,
    ensureDirs,
    listCanvases,
    findCanvasById,
    createCanvas,
    touchCanvasOpenedAt,
    renameCanvas,
    deleteCanvas,
    updateCanvasGraph,
    findRun,
    createRun,
    updateRun,
    saveUpload,
    deleteUploadsForUrls,
    collectMediaUrls,
  };
}

module.exports = {
  createCanvasStore,
  createEmptyCanvasGraph,
  normalizeCanvasGraph,
  summarizeCanvasGraph,
  parseCanvasGraphPayload,
  validateCanvasGraph,
  detectCanvasGraphCycle,
  CANVAS_GRAPH_LIMITS,
};