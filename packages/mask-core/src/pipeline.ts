/**
 * 文件屏蔽管道（浏览器环境移植自旧 core/fileproc.js）
 *  - 文本类：txt/md/csv/json/代码等，TextDecoder 自动识别 UTF-8 / UTF-16LE / GBK，写回经 Rust 编码
 *  - Office 类：docx/xlsx/pptx（fflate 解 zip，仅替换文本节点，原文跨排版 run 时跳过，绝不破坏结构）
 *  - 老式 .doc/.dot（OLE2）：Rust doc_to_docx 转换为临时 .docx 再走 Office 管道，结果统一以 .docx 落地
 *  - PDF：文本层优先走可逆屏蔽重绘（pdfproc）；扫描件走 OCR 不可逆遮盖（pdfredact）
 *  - 图片：OCR 不可逆遮盖（imageredact）
 *  - 原文件永不被覆盖：屏蔽结果写为「xxx_屏蔽.ext」，还原结果写为「xxx_还原.ext」
 */
import { unzipSync, zipSync } from 'fflate'
import {
  maskText, restoreText, countCodes, hasRestorableCode, maskEdits, restoreEdits, cleanEdits,
  hasPlainMark, applyEdits,
} from './masker'
import { detect } from './detector'
import { collectEntities, createEntities, mergeEntities } from './entities'
import { xmlBlockTexts, transformXmlText, collectBlocks } from './xmltext'
import { maskXmlRanges, restoreXmlRanges, replaceXmlText, type TextEdit } from './selection'
import { LEGACY_EXTS, isLegacyDoc, getConverted, converterHint } from './docconvert'
import * as pdfproc from './pdfproc'
import * as pdfflow from './pdfflow'
import * as pdfredact from './pdfredact'
import * as imageredact from './imageredact'
import { residualCheckDetailed, residualGate } from './residual'
import { basename, dirname, extOf, join } from './paths'
import * as io from './tauri-io'

const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04]

export const MAX_SIZE = 20 * 1024 * 1024 // 20MB

/** 写入失败分类：文件被占用 / 无权限 → locked，其余归 error */
export function skipReasonForError(err: any) {
  const code = err && err.code
  return code === 'EBUSY' || code === 'EPERM' || code === 'EACCES' ? 'locked' : 'error'
}

/**
 * 系统垃圾文件（Office「~$」所有者锁文件、LibreOffice「.~lock」锁文件、缩略图/桌面配置等）
 * —— 不索引、不导入、不屏蔽
 */
export function isJunkFile(name: string): boolean {
  return (
    name.startsWith('~$') ||
    /^\.~lock\./.test(name) ||
    name === 'Thumbs.db' ||
    name === 'desktop.ini' ||
    name === '.DS_Store'
  )
}

export const TEXT_EXTS = new Set([
  'txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'jsonl', 'yaml', 'yml', 'toml',
  'xml', 'html', 'htm', 'shtml', 'ini', 'cfg', 'conf', 'log', 'srt', 'vtt', 'tex',
  'sql', 'js', 'ts', 'jsx', 'tsx', 'vue', 'py', 'java', 'kt', 'go', 'rs', 'c', 'h',
  'cpp', 'hpp', 'cs', 'php', 'rb', 'sh', 'bat', 'ps1', 'css', 'scss', 'less',
  'properties', 'env', 'gitignore', 'dockerfile', 'makefile',
])
export const OFFICE_EXTS = new Set(['docx', 'xlsx', 'pptx'])
export const PDF_EXTS = new Set(['pdf'])
export const IMAGE_EXTS = imageredact.IMAGE_EXTS

// Office 中需要处理的 XML 文本部件
const OFFICE_PARTS = [
  /^word\/document\.xml$/, /^word\/header\d*\.xml$/, /^word\/footer\d*\.xml$/,
  /^word\/footnotes\.xml$/, /^word\/endnotes\.xml$/, /^word\/comments\.xml$/,
  /^xl\/sharedStrings\.xml$/, /^xl\/worksheets\/sheet\d+\.xml$/,
  /^xl\/comments\d*\.xml$/,
  /^ppt\/slides\/slide\d+\.xml$/, /^ppt\/notesSlides\/notesSlide\d+\.xml$/,
  /^docProps\/core\.xml$/, /^docProps\/app\.xml$/, /^docProps\/custom\.xml$/,
]

// 元数据不走正文检测：正文规则会把 app.xml 里的模板编号当电话遮成
// 「087****8263〔电话·…〕」，而作者/标题/时间又只被部分命中。这里按字段清洗。
const CORE_CLEAR_FIELDS = [
  'dc:title', 'dc:subject', 'dc:creator', 'dc:description',
  'cp:keywords', 'cp:lastModifiedBy', 'cp:category', 'cp:contentStatus',
]
const CORE_DATE_FIELDS = ['dcterms:created', 'dcterms:modified', 'cp:lastPrinted']
const APP_CLEAR_FIELDS = ['Company', 'Manager', 'Template', 'Category']
const CUSTOM_VALUE_RE = /(<vt:(?:lpstr|bstr)>)[^<>]*(<\/vt:(?:lpstr|bstr)>)/gi

export function isMetadataPart(name: string): boolean {
  return /^docProps\/(?:core|app|custom)\.xml$/.test(String(name || ''))
}

