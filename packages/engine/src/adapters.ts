/**
 * 真实文档格式适配器（浏览器环境）：Word(docx) / PDF。
 * 统一产出 blocks + pages，页面作为阅读与搜索的基本单位。
 * 页面渲染由阅读器用 pdfjs 实时完成，这里只产出文本层与几何信息。
 */
import { unzipSync } from 'fflate'
import type { DocBlock, DocHeadingHint, DocOutlineItem, DocPage, DocReadingUnit, DocTextItem, PageKind } from '@lingyu/shared'
import { inferOutline } from './outline'
import pdfjs from './pdfjs'
import { invoke } from '@tauri-apps/api/core'
import { CMD } from '@lingyu/shared'

export interface ParsedDocument {
  blocks: DocBlock[]
  pages: DocPage[]
  outline?: DocOutlineItem[]
  /** Word 原文标题提示（居中 / 大字号段落），供目录与阅读排版使用 */
  headingHints?: DocHeadingHint[]
  /** Word 结构化阅读单元：表格按行保留单元格，供阅读视图还原表单版式 */
  readingUnits?: DocReadingUnit[]
}

const ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'",
}

function decodeXml(raw: string): string {
  return raw.replace(/&(#x?[0-9a-fA-F]+|\w+);/g, (_m, code: string) => {
    if (code.startsWith('#')) {
      const hex = code[1]?.toLowerCase() === 'x'
      const n = Number.parseInt(hex ? code.slice(2) : code.slice(1), hex ? 16 : 10)
      return Number.isFinite(n) ? String.fromCodePoint(n) : ''
    }
    return ENTITIES[code] ?? `&${code};`
  })
}

function makePage(
  id: string, kind: PageKind, text: string, index: number,
  extra: Partial<DocPage> = {},
): DocPage {
  return { id, kind, text, sourceIndex: index, ...extra }
}

/** 从一段 w:tbl XML 中按 w:tr / w:tc 提取单元格文本 */
function tableRowsOf(fragment: string): string[][] {
  const rows: string[][] = []
  for (const tr of fragment.matchAll(/<w:tr(?:\s[^>]*)?>([\s\S]*?)<\/w:tr>/g)) {
    const cells: string[] = []
    for (const tc of (tr[1] ?? '').matchAll(/<w:tc(?:\s[^>]*)?>([\s\S]*?)<\/w:tc>/g)) {
      const text = [...(tc[1] ?? '').matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)]
        .map((t) => decodeXml(t[1] ?? '')).join('')
        .replace(/\s+/g, ' ').trim()
      cells.push(text)
    }
    if (cells.length) rows.push(cells)
  }
  return rows
}

/** 找到与 start 处 <w:tbl> 配对的闭合标签末尾（支持嵌套表格） */
function tableEndAt(src: string, start: number): number {
  const re = /<(\/?)w:tbl(?:\s[^>]*)?>/g
  re.lastIndex = start
  let depth = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(src)) !== null) {
    if (m[1]) {
      depth -= 1
      if (depth === 0) return re.lastIndex
    } else {
      depth += 1
    }
  }
  return -1
}

/**
 * 按 OOXML 原始顺序提取阅读单元：段落 + 表格行（保留单元格边界）。
 *
 * 原 parseDocx 用正则把所有 <w:p> 拍平成段落，表格里的字段名和填写值被拉成一长串；
 * 阅读视图据此无法还原表单。这里在 body 层区分 <w:p> 与 <w:tbl>，
 * 表格按行输出 cells，供阅读视图渲染成真正的表格。
 */
