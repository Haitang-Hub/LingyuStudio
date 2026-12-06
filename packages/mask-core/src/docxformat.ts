/**
 * docx 排版（浏览器环境，fflate + DOMParser，不依赖 Word COM）
 *
 * 只改 OOXML 属性，不动文本内容与 zip 中未涉及的部件：
 *  - word/document.xml：节页面设置、段落对齐/行距/段前段后/首行缩进、标题样式与分页、字体字号
 *  - word/styles.xml：文档默认字体字号、Heading1~3 最小样式定义
 * 排版后的分页由 Word / WPS 打开时负责；HTML 预览由同一套选项近似模拟。
 */
import { unzipSync, zipSync } from 'fflate'
import { readBytes, writeBytes } from './tauri-io'

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const CM_TO_TWIP = 1440 / 2.54
const PT_TO_TWIP = 20

const PAGE_TWIPS: Record<'a4' | 'a3' | 'letter', [number, number]> = {
  a4: [11906, 16838],
  a3: [16838, 23811],
  letter: [12240, 15840],
}

const PPR_ORDER = [
  'pStyle', 'keepNext', 'keepLines', 'pageBreakBefore', 'framePr', 'widowControl', 'numPr',
  'suppressLineNumbers', 'pBdr', 'shd', 'tabs', 'suppressAutoHyphens', 'kinsoku', 'wordWrap',
  'overflowPunct', 'topLinePunct', 'autoSpaceDE', 'autoSpaceDN', 'bidi', 'adjustRightInd',
  'snapToGrid', 'spacing', 'ind', 'contextualSpacing', 'mirrorIndents', 'suppressOverlap',
  'jc', 'textDirection', 'textAlignment', 'textboxTightWrap', 'outlineLvl', 'divId',
  'cnfStyle', 'rPr', 'sectPr', 'pPrChange',
]
const RPR_ORDER = [
  'rStyle', 'rFonts', 'b', 'bCs', 'i', 'iCs', 'caps', 'smallCaps', 'strike', 'dstrike',
  'outline', 'shadow', 'emboss', 'imprint', 'noProof', 'snapToGrid', 'vanish', 'webHidden',
  'color', 'spacing', 'w', 'kern', 'position', 'sz', 'szCs', 'highlight', 'u', 'effect',
  'bdr', 'shd', 'fitText', 'vertAlign', 'rtl', 'cs', 'em', 'lang', 'eastAsianLayout',
  'specVanish', 'oMath',
]
const SECTPR_ORDER = [
  'headerReference', 'footerReference', 'footnotePr', 'endnotePr', 'type', 'pgSz', 'pgMar',
  'paperSrc', 'pgBorders', 'lnNumType', 'pgNumType', 'cols', 'formProt', 'vAlign',
  'noEndnote', 'titlePg', 'textDirection', 'bidi', 'rtlGutter', 'docGrid', 'printerSettings',
  'sectPrChange',
]
const STYLE_ORDER = [
  'name', 'aliases', 'basedOn', 'next', 'link', 'autoRedefine', 'hidden', 'uiPriority',
  'semiHidden', 'unhideWhenUsed', 'qFormat', 'locked', 'personal', 'personalCompose',
  'personalReply', 'rsid', 'pPr', 'rPr', 'tblPr', 'trPr', 'tcPr',
]
const DEFAULTS_ORDER = ['docDefaults', 'latentStyles', 'style']

export interface DocxPageOptions {
  pageSize: 'a4' | 'a3' | 'letter'
  orientation: 'portrait' | 'landscape'
  marginTopCm: number
  marginRightCm: number
  marginBottomCm: number
  marginLeftCm: number
}

export interface DocxTextOptions {
  fontAscii: string
  fontEastAsia: string
  fontSizePt: number
  /** 倍数行距，1.5 对应 360 twips */
  lineSpacing: number
  alignment: 'left' | 'center' | 'right' | 'both'
  firstLineIndentCm: number
  spaceBeforePt: number
  spaceAfterPt: number
}

export interface DocxHeadingOptions {
  autoHeadings: boolean
  pageBreakBeforeLevel1: boolean
}

export interface DocxFormatOptions extends DocxPageOptions, DocxTextOptions, DocxHeadingOptions {}

export interface DocxFormatStats {
  paragraphs: number
  headings: number
  headingCounts: Record<number, number>
}

export interface DocxFormatResult {
  bytes: Uint8Array
  stats: DocxFormatStats
}

export interface DocxParagraph {
  text: string
  level: 0 | 1 | 2 | 3
}

function children(parent: Element): Element[] {
  return Array.from(parent.children) as Element[]
}