/** 字段级清洗 OOXML 元数据：清空身份/标题字段、归一化时间戳 */
export function scrubOfficeMetadata(xml: string, name: string): string {
  let out = String(xml || '')
  const clear = name === 'docProps/core.xml' ? CORE_CLEAR_FIELDS
    : name === 'docProps/app.xml' ? APP_CLEAR_FIELDS : null
  if (clear) {
    for (const tag of clear) {
      const pair = new RegExp(`(<${tag}(?:\\s[^>]*)?>)[\\s\\S]*?(</${tag}>)`, 'gi')
      out = out.replace(pair, (_: any, a: any, b: any) => a + b)
      const self = new RegExp(`<${tag}(?:\\s[^>]*)?\\/>`, 'gi')
      out = out.replace(self, `<${tag}></${tag}>`)
    }
  }
  if (name === 'docProps/core.xml') {
    for (const tag of CORE_DATE_FIELDS) {
      const pair = new RegExp(`(<${tag}(?:\\s[^>]*)?>)[\\s\\S]*?(</${tag}>)`, 'gi')
      out = out.replace(pair, (_: any, a: any, b: any) => a + '2000-01-01T00:00:00Z' + b)
    }
  }
  if (name === 'docProps/custom.xml') out = out.replace(CUSTOM_VALUE_RE, (_: any, a: any, b: any) => a + b)
  return out
}

/* ---------------- 编码识别 ---------------- */

export interface DecodedText {
  encoding: 'utf-8' | 'utf-16le' | 'gbk'
  text: string
  bom: boolean
}

/** null 表示二进制/无法识别 */
export function decodeBuffer(buf: Uint8Array): DecodedText | null {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return { encoding: 'utf-8', bom: true, text: new TextDecoder('utf-8').decode(buf.subarray(3)) }
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return { encoding: 'utf-16le', bom: true, text: new TextDecoder('utf-16le').decode(buf.subarray(2)) }
  }
  // 尝试严格 UTF-8
  try {
    const dec = new TextDecoder('utf-8', { fatal: true })
    return { encoding: 'utf-8', bom: false, text: dec.decode(buf) }
  } catch { /* 不是合法 UTF-8，继续 */ }

  // GBK（中文 Windows 常见）
  const text = new TextDecoder('gbk').decode(buf)
  const bad = (text.match(/\ufffd/g) || []).length
  const cjk = (text.match(/[\u4e00-\u9fa5]/g) || []).length
  if (bad > 0 && bad / Math.max(text.length, 1) > 0.01) return null // 乱码率高 → 二进制
  if (bad === 0 && cjk === 0 && buf.includes(0)) return null        // 含 NUL → 二进制
  return { encoding: 'gbk', bom: false, text }
}

/* ---------------- 老式 .doc 入口归一化 ---------------- */

/**
 * 老格式文件的结果统一使用 .docx 后缀：
 * 屏蔽值比原文长，无法在不重建 piece table 的前提下写回 OLE2 二进制。
 */
export function outputNameOf(name: string): string {
  const s = String(name || '')
  const ext = extOf(s)
  return LEGACY_EXTS.has(ext) ? s.slice(0, s.length - ext.length - 1) + '.docx' : s
}

/** 文件头是否为 zip（OOXML）——用于识别「后缀是 .doc、内容其实是 docx」的情况 */
async function isZipFile(p: string): Promise<boolean> {
  try {
    const head = await io.readHead(p, 4)
    return head.length === 4 && ZIP_MAGIC.every((b, i) => head[i] === b)
  } catch {
    return false
  }
}

export interface NormalizedSource {
  src: string
  ext: string
  legacy: boolean
  /** legacy 转换失败的真实原因（供界面提示，避免只有笼统的「转换失败」） */
  convertError?: string
}

/**
 * 把「待读源文件」归一化为管道能处理的形式：
 *  - 普通文件 → 原样
 *  - 真 .doc/.dot（OLE2）→ 转换后的临时 .docx；转换不可用时 ext='legacy'
 *  - 后缀是 .doc 但其实是 OOXML zip → 直接按 docx 处理
 */
export async function normalizeSource(filePath: string): Promise<NormalizedSource> {
  const ext = extOf(filePath)
  const legacyName = LEGACY_EXTS.has(ext)
  if (await isZipFile(filePath)) return { src: filePath, ext: legacyName ? 'docx' : ext, legacy: legacyName }
  if (await isLegacyDoc(filePath)) {
    const converted = await getConverted(filePath)
    if ('path' in converted) return { src: converted.path, ext: 'docx', legacy: true }
    return { src: filePath, ext: 'legacy', legacy: true, convertError: converted.error }
  }
  if (legacyName) return { src: filePath, ext: 'legacy', legacy: true }
  return { src: filePath, ext, legacy: false }
}

function legacyUnavailable(filePath: string, convertError?: string) {
  return { ok: false, path: filePath, skipped: 'legacy-convert', reason: convertError || converterHint() }
}

/* ---------------- 命名 ---------------- */

// 结果后缀：_屏蔽 / _还原，可带序号（_02、_03…），仅剥离位于结尾的
const RESULT_SUFFIX_RE = /_(屏蔽|还原)(?:_\d{1,3})*$/

/** 去掉结尾的 _屏蔽 / _还原（含可能存在的序号），得到原始基名 */
function stripResultSuffix(base: string): string {
  let out = String(base || '')
  let prev
  do {
    prev = out
    out = out.replace(RESULT_SUFFIX_RE, '')
  } while (out !== prev && out)
  return out || base
}

/**
 * 屏蔽结果路径：xxx_屏蔽.ext
 * 还原产物再次屏蔽时按原名归类 —— 「06_民事起诉状_还原.docx」→「06_民事起诉状_屏蔽.docx」
 */
export function maskedPathOf(p: string): string {
  const base = basename(p)
  const ext = extOf(p)
  const stem = ext ? base.slice(0, base.length - ext.length - 1) : base
  return join(dirname(p), `${stripResultSuffix(stem)}_屏蔽${ext ? '.' + ext : ''}`)
}