export function parseDocxReadingUnits(xml: string): DocReadingUnit[] {
  const units: DocReadingUnit[] = []
  const tagRe = /<(\/?)w:(p|tbl)(?:\s[^>]*)?>/g
  let m: RegExpExecArray | null
  let skipUntil = 0
  while ((m = tagRe.exec(xml)) !== null) {
    if (m.index < skipUntil || m[1]) continue
    if (m[2] === 'tbl') {
      const end = tableEndAt(xml, m.index)
      if (end < 0) break
      skipUntil = end
      tagRe.lastIndex = end
      for (const cells of tableRowsOf(xml.slice(m.index, end))) {
        units.push({ kind: 'table', text: cells.join(' '), cells })
      }
    } else {
      const close = xml.indexOf('</w:p>', tagRe.lastIndex)
      if (close < 0) break
      const text = [...xml.slice(tagRe.lastIndex, close).matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)]
        .map((t) => decodeXml(t[1] ?? '')).join('')
        .replace(/\s+/g, ' ').trim()
      tagRe.lastIndex = close + '</w:p>'.length
      if (text) units.push({ kind: 'paragraph', text })
    }
  }
  return units
}

/* ---------------- Word (.docx) ---------------- */

/**
 * 从 OOXML 段落格式提取真正的标题：Word 里居中的大字段落，以及两端对齐的特大字号短标题。
 * 这里用原文格式而不是 PDF 文本层猜测版式，能避开两端对齐的长正文行被误认成标题。
 * 严格按原文顺序「一段一提示」：重复标题（如多份「保证书」、重复出现的机构名）必须
 * 各自保留，否则多个标题会被合并成一个目录项；定位由 outlineFromHints 逐一对号入座。
 */
function extractHeadingHints(xml: string): DocHeadingHint[] {
  const hints: DocHeadingHint[] = []
  for (const m of xml.matchAll(/<w:p(?:\s[^>]*)?>([\s\S]*?)<\/w:p>/g)) {
    const body = m[1] ?? ''
    const text = [...body.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)]
      .map((t) => decodeXml(t[1] ?? '')).join('').replace(/\s+/g, ' ').trim()
    const key = text.replace(/\s+/g, '')
    // 屏蔽编码里的数字（〔姓名·8e6005〕）不是标题里的序号/日期：工作副本重新解析时
    // 必须剔除后再判断，否则含编码的真实标题会被整段丢弃，目录和阅读排版随之漂移。
    const probe = key.replace(/〔[^〕]*〕/g, '')
    if (key.length < 2 || probe.length > 30 || /\d/.test(probe)) continue
    const jc = body.match(/<w:jc\b[^>]*w:val="([^"]+)"/)?.[1] ?? ''
    const center = jc === 'center' || jc === '1'
    const sizes = [...body.matchAll(/<w:sz\b[^>]*w:val="(\d+)"/g)].map((v) => Number(v[1]) / 2)
    const size = sizes.length ? Math.max(...sizes) : 0
    if (!(center ? size >= 18 : size >= 24)) continue
    hints.push({ text: key, center, size })
  }
  return hints
}

/**
 * 机构名抬头 / 落款（如「××民商事调解中心」）：在 Word 里与紧随其后的文档标题
 * 同属一个封面版式，属于同一个大标题，不能单独占一个目录项。
 * 排版提示仍保留它们（阅读区居中与断段用），这里只在生成目录时排除。
 */
function isLetterhead(text: string): boolean {
  const key = text.replace(/\s+/g, '')
  // 抬头判定同样剔除屏蔽编码；整段被替换成编码时仍是抬头，不该变成一条「〔机构·…〕」目录项
  const probe = key.replace(/〔[^〕]*〕/g, '')
  if (!probe) return true
  return /(调解中心|人民法院|检察院|委员会|事务所|服务中心|管理局|支队|大队)$/.test(probe)
    && !/(书|录|表|单|函|须知|公示|协议)$/.test(probe)
}

