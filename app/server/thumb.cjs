/** 列表用缩略图：按需生成并磁盘缓存 */
const fs = require('fs');
const path = require('path');

let sharp;
function getSharp() {
  if (!sharp) sharp = require('sharp');
  return sharp;
}

function createThumbService({ dataDir, imgDir, thumbDir }) {
  fs.mkdirSync(thumbDir, { recursive: true });

  function resolveSrc(relUrl) {
    const s = String(relUrl || '');
    if (!s.startsWith('/data/images/')) return null;
    const filePath = path.join(dataDir, s.replace(/^\/data\//, ''));
    if (!filePath.startsWith(imgDir) || !fs.existsSync(filePath)) return null;
    return filePath;
  }

  function thumbPathFor(relUrl, maxEdge) {
    const base = path.basename(String(relUrl));
    const stem = base.replace(/\.[^.]+$/, '').replace(/[^\w.\-]+/g, '_');
    return path.join(thumbDir, `${stem}.${maxEdge}.webp`);
  }

  async function ensureThumb(relUrl, maxEdge = 512) {
    const edge = Math.min(1280, Math.max(64, Number(maxEdge) || 512));
    const src = resolveSrc(relUrl);
    if (!src) throw new Error('源图不存在');
    const out = thumbPathFor(relUrl, edge);
    if (fs.existsSync(out)) return out;
    await getSharp()(src)
      .rotate()
      .resize({ width: edge, height: edge, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 72 })
      .toFile(out);
    return out;
  }

  /** 保存原图后预热常用尺码（不阻塞主流程） */
  function warmThumbs(relUrl) {
    for (const edge of [256, 512]) {
      ensureThumb(relUrl, edge).catch(() => {});
    }
  }

  function removeThumbsForImageUrls(urls) {
    for (const u of urls || []) {
      if (!String(u).startsWith('/data/images/')) continue;
      const base = path.basename(String(u)).replace(/\.[^.]+$/, '').replace(/[^\w.\-]+/g, '_');
      try {
        for (const f of fs.readdirSync(thumbDir)) {
          if (f.startsWith(base + '.')) {
            try {
              fs.unlinkSync(path.join(thumbDir, f));
            } catch {}
          }
        }
      } catch {}
    }
  }

  return { ensureThumb, warmThumbs, removeThumbsForImageUrls, resolveSrc };
}

module.exports = { createThumbService };