/** 还原结果路径：xxx_还原.ext（屏蔽产物 → 还原产物，名字回到原名） */
export function restoredPathOf(p: string): string {
  const base = basename(p)
  const ext = extOf(p)
  const stem = ext ? base.slice(0, base.length - ext.length - 1) : base
  return join(dirname(p), `${stripResultSuffix(stem)}_还原${ext ? '.' + ext : ''}`)
}

/* ---------------- 文本节点安全替换（Office XML 用） ---------------- */

const ENTITY_PRESCAN_LIMIT = 1.5 * 1024 * 1024

function inheritedEntities(knownNames: string[] | undefined, opts: any = {}) {
  const legacy = createEntities()
  if (knownNames) for (const value of knownNames) legacy.name.add(value)
  if (opts.knownPlaces) for (const value of opts.knownPlaces) legacy.address.add(value)
  return legacy
}

/** 姓名哈希：仅接受调用方显式传入，不读账本/缓存 */
function knownHashesFor(opts: any = {}) {
  return opts.knownNameHashes ? new Set(opts.knownNameHashes) : new Set()
}

function collectFileEntities(segments: string[], toggles: any, inherited: any) {
  let total = 0
  for (const seg of segments) {
    total += seg ? seg.length : 0
    if (total > ENTITY_PRESCAN_LIMIT) return mergeEntities(inherited)
  }
  return collectEntities(segments, { toggles, knownEntities: inherited })
}

/* ---------------- 质量门禁：残留自检 ---------------- */

/** 兼容旧调用：只返回 warning 字符串；详细报告用 residualCheckDetailed */
export function residualCheck(maskedText: string, toggles: any, knownNames?: any, knownEntities?: any) {
  return residualCheckDetailed(maskedText, toggles, knownNames, knownEntities)?.code
}

/**
 * 段落级拼接 → 统一检测 → 编辑映射回各 <w:t> 节点。
 * 只改 >text< 之间的内容，标签、属性、run 结构一律不动。
 */
function maskXmlText(xml: string, vault: any, toggles: any, knownEntities: any, knownNameHashes: any, maskStyle: any) {
  const counts: Record<string, number> = {}
  const textEdits: TextEdit[] = []
  const expectedBlocks: string[] = []
  const originalBlocks = collectBlocks(xml)
  const r = transformXmlText(xml, (blockText: string, boundaries: any) => {
    const { edits, items, counts: bc } = maskEdits(blockText, vault, {
      toggles, knownEntities, knownNameHashes, boundaries, maskStyle,
    })
    expectedBlocks.push(applyEdits(blockText, edits))
    for (const e of edits) textEdits.push({ from: blockText.slice(e.start, e.end), to: e.replacement })
    for (const t of Object.keys(bc || {})) (counts as any)[t] = ((counts as any)[t] || 0) + (bc as any)[t]
    return { edits, count: items.length }
  })
  // 正文完整性：XML 节点映射回读后，每个逻辑块必须与编辑预期逐字一致。
  // 只验证「非敏感正文没有被吞掉」，不参与敏感信息判定。
  // 用原始块掩码筛选实际块，避免「整块被遮后变空」导致索引错位。
  const actualBlocks = collectBlocks(r.xml)
    .map((b) => b.text)
    .filter((_, i) => Boolean(originalBlocks[i] && originalBlocks[i].text))
  let integrity: any = null
  for (let i = 0; i < expectedBlocks.length; i++) {
    if (actualBlocks[i] === expectedBlocks[i]) continue
    const a = expectedBlocks[i]
    const b = actualBlocks[i] || ''
    let at = 0
    while (at < a.length && at < b.length && a[at] === b[at]) at++
    integrity = {
      code: 'text-integrity', block: i, index: at,
      expected: a.slice(Math.max(0, at - 20), at + 40),
      actual: b.slice(Math.max(0, at - 20), at + 40),
    }
    break
  }
  return { xml: r.xml, count: r.count, counts, edits: textEdits, integrity }
}

function restoreXmlText(xml: string, vault: any) {
  const missing: string[] = []
  const textEdits: TextEdit[] = []
  const r = transformXmlText(xml, (blockText: string) => {
    if (!blockText.includes('〔')) return { edits: [], count: 0 }
    const x = restoreEdits(blockText, vault)
    for (const c of x.missing) if (!missing.includes(c)) missing.push(c)
    const edits = cleanEdits(x.edits)
    for (const e of edits) textEdits.push({ from: blockText.slice(e.start, e.end), to: e.replacement })
    return { edits, count: x.restored.length }
  })
  return { xml: r.xml, count: r.count, missing, edits: textEdits }
}

/* ---------------- 内容识别 ---------------- */

/**
 * 读取文件中可供判断的纯文本
 * @returns 二进制 / 超大 / 不支持格式返回 null
 */
export async function readFileText(filePath: string): Promise<string | null> {
  let n: NormalizedSource
  let stat
  try {
    n = await normalizeSource(filePath)
    if (n.ext === 'legacy') return null
    stat = await io.fileStat(n.src)
  } catch {
    return null
  }
  if (!stat.exists || stat.size > MAX_SIZE) return null
  const ext = n.ext

  if (OFFICE_EXTS.has(ext)) {
    try {
      const zip = unzipSync(await io.readBytes(n.src))
      const parts: string[] = []
      for (const name of Object.keys(zip)) {
        if (!OFFICE_PARTS.some((re) => re.test(name))) continue
        // 元数据不当正文语料：作者/模板号会污染案卷实体表
        if (isMetadataPart(name)) continue
        const xml = new TextDecoder('utf-8').decode(zip[name])
        // 段落级拼接：跨 run 的关键词、地址、机构名、姓名语境在此恢复
        const blocks = xmlBlockTexts(xml)
        if (blocks.length) parts.push(blocks.join('\n'))
      }
      return parts.join('\n')
    } catch {
      return null
    }
  }
  if (TEXT_EXTS.has(ext) || ext === '') {
    try {
      const dec = decodeBuffer(await io.readBytes(n.src))
      return dec ? dec.text : null
    } catch {
      return null
    }
  }
  return null
}