/** 按原文标题提示在解析后的页面里定位，重建目录（保留跨页重复标题，排除机构名抬头） */
function outlineFromHints(hints: DocHeadingHint[], pages: DocPage[]): DocOutlineItem[] {
  const norm = (value: string) => value.replace(/\s+/g, '')
  const titles = hints.filter((h) => !isLetterhead(h.text))
  interface FlatLine {
    pageIndex: number
    lineIndex: number
    line: string
    offset: number
    height: number
    median: number
  }
  const flat: FlatLine[] = []
  pages.forEach((page, pi) => {
    const lines = (page?.text ?? '').split('\n')
    const heights = (page?.textItems ?? []).map((it) => it.height).sort((a, b) => a - b)
    const median = heights[Math.floor(heights.length / 2)] || 0
    let offset = 0
    lines.forEach((line, li) => {
      const own = page?.textItems?.filter((it) => it.start >= offset && it.start < offset + line.length) ?? []
      const height = own.length ? own.reduce((sum, it) => sum + it.height, 0) / own.length : 0
      flat.push({ pageIndex: pi, lineIndex: li, line, offset, height, median })
      offset += line.length + 1
    })
  })

  const result: DocOutlineItem[] = []
  const used = new Set<number>()
  let cursor = 0
  for (const hint of titles) {
    const find = (start: number, end: number): number => {
      let fallback = -1
      for (let i = start; i < end; i++) {
        if (used.has(i) || norm(flat[i]!.line) !== hint.text) continue
        if (fallback < 0) fallback = i
        // 同一文字可能在正文里反复出现，优先落在明显大于正文的字号行上
        if (flat[i]!.height > 0 && flat[i]!.median > 0 && flat[i]!.height >= flat[i]!.median * 1.15) return i
      }
      return fallback
    }
    let found = find(cursor, flat.length)
    if (found < 0) found = find(0, cursor)
    if (found < 0) continue
    used.add(found)
    cursor = found + 1
    const hit = flat[found]!
    const own = pages[hit.pageIndex]?.textItems?.filter((it) => it.start >= hit.offset && it.start < hit.offset + hit.line.length) ?? []
    const pageLines = flat.filter((f) => f.pageIndex === hit.pageIndex).length
    const top = own.length ? Math.min(...own.map((it) => it.y)) : hit.lineIndex / Math.max(1, pageLines)
    result.push({
      id: `ol-${result.length}`,
      title: hint.text,
      pageIndex: hit.pageIndex,
      top: Math.max(0, Math.min(1, top)),
      level: 1,
    })
  }
  return result
}

/** 解析 OOXML 主文档流，按 w:p 段落提取文本（虚拟分页） */
export function parseDocx(buffer: Uint8Array, makeId: (i: number) => string): ParsedDocument {
  const files = unzipSync(buffer)
  const entry = files['word/document.xml']
  if (!entry) throw new Error('不是有效的 docx（缺少 word/document.xml）')
  const xml = new TextDecoder('utf-8').decode(entry)
  const hints = extractHeadingHints(xml)

  const paragraphs = [...xml.matchAll(/<w:p(?:\s[^>]*)?>([\s\S]*?)<\/w:p>/g)]
    .map((m) => [...m[1].matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)]
      .map((t) => decodeXml(t[1])).join(''))
    .filter((text) => text.trim().length > 0)

  const blocks: DocBlock[] = paragraphs.map((text, i) => ({
    id: makeId(i), type: 'paragraph', text,
  }))
  const PER_PAGE = 12
  const pages: DocPage[] = []
  for (let i = 0; i < blocks.length; i += PER_PAGE) {
    const group = blocks.slice(i, i + PER_PAGE)
    pages.push(makePage(
      `pg${pages.length}`, 'word', group.map((b) => b.text).join('\n'), pages.length,
      { blockIds: group.map((b) => b.id), width: 794, height: 1123 },
    ))
  }
  if (!pages.length) pages.push(makePage('pg0', 'word', '', 0, { width: 794, height: 1123 }))
  const outline = hints.length ? outlineFromHints(hints, pages) : inferOutline(pages)
  return { blocks, pages, outline, headingHints: hints, readingUnits: parseDocxReadingUnits(xml) }
}

function isRenderableDocx(buffer: Uint8Array): boolean {
  try {
    const files = unzipSync(buffer)
    return Boolean(
      files['[Content_Types].xml'] &&
      files['_rels/.rels'] &&
      files['word/document.xml'],
    )
  } catch {
    return false
  }
}

async function readBytes(path: string): Promise<Uint8Array> {
  const buf = await invoke<ArrayBuffer>(CMD.FILE_READ_BYTES, { path })
  return new Uint8Array(buf)
}

/**
 * 优先用本机 Word 将 docx 真实渲染为 PDF（Rust 命令），再复用 PDF 管线生成
 * 分页与文本层。渲染不可用时回退到纯文本解析，保证打开不中断。
 * @param srcPath 源 docx 的磁盘路径（Word COM 需要真实文件）
 */
