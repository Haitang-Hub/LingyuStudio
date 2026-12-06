/**
 * 图片不可逆遮盖（浏览器环境移植自旧 core/imageredact.js）
 *
 * 与 PDF 扫描件共用同一套 OCR 与定位逻辑（OCR 走 Tauri 命令）：
 *  - RapidOCR 识别图片文字与像素框 → detect() 命中 → 画不透明黑框
 *  - canvas 重新编码输出，原始 EXIF / 元数据全部丢失，不可逆、不写 vault
 *  - JPEG 输出用 jpeg-js 全分辨率（4:4:4）编码，避免色度抽样搅乱扫描底色；
 *    源 ICC 色彩配置透传，保持查看器中的色彩基调一致
 */
import * as jpeg from 'jpeg-js'
import { detect } from './detector'
import { collectEntities } from './entities'
import { residualCheckDetailed } from './residual'
import * as pdfflow from './pdfflow'
import { redactedPathOf } from './pdfredact'
import { basename, dirname, extOf, join } from './paths'
import { bytesToBase64, ocrRecognize, readBytes, removeFile, writeBytes } from './tauri-io'

export const IMAGE_EXTS = new Set(['jpg', 'jpeg', 'png', 'webp', 'bmp', 'gif', 'tif', 'tiff'])

export function isImage(filePath: string): boolean {
  return IMAGE_EXTS.has(extOf(String(filePath)))
}

/** OCR 文本 → 检测流（pdfflow）：块内剥空格、字符框块内等宽内插 */
function ocrTextWithBoxes(blocks: any[]) {
  return pdfflow.buildFlowFromBlocks(blocks)
}

/** 命中区间 → 像素区域：跨块命中按行拆分（并集会横盖整行） */
function boxesFromHits(hits: any, chars: any) {
  return pdfflow.boxesFromHits(hits, chars)
}

/** 命中区域绘制：矩形组合并填充；quad 组按扫掠四边形外扩后多边形填充 */
function drawRedactBoxes(ctx: CanvasRenderingContext2D, groups: any[], padding: number) {
  const rects: any[] = []
  const quads: any[] = []
  for (const g of groups || []) {
    if (Array.isArray((g as any).quad)) quads.push((g as any).quad)
    else rects.push(g)
  }
  ctx.fillStyle = '#000000'
  for (const b of mergeBoxes(rects, padding)) {
    ctx.fillRect(b.x1, b.y1, b.x2 - b.x1, b.y2 - b.y1)
  }
  for (const q of quads) {
    const poly = pdfflow.expandQuad(q, padding)
    ctx.beginPath()
    poly.forEach((p: any, i: number) => (i ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1])))
    ctx.closePath()
    ctx.fill()
  }
}

/** padding 扩展并合并同行重叠框 */
function mergeBoxes(boxes: any[], padding: number) {
  const padded = boxes.map((b) => ({
    x1: b.x1 - padding, y1: b.y1 - padding,
    x2: b.x2 + padding, y2: b.y2 + padding,
  }))
  const out: any[] = []
  for (const b of padded) {
    let merged = false
    for (let i = 0; i < out.length; i++) {
      const a = out[i]
      const hA = a.y2 - a.y1, hB = b.y2 - b.y1
      const yOverlap = Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1)
      const xOverlap = Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1)
      const sameLine = yOverlap > Math.min(hA, hB) * 0.6
      const nearOnX = xOverlap >= -padding * 2
      if (sameLine && nearOnX) {
        out[i] = {
          x1: Math.min(a.x1, b.x1), y1: Math.min(a.y1, b.y1),
          x2: Math.max(a.x2, b.x2), y2: Math.max(a.y2, b.y2),
        }
        merged = true
        break
      }
    }
    if (!merged) out.push(b)
  }
  return out
}

/** 依据原图后缀选择输出编码：照片类统一 JPEG（去元数据且体积小），PNG 保真 */
function outputEncoding(filePath: string) {
  const ext = extOf(String(filePath))
  if (ext === 'png') return { ext: 'png', type: 'image/png', quality: undefined }
  return { ext: ext === 'jpeg' ? 'jpeg' : 'jpg', type: 'image/jpeg', quality: 0.92 }
}

const ICC_MARKER = 'ICC_PROFILE'

/**
 * 提取 JPEG 内嵌的 ICC 色彩配置（APP2，支持多段拼接）。
 * 扫描仪 ICC 决定查看器的色彩基调，重编码若不透传，产物会整体偏色。无 ICC 返回 null。
 */