/**
 * 明显的屏蔽/还原产物文件名：映射库暂时缺失时也走还原分支，
 * 由 restoreFile 明确提示哪些编码无法还原，而不是把产物当明文二次屏蔽。
 */
function isResultFileName(filePath: string): boolean {
  return /_(屏蔽|还原)/.test(basename(filePath))
}

/**
 * 按内容 + 映射库判断处理方式：只有编码在映射库中查得到才算屏蔽产物 → 还原。
 * 仅有编码外观（测试样例〔姓名·abcdef〕等）的明文一律 → 屏蔽，避免整份文件
 * 被当成还原、原样写回。无法读取内容时返回 'mask'，交由 maskFile 给出明确提示。
 */
export async function detectFileIntent(filePath: string, vault: any): Promise<'mask' | 'restore'> {
  // 图片走 OCR 不可逆遮盖，不按 vault 编码判断还原
  if (isImage(filePath)) return 'mask'
  const text = await readFileText(filePath)
  if (!text || countCodes(text) === 0) return 'mask'
  return hasRestorableCode(text, vault) || isResultFileName(filePath) ? 'restore' : 'mask'
}

/* ---------------- 单文件处理 ---------------- */

export interface FileProcResult {
  ok: boolean
  path: string
  maskedPath?: string
  restoredPath?: string
  count?: number
  counts?: Record<string, number>
  resolved?: number
  missing?: string[]
  skipped?: string
  reason?: string
  warning?: string
  residual?: any
  [k: string]: any
}

/**
 * 屏蔽一个文件
 * @param outPath 指定结果路径（不传则写为同目录的「xxx_屏蔽.ext」）
 */
export async function maskFile(
  filePath: string,
  vault: any,
  toggles: any,
  outPath?: string,
  knownNames?: string[],
  opts: any = {},
): Promise<FileProcResult> {
  const n = await normalizeSource(filePath)
  if (n.ext === 'legacy') return legacyUnavailable(filePath, n.convertError)
  const stat = await io.fileStat(n.src)
  if (stat.size > MAX_SIZE) return { ok: false, path: filePath, skipped: 'too-large' }
  // 「仅标已屏蔽」产物正文没有编码，detectFileIntent 会把它当明文再遮一遍。
  // 用结果文件名 + 固定标记识别，直接跳过，避免生成 _屏蔽_屏蔽 之类的怪文件。
  if (isResultFileName(filePath) && hasPlainMark(await readFileText(filePath) || '')) {
    return { ok: false, path: filePath, skipped: 'already-masked' }
  }
  const out = outPath || maskedPathOf(outputNameOf(filePath))

  if (OFFICE_EXTS.has(n.ext)) {
    const r = await maskOffice(n.src, vault, toggles, out, knownNames, opts)
    r.path = filePath // 报告里始终是用户拖入的原文件
    return r
  }
  if (TEXT_EXTS.has(n.ext) || n.ext === '') {
    const dec = decodeBuffer(await io.readBytes(n.src))
    if (!dec) return { ok: false, path: filePath, skipped: 'binary' }
    if (countCodes(dec.text) > 0 && /_(屏蔽|还原)/.test(basename(filePath))) {
      return { ok: false, path: filePath, skipped: 'already-masked' }
    }
    // 文件独立：实体只从本文件内容自收集，不读写跨文件缓存。
    const knownHashes = knownHashesFor(opts)
    const inherited = inheritedEntities(knownNames, opts)
    const knownEnt = collectFileEntities([dec.text], toggles, inherited)
    const r = maskText(dec.text, vault, {
      toggles, knownEntities: knownEnt, knownNameHashes: knownHashes, maskStyle: opts.maskStyle,
    })
    if (r.items.length === 0) return { ok: true, path: filePath, count: 0, counts: {}, skipped: 'no-pii' }
    await io.writeText(out, r.masked, dec.encoding, dec.bom)
    // 质量门禁：对屏蔽产物复检；严格模式下删除产物并阻断交付
    const gate = await residualGate(r.masked, toggles, { ...opts, removeArtifact: io.removeFile }, out)
    if (gate.ok === false) return { ...gate, ok: false, path: filePath }
    return { ok: true, path: filePath, maskedPath: out, count: r.items.length, counts: r.counts, ...(gate.warning ? gate : {}) }
  }
  return { ok: false, path: filePath, skipped: 'unsupported', reason: n.ext }
}

/**
 * 还原一个屏蔽文件（也支持任意含〔编码〕的文本文件）
 * @param outPath 指定结果路径（不传则写为同目录的「xxx_还原.ext」）
 */
export async function restoreFile(
  filePath: string,
  vault: any,
  outPath?: string,
): Promise<FileProcResult> {
  const n = await normalizeSource(filePath)
  if (n.ext === 'legacy') return legacyUnavailable(filePath, n.convertError)
  const stat = await io.fileStat(n.src)
  if (stat.size > MAX_SIZE) return { ok: false, path: filePath, skipped: 'too-large' }

  if (OFFICE_EXTS.has(n.ext)) {
    const r = await restoreOffice(n.src, vault, outPath || restoredPathOf(outputNameOf(filePath)))
    r.path = filePath
    return r
  }
  const dec = decodeBuffer(await io.readBytes(n.src))
  if (!dec) return { ok: false, path: filePath, skipped: 'binary' }
  const r = restoreText(dec.text, vault)
  if (r.resolved === 0 && r.missing.length === 0) {
    return { ok: false, path: filePath, skipped: 'no-codes' }
  }
  const out = outPath || restoredPathOf(outputNameOf(filePath))
  await io.writeText(out, r.text, dec.encoding, dec.bom)
  return { ok: true, path: filePath, restoredPath: out, resolved: r.resolved, missing: r.missing }
}

