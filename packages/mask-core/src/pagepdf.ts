/**
 * 统一页面编排（图片页 + PDF 页混排）纯逻辑层，浏览器环境，依赖 pdf-lib。
 *
 * 与 pdflayout.ts 的区别：
 *  - pdflayout 处理「一整份 PDF 重排」；
 *  - 这里处理「任意顺序的页面列表」：每一项要么是一张图片，要么是某份 PDF 的某一页，
 *    可以任意穿插、单独旋转，再按纸张 / 每张纸页数 / 缩放 / 页边距输出新 PDF。
 *
 * 摆放坐标复用 planPdfLayout，保证与界面提示的「输出 N 张纸」一致；
 * PDF 页以 Form XObject 复用（矢量不失真），图片未旋转时以原始字节直嵌（不重编码）。
 */
import fontkit from '@pdf-lib/fontkit'
import {
  PDFDocument, PDFNumber, PDFOperator, PDFOperatorNames, degrees, rgb,
} from 'pdf-lib'
import type { PDFFont, PDFEmbeddedPage, PDFImage } from 'pdf-lib'
import { planPdfLayout } from './pdflayout'
import type { PdfFit, PdfLayoutOptions, PdfOrientation, PdfPaperSize, PdfPerSheet, PdfSize } from './pdflayout'
import { findFontBytes } from './pdfproc'

export interface PagePdfImage {
  bytes: Uint8Array
  format: 'jpg' | 'png'
  /** 像素尺寸（未旋转） */
  pixelWidth: number
  pixelHeight: number
}

export interface PagePdfItem {
  kind: 'image' | 'pdf'
  /** 未旋转的原始尺寸（PDF 为 pt，图片为 px），用于等比计算 */
  width: number
  height: number
  /** 用户在界面上的旋转角度（0 / 90 / 180 / 270） */
  rotation?: number
  /** PDF 原页自带的 /Rotate；图片为 0 */
  baseRotation?: number
  image?: PagePdfImage
  pdf?: { sourceId: string; pageIndex: number }
}

/** 页面在排版时占用的可视尺寸（用户旋转 + 原页旋转后宽高互换） */
export function pageVisualSize(item: Pick<PagePdfItem, 'width' | 'height' | 'rotation' | 'baseRotation'>): PdfSize {
  const angle = normalizeAngle((item.baseRotation ?? 0) + (item.rotation ?? 0))
  return angle === 90 || angle === 270
    ? { width: item.height, height: item.width }
    : { width: item.width, height: item.height }
}

/** OCR 文字层的一行：box 为原始位图像素坐标（左上原点），文字渲染在对应位置 */
export interface OcrTextLayerLine {
  text: string
  box: { x1: number; y1: number; x2: number; y2: number }
}

/** 某一页的透明文字层：imageW/imageH 是 box 所在位图的像素尺寸 */
export interface OcrTextLayer {
  imageW: number
  imageH: number
  lines: OcrTextLayerLine[]
}

export interface PagesPdfOptions {
  paper: PdfPaperSize
  orientation: PdfOrientation
  perSheet: PdfPerSheet
  fit: PdfFit
  scalePercent: number
  marginPt: number
  /**
   * 双层 PDF 的透明文字层，按下标对应 items。
   * 提供后会在每个页面上叠加「真实图像 + 不可见的 OCR 文字」，
   * 文字用 pdf-lib 文本渲染模式 3（不描边不填充）绘制，可被搜索/复制但不显示。
   */
  textLayers?: Array<OcrTextLayer | null>
  /** 透明文字所需的中文字体字节；缺省在生成时探测系统字体 */
  fontBytes?: Uint8Array
}

export interface PagesPdfResult {
  bytes: Uint8Array
  sheets: number
  pages: number
}

function normalizeAngle(angle: number): number {
  return ((angle % 360) + 360) % 360
}

export interface PdfPageInfo {
  /** 未旋转的页面宽度（pt） */
  width: number
  height: number
  /** 页面自带旋转（/Rotate），已归一化到 0–359 */
  rotation: number
}

/**
 * 只读取 PDF 的页面尺寸与旋转，不做渲染。
 * 页面数量以这里（pdf-lib）为准，与导出链路保持一致，避免预览解析差异导致漏页。
 */
