/**
 * 多格式文档 → 纯文本（供脱敏管道使用）。
 * docx/pdf 用 @lingyu/engine 解析；txt/md/csv 走 Rust 编码探测读文本；
 * 图片走本机 RapidOCR，无文本层的纯图片 PDF 逐页栅格化后同样走 OCR；
 * xlsx 用 fflate 读 sharedStrings + sheet XML。
 */
import { parseDocx, parsePdf, formatOf, pdfjs } from '@lingyu/engine'
import { readBytes, readText, ocrRecognize, ocrAvailable } from '@lingyu/mask-core'
import { unzipSync, strFromU8 } from 'fflate'
import { isOoxml, legacyXlsToXlsx } from './xlsx'

export interface Ingested {
  name: string
  text: string
  format: string
  note?: string
}

const TEXT_EXT = new Set(['txt', 'md', 'csv', 'json', 'xml', 'log'])
const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'bmp', 'webp'])

/** 从文件路径读取并转文本；全程本地解析，不触网 */
export async function ingestFile(path: string): Promise<Ingested> {
  const name = path.split(/[\\/]/).pop() || path
  const ext = formatOf(name).toLowerCase()
  try {
    if (TEXT_EXT.has(ext)) {
      // 文本走 Rust 编码探测（GBK/UTF-16 等），比前端解码准
      const r = await readText(path)
      return { name, format: ext, text: r.text }
    }
    return await ingestFromBytes(name, ext, await readBytes(path))
  } catch (e) {
    throw new Error(`${name}：${e instanceof Error ? e.message : String(e)}`)
  }
}

/**
 * 从内存字节解析（拖放入口用：HTML5 File 只有内容没有磁盘路径）。
 * 文本文件按 UTF-8 解码，破坏字节较多时回退 GBK。
 */
export async function ingestBytes(name: string, bytes: Uint8Array): Promise<Ingested> {
  const ext = formatOf(name).toLowerCase()
  try {
    if (TEXT_EXT.has(ext)) return { name, format: ext, text: decodeTextBytes(bytes) }
    return await ingestFromBytes(name, ext, bytes)
  } catch (e) {
    throw new Error(`${name}：${e instanceof Error ? e.message : String(e)}`)
  }
}

/** 文本字节解码：优先 UTF-8，替换符占比高说明是 GBK 等本地编码 */
function decodeTextBytes(bytes: Uint8Array): string {
  const utf8 = new TextDecoder('utf-8').decode(bytes)
  const bad = (utf8.match(/\uFFFD/g) || []).length
  if (bad && bad > Math.max(2, utf8.length / 200)) {
    try { return new TextDecoder('gbk').decode(bytes) } catch { /* 无 GBK 表时用 UTF-8 结果 */ }
  }
  return utf8
}

async function ingestFromBytes(name: string, ext: string, bytes: Uint8Array): Promise<Ingested> {
  if (ext === 'docx') {
    const parsed = parseDocx(bytes, (i) => `a-${i}`)
    return { name, format: ext, text: parsed.blocks.map((b) => b.text).filter(Boolean).join('\n') }
  }
  if (ext === 'pdf') {
    // pdfjs 会 detach 传入 buffer，parsePdf 与下面的 OCR 渲染各需一份副本
    const parsed = await parsePdf(bytes.slice(), (i) => `a-${i}`)
    const pageTexts = parsed.pages.map((p) => p.text ?? '')
    const textFromLayer = pageTexts.filter(Boolean).join('\n').trim()
    // 纯图片（扫描件）PDF 没有文本层：逐页栅格化后走本机 OCR，避免提取为空
    if (!textFromLayer && (await ocrAvailable())) {
      const ocrText = await ocrPdfBytes(bytes.slice())
      if (ocrText.trim()) {
        return { name, format: ext, text: ocrText, note: '图片型 PDF，已用本机 OCR 识别' }
      }
    }
    return { name, format: ext, text: parsed.blocks.map((b) => b.text).filter(Boolean).join('\n') }
  }
  if (IMAGE_EXT.has(ext)) {
    if (!(await ocrAvailable())) throw new Error('本机 OCR 引擎不可用')
    let b64 = ''
    for (let i = 0; i < bytes.length; i += 0x8000) {
      b64 += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
    }
    const r = await ocrRecognize(btoa(b64))
    return {
      name, format: ext,
      text: (r.lines || []).map((l) => l.text).join('\n'),
      note: `OCR 识别 ${r.lines?.length || 0} 行`,
    }
  }
  if (ext === 'xlsx' || ext === 'xlsm' || ext === 'xls') {
    // 旧版 .xls 是 OLE2 二进制，先转成 OOXML 再按 XML 读
    return { name, format: ext, text: xlsxToText(isOoxml(bytes) ? bytes : legacyXlsToXlsx(bytes)) }
  }
  throw new Error(`暂不支持的格式：.${ext}`)
}