/* ---------------- Office (docx/xlsx/pptx) ---------------- */

const textEnc = new TextEncoder()
const textDec = new TextDecoder('utf-8')

async function maskOffice(
  filePath: string,
  vault: any,
  toggles: any,
  outPath: string | undefined,
  knownNames: string[] | undefined,
  opts: any = {},
): Promise<FileProcResult> {
  try {
    const files = unzipSync(await io.readBytes(filePath))
    const parts: { name: string; xml: string }[] = []
    for (const name of Object.keys(files)) {
      if (!OFFICE_PARTS.some((re) => re.test(name))) continue
      parts.push({ name, xml: textDec.decode(files[name]) })
    }
    const out = outPath || maskedPathOf(filePath)
    const knownHashes = knownHashesFor(opts)
    // 先按逻辑块确认实体，再把完整实体表套用到全部段落和表格单元格。
    // 元数据不进语料：作者、模板号、时间戳不是案卷实体。
    const segments: string[] = []
    for (const p of parts) {
      if (!isMetadataPart(p.name)) segments.push(...xmlBlockTexts(p.xml))
    }
    const inherited = inheritedEntities(knownNames, opts)
    const knownEnt = collectFileEntities(segments, toggles, inherited)

    let count = 0
    const counts: Record<string, number> = {}
    const textEdits: TextEdit[] = []
    let touched = false
    let integrity: any = null
    const patched: Record<string, Uint8Array> = {}
    for (const p of parts) {
      if (isMetadataPart(p.name)) {
        const cleaned = scrubOfficeMetadata(p.xml, p.name)
        if (cleaned !== p.xml) {
          patched[p.name] = textEnc.encode(cleaned)
          touched = true
        }
        continue
      }
      let xml = p.xml
      let c = 0
      const r = maskXmlText(xml, vault, toggles, knownEnt, knownHashes, opts.maskStyle)
      if (r.integrity && !integrity) integrity = r.integrity
      c += r.count
      textEdits.push(...r.edits)
      for (const t of Object.keys(r.counts || {})) (counts as any)[t] = ((counts as any)[t] || 0) + (r.counts as any)[t]
      if (c > 0) {
        xml = r.xml
        patched[p.name] = textEnc.encode(xml)
        count += c
        touched = true
      }
    }
    if (!touched) return { ok: true, path: filePath, count: 0, counts: {}, skipped: 'no-pii' }
    const outBytes = zipSync({ ...files, ...patched })
    await io.writeBytes(out, outBytes)
    // 质量门禁：对屏蔽产物（段落级拼接）复检
    const maskedZip = unzipSync(outBytes)
    const maskedParts: string[] = []
    for (const p of parts) {
      if (isMetadataPart(p.name)) continue
      const data = maskedZip[p.name]
      if (data) maskedParts.push(...xmlBlockTexts(textDec.decode(data)))
    }
    const gate = await residualGate(maskedParts.join('\n'), toggles, { ...opts, removeArtifact: io.removeFile, integrity }, out)
    if (gate.ok === false) return { ...gate, ok: false, path: filePath }
    return { ok: true, path: filePath, maskedPath: out, count, counts, textEdits, ...(gate.warning ? gate : {}) }
  } catch (err: any) {
    return { ok: false, path: filePath, skipped: skipReasonForError(err), reason: String((err && err.message) || err) }
  }
}

async function restoreOffice(filePath: string, vault: any, outPath: string | undefined): Promise<FileProcResult> {
  try {
    const files = unzipSync(await io.readBytes(filePath))
    let count = 0
    let touched = false
    let missing: string[] = []
    const textEdits: TextEdit[] = []
    const patched: Record<string, Uint8Array> = {}
    for (const name of Object.keys(files)) {
      if (!OFFICE_PARTS.some((re) => re.test(name))) continue
      const xml = textDec.decode(files[name])
      const r = restoreXmlText(xml, vault)
      if (r.count > 0) {
        patched[name] = textEnc.encode(r.xml)
        count += r.count
        textEdits.push(...r.edits)
        touched = true
      }
      missing = missing.concat(r.missing || [])
    }
    if (!touched) return { ok: false, path: filePath, skipped: 'no-codes' }
    const out = outPath || restoredPathOf(filePath)
    await io.writeBytes(out, zipSync({ ...files, ...patched }))
    return { ok: true, path: filePath, restoredPath: out, resolved: count, missing, textEdits }
  } catch (err: any) {
    return { ok: false, path: filePath, skipped: skipReasonForError(err), reason: String((err && err.message) || err) }
  }
}

/* ---------------- 工作室定向处理（查找屏蔽 / 定向还原 / 手动遮盖） ---------------- */

/**
 * 「查找屏蔽」：把给定文本的全部出现按当前屏蔽方式写进 docx（进映射库，可还原）。
 * 与自动屏蔽不同：不跑全文档检测、不做残留门禁（允许文档里保留其它未屏蔽内容），
 * 仅清元数据；文本匹配在逻辑块内去空白归一化。
 */
