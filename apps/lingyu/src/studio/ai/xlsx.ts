/**
 * 案管导入模板读写：直接改 OOXML，不经 OfficeCLI。
 * 模板：一张「基本信息」表，174 列；第 1 行表头，示例/数据从第 2 行起。
 * 导出前清空模板自带示例行，再按传入文档逐行写入。
 * 原告只填一套（AO–BD），第一被告 BK–BZ，第 2–10 被告每组 10 列（CG 起）。
 *
 * 对外提供三块能力：
 *  1. readTemplateInfo(bytes) → 读取 174 列表头，供表格显示；
 *  2. fieldCells(fields)      → 字段到「列字母:值」的映射，显示与导出共用；
 *  3. buildXlsxRows(...)      → 批量写入多行；buildXlsx 为其单行的兼容包装。
 */
import { unzipSync, zipSync, strToU8, strFromU8 } from 'fflate'
import * as XLSX from 'xlsx'
import type { CaseFields, Party } from './fields'
import { detokenize } from './pipeline'

export interface XlsxResult {
  bytes: Uint8Array
  row: number
  warnings: string[]
}

export interface TemplateInfo {
  /** 174 个表头，按 A、B、C… 顺序 */
  headers: string[]
  /** 列字母 → 表头 */
  headerByCol: Record<string, string>
  /** 列字母 → 表头填充色（#RRGGBB，来自模板 styles.xml） */
  headerColors: Record<string, string>
  /** 模板中 hidden="1" 的列，界面按导出文件的可见列显示 */
  hiddenCols: Set<string>
  /** 表头所在行（自动识别，常见是 1，也可能是 2/3…） */
  headerRow: number
  /** 数据起始行（表头下一行） */
  dataStartRow: number
}

const SHEET = 'xl/worksheets/sheet1.xml'

function colToNum(letters: string): number {
  let n = 0
  for (const ch of letters.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64)
  return n
}

function numToCol(n: number): string {
  let s = ''
  while (n > 0) {
    const r = (n - 1) % 26
    s = String.fromCharCode(65 + r) + s
    n = Math.floor((n - 1) / 26)
  }
  return s
}