function parseXml(bytes: Uint8Array): Document {
  const text = new TextDecoder('utf-8').decode(bytes)
  const parsed = new DOMParser().parseFromString(text, 'application/xml')
  if (parsed.getElementsByTagName('parsererror').length) {
    throw new Error('文档 XML 解析失败，可能不是有效的 docx 文件')
  }
  return parsed
}

function serializeXml(doc: Document, originalBytes: Uint8Array): Uint8Array {
  const raw = new TextDecoder('utf-8').decode(originalBytes)
  const declaration = /^\s*<\?xml[^>]*\?>/.exec(raw)?.[0] ?? ''
  const body = new XMLSerializer().serializeToString(doc.documentElement)
  return new TextEncoder().encode(declaration ? `${declaration}\r\n${body}` : body)
}

function w(doc: Document, name: string): Element {
  return doc.createElementNS(W, `w:${name}`)
}

function setW(el: Element, name: string, value: string | number): void {
  el.setAttributeNS(W, `w:${name}`, String(value))
}

function getW(el: Element, name: string): string {
  return el.getAttributeNS(W, name) ?? el.getAttribute(`w:${name}`) ?? ''
}

function removeW(el: Element, name: string): void {
  el.removeAttributeNS(W, name)
  el.removeAttribute(`w:${name}`)
}

/** 取（按 OOXML 顺序插入）子元素，避免生成的 XML 被 Word 判为结构错误 */
function ensureChild(parent: Element, doc: Document, name: string, order: string[]): Element {
  const existing = children(parent).find((child) => child.localName === name && (child.namespaceURI === W || child.prefix === 'w'))
  if (existing) return existing
  const node = w(doc, name)
  const index = order.indexOf(name)
  const later = children(parent).find((child) => {
    const childIndex = order.indexOf(child.localName)
    return childIndex >= 0 && childIndex > index
  })
  if (later) parent.insertBefore(node, later)
  else parent.appendChild(node)
  return node
}

function paragraphText(p: Element): string {
  return Array.from(p.getElementsByTagNameNS(W, 't')).map((node) => node.textContent ?? '').join('')
}

/** 从段落文本推断标题级别（0 表示正文） */
export function detectHeadingLevel(text: string): 0 | 1 | 2 | 3 {
  const value = text.trim()
  if (!value) return 0
  if (/^\d+\.\d+\.\d+/.test(value)) return 3
  if (/^\d+\.\d+/.test(value)) return 2
  if (
    /^第[一二三四五六七八九十百千零〇\d]+[章节篇部卷]/.test(value)
    || /^[一二三四五六七八九十]+[、．.]/.test(value)
    || /^\d+[、．.]\s*\S/.test(value)
    || /^Chapter\s+\d+/i.test(value)
  ) return 1
  if (/^[（(][一二三四五六七八九十\d]+[)）]/.test(value)) return 2
  if (/^[①-⑳]/.test(value)) return 3
  return 0
}

/** 提取文档段落（用于排版页的预览，不修改原文档） */
export function extractDocxParagraphs(bytes: Uint8Array, autoHeadings = true): DocxParagraph[] {
  const files = unzipSync(bytes)
  const docRaw = files['word/document.xml']
  if (!docRaw) throw new Error('不是有效的 docx 文档（缺少 word/document.xml）')
  const doc = parseXml(docRaw)
  return Array.from(doc.getElementsByTagNameNS(W, 'p'))
    .map((p) => {
      const text = paragraphText(p).replace(/\s+/g, ' ').trim()
      return { text, level: (autoHeadings ? detectHeadingLevel(text) : 0) as 0 | 1 | 2 | 3 }
    })
    .filter((item) => item.text.length > 0)
}

function applyPageSetup(doc: Document, options: DocxPageOptions): void {
  const body = doc.getElementsByTagNameNS(W, 'body')[0]
  if (!body) throw new Error('文档结构异常（缺少正文 body）')

  let sectPr = children(body).find((child) => child.localName === 'sectPr')
  if (!sectPr) {
    sectPr = w(doc, 'sectPr')
  } else {
    // body 级 sectPr 必须是 body 的最后一个元素
    sectPr.parentNode?.removeChild(sectPr)
  }
  body.appendChild(sectPr)

  let [pageWidth, pageHeight] = PAGE_TWIPS[options.pageSize] ?? PAGE_TWIPS.a4
  if (options.orientation === 'landscape' && pageWidth < pageHeight) {
    ;[pageWidth, pageHeight] = [pageHeight, pageWidth]
  }
  const pgSz = ensureChild(sectPr, doc, 'pgSz', SECTPR_ORDER)
  setW(pgSz, 'w', pageWidth)
  setW(pgSz, 'h', pageHeight)
  setW(pgSz, 'orient', options.orientation === 'landscape' ? 'landscape' : 'portrait')

  const pgMar = ensureChild(sectPr, doc, 'pgMar', SECTPR_ORDER)
  setW(pgMar, 'top', Math.round(options.marginTopCm * CM_TO_TWIP))
  setW(pgMar, 'right', Math.round(options.marginRightCm * CM_TO_TWIP))
  setW(pgMar, 'bottom', Math.round(options.marginBottomCm * CM_TO_TWIP))
  setW(pgMar, 'left', Math.round(options.marginLeftCm * CM_TO_TWIP))
  if (!getW(pgMar, 'header')) setW(pgMar, 'header', 720)
  if (!getW(pgMar, 'footer')) setW(pgMar, 'footer', 720)
  if (!getW(pgMar, 'gutter')) setW(pgMar, 'gutter', 0)
}