export async function maskDocxTextsFile(
  filePath: string,
  texts: Array<string | { value: string; type?: string }>,
  vault: any,
  toggles: any,
  outPath: string | undefined,
  opts: any = {},
): Promise<FileProcResult> {
  try {
    const files = unzipSync(await io.readBytes(filePath))
    let count = 0
    const counts: Record<string, number> = {}
    const textEdits: TextEdit[] = []
    const patched: Record<string, Uint8Array> = {}
    let touched = false
    for (const name of Object.keys(files)) {
      if (!OFFICE_PARTS.some((re) => re.test(name))) continue
      if (isMetadataPart(name)) {
        // 屏蔽产物同样不留作者/模板号等元数据线索
        const xml = textDec.decode(files[name])
        const cleaned = scrubOfficeMetadata(xml, name)
        if (cleaned !== xml) {
          patched[name] = textEnc.encode(cleaned)
          touched = true
        }
        continue
      }
      const r = maskXmlRanges(textDec.decode(files[name]), texts, vault, {
        toggles, maskStyle: opts.maskStyle,
      })
      if (r.count > 0) {
        patched[name] = textEnc.encode(r.xml)
        count += r.count
        textEdits.push(...r.edits)
        for (const t of Object.keys(r.counts || {})) {
          counts[t] = (counts[t] || 0) + (r.counts as any)[t]
        }
        touched = true
      }
    }
    if (!count) return { ok: false, path: filePath, skipped: 'not-found', reason: '未能在文档中定位所选文本' }
    const out = outPath || maskedPathOf(filePath)
    await io.writeBytes(out, zipSync({ ...files, ...patched }))
    return { ok: true, path: filePath, maskedPath: out, count, counts, textEdits }
  } catch (err: any) {
    return { ok: false, path: filePath, skipped: skipReasonForError(err), reason: String((err && err.message) || err) }
  }
}

/**
 * 「定向还原」：只还原指定编码的全部出现，文档中其它编码的屏蔽保持不动。
 * 不写映射库、不动元数据。
 */
export async function restoreDocxCodesFile(
  filePath: string,
  codes: string[],
  vault: any,
  outPath: string | undefined,
): Promise<FileProcResult> {
  try {
    const files = unzipSync(await io.readBytes(filePath))
    let count = 0
    let missing: string[] = []
    const textEdits: TextEdit[] = []
    const patched: Record<string, Uint8Array> = {}
    for (const name of Object.keys(files)) {
      if (!OFFICE_PARTS.some((re) => re.test(name))) continue
      if (isMetadataPart(name)) continue
      const r = restoreXmlRanges(textDec.decode(files[name]), codes, vault)
      if (r.count > 0) {
        patched[name] = textEnc.encode(r.xml)
        count += r.count
        textEdits.push(...r.edits)
      }
      missing = missing.concat(r.missing || [])
    }
    if (!count) {
      return {
        ok: false, path: filePath, skipped: 'not-found',
        reason: missing.length
          ? `文档中未找到该编码的出现，且映射库查不到 ${missing.join('、')}`
          : '文档中未找到该编码的出现',
      }
    }
    const out = outPath || restoredPathOf(filePath)
    await io.writeBytes(out, zipSync({ ...files, ...patched }))
    return { ok: true, path: filePath, restoredPath: out, resolved: count, missing, textEdits }
  } catch (err: any) {
    return { ok: false, path: filePath, skipped: skipReasonForError(err), reason: String((err && err.message) || err) }
  }
}

/**
 * Word 查找替换：把 docx 中给定文本替换为新文本（写入工作副本）。
 * 匹配忽略空白（跨 run 排版）；opts.caseSensitive 控制大小写敏感；
 * opts.ordinal 为 0 基的第 N 处（逐个替换），不传则替换全部。
 * 不动元数据、不写映射库，属于普通编辑而非脱敏处理。
 */
export async function replaceDocxTextFile(
  filePath: string,
  from: string,
  to: string,
  outPath: string | undefined,
  opts: any = {},
): Promise<FileProcResult> {
  try {
    const files = unzipSync(await io.readBytes(filePath))
    const wanted = Number.isFinite(opts.ordinal) ? Math.max(0, Math.floor(opts.ordinal)) : null
    let ordinalStart = 0
    let count = 0
    let replaced = false
    const textEdits: TextEdit[] = []
    const patched: Record<string, Uint8Array> = {}
    for (const name of Object.keys(files)) {
      if (wanted !== null && replaced) break
      if (!OFFICE_PARTS.some((re) => re.test(name))) continue
      if (isMetadataPart(name)) continue
      const r = replaceXmlText(textDec.decode(files[name]), from, to, {
        caseSensitive: !!opts.caseSensitive,
        ordinal: wanted === null ? undefined : wanted,
        ordinalStart,
      })
      ordinalStart = r.ordinalAfter || 0
      if (r.count > 0) {
        patched[name] = textEnc.encode(r.xml)
        count += r.count
        textEdits.push(...r.edits)
        replaced = true
      }
    }
    if (!count) {
      return { ok: false, path: filePath, skipped: 'not-found', reason: '未找到要替换的文本' }
    }
    const out = outPath || maskedPathOf(filePath)
    await io.writeBytes(out, zipSync({ ...files, ...patched }))
    return { ok: true, path: filePath, maskedPath: out, count, textEdits }
  } catch (err: any) {
    return { ok: false, path: filePath, skipped: skipReasonForError(err), reason: String((err && err.message) || err) }
  }
}

/**
 * 人员信息批量替换：一次解压，把多组 from→to 依次应用到 Office XML 文本块，
 * 只写出一份副本，原文件永不覆盖。长串优先，避免「地址中含姓名」时短串先被改掉
 * 导致长串失配；每组仍沿用 replaceXmlText 的跨 run / 忽略空白匹配口径。
 */