type OcrBoxLine = {
  text: string
  box: { x1: number; y1: number; x2: number; y2: number }
}

/**
 * RapidOCR 原始输出并非稳定的阅读顺序：表格左列标签可能排在右列取值之后
 * （如「9350元」在「7.标的总额」前、「1.《借条》」在「18.证据清单」前）。
 * 按识别框的垂直重叠聚成视觉行，行内按 x 从左到右输出，每条仍单独成行，
 * 以保留角色标题独占一行的结构供要素抽取器识别。
 */
function orderOcrLines(lines: OcrBoxLine[]): OcrBoxLine[] {
  if (lines.length < 2) return lines
  const y1 = (l: OcrBoxLine) => l.box?.y1 ?? 0
  const y2 = (l: OcrBoxLine) => l.box?.y2 ?? 0
  const x1 = (l: OcrBoxLine) => l.box?.x1 ?? 0
  const sorted = [...lines].sort((a, b) => y1(a) - y1(b) || x1(a) - x1(b))
  const rows: Array<{ y1: number; y2: number; items: OcrBoxLine[] }> = []
  for (const item of sorted) {
    const row = rows[rows.length - 1]
    // 以行内首条为锚，避免逐条扩张 y 范围把相邻多行串成一行
    if (row) {
      const h = Math.min(row.y2 - row.y1, y2(item) - y1(item))
      const overlap = Math.min(row.y2, y2(item)) - Math.max(row.y1, y1(item))
      if (h > 0 && overlap > h * 0.45) {
        row.items.push(item)
        continue
      }
    }
    rows.push({ y1: y1(item), y2: y2(item), items: [item] })
  }
  return rows.flatMap((row) => row.items.sort((a, b) => x1(a) - x1(b)))
}

/**
 * 图片型 PDF → 文本：逐页栅格化成 PNG → 本机 OCR。
 * 只在文本层为空时调用；渲染分辨率与扫描页一致（长边约 2000px，兼顾清晰度与耗时）。
 */
async function ocrPdfBytes(bytes: Uint8Array): Promise<string> {
  const doc = await pdfjs.getDocument({ data: bytes, isEvalSupported: false }).promise
  const lines: string[] = []
  try {
    for (let n = 1; n <= doc.numPages; n++) {
      try {
        const page = await doc.getPage(n)
        const vp1 = page.getViewport({ scale: 1 })
        const scale = Math.min(2.4, 2000 / Math.max(1, vp1.width, vp1.height))
        const viewport = page.getViewport({ scale })
        const canvas = document.createElement('canvas')
        canvas.width = Math.max(1, Math.ceil(viewport.width))
        canvas.height = Math.max(1, Math.ceil(viewport.height))
        const ctx = canvas.getContext('2d')
        if (ctx) {
          await page.render({ canvasContext: ctx, viewport }).promise
          const b64 = canvas.toDataURL('image/png').split(',')[1] || ''
          if (b64) {
            const r = await ocrRecognize(b64)
            for (const line of orderOcrLines(r.lines || [])) {
              if (line.text?.trim()) lines.push(line.text)
            }
          }
        }
        page.cleanup()
      } catch {
        // 单页渲染/OCR 失败不阻塞其余页，与扫描页行为一致
      }
    }
  } finally {
    await doc.destroy()
  }
  return lines.join('\n')
}

/** xlsx → 文本：sharedStrings + 各 sheet 的行文本 */
function xlsxToText(bytes: Uint8Array): string {
  const files = unzipSync(bytes)
  let shared: string[] = []
  if (files['xl/sharedStrings.xml']) {
    const xml = strFromU8(files['xl/sharedStrings.xml'])
    shared = [...xml.matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) =>
      [...m[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((t) => decodeXml(t[1])).join(''))
  }
  const out: string[] = []
  for (const key of Object.keys(files).filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/.test(k)).sort()) {
    const xml = strFromU8(files[key])
    for (const row of xml.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)) {
      const cells: string[] = []
      for (const cell of row[1].matchAll(/<c([^>]*)>([\s\S]*?)<\/c>/g)) {
        const attrs = cell[1]
        const body = cell[2]
        if (/t="s"/.test(attrs)) {
          const v = body.match(/<v>(\d+)<\/v>/)
          if (v) cells.push(shared[Number(v[1])] || '')
        } else {
          const t = body.match(/<t[^>]*>([\s\S]*?)<\/t>/)
          cells.push(t ? decodeXml(t[1]) : (body.match(/<v>([^<]*)<\/v>/)?.[1] || ''))
        }
      }
      const line = cells.join('\t').trim()
      if (line) out.push(line)
    }
  }
  return out.slice(0, 2000).join('\n')
}

function decodeXml(s: string): string {
  return String(s || '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&amp;/g, '&')
}

/** 模板文件单独读取（xlsx 原样字节，供 OOXML 写入） */
export async function readTemplate(path: string): Promise<Uint8Array> {
  return readBytes(path)
}
