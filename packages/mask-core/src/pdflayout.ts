/**
 * PDF 排版（拼版 / 重排）纯逻辑层，浏览器环境，依赖 pdf-lib。
 *
 * 职责：
 *  - 解析页码范围（1-3,5,8-）
 *  - 按纸张 / 方向 / 每张纸页数 / 缩放 / 页边距，把原页面重新摆到新纸上（N-up 拼版）
 *  - 输出新的 PDF 字节；版面计算 planPdfLayout 与界面预览共用同一套算法
 *
 * 限制：只做「页面级」重排（缩放 / 拼版 / 纸张替换），不做文字重排；
 * 原页面以 Form XObject 方式复用，不重新栅格化，矢量文字仍然清晰可选中。
 */
import { PDFDocument, degrees } from 'pdf-lib'
import type { PDFPage } from 'pdf-lib'

export type PdfPaperSize = 'a4' | 'a3' | 'letter' | 'source'
export type PdfOrientation = 'auto' | 'portrait' | 'landscape'
export type PdfFit = 'contain' | 'actual' | 'scale'
export type PdfPerSheet = 1 | 2 | 4

export interface PdfLayoutOptions {
  paper: PdfPaperSize
  orientation: PdfOrientation
  fit: PdfFit
  /** fit = 'scale' 时的缩放百分比（10–200） */
  scalePercent: number
  /** 页边距，单位 PDF 点（pt） */
  marginPt: number
  /** 每张纸放几页：1 / 2（左右两栏）/ 4（2×2） */
  perSheet: PdfPerSheet
  /** 页码范围，如 "1-3,5,8-"；留空表示全部 */
  pageRange: string
}

export interface PdfSize { width: number; height: number }

/** 新纸上的一页：pageIndex 为 sources 数组下标 */
export interface PdfPlacedPage extends PdfSize {
  pageIndex: number
  x: number
  y: number
}

/** 一张输出纸 */
export interface PdfSheetPlan extends PdfSize {
  pages: PdfPlacedPage[]
}

export interface PdfLayoutResult {
  bytes: Uint8Array
  /** 输出纸张数 */
  sheets: number
  /** 参与排版的原始页数 */
  pages: number
}

const PAPER_POINTS: Record<Exclude<PdfPaperSize, 'source'>, PdfSize> = {
  a4: { width: 595.28, height: 841.89 },
  a3: { width: 841.89, height: 1190.55 },
  letter: { width: 612, height: 792 },
}

export const PDF_PAPER_LABELS: Record<PdfPaperSize, string> = {
  a4: 'A4（210 × 297 mm）',
  a3: 'A3（297 × 420 mm）',
  letter: 'Letter（8.5 × 11 in）',
  source: '跟随原页面',
}

export const PT_TO_CM = 2.54 / 72