export async function parseDocxWithPreview(
  srcPath: string, makeId: (i: number) => string,
): Promise<ParsedDocument> {
  const buffer = await readBytes(srcPath)
  if (!isRenderableDocx(buffer)) return parseDocx(buffer, makeId)
  const files = unzipSync(buffer)
  const xmlEntry = files['word/document.xml']
  const hints = xmlEntry ? extractHeadingHints(new TextDecoder('utf-8').decode(xmlEntry)) : []
  let pdfPath: string | null = null
  try {
    // outDir 传空：Rust 侧走默认临时目录
    pdfPath = await invoke<string | null>(CMD.DOCX_TO_PDF, { path: srcPath, outDir: '' })
  } catch { pdfPath = null }
  if (!pdfPath) return parseDocx(buffer, makeId)
  const parsed = await parsePdf(await readBytes(pdfPath), makeId)
  const pages = parsed.pages.map((page) => ({ ...page, kind: 'word' as const }))
  const outline = hints.length ? outlineFromHints(hints, pages) : (parsed.outline ?? [])
  return {
    blocks: parsed.blocks,
    pages,
    outline: outline.length ? outline : parsed.outline,
    headingHints: hints,
    // PDF 管线只给几何片段，表单结构取 OOXML 原文（屏蔽/还原不会改表格结构）
    readingUnits: xmlEntry ? parseDocxReadingUnits(new TextDecoder('utf-8').decode(xmlEntry)) : undefined,
  }
}

/* ---------------- PDF ---------------- */

interface PdfTextItemLike {
  str?: string
  transform?: number[]
  width?: number
  height?: number
}

interface PdfPageLike {
  getViewport(params: { scale: number }): { width: number; height: number }
  getTextContent(): Promise<{ items: PdfTextItemLike[] }>
  cleanup(): void
}

interface PdfOutlineNode {
  title?: string
  dest?: string | unknown[]
  items?: PdfOutlineNode[]
}

interface PdfDocument {
  numPages: number
  getPage(n: number): Promise<PdfPageLike>
  getOutline?(): Promise<PdfOutlineNode[] | null>
  getDestination?(name: string): Promise<unknown>
  getPageIndex?(ref: unknown): Promise<number>
  destroy(): Promise<void>
}

/**
 * 按 y 坐标聚成行，生成整页文本及每个文本片段的归一化位置。
 * 位置以 viewport 左上角为原点，0-1 归一化，便于透明文本层与遮盖层按百分比定位。
 */
function buildTextLayer(
  items: PdfTextItemLike[], viewport: { width: number; height: number },
): { text: string; items: DocTextItem[] } {
  const rows: Array<Array<{
    item: DocTextItem
    pdfX: number
    lineY: number
  }>> = []
  for (const raw of items) {
    const value = raw.str ?? ''
    if (!value) continue
    const transform = raw.transform ?? []
    const pdfX = Number(transform[4]) || 0
    const baseline = Number(transform[5]) || 0
    const fontHeight = Math.hypot(Number(transform[2]) || 0, Number(transform[3]) || 0)
    const height = fontHeight > 0 ? fontHeight : Math.max(1, Number(raw.height) || 12)
    const width = Math.max(
      1,
      Math.abs(Number(raw.width) || Math.hypot(Number(transform[0]) || 0, Number(transform[1]) || 0) * value.length),
    )
    const top = Math.max(0, viewport.height - baseline - height)
    let row = rows.find((candidate) => Math.abs(candidate[0]?.lineY - baseline) <= Math.max(2, height * 0.35))
    if (!row) { row = []; rows.push(row) }
    row.push({
      item: {
        text: value,
        start: 0,
        end: 0,
        x: Math.max(0, Math.min(1, pdfX / viewport.width)),
        y: Math.max(0, Math.min(1, top / viewport.height)),
        width: Math.max(0, Math.min(1, width / viewport.width)),
        height: Math.max(0, Math.min(1, height / viewport.height)),
      },
      pdfX,
      lineY: baseline,
    })
  }

  rows.sort((a, b) => {
    const topA = (a[0]?.item.y ?? 0)
    const topB = (b[0]?.item.y ?? 0)
    return topA - topB
  })
  const result: DocTextItem[] = []
  const lines: string[] = []
  let cursor = 0
  rows.forEach((row, rowIndex) => {
    if (rowIndex > 0) cursor += 1
    row.sort((a, b) => a.pdfX - b.pdfX)
    for (const entry of row) {
      entry.item.start = cursor
      entry.item.end = cursor + entry.item.text.length
      cursor = entry.item.end
      result.push(entry.item)
    }
    lines.push(row.map((entry) => entry.item.text).join(''))
  })
  return { text: lines.join('\n'), items: result }
}