export async function inspectPdf(bytes: Uint8Array): Promise<PdfPageInfo[]> {
  const doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false })
  return doc.getPages().map((page) => ({
    width: page.getWidth(),
    height: page.getHeight(),
    rotation: normalizeAngle(page.getRotation().angle),
  }))
}

/**
 * 按页面列表生成 PDF。
 * @param items 输出顺序（已按用户拖拽排序）
 * @param sources PDF 源文件字节，key 对应 item.pdf.sourceId
 */
export async function buildPagesPdf(
  items: PagePdfItem[],
  sources: Record<string, Uint8Array>,
  options: PagesPdfOptions,
): Promise<PagesPdfResult> {
  if (!items.length) throw new Error('没有可导出的页面')

  const sizes = items.map(pageVisualSize)
  const layoutOptions: PdfLayoutOptions = { ...options, pageRange: '' }
  const sheets = planPdfLayout(sizes, layoutOptions)
  if (!sheets.length) throw new Error('没有可排版的页面')

  const out = await PDFDocument.create()

  // 双层 PDF：入参带了文字层才嵌入中文字体（优先字形子集，TTC 等降级全量）
  let textFont: PDFFont | null = null
  if (options.textLayers?.some((layer) => layer?.lines.length)) {
    const fontBytes = options.fontBytes ?? await findFontBytes()
    out.registerFontkit(fontkit)
    try { textFont = await out.embedFont(fontBytes as any, { subset: true }) }
    catch { textFont = await out.embedFont(fontBytes as any) }
  }

  // 统计每份 PDF 用到的页，一次嵌入，避免重复解析
  const needed = new Map<string, Set<number>>()
  for (const plan of sheets) {
    for (const cell of plan.pages) {
      const item = items[cell.pageIndex]
      if (!item?.pdf) continue
      const set = needed.get(item.pdf.sourceId) ?? new Set<number>()
      set.add(item.pdf.pageIndex)
      needed.set(item.pdf.sourceId, set)
    }
  }

  const embeddedPages = new Map<string, PDFEmbeddedPage>()
  for (const [sourceId, indices] of needed) {
    const bytes = sources[sourceId]
    if (!bytes) continue
    const src = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false })
    const total = src.getPageCount()
    if (!total) continue
    const list = [...indices].filter((index) => index >= 0 && index < total).sort((a, b) => a - b)
    if (!list.length) continue
    const embedded = await out.embedPages(list.map((index) => src.getPage(index)))
    list.forEach((index, i) => embeddedPages.set(`${sourceId}:${index}`, embedded[i]))
  }

  const images = new Map<number, PDFImage>()
  const imageOf = async (index: number): Promise<PDFImage | null> => {
    const cached = images.get(index)
    if (cached) return cached
    const data = items[index]?.image
    if (!data) return null
    const embedded = data.format === 'png'
      ? await out.embedPng(data.bytes)
      : await out.embedJpg(data.bytes)
    images.set(index, embedded)
    return embedded
  }

  for (const plan of sheets) {
    const sheet = out.addPage([plan.width, plan.height])
    // 文字层的不可见模式只在绘制文字期间开启，页面内容（尤其嵌入 PDF 自带的文字）不受影响
    for (const cell of plan.pages) {
      const item = items[cell.pageIndex]
      const visual = sizes[cell.pageIndex]
      if (!item || !visual || visual.width <= 0) continue
      const angle = normalizeAngle((item.baseRotation ?? 0) + (item.rotation ?? 0))
      const scale = cell.width / visual.width

      // 嵌入对象是未旋转尺寸：旋转后要换算平移量，让可视框左下角落在 (x, y)
      const place = (drawWidth: number, drawHeight: number) => {
        let x = cell.x
        let y = cell.y
        if (angle === 90) x = cell.x + cell.width
        else if (angle === 180) { x = cell.x + cell.width; y = cell.y + cell.height }
        else if (angle === 270) y = cell.y + cell.height
        return { x, y, width: drawWidth, height: drawHeight }
      }

      if (item.kind === 'pdf') {
        if (!item.pdf) continue
        const embed = embeddedPages.get(`${item.pdf.sourceId}:${item.pdf.pageIndex}`)
        if (!embed) continue
        sheet.drawPage(embed, { ...place(embed.width * scale, embed.height * scale), rotate: degrees(angle) })
        if (textFont) drawOcrTextLayer(sheet, options.textLayers?.[cell.pageIndex], textFont,
          embed.width, embed.height, cell, angle, scale)
        continue
      }

      const image = await imageOf(cell.pageIndex)
      if (!image) continue
      sheet.drawImage(image, { ...place(image.width * scale, image.height * scale), rotate: degrees(angle) })
      if (textFont) drawOcrTextLayer(sheet, options.textLayers?.[cell.pageIndex], textFont,
        image.width, image.height, cell, angle, scale)
    }
  }

  out.setProducer('灵屿工作室')
  out.setCreator('灵屿工作室 · PDF 工具')

  return { bytes: await out.save(), sheets: sheets.length, pages: items.length }
}