export async function replaceDocxTextPairsFile(
  filePath: string,
  pairs: Array<{ from: string; to: string }>,
  outPath: string | undefined,
  opts: any = {},
): Promise<FileProcResult> {
  const list = (pairs || [])
    .map((p) => ({ from: String(p?.from ?? ''), to: String(p?.to ?? '') }))
    .filter((p) => p.from && p.from !== p.to)
    .sort((a, b) => b.from.length - a.from.length)
  try {
    if (!list.length || !outPath) {
      return {
        ok: false, path: filePath, skipped: 'not-found',
        reason: !list.length ? '没有有效的替换项' : '无法确定产物路径',
      }
    }
    const files = unzipSync(await io.readBytes(filePath))
    let count = 0
    const textEdits: TextEdit[] = []
    const patched: Record<string, Uint8Array> = {}
    for (const name of Object.keys(files)) {
      if (!OFFICE_PARTS.some((re) => re.test(name))) continue
      if (isMetadataPart(name)) continue
      let xml = textDec.decode(files[name])
      let changed = false
      for (const p of list) {
        const r = replaceXmlText(xml, p.from, p.to, { caseSensitive: !!opts.caseSensitive })
        if (r.count > 0) {
          xml = r.xml
          count += r.count
          textEdits.push(...r.edits)
          changed = true
        }
      }
      if (changed) patched[name] = textEnc.encode(xml)
    }
    if (!count) {
      return { ok: false, path: filePath, skipped: 'not-found', reason: '文档中未找到要替换的文本' }
    }
    await io.writeBytes(outPath, zipSync({ ...files, ...patched }))
    return { ok: true, path: filePath, maskedPath: outPath, count, textEdits }
  } catch (err: any) {
    return { ok: false, path: filePath, skipped: skipReasonForError(err), reason: String((err && err.message) || err) }
  }
}

/** 「手动遮盖」：对 PDF 指定页的归一化矩形做不可逆涂黑（命名与自动遮盖一致） */
export async function redactPdfRectsFile(
  filePath: string,
  rectsPerPage: Record<number, Array<{ x: number; y: number; width: number; height: number }>>,
  outPath: string | undefined,
  opts: any = {},
): Promise<FileProcResult> {
  if (!isPdf(filePath)) {
    return { ok: false, path: filePath, skipped: 'unsupported', reason: '框选/区域遮盖仅支持 PDF 文档' }
  }
  try {
    const stat = await io.fileStat(filePath)
    if (!stat.exists || stat.size > MAX_SIZE) return { ok: false, path: filePath, skipped: 'too-large' }
    const out = outPath || pdfredact.redactedPathOf(filePath)
    const r = await pdfredact.redactPdfRects(filePath, rectsPerPage, out, {
      dpi: opts.dpi,
      blockColor: opts.blockColor,
      showLabel: opts.showLabel,
    })
    if (r && typeof r.path === 'string') r.path = filePath // 报告里始终是用户视角的源文件
    return r
  } catch (err: any) {
    return { ok: false, path: filePath, skipped: skipReasonForError(err), reason: String((err && err.message) || err) }
  }
}

/* ---------------- 批量 ---------------- */

/** 收集拖入项（支持目录递归，最多 200 个受支持文件；跳过 ~$ 锁文件等系统垃圾） */
export async function collectPaths(inputPaths: string[]): Promise<string[]> {
  const out: string[] = []
  const supported = (ext: string) =>
    TEXT_EXTS.has(ext) || OFFICE_EXTS.has(ext) || PDF_EXTS.has(ext)
    || IMAGE_EXTS.has(ext) || LEGACY_EXTS.has(ext) || ext === ''
  for (const p of inputPaths || []) {
    const st = await io.fileStat(p).catch(() => null)
    if (!st) continue
    if (st.isDir) {
      // 目录走根目录扫描（Rust 侧跳过 node_modules/.git 等杂物）
      const scan = await io.indexScan(p).catch(() => null)
      if (!scan) continue
      for (const it of scan.entries) {
        if (out.length >= 200) break
        if (isJunkFile(it.n)) continue
        if (supported(it.e)) out.push(join(p, it.p))
      }
    } else {
      if (isJunkFile(basename(p))) continue
      const ext = extOf(p)
      if (supported(ext)) out.push(p)
    }
  }
  return out.slice(0, 200)
}

/* ---------------- PDF（异步：pdfjs 文本层提取 + 重新生成） ---------------- */

export const isPdf = (p: string) => PDF_EXTS.has(extOf(p || ''))

/** 读取 PDF 文本层（供意图判断/预扫），无文本层返回 null */
export async function readPdfText(filePath: string): Promise<string | null> {
  try {
    const stat = await io.fileStat(filePath)
    if (!stat.exists || stat.size > MAX_SIZE) return null
    const ex = await pdfproc.extractPdf(await io.readBytes(filePath))
    if (!ex.hasText) return null
    // 预扫文本与涂黑检测同源：段落流让跨行实体可被第一遍收集，
    // 剥除文本层空格噪声，避免 knownEntities 传播表里只有被截断的残值
    return pdfflow.flowTextFromPages(ex.pages as any)
  } catch {
    return null
  }
}

/**
 * PDF 只有一种处理意图：不可逆遮盖。
 * PDF 改为涂黑后不再产生可还原编码，且产品要求 PDF 永不还原，因此恒返回 mask。
 */
export async function detectPdfIntent(_filePath: string, _vault: any) {
  return 'mask' as const
}

/**
 * 遮蔽 PDF：逐行 maskText → 重新生成 PDF。
 * 扫描件（无文本层）返回 skipped='pdf-no-text'，留待 OCR。
 */
