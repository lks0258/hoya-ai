// 智能压缩：保持分辨率，目标 ≤10MB（对齐 TinyPNG 思路）
const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFile } = require('child_process')
const { promisify } = require('util')

const execFileAsync = promisify(execFile)
const MAX_BYTES = 10 * 1024 * 1024

let sharp
function getSharp() {
  if (!sharp) sharp = require('sharp')
  return sharp
}

function normalizeExt(ext) {
  const e = String(ext || 'png').toLowerCase().replace('jpeg', 'jpg')
  return e === 'jpg' ? 'jpg' : e === 'webp' ? 'webp' : 'png'
}

async function oxipngOptimize(buf) {
  try {
    const oxipngPath = require('oxipng-bin')
    const tmpIn = path.join(os.tmpdir(), `hoya-oxi-in-${Date.now()}.png`)
    const tmpOut = path.join(os.tmpdir(), `hoya-oxi-out-${Date.now()}.png`)
    fs.writeFileSync(tmpIn, buf)
    await execFileAsync(oxipngPath, ['-o', '4', '--strip', 'safe', '-out', tmpOut, tmpIn])
    const out = fs.readFileSync(tmpOut)
    fs.unlinkSync(tmpIn)
    fs.unlinkSync(tmpOut)
    return out.length < buf.length ? out : buf
  } catch {
    return buf
  }
}

async function pngquantAtQuality(inputBuf, qMin, qMax) {
  const pngquantPath = require('pngquant-bin')
  const tmpIn = path.join(os.tmpdir(), `hoya-pq-in-${Date.now()}.png`)
  const tmpOut = path.join(os.tmpdir(), `hoya-pq-out-${Date.now()}.png`)
  try {
    fs.writeFileSync(tmpIn, inputBuf)
    await execFileAsync(pngquantPath, [
      `--quality=${qMin}-${qMax}`,
      '--speed', '1',
      '--force',
      '--output', tmpOut,
      tmpIn,
    ])
    if (!fs.existsSync(tmpOut)) return null
    let out = fs.readFileSync(tmpOut)
    out = await oxipngOptimize(out)
    return out
  } catch {
    return null
  } finally {
    try { fs.unlinkSync(tmpIn) } catch {}
    try { fs.unlinkSync(tmpOut) } catch {}
  }
}

async function compressPng(inputBuf) {
  const tiers = [[85, 95], [75, 85], [65, 75], [55, 65], [45, 55], [35, 45]]
  let best = null
  for (const [lo, hi] of tiers) {
    const out = await pngquantAtQuality(inputBuf, lo, hi)
    if (!out) continue
    if (!best || out.length < best.length) best = out
    if (out.length <= MAX_BYTES) return { buffer: out, ext: 'png' }
  }
  return best ? { buffer: best, ext: 'png' } : null
}

async function compressJpegBinary(inputBuf, asWebp = false) {
  const s = getSharp()
  let lo = 35
  let hi = 95
  let best = null
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const out = asWebp
      ? await s(inputBuf).webp({ quality: mid, effort: 6 }).toBuffer()
      : await s(inputBuf).jpeg({ quality: mid, mozjpeg: true }).toBuffer()
    if (out.length <= MAX_BYTES) {
      best = out
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  if (best) return { buffer: best, ext: asWebp ? 'webp' : 'jpg' }
  const fallback = asWebp
    ? await s(inputBuf).webp({ quality: 35, effort: 6 }).toBuffer()
    : await s(inputBuf).jpeg({ quality: 35, mozjpeg: true }).toBuffer()
  return fallback.length < inputBuf.length ? { buffer: fallback, ext: asWebp ? 'webp' : 'jpg' } : null
}

async function compressWebp(inputBuf) {
  return compressJpegBinary(inputBuf, true)
}

/**
 * @param {Buffer} inputBuf
 * @param {string} extHint - png | jpg | jpeg | webp
 * @returns {Promise<{ buffer: Buffer, ext: string, compressed: boolean, originalBytes: number }>}
 */
async function compressToLimit(inputBuf, extHint) {
  const originalBytes = inputBuf.length
  if (originalBytes <= MAX_BYTES) {
    return { buffer: inputBuf, ext: normalizeExt(extHint), compressed: false, originalBytes }
  }

  const s = getSharp()
  let format = normalizeExt(extHint)
  try {
    const meta = await s(inputBuf).metadata()
    if (meta.format) format = normalizeExt(meta.format)
  } catch { /* keep hint */ }

  console.log(`图片 ${(originalBytes / 1024 / 1024).toFixed(1)}MB，开始压缩（保持分辨率）…`)

  let result = null
  if (format === 'png') result = await compressPng(inputBuf)
  else if (format === 'webp') result = await compressWebp(inputBuf)
  else result = await compressJpegBinary(inputBuf, false)

  if (result && result.buffer.length <= MAX_BYTES) {
    console.log(`压缩完成：${(originalBytes / 1024 / 1024).toFixed(1)}MB → ${(result.buffer.length / 1024 / 1024).toFixed(1)}MB`)
    return { ...result, compressed: true, originalBytes }
  }

  // PNG / WebP 仍超限：转高质量 JPEG（尺寸不变）
  if (!result || result.buffer.length > MAX_BYTES) {
    const jpeg = await compressJpegBinary(inputBuf, false)
    if (jpeg && jpeg.buffer.length <= MAX_BYTES) {
      console.log(`转 JPEG 压缩完成：${(originalBytes / 1024 / 1024).toFixed(1)}MB → ${(jpeg.buffer.length / 1024 / 1024).toFixed(1)}MB`)
      return { ...jpeg, compressed: true, originalBytes }
    }
    if (jpeg && (!result || jpeg.buffer.length < result.buffer.length)) result = jpeg
  }

  if (result && result.buffer.length < originalBytes) {
    const mb = (result.buffer.length / 1024 / 1024).toFixed(1)
    console.warn(`已尽力压缩至 ${mb}MB，仍略高于 10MB 上限`)
    return { ...result, compressed: true, originalBytes }
  }

  return { buffer: inputBuf, ext: format, compressed: false, originalBytes }
}

module.exports = { compressToLimit, MAX_BYTES }