export function extractJpegIcc(buf: Uint8Array): Uint8Array | null {
  if (!buf || buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  const chunks: (Uint8Array | undefined)[] = []
  let count = -1
  let i = 2
  while (i + 3 < buf.length) {
    if (buf[i] !== 0xff) { i++; continue }
    const m = buf[i + 1]
    if (m === 0xd9 || m === 0xda) break // EOI / SOS 之后不再有头部段
    if (m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue }
    const len = view.getUint16(i + 2)
    if (m === 0xe2 && len >= 31 && latin1(buf, i + 4, 11) === ICC_MARKER) {
      // 段数据布局：ICC_PROFILE\0(12B) + 段序号(1B) + 总段数(1B) + 数据
      const idx = buf[i + 16]
      const cnt = buf[i + 17]
      if (cnt > 0 && idx >= 1 && idx <= cnt) {
        if (count < 0) count = cnt
        chunks[idx - 1] = buf.slice(i + 18, i + 2 + len)
      }
    }
    i += 2 + len
  }
  if (count > 0 && chunks.length === count && chunks.every(Boolean)) {
    return concatBytes(chunks as Uint8Array[])
  }
  return null
}

/** 每个 APP2 ICC 段的最大数据长度（段长上限 65535，扣除长度字段与段头） */
const ICC_CHUNK_MAX = 65535 - 2 - (2 + ICC_MARKER.length + 2)

/**
 * 把 ICC 以 APP2 段写入 JPEG：置于 APP0 之后，并去掉编码器自带的通用 ICC。
 * 源像素未经色彩变换，沿用源 ICC 才能呈现与原图一致的基调。
 */
export function embedJpegIcc(jpegBytes: Uint8Array, icc: Uint8Array): Uint8Array {
  if (!icc || jpegBytes[0] !== 0xff || jpegBytes[1] !== 0xd8) return jpegBytes
  const view = new DataView(jpegBytes.buffer, jpegBytes.byteOffset, jpegBytes.byteLength)
  const segs: Uint8Array[] = []
  for (let off = 0; off < icc.length; off += ICC_CHUNK_MAX) {
    const data = icc.slice(off, off + ICC_CHUNK_MAX)
    const head = latin1Bytes(ICC_MARKER + '\0')
    const seg = new Uint8Array(2 + 2 + head.length + 2 + data.length)
    seg[0] = 0xff; seg[1] = 0xe2
    new DataView(seg.buffer).setUint16(2, seg.length - 2)
    seg.set(head, 4)
    seg[4 + head.length] = off / ICC_CHUNK_MAX + 1
    seg[5 + head.length] = Math.ceil(icc.length / ICC_CHUNK_MAX)
    seg.set(data, 6 + head.length)
    segs.push(seg)
  }
  const out: Uint8Array[] = [jpegBytes.slice(0, 2)] // SOI
  let i = 2
  let inserted = false
  while (i + 3 < jpegBytes.length) {
    if (jpegBytes[i] !== 0xff) { i++; continue }
    const m = jpegBytes[i + 1]
    if (m === 0xd9 || m === 0xda) { out.push(jpegBytes.slice(i)); break } // EOI/SOS 及其后原样保留
    if (m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { out.push(jpegBytes.slice(i, i + 2)); i += 2; continue }
    const len = view.getUint16(i + 2)
    // 丢掉编码器自带的通用 ICC 段，避免与源 ICC 冲突
    if (m === 0xe2 && latin1(jpegBytes, i + 4, 11) === ICC_MARKER) {
      i += 2 + len
      continue
    }
    out.push(jpegBytes.slice(i, i + 2 + len))
    i += 2 + len
    // APP0 之后插入源 ICC
    if (!inserted && m === 0xe0) {
      inserted = true
      out.push(...segs)
    }
  }
  if (!inserted) out.splice(1, 0, ...segs)
  return concatBytes(out)
}

function latin1(buf: Uint8Array, start: number, len: number): string {
  let s = ''
  for (let i = 0; i < len && start + i < buf.length; i++) s += String.fromCharCode(buf[start + i])
  return s
}

function latin1Bytes(s: string): Uint8Array {
  const out = new Uint8Array(s.length)
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff
  return out
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((a, b) => a + b.length, 0)
  const out = new Uint8Array(total)
  let off = 0
  for (const p of parts) { out.set(p, off); off += p.length }
  return out
}

async function runOcr(imageBytes: Uint8Array): Promise<any[]> {
  try {
    const res = await ocrRecognize(bytesToBase64(imageBytes))
    if (res.code === 101) return []
    if (res.code !== 100) throw new Error((res as any).error || `OCR 引擎返回错误码 ${res.code}`)
    return res.lines as any[]
  } catch (err: any) {
    if (String(err).includes('未找到 RapidOCR-json 引擎')) {
      throw Object.assign(new Error(String(err)), { code: 'OCR_ENGINE_NOT_FOUND' })
    }
    throw err
  }
}

/**
 * 图片不可逆遮盖。注意：tif/tiff 浏览器解码器不支持，会走 image-decode-failed。
 */
export async function redactImageFile(
  filePath: string,
  toggles: any,
  outPath: string | undefined,
  opts: any = {},
): Promise<any> {
  try {
    const bytes = await readBytes(filePath)

    let img: ImageBitmap
    try {
      img = await createImageBitmap(new Blob([bytes as any]))
    } catch (err: any) {
      return { ok: false, path: filePath, skipped: 'image-decode-failed', reason: String((err && err.message) || err) }
    }

    let blocks: any[]
    try {
      blocks = await runOcr(bytes)
    } catch (err: any) {
      if (err.code === 'OCR_ENGINE_NOT_FOUND') {
        return { ok: false, path: filePath, skipped: 'image-ocr-unavailable', reason: String(err.message || err) }
      }
      throw err
    }

    const counts: Record<string, number> = {}
    let boxes: any[] = []
    let detectOpts: any = null
    let known: any = null
    if (blocks.length) {
      const info = ocrTextWithBoxes(blocks)
      // 文件独立：只用本图 OCR 文本自收集实体表再检测，不读账本/缓存/其他文件。
      const self = collectEntities(info.text.split('\n'), { toggles })
      known = self
      detectOpts = { toggles, knownEntities: known }
      const res = detect(info.text, detectOpts)
      boxes = boxesFromHits(res.items, info.chars)
      for (const it of res.items) counts[it.type] = (counts[it.type] || 0) + 1
    }

    const total = Object.values(counts).reduce((a: number, b: number) => a + b, 0)
    if (total === 0) return { ok: true, path: filePath, count: 0, skipped: 'no-pii' }

    const canvas = document.createElement('canvas')
    canvas.width = img.width
    canvas.height = img.height
    const ctx = canvas.getContext('2d')!
    ctx.drawImage(img, 0, 0)
    img.close()
    const padding = Math.max(1, Number(opts.padding) || 3)
    drawRedactBoxes(ctx, boxes, padding)

    const enc = outputEncoding(filePath)
    let outBytes: Uint8Array
    if (enc.type === 'image/jpeg') {
      // canvas 的 JPEG 编码固定 4:2:0，文字扫描件的灰底会被色度抽样搅出斑驳色块——
      // 改用 jpeg-js 全分辨率（4:4:4）编码，保证观感与原图一致
      const raw = ctx.getImageData(0, 0, canvas.width, canvas.height)
      const q = Math.round(Math.max(0.5, Math.min(1, Number(enc.quality) || 0.92)) * 100)
      outBytes = new Uint8Array(jpeg.encode({ data: raw.data, width: raw.width, height: raw.height } as any, q).data)
      // 透传源 ICC，保持查看器中的色彩基调与原图一致
      const icc = extractJpegIcc(bytes)
      if (icc) outBytes = embedJpegIcc(outBytes, icc)
    } else {
      const url = canvas.toDataURL('image/png')
      const bin = atob(url.slice(url.indexOf(',') + 1))
      outBytes = new Uint8Array(bin.length)
      for (let i = 0; i < bin.length; i++) outBytes[i] = bin.charCodeAt(i)
    }
    let out = outPath || redactedPathOf(filePath)
    // 后缀要与输出编码一致（如 .tif → .jpg）
    const outExt = extOf(out)
    if (outExt !== enc.ext) {
      const base = basename(out)
      const stem = outExt ? base.slice(0, base.length - outExt.length - 1) : base
      out = join(dirname(out), `${stem}.${enc.ext}`)
    }
    await writeBytes(out, outBytes)
    const result: any = {
      ok: true, path: filePath, redactedPath: out, count: total, counts,
      irreversible: true, ocr: true,
    }
    // 交付前复核：对产物重新 OCR，确认黑框没有错位/漏盖
    if (opts.verifyOutput !== false) {
      try {
        const outBlocks = await runOcr(outBytes)
        const report = outBlocks.length
          ? residualCheckDetailed(ocrTextWithBoxes(outBlocks).text, detectOpts.toggles, undefined, detectOpts.knownEntities)
          : null
        if (report) {
          if (opts.strictResidual) {
            try { await removeFile(out); } catch { /* 锁定时仅阻断 */ }
            return {
              ok: false, path: filePath, skipped: 'residual-pii',
              reason: '图片产物复核仍检出敏感信息，已阻断交付',
              warning: report.code, residual: report,
            }
          }
          result.warning = report.code
          result.residual = report
        }
      } catch (err: any) {
        result.verification = 'unavailable'
        result.verificationReason = String((err && err.message) || err)
      }
    }
    return result
  } catch (err: any) {
    return {
      ok: false,
      path: filePath,
      skipped: err && (err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES') ? 'locked' : 'error',
      reason: String((err && err.message) || err),
    }
  }
}