async function resolveOutlineDest(
  pdf: PdfDocument,
  dest: string | unknown[] | undefined,
): Promise<{ pageIndex: number; pdfTop?: number } | null> {
  if (!dest || !pdf.getPageIndex) return null
  let resolved: unknown = dest
  if (typeof resolved === 'string') {
    if (!pdf.getDestination) return null
    try { resolved = await pdf.getDestination(resolved) } catch { return null }
  }
  if (!Array.isArray(resolved) || !resolved[0]) return null
  try {
    const pageIndex = await pdf.getPageIndex(resolved[0])
    if (!Number.isInteger(pageIndex) || pageIndex < 0) return null
    const detail = resolved[1] as { top?: number } | undefined
    return { pageIndex, pdfTop: typeof detail?.top === 'number' ? detail.top : undefined }
  } catch {
    return null
  }
}

async function extractPdfOutline(pdf: PdfDocument, pages: DocPage[]): Promise<DocOutlineItem[]> {
  if (!pdf.getOutline) return []
  let roots: PdfOutlineNode[] | null = null
  try { roots = await pdf.getOutline() } catch { return [] }
  if (!roots?.length) return []

  const result: DocOutlineItem[] = []
  const walk = async (nodes: PdfOutlineNode[], level: number): Promise<void> => {
    for (const node of nodes.slice(0, 120)) {
      if (result.length >= 120) return
      const pos = await resolveOutlineDest(pdf, node.dest)
      if (pos) {
        const height = pages[pos.pageIndex]?.height ?? 842
        result.push({
          id: `ol-${result.length}`,
          title: String(node.title ?? '未命名').trim() || '未命名',
          pageIndex: pos.pageIndex,
          top: pos.pdfTop === undefined
            ? 0
            : Math.max(0, Math.min(1, 1 - pos.pdfTop / height)),
          level,
        })
      }
      if (node.items?.length) await walk(node.items, level + 1)
    }
  }
  await walk(roots, 1)
  return result
}

/**
 * 解析 PDF：逐页提取文本 + 归一化文本层。缩略图/高清预览由阅读器实时渲染，不再落盘。
 */
export async function parsePdf(
  buffer: Uint8Array, makeId: (i: number) => string,
): Promise<ParsedDocument> {
  const task = pdfjs.getDocument({
    data: buffer,
    isEvalSupported: false,
  })
  const pdf = await task.promise as unknown as PdfDocument
  const blocks: DocBlock[] = []
  const pages: DocPage[] = []
  let outline: DocOutlineItem[] = []

  try {
    for (let n = 1; n <= pdf.numPages; n++) {
      const page = await pdf.getPage(n)
      const vp1 = page.getViewport({ scale: 1 })
      const layer = buildTextLayer((await page.getTextContent()).items as unknown as PdfTextItemLike[], vp1)
      const text = layer.text
      const id = makeId(n - 1)
      const pageId = `pg${n - 1}`

      blocks.push({ id, type: 'paragraph', text })
      pages.push(makePage(pageId, 'pdf', text, n - 1, {
        blockIds: [id],
        textItems: layer.items,
        width: Math.round(vp1.width), height: Math.round(vp1.height),
      }))
      page.cleanup()
    }
    outline = await extractPdfOutline(pdf, pages)
  } finally {
    await pdf.destroy()
  }
  return { blocks, pages, outline: outline.length ? outline : inferOutline(pages) }
}
