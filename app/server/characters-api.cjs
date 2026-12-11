/**
 * characters-api.cjs — v3.1 角色一致性库（独立模块，mount 接入 index.cjs）
 *
 * 数据布局（沿用 records.json 的 JSON 文件模式）：
 *   data/characters.json          # 角色卡索引数组
 *   data/characters/{charId}/     # 定妆参考图文件
 *
 * 角色卡：{ id, name, refs[], refNames[], promptAnchor, notes, defaultModel, createdAt }
 * - refs 为 /data/characters/{id}/xxx.png 的 URI，toPureBase64 / refUriToDataUrlOrHttp
 *   均可按 /data/ 前缀读取本地文件，生图链路零改动兼容
 * - 生图时 index.cjs 在 /api/generate 入口按 characterId 注入 refs + 锚点词
 */
const express = require('express');
const fs = require('fs');
const path = require('path');

/** 每个角色最多定妆图张数（gpt/nano 参考图上限内） */
const MAX_REFS = 8;
const ALLOWED_EXT = new Set(['png', 'jpg', 'webp', 'gif']);

/** 后台延迟删除：Windows 下杀毒/索引服务可能锁文件数秒，异步重试最长 ~15s */
const rmDeferred = (target) => {
  const attempt = (n) => {
    try {
      fs.rmSync(target, { recursive: true, force: true });
      if (n > 0) console.log(`[characters] 延迟删除成功（第 ${n + 1} 次尝试）: ${path.basename(target)}`);
    } catch (e) {
      if (n < 8) setTimeout(() => attempt(n + 1), 2000);
      else console.error(`[characters] 延迟删除放弃: ${target} → ${e.message}（下次启动 sweepOrphans 清扫）`);
    }
  };
  attempt(0);
};

function createCharactersStore(dataDir) {
  const root = path.join(dataDir, 'characters');
  const indexFile = path.join(dataDir, 'characters.json');
  fs.mkdirSync(root, { recursive: true });
  if (!fs.existsSync(indexFile)) fs.writeFileSync(indexFile, '[]');

  const readIndex = () => {
    try {
      const list = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  };
  const writeIndex = (list) => fs.writeFileSync(indexFile, JSON.stringify(list, null, 2));
  const find = (id) => readIndex().find((c) => c && c.id === id) || null;
  const charDir = (id) => path.join(root, String(id).replace(/[^\w-]/g, ''));
  const save = (card) => {
    const list = readIndex();
    const i = list.findIndex((c) => c.id === card.id);
    if (i >= 0) list[i] = card;
    else list.push(card);
    writeIndex(list);
    return card;
  };

  /** 启动清扫：删除索引中已不存在的孤儿角色目录 */
  const sweepOrphans = () => {
    try {
      const ids = new Set(readIndex().map((c) => c.id));
      for (const name of fs.readdirSync(root)) {
        if (!ids.has(name)) {
          try { fs.rmSync(path.join(root, name), { recursive: true, force: true }); } catch { /* 占用中下次启动再清 */ }
        }
      }
    } catch { /* 目录不存在等，忽略 */ }
  };
  sweepOrphans();

  return { root, indexFile, readIndex, writeIndex, find, charDir, save };
}

function mountCharactersApi(app, { dataDir }) {
  const store = createCharactersStore(dataDir);

  // 角色定妆图静态托管（SPA 兜底路由之前挂载）
  app.use('/data/characters', express.static(store.root, { maxAge: 0 }));

  /** 角色卡列表（新创建的在前） */
  app.get('/api/characters', (_req, res) => {
    res.json(store.readIndex().sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)));
  });

  /** 新建角色卡 */
  app.post('/api/characters', (req, res) => {
    const name = String(req.body?.name || '').trim();
    if (!name) return res.status(400).json({ error: '角色名不能为空' });
    const id = 'char-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    fs.mkdirSync(store.charDir(id), { recursive: true });
    const card = {
      id,
      name,
      promptAnchor: String(req.body?.promptAnchor || '').trim(),
      notes: String(req.body?.notes || '').trim(),
      defaultModel: String(req.body?.defaultModel || '').trim() || undefined,
      refs: [],
      refNames: [],
      createdAt: Date.now(),
    };
    store.save(card);
    res.json(card);
  });

  /** 编辑角色卡元信息（不含参考图） */
  app.patch('/api/characters/:id', (req, res) => {
    const card = store.find(req.params.id);
    if (!card) return res.status(404).json({ error: '角色不存在' });
    if (req.body?.name !== undefined) {
      const name = String(req.body.name).trim();
      if (!name) return res.status(400).json({ error: '角色名不能为空' });
      card.name = name;
    }
    for (const k of ['promptAnchor', 'notes']) {
      if (req.body?.[k] !== undefined) card[k] = String(req.body[k]).trim();
    }
    if (req.body?.defaultModel !== undefined) {
      card.defaultModel = String(req.body.defaultModel).trim() || undefined;
    }
    store.save(card);
    res.json(card);
  });

  /** 删除角色卡（连同定妆图目录） */
  app.delete('/api/characters/:id', (req, res) => {
    const list = store.readIndex();
    const i = list.findIndex((c) => c.id === req.params.id);
    if (i < 0) return res.status(404).json({ error: '角色不存在' });
    list.splice(i, 1);
    store.writeIndex(list);
    rmDeferred(store.charDir(req.params.id));
    res.json({ ok: true });
  });

  /** 上传定妆参考图（data:image base64），追加到角色卡 */
  app.post('/api/characters/:id/refs', (req, res) => {
    const card = store.find(req.params.id);
    if (!card) return res.status(404).json({ error: '角色不存在' });
    const m = String(req.body?.image || '').match(/^data:image\/(\w+);base64,(.+)$/);
    if (!m) return res.status(400).json({ error: '图片格式无效（需 data:image base64）' });
    const ext = m[1].toLowerCase().replace('jpeg', 'jpg');
    if (!ALLOWED_EXT.has(ext)) return res.status(400).json({ error: '仅支持 png/jpg/webp/gif' });
    if ((card.refs || []).length >= MAX_REFS) return res.status(400).json({ error: `定妆图最多 ${MAX_REFS} 张` });
    fs.mkdirSync(store.charDir(card.id), { recursive: true });
    const fileName = `ref-${Date.now().toString(36)}-${(card.refs || []).length + 1}.${ext}`;
    fs.writeFileSync(path.join(store.charDir(card.id), fileName), Buffer.from(m[2], 'base64'));
    const uri = `/data/characters/${card.id}/${fileName}`;
    card.refs = [...(card.refs || []), uri];
    card.refNames = [...(card.refNames || []), String(req.body?.name || `${card.name}-定妆${(card.refs || []).length}`)];
    store.save(card);
    res.json(card);
  });

  /** 删除第 idx（1 起）张定妆图 */
  app.delete('/api/characters/:id/refs/:idx', (req, res) => {
    const card = store.find(req.params.id);
    if (!card) return res.status(404).json({ error: '角色不存在' });
    const idx = Number(req.params.idx);
    if (!Number.isInteger(idx) || idx < 1 || idx > (card.refs || []).length) {
      return res.status(400).json({ error: '序号无效' });
    }
    const removed = card.refs.splice(idx - 1, 1)[0];
    if (Array.isArray(card.refNames)) card.refNames.splice(idx - 1, 1);
    rmDeferred(path.join(store.charDir(card.id), path.basename(removed)));
    store.save(card);
    res.json(card);
  });

  return { store };
}

module.exports = { mountCharactersApi, createCharactersStore, MAX_REFS };
