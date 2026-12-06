/**
 * PDF 文本层处理（浏览器环境，依赖 pdfjs-dist 提取 + pdf-lib 生成）
 * 移植自旧 core/pdfproc.js。取舍不变：
 *  - 只处理「可复制文字」的 PDF：pdfjs 提取文本层；扫描件（无文本层）明确跳过，留待 OCR 遮盖；
 *  - 遮蔽后「重新生成 PDF」：按基线 y 聚合逻辑行 → 逐行 maskText → 嵌入中文字体重绘；
 *  - 字体：Windows 系统中文 TTF 探测（经 Tauri 命令读取），pdf-lib+fontkit 自动子集化。
 */
import fontkit from '@pdf-lib/fontkit'
import { PDFDocument, rgb } from 'pdf-lib'
import pdfjs from './pdfjs'
import { readBytes } from './tauri-io'

export interface PdfLine {
  y: number
  x: number
  size: number
  text: string
}

export interface PdfExtractPage {
  width: number
  height: number
  lines: PdfLine[]
}

export interface PdfExtract {
  pages: PdfExtractPage[]
  text: string
  hasText: boolean
}

/** Windows 单文件中文 TTF 探测顺序（TTC 集合字体在 fontkit 子集化时可能报错，放后） */
const FONT_CANDIDATES = [
  'C:/Windows/Fonts/simhei.ttf',
  'C:/Windows/Fonts/simsunb.ttf',
  'C:/Windows/Fonts/simfang.ttf',
  'C:/Windows/Fonts/simkai.ttf',
  'C:/Windows/Fonts/msyh.ttc',
  'C:/Windows/Fonts/simsun.ttc',
]

let _fontBytes: Uint8Array | null = null

/** 探测并缓存可用中文字体字节（经 Rust 命令读系统字体文件） */
export async function findFontBytes(): Promise<Uint8Array> {
  if (_fontBytes) return _fontBytes
  for (const p of FONT_CANDIDATES) {
    try {
      _fontBytes = await readBytes(p)
      if (_fontBytes.length > 0) return _fontBytes
    } catch { /* 下一个候选 */ }
  }
  throw Object.assign(new Error('未找到可用的中文字体，无法重新生成 PDF'), { code: 'NO_FONT' })
}

/**
 * 提取 PDF 文本层，按基线 y（容差 2pt）聚合成逻辑行，行内按 x 排序。
 * 与旧实现一致：PDF 坐标 y 自下而上，输出行序自上而下。
 */
export async function extractPdf(data: Uint8Array): Promise<PdfExtract> {
  const task = pdfjs.getDocument({
    data,
    isEvalSupported: false,
  })
  const pdf = await task.promise
  const pages: PdfExtractPage[] = []
  const allText: string[] = []
  for (let pn = 1; pn <= pdf.numPages; pn++) {
    const page = await pdf.getPage(pn)
    const vp = page.getViewport({ scale: 1 })
    const tc = await page.getTextContent()
    const buckets: { y: number; items: { str: string; x: number; size: number }[] }[] = []
    for (const it of tc.items as any[]) {
      if (typeof it.str !== 'string' || !it.str) continue
      const t = it.transform || [0, 0, 0, 0, 0, 0]
      const y = t[5], x = t[4], size = Math.abs(t[0]) || 12
      let bucket = buckets.find((b) => Math.abs(b.y - y) <= 2)
      if (!bucket) { bucket = { y, items: [] }; buckets.push(bucket) }
      bucket.items.push({ str: it.str, x, size })
    }
    buckets.sort((a, b) => b.y - a.y)
    const lines = buckets.map((b) => {
      b.items.sort((a, c) => a.x - c.x)
      return {
        y: b.y,
        x: b.items.length ? Math.min(...b.items.map((i) => i.x)) : 0,
        size: b.items.length ? Math.max(...b.items.map((i) => i.size)) : 12,
        text: b.items.map((i) => i.str).join(''),
      }
    }).filter((l) => l.text.trim())
    pages.push({ width: vp.width, height: vp.height, lines })
    allText.push(lines.map((l) => l.text).join('\n'))
  }
  await pdf.destroy()
  return { pages, text: allText.join('\n'), hasText: allText.some((s) => s.trim().length > 0) }
}

/**
 * 把（已遮蔽/还原的）逻辑行重绘成新 PDF。
 * @param extracted 原始提取结构（提供页尺寸 + 行坐标）
 * @param perPageLines 每页遮蔽后的行文本数组（与 extracted.pages 对应）
 * @param fontBytes 可传入字体字节；缺省走系统探测
 */
export async function renderPdf(
  extracted: PdfExtract,
  perPageLines: string[][],
  fontBytes?: Uint8Array,
): Promise<Uint8Array> {
  const bytes = fontBytes || (await findFontBytes())
  const doc = await PDFDocument.create()
  doc.registerFontkit(fontkit)
  // 优先字形子集（产物小）；TTC 或老旧 fontkit 可能不支持子集，降级为全量嵌入
  let font
  try { font = await doc.embedFont(bytes as any, { subset: true }) }
  catch { font = await doc.embedFont(bytes as any) }
  for (let pi = 0; pi < extracted.pages.length; pi++) {
    const src = extracted.pages[pi]
    const lines = perPageLines[pi] || []
    const page = doc.addPage([src.width, src.height])
    for (let li = 0; li < lines.length; li++) {
      const line = lines[li]
      const meta = src.lines[li] || { x: 40, y: src.height - 60, size: 12 }
      const size = Math.max(6, Math.min(72, meta.size || 12))
      // 若该行文本过长，按页宽粗略折行
      const maxWidth = src.width - meta.x - 40
      let text = line
      const pieces: string[] = []
      while (font.widthOfTextAtSize(text, size) > maxWidth && text.length > 1) {
        const cut = Math.max(1, Math.floor((text.length * maxWidth) / font.widthOfTextAtSize(text, size)))
        pieces.push(text.slice(0, cut))
        text = text.slice(cut)
      }
      pieces.push(text)
      pieces.forEach((piece, k) => {
        page.drawText(piece, {
          x: meta.x,
          y: meta.y - k * (size * 1.4),
          size,
          font,
          color: rgb(0, 0, 0),
        })
      })
    }
  }
  return await doc.save()
}