function headingFontSize(basePt: number, level: number): number {
  const ratio = level === 1 ? 1.6 : level === 2 ? 1.35 : 1.15
  return Math.round(basePt * ratio * 2) / 2
}

function applyParagraphs(doc: Document, options: DocxFormatOptions): DocxFormatStats {
  const paragraphs = Array.from(doc.getElementsByTagNameNS(W, 'p'))
  const headingCounts: Record<number, number> = { 1: 0, 2: 0, 3: 0 }
  let headings = 0

  for (const p of paragraphs) {
    const text = paragraphText(p)
    const level = options.autoHeadings ? detectHeadingLevel(text) : 0
    if (level) {
      headings++
      headingCounts[level] = (headingCounts[level] ?? 0) + 1
    }

    let pPr = children(p).find((child) => child.localName === 'pPr')
    if (!pPr) {
      pPr = w(doc, 'pPr')
      p.insertBefore(pPr, p.firstChild)
    }

    if (level) {
      const pStyle = ensureChild(pPr, doc, 'pStyle', PPR_ORDER)
      setW(pStyle, 'val', `Heading${level}`)
      const outlineLvl = ensureChild(pPr, doc, 'outlineLvl', PPR_ORDER)
      setW(outlineLvl, 'val', level - 1)
      if (level === 1 && options.pageBreakBeforeLevel1) {
        ensureChild(pPr, doc, 'pageBreakBefore', PPR_ORDER)
      }
    }

    const jc = ensureChild(pPr, doc, 'jc', PPR_ORDER)
    setW(jc, 'val', options.alignment)

    const spacing = ensureChild(pPr, doc, 'spacing', PPR_ORDER)
    setW(spacing, 'line', Math.round(options.lineSpacing * 240))
    setW(spacing, 'lineRule', 'auto')
    setW(spacing, 'before', Math.round(options.spaceBeforePt * PT_TO_TWIP))
    setW(spacing, 'after', Math.round(options.spaceAfterPt * PT_TO_TWIP))

    const ind = ensureChild(pPr, doc, 'ind', PPR_ORDER)
    setW(ind, 'firstLine', level ? 0 : Math.round(options.firstLineIndentCm * CM_TO_TWIP))
    removeW(ind, 'firstLineChars')
    removeW(ind, 'hanging')
    removeW(ind, 'hangingChars')

    const sizePt = level ? headingFontSize(options.fontSizePt, level) : options.fontSizePt
    for (const run of Array.from(p.getElementsByTagNameNS(W, 'r'))) {
      let rPr = children(run).find((child) => child.localName === 'rPr')
      if (!rPr) {
        rPr = w(doc, 'rPr')
        run.insertBefore(rPr, run.firstChild)
      }
      const fonts = ensureChild(rPr, doc, 'rFonts', RPR_ORDER)
      setW(fonts, 'ascii', options.fontAscii)
      setW(fonts, 'hAnsi', options.fontAscii)
      setW(fonts, 'eastAsia', options.fontEastAsia)
      setW(fonts, 'cs', options.fontAscii)

      const sz = ensureChild(rPr, doc, 'sz', RPR_ORDER)
      setW(sz, 'val', Math.round(sizePt * 2))
      const szCs = ensureChild(rPr, doc, 'szCs', RPR_ORDER)
      setW(szCs, 'val', Math.round(sizePt * 2))

      if (level) {
        const bold = ensureChild(rPr, doc, 'b', RPR_ORDER)
        setW(bold, 'val', '1')
        const boldCs = ensureChild(rPr, doc, 'bCs', RPR_ORDER)
        setW(boldCs, 'val', '1')
      }
    }
  }

  return { paragraphs: paragraphs.length, headings, headingCounts }
}

