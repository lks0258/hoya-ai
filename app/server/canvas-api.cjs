/**
 * canvas-api.cjs — 画布 API 路由（阶段 1：CRUD + 图保存 + 上传 + 模板）
 *
 * 挂载方式（server/index.cjs）：
 *   const { mountCanvasApi } = require('./canvas-api.cjs');
 *   mountCanvasApi(app);
 *
 * 阶段 2 将在本文件扩展（不在此处留空壳）：
 *   POST /api/canvas/:id/nodes/:nodeId/execute  —— 接 hoya /api/generate
 *   GET  /api/canvas/:id/runs/:runId          —— 执行状态轮询
 *   GET  /api/media/proxy                     —— 远端媒体代理
 *
 * 响应格式对齐 open-canvas shared/lib/resp.ts：
 *   成功 { code: 0, message: 'ok', data }
 *   失败 { code: -1, message, data? }
 * 语义性错误同时给出 HTTP 状态码（404/409/400），便于前端与日志排查。
 */
const express = require('express');

const { createCanvasStore } = require('./canvas-store.cjs');

/** 对齐 shared/lib/resp.ts 的 respJson */
function respJson(res, httpStatus, code, message, data) {
  const body = data === undefined ? { code, message } : { code, message, data };
  return res.status(httpStatus).json(body);
}

function respData(res, data) {
  return respJson(res, 200, 0, 'ok', data);
}

function respErr(res, httpStatus, message, data) {
  return respJson(res, httpStatus, -1, message, data);
}

/** 统一捕获 async handler 的异常，避免进程因未处理的 rejection 崩溃 */
function wrap(handler) {
  return (req, res, next) => {
    Promise.resolve(handler(req, res, next)).catch(next);
  };
}

/** 画布 id 合法性：open-canvas 使用 randomUUID，这里放宽为安全字符集 */
function isValidCanvasId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(id);
}

/**
 * 挂载画布 API 与 uploads 静态目录。
 * @param {import('express').Express} app hoya 主服务
 * @param {{ dataDir?: string, store?: object }} [options]
 * @returns {object} store 实例，便于测试与后续阶段扩展
 */