function normalizeAngle(angle: number): number {
  return ((angle % 360) + 360) % 360
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

/** 页面在阅读器里的可视尺寸（/Rotate 90 / 270 时宽高互换） */
export function pdfPageVisualSize(page: PDFPage): PdfSize {
  const width = page.getWidth()
  const height = page.getHeight()
  const angle = normalizeAngle(page.getRotation().angle)
  return angle === 90 || angle === 270 ? { width: height, height: width } : { width, height }
}

/** 每张纸的栏数 / 行数 */
export function pdfGrid(perSheet: PdfPerSheet): { cols: number; rows: number } {
  if (perSheet === 2) return { cols: 2, rows: 1 }
  if (perSheet === 4) return { cols: 2, rows: 2 }
  return { cols: 1, rows: 1 }
}

/**
 * 解析页码范围 → 1 起始、升序、去重的页码数组。
 * 支持 "1-3,5,8-"、"3"、"全部"/空；越界自动截断，无效片段忽略。
 */
export function parsePageRange(input: string, total: number): number[] {
  if (total <= 0) return []
  const text = (input ?? '').trim()
  if (!text || /^(全部|所有|all|\*)$/i.test(text)) {
    return Array.from({ length: total }, (_, i) => i + 1)
  }
  const picked = new Set<number>()
  for (const token of text.split(/[,，;；\s]+/).filter(Boolean)) {
    const range = /^(\d*)\s*[-–~至]\s*(\d*)$/.exec(token)
    let start: number
    let end: number
    if (range) {
      start = range[1] ? Number(range[1]) : 1
      end = range[2] ? Number(range[2]) : total
    } else if (/^\d+$/.test(token)) {
      start = Number(token)
      end = start
    } else {
      continue
    }
    if (start > end) [start, end] = [end, start]
    for (let n = Math.max(1, start); n <= Math.min(total, end); n++) picked.add(n)
  }
  return [...picked].sort((a, b) => a - b)
}

/**
 * 计算输出纸张与每页在新纸上的位置（PDF 坐标系，原点在左下角）。
 * 界面预览与 buildPdfLayout 共用，保证「所见即所得」。
 */
export function planPdfLayout(sources: PdfSize[], options: PdfLayoutOptions): PdfSheetPlan[] {
  if (!sources.length) return []
  const order = parsePageRange(options.pageRange, sources.length)
  if (!order.length) return []

  const { cols, rows } = pdfGrid(options.perSheet)
  const per = cols * rows
  const sheets: PdfSheetPlan[] = []

  for (let cursor = 0; cursor < order.length; cursor += per) {
    const chunk = order.slice(cursor, cursor + per)
    const first = sources[chunk[0] - 1]
    if (!first) continue

    let sheetWidth: number
    let sheetHeight: number
    if (options.paper === 'source') {
      sheetWidth = first.width
      sheetHeight = first.height
    } else {
      const paper = PAPER_POINTS[options.paper]
      sheetWidth = paper.width
      sheetHeight = paper.height
    }

    const portrait = sheetHeight >= sheetWidth
    const sourceLandscape = first.width > first.height
    if (options.orientation === 'portrait' && !portrait) {
      ;[sheetWidth, sheetHeight] = [sheetHeight, sheetWidth]
    } else if (options.orientation === 'landscape' && portrait) {
      ;[sheetWidth, sheetHeight] = [sheetHeight, sheetWidth]
    } else if (options.orientation === 'auto') {
      const wantLandscape = per > 1 ? true : sourceLandscape
      if (wantLandscape && sheetHeight > sheetWidth) {
        ;[sheetWidth, sheetHeight] = [sheetHeight, sheetWidth]
      } else if (!wantLandscape && sheetWidth > sheetHeight) {
        ;[sheetWidth, sheetHeight] = [sheetHeight, sheetWidth]
      }
    }

    const margin = clamp(options.marginPt, 0, Math.min(sheetWidth, sheetHeight) / 3)
    const gutter = per > 1 ? Math.min(18, Math.max(6, margin * 0.35)) : 0
    const cellWidth = Math.max(1, (sheetWidth - margin * 2 - gutter * (cols - 1)) / cols)
    const cellHeight = Math.max(1, (sheetHeight - margin * 2 - gutter * (rows - 1)) / rows)

    const pages: PdfPlacedPage[] = []
    chunk.forEach((pageNumber, order0) => {
      const source = sources[pageNumber - 1]
      if (!source || source.width <= 0 || source.height <= 0) return
      const col = order0 % cols
      const row = Math.floor(order0 / cols)

      let scale: number
      if (options.fit === 'actual') {
        scale = Math.min(1, Math.min(cellWidth / source.width, cellHeight / source.height))
      } else if (options.fit === 'scale') {
        scale = clamp(options.scalePercent, 10, 200) / 100
      } else {
        scale = Math.min(cellWidth / source.width, cellHeight / source.height)
      }

      const width = source.width * scale
      const height = source.height * scale
      const cellX = margin + col * (cellWidth + gutter)
      const cellY = margin + (rows - 1 - row) * (cellHeight + gutter)

      pages.push({
        pageIndex: pageNumber - 1,
        width,
        height,
        x: cellX + (cellWidth - width) / 2,
        y: cellY + (cellHeight - height) / 2,
      })
    })

    sheets.push({ width: sheetWidth, height: sheetHeight, pages })
  }

  return sheets
}

/**
 * 生成排版后的 PDF。原页以 Form XObject 复用（矢量不失真），按 planPdfLayout 摆放。
 * @param bytes 原始 PDF 字节
 */
export async function buildPdfLayout(bytes: Uint8Array, options: PdfLayoutOptions): Promise<PdfLayoutResult> {
  const source = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false })
  const total = source.getPageCount()
  if (!total) throw new Error('PDF 里没有页面')

  const allPages = source.getPages()
  const allSizes = allPages.map(pdfPageVisualSize)
  // 页码范围只在 planPdfLayout 里解析一次，避免「先按范围裁剪、再按范围选择」的二次过滤
  const sheets = planPdfLayout(allSizes, options)
  if (!sheets.length) throw new Error('没有可排版的页面')

  const used: number[] = []
  const seen = new Set<number>()
  for (const plan of sheets) {
    for (const cell of plan.pages) {
      if (seen.has(cell.pageIndex)) continue
      seen.add(cell.pageIndex)
      used.push(cell.pageIndex)
    }
  }
  used.sort((a, b) => a - b)

  const out = await PDFDocument.create()
  const embedded = await out.embedPages(used.map((index) => allPages[index]))
  const embedIndex = new Map(used.map((pageIndex, i) => [pageIndex, i]))

  for (const plan of sheets) {
    const sheet = out.addPage([plan.width, plan.height])
    for (const cell of plan.pages) {
      const slot = embedIndex.get(cell.pageIndex)
      const embed = slot === undefined ? undefined : embedded[slot]
      if (!embed) continue
      const page = allPages[cell.pageIndex]
      const angle = normalizeAngle(page.getRotation().angle)
      const visual = allSizes[cell.pageIndex]
      const scale = visual.width > 0 ? cell.width / visual.width : 1
      // 嵌入页尺寸是未旋转的原始尺寸；旋转后需要换算平移量，才能让可视框左下角落在 (x, y)
      const drawWidth = embed.width * scale
      const drawHeight = embed.height * scale
      let x = cell.x
      let y = cell.y
      if (angle === 90) x = cell.x + cell.width
      else if (angle === 180) { x = cell.x + cell.width; y = cell.y + cell.height }
      else if (angle === 270) y = cell.y + cell.height

      sheet.drawPage(embed, {
        x, y,
        width: drawWidth,
        height: drawHeight,
        rotate: degrees(angle),
      })
    }
  }

  out.setProducer('灵屿工作室')
  out.setCreator('灵屿工作室 · PDF 排版')

  return { bytes: await out.save(), sheets: sheets.length, pages: seen.size }
}

/** 页边距 cm → pt */
export function cmToPt(cm: number): number {
  return Math.round((cm / PT_TO_CM) * 100) / 100
}

/** pt → cm（保留两位小数） */
export function ptToCm(pt: number): number {
  return Math.round(pt * PT_TO_CM * 100) / 100
}
