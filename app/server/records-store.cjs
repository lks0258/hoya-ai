/** records.json 内存缓存 + 节流落盘，减少频繁读写与 pretty-print 开销 */
const fs = require('fs');

function createRecordsStore(filePath, { flushMs = 250 } = {}) {
  let cache = null;
  let dirty = false;
  let timer = null;
  let revision = 0;

  function loadFromDisk() {
    try {
      const raw = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
      cache = Array.isArray(raw) ? raw : [];
    } catch {
      cache = [];
    }
    return cache;
  }

  function get() {
    if (!cache) loadFromDisk();
    return cache;
  }

  function getRevision() {
    return revision;
  }

  function persistNow() {
    if (!dirty || !cache) return;
    try {
      fs.writeFileSync(filePath, JSON.stringify(cache));
      dirty = false;
    } catch (e) {
      console.error('records.json 写入失败:', e.message);
    }
  }

  function schedulePersist() {
    dirty = true;
    revision += 1;
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      persistNow();
    }, flushMs);
  }

  function flush() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    persistNow();
  }

  function setAll(list) {
    cache = list;
    schedulePersist();
  }

  function update(id, patch) {
    const list = get();
    const idx = list.findIndex((r) => r.id === id);
    if (idx < 0) return null;
    const next = { ...list[idx], ...patch, updatedAt: Date.now() };
    list[idx] = next;
    schedulePersist();
    return next;
  }

  function appendImage(id, localUrl) {
    const list = get();
    const idx = list.findIndex((r) => r.id === id);
    if (idx < 0) return;
    const rec = list[idx];
    list[idx] = {
      ...rec,
      images: [...(rec.images || []), localUrl],
      updatedAt: Date.now(),
    };
    schedulePersist();
  }

  function appendImageWithOrigin(id, localUrl, originUrl) {
    const list = get();
    const idx = list.findIndex((r) => r.id === id);
    if (idx < 0) return;
    const rec = list[idx];
    list[idx] = {
      ...rec,
      images: [...(rec.images || []), localUrl],
      originUrls: [...(rec.originUrls || []), originUrl],
      updatedAt: Date.now(),
    };
    schedulePersist();
  }

  function remove(id) {
    const list = get();
    const rec = list.find((r) => r.id === id);
    setAll(list.filter((r) => r.id !== id));
    return rec || null;
  }

  function prepend(rec) {
    setAll([rec, ...get()]);
  }

  function find(id) {
    return get().find((r) => r.id === id);
  }

  // 进程退出前尽量刷盘（Electron/Node）
  const onExit = () => flush();
  process.once('exit', onExit);
  process.once('SIGINT', () => {
    flush();
  });
  process.once('SIGTERM', () => {
    flush();
  });

  loadFromDisk();

  return {
    get,
    getRevision,
    setAll,
    update,
    appendImage,
    appendImageWithOrigin,
    remove,
    prepend,
    find,
    flush,
  };
}

module.exports = { createRecordsStore };