function ensureHeadingStyle(doc: Document, root: Element, level: 1 | 2 | 3, options: DocxFormatOptions): void {
  const styleId = `Heading${level}`
  let style = children(root).find((child) => child.localName === 'style' && getW(child, 'styleId') === styleId)
  if (!style) {
    style = w(doc, 'style')
    root.appendChild(style)
  }
  setW(style, 'type', 'paragraph')
  setW(style, 'styleId', styleId)

  const name = ensureChild(style, doc, 'name', STYLE_ORDER)
  setW(name, 'val', `heading ${level}`)
  const basedOn = ensureChild(style, doc, 'basedOn', STYLE_ORDER)
  setW(basedOn, 'val', 'Normal')
  const next = ensureChild(style, doc, 'next', STYLE_ORDER)
  setW(next, 'val', 'Normal')
  ensureChild(style, doc, 'qFormat', STYLE_ORDER)

  const pPr = ensureChild(style, doc, 'pPr', STYLE_ORDER)
  ensureChild(pPr, doc, 'keepNext', PPR_ORDER)
  const outline = ensureChild(pPr, doc, 'outlineLvl', PPR_ORDER)
  setW(outline, 'val', level - 1)

  const rPr = ensureChild(style, doc, 'rPr', STYLE_ORDER)
  const bold = ensureChild(rPr, doc, 'b', RPR_ORDER)
  setW(bold, 'val', '1')
  const size = Math.round(headingFontSize(options.fontSizePt, level) * 2)
  const sz = ensureChild(rPr, doc, 'sz', RPR_ORDER)
  setW(sz, 'val', size)
  const szCs = ensureChild(rPr, doc, 'szCs', RPR_ORDER)
  setW(szCs, 'val', size)
}

function applyStyles(doc: Document, options: DocxFormatOptions, needHeadingStyles: boolean): void {
  const root = doc.getElementsByTagNameNS(W, 'styles')[0]
  if (!root) return

  let defaults = children(root).find((child) => child.localName === 'docDefaults')
  if (!defaults) {
    defaults = w(doc, 'docDefaults')
    root.insertBefore(defaults, root.firstChild)
  }

  const rprDefault = ensureChild(defaults, doc, 'rPrDefault', DEFAULTS_ORDER)
  const rPr = ensureChild(rprDefault, doc, 'rPr', RPR_ORDER)
  const fonts = ensureChild(rPr, doc, 'rFonts', RPR_ORDER)
  setW(fonts, 'ascii', options.fontAscii)
  setW(fonts, 'hAnsi', options.fontAscii)
  setW(fonts, 'eastAsia', options.fontEastAsia)
  setW(fonts, 'cs', options.fontAscii)
  const sz = ensureChild(rPr, doc, 'sz', RPR_ORDER)
  setW(sz, 'val', Math.round(options.fontSizePt * 2))
  const szCs = ensureChild(rPr, doc, 'szCs', RPR_ORDER)
  setW(szCs, 'val', Math.round(options.fontSizePt * 2))

  if (needHeadingStyles) {
    for (const level of [1, 2, 3] as const) ensureHeadingStyle(doc, root, level, options)
  }
}

/** 对 docx 字节应用排版设置；原文档字节不会被修改 */
export function formatDocxBytes(bytes: Uint8Array, options: DocxFormatOptions): DocxFormatResult {
  const files = unzipSync(bytes)
  const documentRaw = files['word/document.xml']
  if (!documentRaw) throw new Error('不是有效的 docx 文档（缺少 word/document.xml）')

  const documentDoc = parseXml(documentRaw)
  applyPageSetup(documentDoc, options)
  const stats = applyParagraphs(documentDoc, options)
  const patched: Record<string, Uint8Array> = {
    'word/document.xml': serializeXml(documentDoc, documentRaw),
  }

  const stylesRaw = files['word/styles.xml']
  if (stylesRaw) {
    const stylesDoc = parseXml(stylesRaw)
    applyStyles(stylesDoc, options, options.autoHeadings && stats.headings > 0)
    patched['word/styles.xml'] = serializeXml(stylesDoc, stylesRaw)
  }

  return { bytes: zipSync({ ...files, ...patched }), stats }
}

/** 文件级封装：读入 docx → 排版 → 写出（默认原地覆盖，可指定输出路径） */
export async function formatDocxFile(
  filePath: string,
  options: DocxFormatOptions,
  outPath?: string,
): Promise<{ path: string; outPath: string; stats: DocxFormatStats }> {
  const bytes = await readBytes(filePath)
  const result = formatDocxBytes(bytes, options)
  const target = outPath || filePath
  await writeBytes(target, result.bytes)
  return { path: filePath, outPath: target, stats: result.stats }
}
