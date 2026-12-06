/**
 * 真实文档格式适配器（浏览器环境）：Word(docx) / PDF。
 * 统一产出 blocks + pages，页面作为阅读与搜索的基本单位。
 * 页面渲染由阅读器用 pdfjs 实时完成，这里只产出文本层与几何信息。
 */
import { unzipSync } from 'fflate'
import type { DocBlock, DocOutlineItem, DocPage, DocTextItem, PageKind } from '@lingyu/shared'
import { inferOutline } from './outline'
import pdfjs from './pdfjs'
import { invoke } from '@tauri-apps/api/core'
import { CMD } from '@lingyu/shared'

export interface ParsedDocument {
  blocks: DocBlock[]
  pages: DocPage[]
  outline?: DocOutlineItem[]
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

/* ---------------- Word (.docx) ---------------- */

/** 解析 OOXML 主文档流，按 w:p 段落提取文本（虚拟分页） */
export function parseDocx(buffer: Uint8Array, makeId: (i: number) => string): ParsedDocument {
  const files = unzipSync(buffer)
  const entry = files['word/document.xml']
  if (!entry) throw new Error('不是有效的 docx（缺少 word/document.xml）')
  const xml = new TextDecoder('utf-8').decode(entry)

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
  return { blocks, pages, outline: inferOutline(pages) }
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
  let pdfPath: string | null = null
  try {
    // outDir 传空：Rust 侧走默认临时目录
    pdfPath = await invoke<string | null>(CMD.DOCX_TO_PDF, { path: srcPath, outDir: '' })
  } catch { pdfPath = null }
  if (!pdfPath) return parseDocx(buffer, makeId)
  const parsed = await parsePdf(await readBytes(pdfPath), makeId)
  return {
    blocks: parsed.blocks,
    pages: parsed.pages.map((page) => ({ ...page, kind: 'word' as const })),
    outline: parsed.outline,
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