function mountCanvasApi(app, options = {}) {
  const store = options.store || createCanvasStore({ dataDir: options.dataDir });

  const router = express.Router();

  /* ---------------- 画布列表 / 新建 ---------------- */

  /** GET /api/canvas —— 画布摘要列表（不含 graph） */
  router.get('/api/canvas', (_req, res) => {
    try {
      return respData(res, { items: store.listCanvases() });
    } catch (e) {
      console.error('画布列表读取失败:', e.message);
      return respErr(res, 500, e.message || 'list canvases failed');
    }
  });

  /** POST /api/canvas —— 新建画布，body: { title? } */
  router.post(
    '/api/canvas',
    wrap(async (req, res) => {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const rawTitle = typeof body.title === 'string' ? body.title : '';
      const canvas = await store.createCanvas(rawTitle.trim() || undefined);
      return respData(res, { canvas });
    }),
  );

  /* ---------------- 单个画布 ---------------- */

  /** GET /api/canvas/:id —— 读单个画布（含 graph），并更新 lastOpenedAt */
  router.get(
    '/api/canvas/:id',
    wrap(async (req, res) => {
      const { id } = req.params;
      if (!isValidCanvasId(id)) return respErr(res, 400, 'invalid canvas id');

      const found = store.findCanvasById(id);
      if (!found) return respErr(res, 404, 'canvas not found');

      const canvas = await store.touchCanvasOpenedAt(id);
      return respData(res, { canvas: canvas || found });
    }),
  );

  /** PATCH /api/canvas/:id —— 重命名，body: { title } */
  router.patch(
    '/api/canvas/:id',
    wrap(async (req, res) => {
      const { id } = req.params;
      if (!isValidCanvasId(id)) return respErr(res, 400, 'invalid canvas id');

      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const title = String(body.title || '').trim();
      if (!title) return respErr(res, 400, 'canvas title is required');

      const canvas = await store.renameCanvas(id, title);
      if (!canvas) return respErr(res, 404, 'canvas not found');
      return respData(res, { canvas });
    }),
  );

  /** DELETE /api/canvas/:id —— 删除画布并清理其媒体文件 */
  router.delete(
    '/api/canvas/:id',
    wrap(async (req, res) => {
      const { id } = req.params;
      if (!isValidCanvasId(id)) return respErr(res, 400, 'invalid canvas id');

      // 先取媒体 URL 用于清理，再删记录
      const found = store.findCanvasById(id);
      if (found) {
        try {
          store.deleteUploadsForUrls(store.collectMediaUrls(found));
        } catch (e) {
          // 媒体清理失败不应阻断删除
          console.error('画布媒体清理失败:', e.message);
        }
      }

      const deleted = await store.deleteCanvas(id);
      if (!deleted) return respErr(res, 404, 'canvas not found');

      return respData(res, { id, deleted: true, status: 'archived' });
    }),
  );

  /* ---------------- 图（乐观锁） ---------------- */

  /** GET /api/canvas/:id/graph —— 读图，返回 { graph, revision, updatedAt } */
  router.get(
    '/api/canvas/:id/graph',
    wrap(async (req, res) => {
      const { id } = req.params;
      if (!isValidCanvasId(id)) return respErr(res, 400, 'invalid canvas id');

      const canvas = store.findCanvasById(id);
      if (!canvas) return respErr(res, 404, 'canvas not found');

      return respData(res, {
        graph: canvas.graph,
        revision: canvas.revision,
        updatedAt: canvas.updatedAt,
      });
    }),
  );

  /**
   * PUT /api/canvas/:id/graph —— 存图
   * body: { revision: number, graph: SerializedCanvasGraph }
   * revision 不匹配 -> HTTP 409 + code -1 + 当前 revision（乐观锁）
   */
  router.put(
    '/api/canvas/:id/graph',
    wrap(async (req, res) => {
      const { id } = req.params;
      if (!isValidCanvasId(id)) return respErr(res, 400, 'invalid canvas id');

      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const revision = Number(body.revision);
      if (!Number.isInteger(revision) || revision < 1) {
        return respErr(res, 400, 'invalid_graph');
      }

      const parsedGraph = store.parseCanvasGraphPayload(body.graph);
      if (!parsedGraph.ok) {
        return respErr(res, 400, parsedGraph.code);
      }

      const result = await store.updateCanvasGraph({ id, revision, graph: parsedGraph.graph });
      if (!result) return respErr(res, 404, 'canvas_not_found');

      if (!result.ok) {
        // 409：调用方应带最新 revision 重试
        return respJson(res, 409, -1, 'revision_conflict', {
          revision: result.canvas.revision,
          updatedAt: result.canvas.updatedAt,
        });
      }

      return respData(res, {
        revision: result.canvas.revision,
        updatedAt: result.canvas.updatedAt,
      });
    }),
  );

  /* ---------------- 媒体上传 ---------------- */

  /**
   * POST /api/canvas/uploads/:kind —— kind ∈ { images, videos, audio }
   *
   * 支持两种请求形态：
   *  1. multipart/form-data，字段名 file（与 open-canvas 前端一致）
   *  2. application/json body { filename, dataBase64 }（便于无 FormData 环境）
   */
  router.post(
    '/api/canvas/uploads/:kind',
    wrap(async (req, res) => {
      const { kind } = req.params;
      if (!store.mediaKinds.includes(kind)) {
        return respErr(res, 400, `unsupported media kind: ${kind}`);
      }

      let filename = '';
      let buffer = null;
      let durationSec = null;

      const contentType = String(req.headers['content-type'] || '');

      if (contentType.includes('multipart/form-data')) {
        // express.json 不会消费 multipart，这里直接读原始流
        const parsed = await readMultipartFile(req);
        filename = parsed.filename;
        buffer = parsed.buffer;
      } else if (contentType.includes('application/json')) {
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        filename = String(body.filename || '');
        const raw = String(body.dataBase64 || body.data || '');
        if (raw) {
          const base64 = raw.includes(',') && raw.trim().startsWith('data:') ? raw.slice(raw.indexOf(',') + 1) : raw;
          buffer = Buffer.from(base64, 'base64');
        }
        const duration = Number(body.durationSec);
        durationSec = Number.isFinite(duration) && duration > 0 ? duration : null;
      } else {
        return respErr(res, 400, 'unsupported content type');
      }

      if (!buffer || buffer.length === 0) return respErr(res, 400, '文件内容为空');

      try {
        const file = store.saveUpload({ kind, filename, buffer });
        const media = {
          url: file.url,
          source: 'uploaded',
          assetId: file.assetId,
          mimeType: file.mimeType,
          size: file.size,
        };
        if (kind === 'videos') media.durationSec = durationSec;
        return respData(res, { media });
      } catch (e) {
        return respErr(res, 400, e.message || '上传失败');
      }
    }),
  );

  /* ---------------- 模板导入导出 ---------------- */

  /**
   * GET /api/canvas/:id/template —— 导出 JSON 模板
   * 模板是自包含的：去掉 id/时间戳等实例字段，便于跨机器分享。
   */
  router.get(
    '/api/canvas/:id/template',
    wrap(async (req, res) => {
      const { id } = req.params;
      if (!isValidCanvasId(id)) return respErr(res, 400, 'invalid canvas id');

      const canvas = store.findCanvasById(id);
      if (!canvas) return respErr(res, 404, 'canvas not found');

      const template = {
        version: 1,
        kind: 'open-canvas-template',
        title: canvas.title,
        exportedAt: new Date().toISOString(),
        graph: store.normalizeCanvasGraph(canvas.graph),
      };

      // 附件形式下载，同时 body 里也带上 template 方便前端直接取用
      if (String(req.query.download || '') === '1') {
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        const filename = `canvas-template-${id}.json`;
        const encoded = encodeURIComponent(filename);
        res.setHeader(
          'Content-Disposition',
          `attachment; filename="canvas-template.json"; filename*=UTF-8''${encoded}`,
        );
        return res.send(JSON.stringify(template, null, 2));
      }

      return respData(res, { template });
    }),
  );

  /**
   * POST /api/canvas/:id/template —— 导入 JSON 模板
   * body: { title?, graph }
   * 语义：基于源画布 id 新建一份副本（不覆盖原画布）。
   */
  router.post(
    '/api/canvas/:id/template',
    wrap(async (req, res) => {
      const { id } = req.params;
      if (!isValidCanvasId(id)) return respErr(res, 400, 'invalid canvas id');

      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const source = store.findCanvasById(id);
      if (!source) return respErr(res, 404, 'canvas not found');

      const payload = body.template && typeof body.template === 'object' ? body.template : body;
      const parsedGraph = store.parseCanvasGraphPayload(payload.graph);
      if (!parsedGraph.ok) return respErr(res, 400, parsedGraph.code);

      const title = String(payload.title || '').trim() || `${source.title} 副本`;

      // 新建画布并直接写入图，revision 从 1 起算
      const canvas = await store.createCanvas(title);
      const saved = await store.updateCanvasGraph({
        id: canvas.id,
        revision: canvas.revision,
        graph: parsedGraph.graph,
      });

      return respData(res, {
        canvas: saved && saved.ok ? saved.canvas : canvas,
        importedFrom: id,
      });
    }),
  );

  app.use(router);

  /**
   * 静态托管上传目录，让前端可用 URL 直接引用媒体。
   * URL 形如 /data/canvas/uploads/images/xxx.png
   */
  app.use('/data/canvas/uploads', express.static(store.uploadsDir));

  /** 阶段 2：节点执行 → 转发到 hoya /api/generate */

  /**
   * POST /api/canvas/:id/nodes/:nodeId/execute
   * body: { modelId?, prompt?, channel?, ratio? }
   * 从 graph 找节点，把 prompt/modelId 转发给 hoya 现成的 /api/generate，
   * 返回 runId（canvas runs 表内 id）+ hoya record id。
   */
  router.post(
    '/api/canvas/:id/nodes/:nodeId/execute',
    wrap(async (req, res) => {
      const { id, nodeId } = req.params;
      if (!isValidCanvasId(id)) return respErr(res, 400, 'invalid canvas id');
      const canvas = store.findCanvasById(id);
      if (!canvas) return respErr(res, 404, 'canvas not found');
      const node = canvas.graph.nodes.find((n) => n.id === nodeId);
      if (!node) return respErr(res, 404, 'node not found');

      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const prompt = String(
        body.prompt || node.data?.prompt || node.data?.plainText || ''
      ).trim();
      const modelId = String(
        body.modelId || node.data?.modelId || 'gpt-image-2'
      ).trim();
      const channel = body.channel ? String(body.channel) : undefined;

      if (!prompt) return respErr(res, 400, '节点 prompt 为空');

      const port = Number(req.socket.localPort) || 18989;
      let genJson;
      try {
        const genRes = await fetch(`http://127.0.0.1:${port}/api/generate`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            modelId,
            modelName: modelId,
            prompt,
            count: 1,
            channel,
            ratio: body.ratio ? String(body.ratio) : undefined,
          }),
        });
        genJson = await genRes.json();
        if (!genRes.ok || genJson.error) {
          return respErr(res, 502, genJson.error || 'hoya generate failed');
        }
      } catch (e) {
        return respErr(res, 502, '调用 hoya /api/generate 失败: ' + e.message);
      }

      const run = store.createRun({
        canvasId: id,
        nodeId,
        nodeType: node.type,
        modelId,
        prompt,
        hoyaRecordId: genJson.id,
        status: genJson.status || 'generating',
      });

      return respData(res, { run: { ...run, hoyaRecord: genJson } });
    })
  );

  /**
   * GET /api/canvas/:id/runs/:runId
   * 轮询 run 状态；自动从 hoya /api/records/poll 同步 status/images。
   */
  router.get(
    '/api/canvas/:id/runs/:runId',
    wrap(async (req, res) => {
      const { id, runId } = req.params;
      if (!isValidCanvasId(id)) return respErr(res, 400, 'invalid canvas id');
      const run = store.findRun({ canvasId: id, runId });
      if (!run) return respErr(res, 404, 'run not found');

      const port = Number(req.socket.localPort) || 18989;
      let hoyaRec = null;
      if (run.hoyaRecordId) {
        try {
          const pollRes = await fetch(
            `http://127.0.0.1:${port}/api/records/poll?ids=${encodeURIComponent(run.hoyaRecordId)}`
          );
          const pollJson = await pollRes.json();
          hoyaRec = Array.isArray(pollJson) ? pollJson[0] : (pollJson?.records?.[0] || null);
        } catch (e) {
          // 轮询失败不阻断，返回旧状态
        }
      }

      if (hoyaRec && hoyaRec.id && hoyaRec.status !== run.status) {
        store.updateRun({
          canvasId: id,
          runId,
          patch: {
            status: hoyaRec.status,
            images: hoyaRec.images || [],
            error: hoyaRec.error,
          },
        });
      }

      const fresh = store.findRun({ canvasId: id, runId });
      return respData(res, { run: fresh, hoyaRecord: hoyaRec });
    })
  );

  return store;
}