/**
 * 在已绘制页面内容的位置叠加不可见 OCR 文字层。
 * OCR 框坐标基于原图（baseW × baseH，未旋转），与页面内容共用同一 place()/scale/angle 变换，
 * 因此搜索/复制到的文字位置与视觉文字完全对齐。
 */
function drawOcrTextLayer(
  sheet: ReturnType<PDFDocument['addPage']>,
  layer: OcrTextLayer | null | undefined,
  font: PDFFont,
  baseW: number,
  baseH: number,
  cell: { x: number; y: number; width: number; height: number },
  angle: number,
  scale: number,
): void {
  if (!layer?.lines.length || !baseW || !baseH) return
  const drawW = baseW * scale
  const drawH = baseH * scale
  let ox = cell.x
  let oy = cell.y
  if (angle === 90) ox = cell.x + cell.width
  else if (angle === 180) { ox = cell.x + cell.width; oy = cell.y + cell.height }
  else if (angle === 270) oy = cell.y + cell.height

  const rad = angle * Math.PI / 180
  const cos = Math.cos(rad)
  const sin = Math.sin(rad)
  const sx = drawW / layer.imageW
  const sy = drawH / layer.imageH

  // 仅在这段文字前后切换渲染模式，避免影响已绘制的页面内容（含嵌入 PDF 自带文字）
  sheet.pushOperators(PDFOperator.of(PDFOperatorNames.SetTextRenderingMode, [PDFNumber.of(3)]))
  for (const line of layer.lines) {
    const text = String(line.text || '').replace(/\s+/g, ' ').trim()
    if (!text) continue
    const { x1, y1, x2, y2 } = line.box
    if (!(x2 > x1 && y2 > y1)) continue
    // OCR 坐标原点在左上；PDF 原点在左下，故 y 需翻转
    const lx = x1 * sx
    const ly = (layer.imageH - y2) * sy
    const px = ox + lx * cos - ly * sin
    const py = oy + lx * sin + ly * cos
    const boxH = (y2 - y1) * sy
    const boxW = (x2 - x1) * sx
    let size = Math.max(3, Math.min(96, boxH * 0.92))
    // 字太宽时按框宽收缩，避免文字溢出到相邻行
    const rawWidth = font.widthOfTextAtSize(text, size)
    if (rawWidth > boxW * 1.05 && rawWidth > 0) size = Math.max(2, size * (boxW * 1.05) / rawWidth)
    sheet.drawText(text, {
      x: px,
      // 基线略高于框底，贴合字形主体
      y: py + size * 0.08,
      size,
      font,
      rotate: degrees(angle),
      color: rgb(0, 0, 0),
    })
  }
  sheet.pushOperators(PDFOperator.of(PDFOperatorNames.SetTextRenderingMode, [PDFNumber.of(0)]))
}

/** 判断一批页面是否都来自同一份 PDF（用于默认文件名） */
export function singlePdfSourceId(items: PagePdfItem[]): string | null {
  const ids = new Set(items.map((item) => item.pdf?.sourceId).filter((id): id is string => !!id))
  return ids.size === 1 ? [...ids][0] ?? null : null
}