export async function maskPdfFile(
  filePath: string,
  vault: any,
  toggles: any,
  outPath?: string,
  opts: any = {},
): Promise<FileProcResult> {
  if (!isPdf(filePath)) return maskFile(filePath, vault, toggles, outPath, opts.knownNames, opts)
  try {
    const stat = await io.fileStat(filePath)
    if (!stat.exists || stat.size > MAX_SIZE) return { ok: false, path: filePath, skipped: 'too-large' }
    const ex = await pdfproc.extractPdf(await io.readBytes(filePath))
    if (!ex.hasText) return { ok: false, path: filePath, skipped: 'pdf-no-text' }
    const out = outPath || maskedPathOf(filePath)
    const perPage: string[][] = []
    let count = 0
    const counts: Record<string, number> = {}
    const knownHashes = knownHashesFor(opts)
    const inherited = inheritedEntities(opts.knownNames, opts)
    const blocks = ex.pages.flatMap((page: any) => page.lines.map((line: any) => line.text))
    const knownEnt = collectFileEntities(blocks, toggles, inherited)
    for (const page of ex.pages) {
      const lines: string[] = []
      for (const line of page.lines) {
        const r = maskText(line.text, vault, {
          toggles,
          knownEntities: knownEnt,
          knownNameHashes: knownHashes,
        })
        count += r.items.length
        for (const t of Object.keys(r.counts || {})) (counts as any)[t] = ((counts as any)[t] || 0) + (r.counts as any)[t]
        lines.push(r.masked)
      }
      perPage.push(lines)
    }
    if (count === 0) return { ok: true, path: filePath, count: 0, counts: {}, skipped: 'no-pii' }
    const bytes = await pdfproc.renderPdf(ex, perPage, opts.pdfFont)
    await io.writeBytes(out, bytes)
    // 质量门禁：对屏蔽产物复检
    const maskedJoined = perPage.map((l) => l.join('\n')).join('\n')
    const gate = await residualGate(maskedJoined, toggles, { ...opts, removeArtifact: io.removeFile }, out)
    if (gate.ok === false) return { ...gate, ok: false, path: filePath }
    return { ok: true, path: filePath, maskedPath: out, count, counts, ...(gate.warning ? gate : {}) }
  } catch (err: any) {
    return { ok: false, path: filePath, skipped: skipReasonForError(err), reason: String((err && err.message) || err) }
  }
}

/**
 * PDF 不可逆遮盖：定位敏感区域 → 整页栅格化 → 黑框覆盖 → 无文本层 PDF。
 * 与 maskPdfFile 的区别：不写 vault、不产生〔编码〕、不支持还原。
 */
export async function redactPdfFile(
  filePath: string,
  vault: any,
  toggles: any,
  outPath?: string,
  opts: any = {},
): Promise<FileProcResult> {
  if (!isPdf(filePath)) return maskFile(filePath, vault, toggles, outPath, opts.knownNames, opts)
  try {
    const stat = await io.fileStat(filePath)
    if (!stat.exists || stat.size > MAX_SIZE) return { ok: false, path: filePath, skipped: 'too-large' }
    const out = outPath || pdfredact.redactedPathOf(filePath)
    return await pdfredact.redactPdfFile(filePath, toggles, outPath, {
      dpi: opts.pdfDpi || opts.dpi,
      ocrEngineDir: opts.ocrEngineDir,
      padding: opts.pdfPadding,
      strictResidual: opts.strictResidual,
      blockColor: opts.blockColor,
      showLabel: opts.showLabel,
    })
  } catch (err: any) {
    return { ok: false, path: filePath, skipped: skipReasonForError(err), reason: String((err && err.message) || err) }
  }
}

/** PDF 永不支持还原：核心层直接拒绝，避免任何调用方绕过限制 */
export async function restorePdfFile(filePath: string, vault: any, outPath?: string): Promise<FileProcResult> {
  if (!isPdf(filePath)) return restoreFile(filePath, vault, outPath)
  return { ok: false, path: filePath, skipped: 'pdf-restore-disabled' }
}

/* ---------------- 图片（异步：OCR 识别 + 不可逆遮盖） ---------------- */

export const isImage = (p: string) => IMAGE_EXTS.has(extOf(p || ''))

/** 图片只有一种处理意图：不可逆遮盖（OCR 定位后涂黑，不写 vault） */
export function detectImageIntent() {
  return 'mask' as const
}

/** 图片不可逆遮盖：OCR 定位敏感文字 → 黑框覆盖 → 重新编码（丢元数据） */
export async function redactImageFile(
  filePath: string,
  vault: any,
  toggles: any,
  outPath?: string,
  opts: any = {},
): Promise<FileProcResult> {
  if (!isImage(filePath)) return maskFile(filePath, vault, toggles, outPath, opts.knownNames, opts)
  try {
    const stat = await io.fileStat(filePath)
    if (!stat.exists || stat.size > MAX_SIZE) return { ok: false, path: filePath, skipped: 'too-large' }
    return await imageredact.redactImageFile(filePath, toggles, outPath, {
      ocrEngineDir: opts.ocrEngineDir,
      padding: opts.imagePadding,
      strictResidual: opts.strictResidual,
    })
  } catch (err: any) {
    return { ok: false, path: filePath, skipped: skipReasonForError(err), reason: String((err && err.message) || err) }
  }
}

/** 图片永不支持还原 */
export async function restoreImageFile(filePath: string, vault: any, outPath?: string): Promise<FileProcResult> {
  if (!isImage(filePath)) return restoreFile(filePath, vault, outPath)
  return { ok: false, path: filePath, skipped: 'image-restore-disabled' }
}

export { residualCheckDetailed, residualGate }
export const redactedPathOf = pdfredact.redactedPathOf