function decodeXml(s: string): string {
  return String(s || '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&amp;/g, '&')
}

function esc(s: string): string {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;')
}

/**
 * 从模板自带 theme1.xml 解析主题配色。
 * 顺序对应 OOXML theme 索引：0=lt1,1=dk1,2=lt2,3=dk2,4..9=accent1..6,10=hlink,11=folHlink。
 * Excel 的 theme="4" 实际指 accent1（索引 4），故按此顺序填充。
 */
function parseThemeColors(files: Record<string, Uint8Array>): string[] {
  const themeFile = Object.keys(files).find((k) => /^xl\/theme\/theme\d+\.xml$/.test(k))
  const fallback = [
    '#FFFFFF', '#000000', '#FFFFFF', '#000000', '#4F81BD', '#C0504D', '#9BBB59',
    '#8064A2', '#4BACC6', '#F79646', '#0000FF', '#800080', '#FFFFFF', '#FFFFFF',
  ]
  if (!themeFile) return fallback
  const t = strFromU8(files[themeFile])
  const scheme = /<a:clrScheme\b[^>]*>([\s\S]*?)<\/a:clrScheme>/.exec(t)
  if (!scheme) return fallback
  // OOXML theme 数值索引顺序：0=lt1,1=dk1,2=lt2,3=dk2,4..9=accent1..6,10=hlink,11=folHlink
  // 注意与 clrScheme 内的声明顺序（dk1,lt1,dk2,lt2,…）不同。
  const order = ['lt1', 'dk1', 'lt2', 'dk2', 'accent1', 'accent2', 'accent3', 'accent4', 'accent5', 'accent6', 'hlink', 'folHlink']
  const out = new Array<string>(12).fill('#FFFFFF')
  for (let i = 0; i < order.length; i++) {
    const name = order[i]
    const block = new RegExp(`<a:${name}>([\\s\\S]*?)</a:${name}>`).exec(scheme[1])
    if (!block) continue
    const srgb = /<a:srgbClr val="([0-9A-Fa-f]{6})"/.exec(block[1])
    const sys = /<a:sysClr[^>]*lastClr="([0-9A-Fa-f]{6})"/.exec(block[1])
    const hex = srgb?.[1] || sys?.[1]
    if (hex) out[i] = `#${hex.toUpperCase()}`
  }
  return out
}

/** 从 sheet1.xml 的 <cols> 读取模板隐藏列（Excel 中打开时被隐藏的列） */
function parseHiddenCols(xml: string): Set<string> {
  const out = new Set<string>()
  const block = /<cols>([\s\S]*?)<\/cols>/.exec(xml)
  if (!block) return out
  for (const m of block[1].matchAll(/<col\b([^>]*)\/?>/g)) {
    const attrs = m[1] || ''
    if (!/\bhidden="1"/.test(attrs)) continue
    const min = Number((/\bmin="(\d+)"/.exec(attrs) || [])[1] || 0)
    const max = Number((/\bmax="(\d+)"/.exec(attrs) || [])[1] || min)
    for (let n = min; n <= max && n > 0; n++) out.add(numToCol(n))
  }
  return out
}

/** 表头识别扫描范围：表头通常在前 20 行内（上面可能有「附件」、标题、说明等） */
const HEADER_SCAN_ROWS = 20

interface ParsedCell { col: string; value: string; style: number | null }
interface ParsedRow { row: number; cells: ParsedCell[] }

function readSharedStrings(files: Record<string, Uint8Array>): string[] {
  if (!files['xl/sharedStrings.xml']) return []
  const sx = strFromU8(files['xl/sharedStrings.xml'])
  return [...sx.matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) =>
    [...m[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((t) => decodeXml(t[1])).join(''))
}

/** 解析 sheet 的所有行（值 + 样式索引），供表头识别与数据读取共用 */
function parseRows(xml: string, shared: string[]): ParsedRow[] {
  const rows: ParsedRow[] = []
  for (const m of xml.matchAll(/<row r="(\d+)"[^>]*>([\s\S]*?)<\/row>/g)) {
    const cells: ParsedCell[] = []
    for (const c of m[2].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = c[1] || ''
      const ref = /\br="([A-Z]+)\d+"/.exec(attrs)
      if (!ref) continue
      const sm = /\bs="(\d+)"/.exec(attrs)
      cells.push({
        col: ref[1],
        value: cellText(attrs, c[2] || '', shared),
        style: sm ? Number(sm[1]) : null,
      })
    }
    rows.push({ row: Number(m[1]), cells })
  }
  return rows
}

/**
 * 表头行识别：在表头可能不是第一行的模板里，取「非空单元格最多、每格文字较短、几乎不含纯数字」的行，
 * 同分取最早的一行；都判不出来时退回第一个非空行。
 */
function detectHeaderRow(rows: ParsedRow[]): number {
  const scan = rows
    .filter((r) => r.row <= HEADER_SCAN_ROWS)
    .map((r) => ({ row: r.row, cells: r.cells.filter((c) => c.value.trim()) }))
    .filter((r) => r.cells.length)
  if (!scan.length) return 1
  const likelyHeader = (cells: ParsedCell[]): boolean => {
    if (cells.length < 3) return false // 标题/「附件」这类单格行
    if (cells.some((c) => c.value.trim().length > 24)) return false // 长句子是标题或说明
    const numeric = cells.filter((c) => /^\d+(\.\d+)?$/.test(c.value.trim())).length
    return numeric / cells.length <= 0.3 // 表头基本不是纯数字
  }
  const candidates = scan.filter((r) => likelyHeader(r.cells))
  const pool = candidates.length ? candidates : scan
  let best = pool[0]
  for (const r of pool) if (r.cells.length > best.cells.length) best = r // 等量保留最早
  return best.row
}

/** 表头填充色：cellXfs[s].fillId → fills[fillId].fgColor */
function readHeaderColors(files: Record<string, Uint8Array>, headerCells: ParsedCell[]): Record<string, string> {
  const headerColors: Record<string, string> = {}
  if (!files['xl/styles.xml']) return headerColors
  const st = strFromU8(files['xl/styles.xml'])
  const fillsMatch = /<fills count="\d+">([\s\S]*?)<\/fills>/.exec(st)
  const xfsMatch = /<cellXfs count="\d+">([\s\S]*?)<\/cellXfs>/.exec(st)
  if (!fillsMatch || !xfsMatch) return headerColors
  const fills = [...fillsMatch[1].matchAll(/<fill>([\s\S]*?)<\/fill>/g)].map((m) => m[1])
  const xfs = [...xfsMatch[1].matchAll(/<xf\b([^>]*?)(?:\/>|>[\s\S]*?<\/xf>)/g)].map((m) => m[1])
  // 主题色必须从模板自带的 theme1.xml 解析（不能用硬编码标准色），
  // 否则自定义主题（如 accent1=#4874CB）会被错误映射成 #4F81BD 之类。
  const themeColors = parseThemeColors(files)
  const fillColor = (fillIdx: number): string => {
    const fill = fills[fillIdx] || ''
    const fg = /<fgColor\b([^>]*)\/>/.exec(fill)
    if (!fg) return ''
    const attrs = fg[1]
    const rgb = /rgb="FF([0-9A-Fa-f]{6})"/.exec(attrs)
    if (rgb) return `#${rgb[1]}`
    const indexed = /indexed="(\d+)"/.exec(attrs)
    if (indexed) return themeColors[Number(indexed[1])] || ''
    const theme = /theme="(\d+)"/.exec(attrs)
    if (!theme) return ''
    const tint = Number((/tint="([-\d.]+)"/.exec(attrs) || [])[1] || 0)
    const base = themeColors[Number(theme[1])] || '#FFFFFF'
    if (!tint) return base
    const n = parseInt(base.slice(1), 16)
    const ch = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => {
      const x = tint > 0 ? v + (255 - v) * tint : v * (1 + tint)
      return Math.max(0, Math.min(255, Math.round(x)))
    })
    return '#' + ch.map((v) => v.toString(16).padStart(2, '0')).join('')
  }
  for (const cell of headerCells) {
    const xf = cell.style != null ? xfs[cell.style] || '' : ''
    const fm = /fillId="(\d+)"/.exec(xf)
    if (fm) headerColors[cell.col] = fillColor(Number(fm[1]))
  }
  return headerColors
}

/** 读取模板表头（表头行自动识别，不再假定第 1 行） */
export function readTemplateInfo(templateBytes: Uint8Array): TemplateInfo {
  const files = unzipSync(templateBytes)
  if (!files[SHEET]) throw new Error('模板不是有效的 xlsx（缺少工作表）')
  const xml = strFromU8(files[SHEET])
  const rows = parseRows(xml, readSharedStrings(files))
  const headerRow = detectHeaderRow(rows)
  const headerCells = (rows.find((r) => r.row === headerRow)?.cells ?? []).filter((c) => c.value.trim())
  if (!headerCells.length) throw new Error('模板缺少表头行')
  const headerByCol: Record<string, string> = {}
  for (const c of headerCells) headerByCol[c.col] = c.value.trim()

  const cols = Object.keys(headerByCol).sort((a, b) => colToNum(a) - colToNum(b))
  return {
    headers: cols.map((c) => headerByCol[c]), headerByCol,
    headerColors: readHeaderColors(files, headerCells),
    hiddenCols: parseHiddenCols(xml),
    headerRow, dataStartRow: headerRow + 1,
  }
}

/** 单元格取值：共享字符串 / 内联字符串 / 数值 / 公式结果 */
function cellText(attrs: string, body: string, shared: string[]): string {
  if (/t="s"/.test(attrs)) {
    const v = /<v>(\d+)<\/v>/.exec(body)
    return v ? shared[Number(v[1])] || '' : ''
  }
  if (/t="inlineStr"/.test(attrs) || /<is>/.test(body)) {
    return [...body.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((m) => decodeXml(m[1])).join('')
  }
  const t = /<t[^>]*>([\s\S]*?)<\/t>/.exec(body)
  if (t) return decodeXml(t[1])
  const v = /<v>([\s\S]*?)<\/v>/.exec(body)
  return v ? decodeXml(v[1]) : ''
}

export interface SheetTable {
  /** 列字母 → 表头（表头行自动识别，可能是第 2/3 行） */
  headerByCol: Record<string, string>
  /** 表头之后的数据行（跳过全空行）：列字母 → 值 */
  rows: Array<Record<string, string>>
}

/** 是否为 OOXML 包（zip）。旧版 .xls 是 OLE2 复合文档，开头不是 PK。 */
export function isOoxml(bytes: Uint8Array): boolean {
  return bytes.length > 3 && bytes[0] === 0x50 && bytes[1] === 0x4b
}

/** 旧版 .xls（BIFF/OLE2）→ .xlsx 字节：只为能继续走 OOXML 流程，不含原样式 */
export function legacyXlsToXlsx(bytes: Uint8Array): Uint8Array {
  const wb = XLSX.read(bytes, { type: 'array' })
  const out = XLSX.write(wb, { bookType: 'xlsx', type: 'array' }) as ArrayBuffer
  return new Uint8Array(out)
}

/** 由解析出的行生成「表头 + 数据行」；表头行自动识别，数据取表头之后的行 */
function tableFromRows(rows: ParsedRow[]): SheetTable {
  const headerRow = detectHeaderRow(rows)
  const headerByCol: Record<string, string> = {}
  for (const c of rows.find((r) => r.row === headerRow)?.cells ?? []) {
    const v = c.value.trim()
    if (v) headerByCol[c.col] = v
  }
  const out: Array<Record<string, string>> = []
  for (const r of rows) {
    if (r.row <= headerRow) continue
    const cells: Record<string, string> = {}
    for (const c of r.cells) {
      const v = c.value.trim()
      if (v) cells[c.col] = v
    }
    if (Object.keys(cells).length) out.push(cells)
  }
  return { headerByCol, rows: out }
}

/** 旧版 .xls 读表头与数据行（.xls 里没有 XML，只能借 SheetJS 解 BIFF） */
function readSheetTableLegacy(bytes: Uint8Array): SheetTable {
  const wb = XLSX.read(bytes, { type: 'array' })
  const sheetName = wb.SheetNames[0]
  const ws = sheetName ? wb.Sheets[sheetName] : null
  if (!ws) throw new Error('旧版 .xls 里没有可读的工作表')
  const aoa = XLSX.utils.sheet_to_json<unknown[]>(ws, {
    header: 1, raw: false, defval: '', blankrows: false,
  })
  return tableFromRows(aoa.map((row, i) => ({
    row: i + 1,
    cells: row
      .map((v, idx) => ({ col: numToCol(idx + 1), value: String(v ?? '').trim(), style: null }))
      .filter((c) => c.value),
  })))
}

/** 读取一个 xlsx 的表头与数据行（用于把同表单的表格数据导入当前表单）；兼容旧版 .xls */
export function readSheetTable(bytes: Uint8Array): SheetTable {
  if (!isOoxml(bytes)) return readSheetTableLegacy(bytes)
  const files = unzipSync(bytes)
  if (!files[SHEET]) throw new Error('不是有效的 xlsx（缺少工作表）')
  return tableFromRows(parseRows(strFromU8(files[SHEET]), readSharedStrings(files)))
}

export interface FieldCell {
  col: string
  value: string | number
  numeric: boolean
}

/** 被申请人 2–10 的重复字段组（每组 10 列，列序与模板一致） */
const CASE_DEFENDANT_GROUP = [
  '姓名', '关系', '手机', '住宅地址', '住宅电话', '其他电话', '身份证', '单位名称', '单位地址', '单位电话',
]

/**
 * 「调解组织案管批量导入表」的字段白名单（A→FR 共 174 列）。
 * 取数契约：抽取结果只允许落到这些表头对应的列，表头名是唯一依据；
 * 列字母由白名单顺序生成，模板列序调整时只需改这里，不用满文件改硬编码。
 * 与内置模板 resources/templates/case-import.xlsx 的表头逐项一致。
 */
export const CASE_HEADERS: string[] = (() => {
  const out = [
    // A–T 案件／法院基础信息
    '案件编号', '案由', '调号/综治号', '案号', '业务庭（速裁、民一、民二、民三）', '承办法官', '诉讼请求',
    '标的额', '诉讼费/律师费', '担保人（法人、自然人、非法人组织）', '证件号/社会统一信用代码', '联系电话',
    '地址', '贷款起期', '委案日期', '退案日期', '贷款止期', '管辖区-省', '管辖区-市', '管辖区-区',
    // U–AN 合同／借款／欠款信息
    '案件总标的金额(元)', '合同编号', '借款金额(元)', '借款期限(月)', '借款利率', '罚息利率', '贷款合同其他约定',
    '贷款人', '合同名称', '合同签订日期', '借款开始日期', '借款结束日期', '约定还款方式', '实际放款金额',
    '实际还款金额', '逾期开始日期', '尚欠待偿本金(元)', '尚欠待偿利息(元)', '尚欠待偿罚息(元)', '计算截至日期',
    // AO–BD 申请人（原告）
    '申请人主体类型', '申请人手机号码', '申请人身份证号', '申请人', '申请人住宅地址', '申请人户籍地址',
    '申请人单位电话', '申请人单位地址', '申请人单位名称', '申请人证照类型', '申请人证照号码', '申请人单位性质',
    '申请人约定送达电话', '申请人管辖区-省', '申请人管辖区-市', '申请人管辖区-区',
    // BE–BJ 原告代理人
    '原告代理人姓名', '原告代理人电话', '原告代理人其他电话', '原告代理人单位', '原告代理人身份证号码', '原告代理人联系地址',
    // BK–BZ 被申请人
    '被申请人主体类型', '被申请人手机号码', '被申请人身份证号', '被申请人', '被申请人住宅地址', '被申请人户籍地址',
    '被申请人单位电话', '被申请人单位地址', '被申请人单位名称', '被申请人证照类型', '被申请人证照号码',
    '被申请人单位性质', '被申请人约定送达电话', '被申请人管辖区-省', '被申请人管辖区-市', '被申请人管辖区-区',
    // CA–CF 被申请人代理人
    '被申请人代理人姓名', '被申请人代理人电话', '被申请人代理人其他电话', '被申请人代理人单位',
    '被申请人代理人身份证号码', '被申请人代理人联系地址',
  ]
  // CG–FR 被申请人 2–10
  for (let i = 2; i <= 10; i++) for (const f of CASE_DEFENDANT_GROUP) out.push(`被申请人${i}-${f}`)
  return out
})()

/** 表头文字 → 列字母（由白名单顺序生成） */
export const CASE_HEADER_COL: Record<string, string> = Object.fromEntries(
  CASE_HEADERS.map((h, i) => [h, numToCol(i + 1)]),
)

/** 案管表实际填写的字段（用户表第 2 行的口径）：只写这些列，其余留空 */
const CASE_AGENT_FIELDS: Array<[string, keyof CaseFields['agent']]> = [
  ['原告代理人姓名', 'name'], ['原告代理人电话', 'phone'], ['原告代理人单位', 'org'],
]
const CASE_EXTRA_DEFENDANT_FIELDS: Array<[string, keyof Party]> = [
  ['姓名', 'name'], ['手机', 'phone'], ['身份证', 'id'],
]

/**
 * CaseFields → 案管表列单元格（值仍是 token 形态，敏感值不出内存）。
 * 只按 CASE_HEADERS 白名单取列：表头不存在的字段一律不写，
 * 且写入集合与「调解组织案管批量导入.xlsx」第 2 行示例保持一致。
 * 显示时由调用方 detokenize，导出时由 buildXlsxRows detokenize。
 */
export function fieldCells(fields: CaseFields): FieldCell[] {
  const cells: FieldCell[] = []
  const num = (v: number) => Number(v) || 0
  const p = fields.plaintiff
  const d0 = fields.defendants[0] || { name: '', phone: '', address: '', id: '', subjectType: '', district: '' }
  const put = (col: string, value: string | number, numeric = false) => {
    if (value !== '' && value !== 0) cells.push({ col, value, numeric })
  }
  /** 白名单守卫：表头不在案管表 174 列里就直接丢弃 */
  const at = (header: string, value: string | number, numeric = false) => {
    const col = CASE_HEADER_COL[header]
    if (col) put(col, value, numeric)
  }

  at('案件编号', num(fields.startNo), true)
  at('案由', fields.caseType)
  // 案管表口径：标的额取起诉状「标的总额」与调解协议「共计/合计」中的最高值
  const c = fields.claims
  const subjectAmount = Number(c.subjectAmount)
    || Math.max(Number(c.total) || 0, (Number(c.principal) || 0) + (Number(c.interest) || 0))
  at('标的额', subjectAmount, true)
  at('申请人主体类型', p.subjectType || '自然人')
  at('申请人手机号码', p.phone)
  at('申请人身份证号', p.id)
  at('申请人', p.name)
  at('申请人住宅地址', p.district || p.address) // 目标表只填区县
  for (const [header, key] of CASE_AGENT_FIELDS) at(header, String(fields.agent[key] || ''))
  at('被申请人主体类型', d0.subjectType || '自然人')
  at('被申请人手机号码', d0.phone)
  at('被申请人身份证号', d0.id)
  at('被申请人', d0.name)
  at('被申请人住宅地址', d0.district || d0.address)

  // 多被申请人：每组只写姓名／手机／身份证，与案管表第 2 行示例一致
  for (const [idx, def] of fields.defendants.slice(1, 10).entries()) {
    const n = idx + 2
    for (const [suffix, key] of CASE_EXTRA_DEFENDANT_FIELDS) {
      at(`被申请人${n}-${suffix}`, String(def[key] || ''))
    }
  }
  return cells
}

/**
 * 调解协议登记表的列顺序（与 tools 里生成模板的顺序一致）。
 * 表头文字是唯一的匹配依据：用户上传同构表但列序不同时，靠 columnMap 按表头重映射。
 */
const AGREEMENT_PARTY = ['姓名', '主体类型', '性别', '民族', '出生日期', '证件类型', '证件号码', '联系电话', '住宅地址', '户籍地址', '管辖区']
export const AGREEMENT_HEADERS: string[] = (() => {
  const out: string[] = [
    '案件编号', '调解组织', '委派法院', '调号', '法院案号', '案由', '调解员', '调解来源',
    '协议签订日期', '协议生效日期', '履行开始日期', '履行截止日期', '是否司法确认',
    '司法确认期限（日）', '调解结果',
  ]
  for (let i = 1; i <= 3; i++) for (const f of AGREEMENT_PARTY) out.push(`申请人${i}${f}`)
  for (let i = 1; i <= 5; i++) {
    for (const f of AGREEMENT_PARTY) out.push(`被申请人${i}${f}`)
    out.push(`被申请人${i}与申请人关系`)
  }
  for (let i = 1; i <= 2; i++) {
    for (const f of ['姓名', '身份', '执业证号', '所在单位', '联系电话', '联系地址', '证件号码']) out.push(`代理人${i}${f}`)
  }
  out.push(
    '欠款本金', '利息', '律师费', '其他费用', '合计金额', '利率标准', '利息起算日', '利息截止日',
    '还款方式', '分期期数', '首期金额', '首期日期', '末期金额', '末期日期',
    '履约情况', '违约条款', '放弃其他请求', '生效条件', '其他约定', '备注',
  )
  return out
})()

/** 表单类型：案管导入表（174 列宽表）/ 调解协议登记表 / 用户自传的其它表 */
export type FormKind = 'case' | 'agreement' | 'custom'

export function formKind(info: TemplateInfo | null): FormKind {
  if (!info) return 'case'
  const hs = new Set(info.headers.map((h) => String(h || '').trim()))
  if (hs.has('调解组织') && hs.has('申请人1姓名')) return 'agreement'
  if (hs.has('申请人') && hs.has('被申请人2-姓名')) return 'case'
  return 'custom'
}

/**
 * 调解协议登记表：CaseFields → 列单元格。
 * 多申请人（最多 3）、多被申请人（最多 5）、多代理人（最多 2）各占一组列，
 * 超出的主体不丢弃：登记表只放得下前 N 个，完整名单以登记表外的表格为准。
 */
export function agreementCells(fields: CaseFields): FieldCell[] {
  const cells: FieldCell[] = []
  const put = (col: string, value: string | number, numeric = false) => {
    if (value !== '' && value !== 0) cells.push({ col, value, numeric })
  }
  const a = fields.agreement
  const colOf = (header: string): string => {
    const i = AGREEMENT_HEADERS.indexOf(header)
    return i >= 0 ? numToCol(i + 1) : ''
  }
  const at = (header: string, value: string | number, numeric = false) => {
    const col = colOf(header)
    if (col) put(col, value, numeric)
  }

  at('案件编号', Number(fields.startNo) || 0, true)
  at('调解组织', a.org)
  at('委派法院', a.court)
  at('调号', a.no)
  at('案由', fields.caseType)
  at('调解员', a.mediator)
  at('调解来源', a.source)
  at('协议签订日期', a.signDate)
  at('协议生效日期', a.effectDate)
  at('履行开始日期', a.perfStart)
  at('履行截止日期', a.perfEnd)
  at('是否司法确认', a.judicial)
  at('司法确认期限（日）', Number(a.judicialDays) || 0, true)
  at('调解结果', a.result)

  // 证件类型跟随主体类型：自然人用身份证，单位用统一社会信用代码
  const idTypeOf = (p: Party): string => {
    if (!p.name) return ''
    const org = p.subjectType === '法人' || p.subjectType === '非法人组织'
    return org ? '统一社会信用代码' : '居民身份证'
  }

  fields.plaintiffs.slice(0, 3).forEach((p, i) => {
    const n = i + 1
    at(`申请人${n}姓名`, p.name)
    at(`申请人${n}主体类型`, p.subjectType || '自然人')
    at(`申请人${n}性别`, p.sex)
    at(`申请人${n}民族`, p.nation)
    at(`申请人${n}出生日期`, p.birth)
    at(`申请人${n}证件类型`, idTypeOf(p))
    at(`申请人${n}证件号码`, p.id)
    at(`申请人${n}联系电话`, p.phone)
    at(`申请人${n}住宅地址`, p.address)
    at(`申请人${n}管辖区`, p.district || '')
  })

  fields.defendants.slice(0, 5).forEach((p, i) => {
    const n = i + 1
    at(`被申请人${n}姓名`, p.name)
    at(`被申请人${n}主体类型`, p.subjectType || '自然人')
    at(`被申请人${n}性别`, p.sex)
    at(`被申请人${n}民族`, p.nation)
    at(`被申请人${n}出生日期`, p.birth)
    at(`被申请人${n}证件类型`, idTypeOf(p))
    at(`被申请人${n}证件号码`, p.id)
    at(`被申请人${n}联系电话`, p.phone)
    at(`被申请人${n}住宅地址`, p.address)
    at(`被申请人${n}管辖区`, p.district || '')
    at(`被申请人${n}与申请人关系`, p.relation || '')
  })

  fields.agents.slice(0, 2).forEach((g, i) => {
    const n = i + 1
    at(`代理人${n}姓名`, g.name)
    at(`代理人${n}身份`, g.role || (g.name ? '律师' : ''))
    at(`代理人${n}执业证号`, g.cert || '')
    at(`代理人${n}所在单位`, g.org)
    at(`代理人${n}联系电话`, g.phone)
    at(`代理人${n}联系地址`, g.address || '')
    at(`代理人${n}证件号码`, g.id || '')
  })

  const c = fields.claims
  const total = c.total || (c.principal + c.interest + c.lawyerFee)
  at('欠款本金', Number(c.principal) || 0, true)
  at('利息', Number(c.interest) || 0, true)
  at('律师费', Number(c.lawyerFee) || 0, true)
  at('合计金额', Number(total) || 0, true)
  at('利率标准', c.rateText || c.rateTable)
  at('利息起算日', c.loanDate)
  at('利息截止日', c.dueDate)
  at('还款方式', a.perfMode)
  at('分期期数', Number(a.installments) || 0, true)
  at('首期金额', Number(a.firstAmount) || 0, true)
  at('首期日期', a.firstDate)
  at('末期金额', Number(a.lastAmount) || 0, true)
  at('末期日期', a.lastDate)
  at('履约情况', a.perfStatus)
  at('违约条款', a.breach)
  at('放弃其他请求', a.waiver)
  at('生效条件', a.effect)
  at('其他约定', a.other)
  return cells
}

/** 去掉单元格属性值里的 t（类型由写入值决定），保留 s/quotePrefix 等样式属性 */
function keepStyleAttrs(attrs: string): string {
  return String(attrs || '').replace(/\s+t="[^"]*"/g, '')
}

/** 从模板样式行取同列单元格的样式；模板某些行缺列时用它补齐，避免新增单元格丢字体/边框 */
function styleAttrsFor(xml: string, col: string, styleRow = 4): string {
  const found = new RegExp(`<c r="${col}${styleRow}"([^>]*?)(?:/>|>)`).exec(xml)
  return found ? keepStyleAttrs(found[1] || '') : ''
}

/** 在 sheet XML 中设置一个单元格；保留模板单元格的 s/quotePrefix 等样式，避免字体/边框变化 */
function setCell(xml: string, ref: string, value: string | number, numeric: boolean): string {
  const re = new RegExp(`<c r="${ref}"([^>]*?)(?:/>|>([\\s\\S]*?)</c>)`)
  const inner = numeric
    ? `<v>${Number(value) || 0}</v>`
    : `<is><t xml:space="preserve">${esc(String(value))}</t></is>`
  const replacement = (attrs: string) => `<c r="${ref}"${keepStyleAttrs(attrs)}${numeric ? '' : ' t="inlineStr"'}>${inner}</c>`
  const found = re.exec(xml)
  if (found) return xml.replace(re, replacement(found[1] || ''))
  // 单元格不存在：按模板样式行补出同列单元格，再插到行末
  const rowNum = ref.replace(/[A-Z]/g, '')
  const rowRe = new RegExp(`(<row r="${rowNum}"[^>]*>)([\\s\\S]*?)(</row>)`)
  if (!rowRe.test(xml)) throw new Error(`模板缺少第 ${rowNum} 行，无法写入`)
  const attrs = styleAttrsFor(xml, ref.replace(/\d+/g, ''))
  return xml.replace(rowRe, (_m, open: string, body: string, close: string) => `${open}${body}${replacement(attrs)}${close}`)
}

/** 清空 row 起始行及之后的所有单元格内容，保留单元格样式（s）与 quotePrefix */
function clearDataRows(xml: string, fromRow: number): string {
  return xml.replace(
    /(<row r="(\d+)"[^>]*>)([\s\S]*?)(<\/row>)/g,
    (full: string, open: string, rowNo: string, body: string, close: string) => {
      if (Number(rowNo) < fromRow) return full
      const cleared = body.replace(
        /<c r="([A-Z]+\d+)"([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g,
        (_cell: string, ref: string, attrs: string) => `<c r="${ref}"${keepStyleAttrs(attrs)}/>`,
      )
      return `${open}${cleared}${close}`
    },
  )
}

/**
 * 确保 sheet 中存在第 row 行：缺失时从「样式模板行」克隆（含每格的 s），并按行号顺序插入。
 * 样式模板行优先取 startRow 及之后的第一行；模板只有表头时退回最后一行。
 */
function ensureRow(xml: string, row: number, styleRow = 2): string {
  if (new RegExp(`<row r="${row}"[ >]`).test(xml)) return xml
  const all = [...xml.matchAll(/<row r="(\d+)"[^>]*>[\s\S]*?<\/row>/g)]
    .map((m) => ({ no: Number(m[1]), text: m[0] }))
  if (!all.length) throw new Error('模板没有任何行，无法写入数据')
  const anchor = (all.find((r) => r.no >= styleRow) ?? all[all.length - 1]).text
  const clone = anchor
    .replace(/<row r="\d+"/, `<row r="${row}"`)
    .replace(/<c r="([A-Z]+)\d+"/g, (_m: string, col: string) => `<c r="${col}${row}"`)
  const next = all.find((r) => r.no > row)
  if (next) return xml.replace(next.text, () => `${clone}${next.text}`)
  return xml.replace(/<\/sheetData>/, () => `${clone}</sheetData>`)
}

/** 纯数字且不是身份证/编号这类长数字时按数值写，其余保持文本 */
function isNumericCell(s: string): boolean {
  const t = String(s || '').trim()
  if (!/^-?\d+(\.\d+)?$/.test(t)) return false
  if (/^-?0\d/.test(t)) return false // 前导零（如 0551 区号）保持文本
  return t.replace(/[^\d]/g, '').length <= 12
}

/**
 * 批量写入多行。rows[i] 写入 startRow + i 行；字段值在此处统一还原为原文。
 * row.cells 存在时按「目标列 → 值」直写（用于从其它 xlsx 按表头匹配后导入的数据），
 * 否则按 fieldCells(fields) + columnMap 写入。
 */
export async function buildXlsxRows(
  templateBytes: Uint8Array,
  rows: Array<{ fields?: CaseFields; cells?: Record<string, string> }>,
  startRow = 2,
  /** 列映射：源列字母 → 目标模板列字母；不传则按 fieldCells 原列写入 */
  columnMap?: Record<string, string>,
): Promise<XlsxResult> {
  const warnings: string[] = []
  const files = unzipSync(templateBytes)
  if (!files[SHEET]) throw new Error('模板不是有效的 xlsx（缺少工作表）')
  let xml = strFromU8(files[SHEET])
  const raw = async (v: string) => (v ? detokenize(v) : '')
  // 模板第 2、3 行是示例数据；导出前清空所有数据行，但保留每一格的模板样式
  xml = clearDataRows(xml, startRow)

  for (const [i, row] of rows.entries()) {
    const rowNo = startRow + i
    xml = ensureRow(xml, rowNo, startRow)
    if (row.cells) {
      for (const [col, value] of Object.entries(row.cells)) {
        const text = String(value ?? '')
        if (!text.trim()) continue
        const numeric = isNumericCell(text)
        try {
          xml = setCell(xml, `${col}${rowNo}`, numeric ? Number(text) : text, numeric)
        } catch (e) {
          warnings.push(`写入 ${col}${rowNo} 失败：${e instanceof Error ? e.message : String(e)}`)
        }
      }
      continue
    }
    if (!row.fields) continue
    for (const cell of fieldCells(row.fields)) {
      const target = columnMap?.[cell.col]
      if (columnMap && !target) continue // 只写两表单表头一致的列
      const value = cell.numeric ? cell.value : await raw(String(cell.value))
      try {
        xml = setCell(xml, `${target || cell.col}${rowNo}`, value, cell.numeric)
      } catch (e) {
        warnings.push(`写入 ${target || cell.col}${rowNo} 失败：${e instanceof Error ? e.message : String(e)}`)
      }
    }
  }

  files[SHEET] = strToU8(xml)
  return { bytes: zipSync(files, { level: 6 }), row: startRow, warnings }
}

/** 单行兼容包装（Agent 工具使用） */
export async function buildXlsx(
  templateBytes: Uint8Array,
  fields: CaseFields,
  startRow = 2,
): Promise<XlsxResult> {
  return buildXlsxRows(templateBytes, [{ fields }], startRow)
}