/**
 * 极简 multipart/form-data 解析：只取第一个文件字段。
 * 不引入额外依赖（multer 会增加 asar 体积），画布上传场景足够。
 * @param {import('express').Request} req
 * @returns {Promise<{ filename: string, buffer: Buffer }>}
 */
function readMultipartFile(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let filename = '';

    req.on('data', (chunk) => {
      size += chunk.length;
      // 硬上限 200MB，防止内存打爆；具体类型上限在 saveUpload 内再校验
      if (size > 200 * 1024 * 1024) {
        reject(new Error('文件超过 200MB 上限'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('error', reject);

    req.on('end', () => {
      try {
        const buf = Buffer.concat(chunks);
        const boundary = extractBoundary(req.headers['content-type']);
        if (!boundary) return reject(new Error('缺少 multipart boundary'));
        const result = sliceFileSegment(buf, boundary);
        if (!result) return reject(new Error('未找到文件字段'));
        filename = result.filename;
        resolve({ filename, buffer: result.buffer });
      } catch (e) {
        reject(e);
      }
    });
  });
}

function extractBoundary(contentType) {
  const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(String(contentType || ''));
  if (!match) return '';
  return `--${(match[1] || match[2] || '').trim()}`;
}

/** 在 multipart 原始字节中切出第一个文件段 */
function sliceFileSegment(buf, boundary) {
  const boundaryBuf = Buffer.from(boundary);
  let searchFrom = 0;

  while (searchFrom < buf.length) {
    const start = buf.indexOf(boundaryBuf, searchFrom);
    if (start < 0) return null;
    searchFrom = start + boundaryBuf.length;

    const headerEnd = buf.indexOf('\r\n\r\n', start);
    if (headerEnd < 0) return null;

    const rawHeaders = buf.slice(start + boundaryBuf.length, headerEnd).toString('utf-8');
    const filenameMatch = /filename="([^"]*)"/i.exec(rawHeaders);
    if (!filenameMatch) continue;

    const contentStart = headerEnd + 4;
    const nextBoundary = buf.indexOf(boundaryBuf, contentStart);
    if (nextBoundary < 0) return null;

    // 去掉分隔符前的 CRLF
    let contentEnd = nextBoundary;
    if (contentEnd >= 2 && buf[contentEnd - 2] === 0x0d && buf[contentEnd - 1] === 0x0a) {
      contentEnd -= 2;
    }

    return {
      filename: sanitizeUploadFilename(filenameMatch[1]),
      buffer: buf.slice(contentStart, contentEnd),
    };
  }

  return null;
}

/** 只取文件名主体，剥离客户端可能带上的相对路径 */
function sanitizeUploadFilename(name) {
  const normalized = String(name || '').replace(/\\/g, '/');
  const base = normalized.slice(normalized.lastIndexOf('/') + 1);
  return base.replace(/[\u0000-\u001f\u007f]/g, '').trim();
}

module.exports = { mountCanvasApi, respData, respErr, respJson };