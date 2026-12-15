<script setup lang="ts">
import { ref, computed, onMounted, onActivated, onDeactivated, onBeforeUnmount } from 'vue'
import { invoke } from '@tauri-apps/api/core'
import { getCurrentWebview } from '@tauri-apps/api/webview'
import { open, save } from '@tauri-apps/plugin-dialog'
import {
  FileSpreadsheet, Upload, Download, Trash2, ShieldCheck,
  Search, Sigma, Filter, FileText, X, ChevronLeft, ChevronRight,
  EyeOff, Eye, ZoomIn, ZoomOut, Maximize2, ArrowUp, ArrowDown,
} from 'lucide-vue-next'
import { writeBytes, readBytes, bytesToBase64, writeTemp, getConverted } from '@lingyu/mask-core'
import { tokenize, detokenize } from './ai/pipeline'
import { ingestFile, ingestBytes } from './ai/ingest'
import { collectDropped, foldersNotice, listNames, extOfName } from './dropFiles'
import { extractFieldsByLocalRules, emptyCase, type CaseFields } from './ai/fields'
import {
  readTemplateInfo, fieldCells, agreementCells, formKind, buildXlsxRows, readSheetTable, isOoxml, legacyXlsToXlsx,
  type TemplateInfo, type FieldCell,
} from './ai/xlsx'

const props = defineProps<{
  queueCollapsed?: boolean; toolsCollapsed?: boolean
  ctxWidth?: number; toolsWidth?: number
}>()

/** 案管导入表模板：按用户指定的「默认表.xlsx」格式（含隐藏列定义），找不到时回退到原始模板 */
const DEFAULT_TEMPLATE = 'C:/Users/Haitang/Desktop/测/默认表.xlsx'
const FALLBACK_TEMPLATE = 'C:/Users/Haitang/Desktop/测/调解组织案管批量导入.xlsx'
/** 内置表名：表单库里显示的名字（原「默认表」） */
const CASE_FORM_NAME = '调解组织案管批量导入表'
/** 调解协议登记表模板（新增的内置表） */
const AGREEMENT_TEMPLATE = 'C:/Users/Haitang/Desktop/测/调解协议登记表.xlsx'
const AGREEMENT_FORM_NAME = '调解协议登记表'

/** 历史空表单：只有表头/模板，不含文档数据 */
interface SavedForm {
  id: string
  name: string
  path: string
  /** 模板 xlsx 的 base64（模板字节小，存本地即可，不上传） */
  b64: string
  /** 表头签名：排序后的表头拼接，用于判同 */
  headerSig: string
  headers: string[]
  savedAt: number
}

interface DocEntry {
  id: number
  name: string
  path: string
  fields: CaseFields
  /** 列字母 → 显示值（原文，供表格展示；字段内部仍是 token） */
  cells: Record<string, string>
  /** 从文档识别并写入表格的字段条数（不含自动编号与固定主体类型） */
  fieldCount: number
  /** 表单数据签名（不含自动编号），用于判重 */
  signature: string
  /** 写入表格的数据与先前导入的文档完全一致 */
  duplicate: boolean
  /** 来自 xlsx 表格导入时，直接写入的目标列 → 值（不再走字段映射） */
  rawCells?: Record<string, string>
  /** 来源分组键：同一个文件导入的多行共用（左侧只显示一张卡片；文档一行一个来源） */
  source: string
}

const docs = ref<DocEntry[]>([])
const activeId = ref<number | null>(null)
const selectedCol = ref<string>('')
/** 表格滚动容器：选中文档后按行滚到表头下沿 */
const tableWrapRef = ref<HTMLElement | null>(null)
const templatePath = ref('')
/** 模板显示名称：可在右栏「表单名称」修改，导出时用作默认文件名 */
const templateName = ref(CASE_FORM_NAME)
/** 顶栏表名最多 4 个字，超出补省略号（按字符算，中文/英文一致对待） */
const shortName = computed(() => {
  const chars = Array.from(templateName.value || '')
  return chars.length > 4 ? `${chars.slice(0, 4).join('')}…` : chars.join('')
})
const templateBytes = ref<Uint8Array | null>(null)
const templateInfo = ref<TemplateInfo | null>(null)
/** 当前表单类型：案管导入表 / 调解协议登记表 / 用户自传表（决定字段写到哪些列） */
const currentKind = computed(() => formKind(templateInfo.value))
function cellsForForm(fields: CaseFields): FieldCell[] {
  return currentKind.value === 'agreement' ? agreementCells(fields) : fieldCells(fields)
}
/** 源列字母 → 目标模板列字母（表头判同后按表头交集映射）；空表示原样写入 */
const columnMap = ref<Record<string, string> | null>(null)
/** 首次载入的表头作为字段到列的基准；不同表单按表头文字重映射 */
const canonicalHeaderByCol = ref<Record<string, string> | null>(null)
/** 基准所属表单类型：类型切换时重置基准（案管表 ↔ 协议登记表列结构不同） */
let canonicalKind: ReturnType<typeof formKind> | null = null
/** 是否处于关闭态（无打开的表单）：中栏显示表单选择；默认进入表单库 */
const formClosed = ref(true)
/** 关闭确认弹窗：与浏览页「下载并关闭 / 直接关闭 / 取消」一致 */
const closeFormPrompt = ref(false)
const savedForms = ref<SavedForm[]>([])
const HISTORY_KEY = 'lingyu-excel-forms'
const startNo = ref(1)
const busy = ref(false)
const busyText = ref('')
/**
 * 提示条：页面里所有「message.value = …」都走这里。
 * 按文案自动区分成功 / 出错（红），6 秒后自动收起，避免操作后毫无反馈。
 */
const notice = ref<{ text: string; kind: 'ok' | 'error' } | null>(null)
let noticeTimer: number | undefined
const ERROR_TEXT = /错误|失败|不支持|无法|没有可|请先|已取消|未找到/
const message = computed({
  get: () => notice.value?.text ?? '',
  set: (text: string) => {
    if (noticeTimer) { window.clearTimeout(noticeTimer); noticeTimer = undefined }
    if (!text) { notice.value = null; return }
    notice.value = { text, kind: ERROR_TEXT.test(text) ? 'error' : 'ok' }
    noticeTimer = window.setTimeout(() => { notice.value = null }, 6000)
  },
})

// 中栏顶栏 / 底栏
const hideEmptyCols = ref(false)
const zoom = ref(100)

// 右栏工具
const findQuery = ref('')
const findMatches = ref<number[]>([])
const findCellHits = ref<Record<number, Set<string>>>({})
/** 多选的行 id（删除 / 上移 / 下移用） */
const selectedRows = ref<Set<number>>(new Set())
const sumCol = ref('')
const filterCol = ref('')
const filterQuery = ref('')

let nextId = 1
const dragging = ref(false)
let disposed = false
let dragToken = 0
let unlistenDrop: (() => void) | null = null

const activeDoc = computed(() => docs.value.find((d) => d.id === activeId.value) || null)

/** 左侧「导入文档」按来源聚合：一个文件一张卡片（xlsx 的多行不再铺成一堆卡片） */
interface DocGroup {
  key: string
  name: string
  path: string
  /** 该文件写入表格的行数 */
  rows: number
  /** 每行写入的字段/列数 */
  fieldCount: number
  fromSheet: boolean
  caseType: string
  active: boolean
  duplicate: boolean
  noFields: boolean
  /** 组内任一行命中查找 */
  matched: boolean
}
const docGroups = computed<DocGroup[]>(() => {
  const map = new Map<string, DocGroup>()
  for (const d of docs.value) {
    const g = map.get(d.source)
    if (!g) {
      map.set(d.source, {
        key: d.source, name: d.name, path: d.path, rows: 1, fieldCount: d.fieldCount,
        fromSheet: !!d.rawCells, caseType: d.fields.caseType || '',
        active: d.id === activeId.value, duplicate: d.duplicate, noFields: !d.fieldCount,
        matched: findMatches.value.includes(d.id),
      })
    } else {
      g.rows++
      if (d.id === activeId.value) g.active = true
      g.duplicate = g.duplicate && d.duplicate
      if (!d.fieldCount) g.noFields = true
      if (findMatches.value.includes(d.id)) g.matched = true
    }
  }
  return Array.from(map.values())
})

function colLetter(index: number): string {
  let n = index + 1, s = ''
  while (n > 0) {
    const r = (n - 1) % 26
    s = String.fromCharCode(65 + r) + s
    n = Math.floor((n - 1) / 26)
  }
  return s
}

/** 全部列字母 */
const allCols = computed(() =>
  templateInfo.value ? templateInfo.value.headers.map((_, i) => colLetter(i)) : [])

/** 有任意文档填入过值的列 */
const nonEmptyCols = computed(() => {
  const set = new Set<string>()
  for (const d of docs.value) {
    for (const [col, v] of Object.entries(d.cells)) {
      if (String(v || '').trim()) set.add(col)
    }
  }
  return set
})

/** 表格实际显示的列：默认显示全部列，只有点「隐藏空列」按钮时才按有内容的列过滤（模板隐藏列只影响导出文件） */
const visibleCols = computed(() =>
  hideEmptyCols.value ? allCols.value.filter((c) => nonEmptyCols.value.has(c)) : allCols.value)

const colOptions = computed(() =>
  allCols.value.map((col, i) => ({ col, label: templateInfo.value?.headers[i] || col })))
const numericCols = computed(() => colOptions.value.filter((o) => /额|金|费|本金|利息|标的/.test(o.label)))

/** 表头配色：来自模板 styles.xml，按文字亮度给前景色 */
function headerStyle(col: string): Record<string, string> {
  const bg = templateInfo.value?.headerColors[col]
  if (!bg) return {}
  const n = parseInt(bg.slice(1), 16)
  const lum = 0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)
  return { background: bg, color: lum > 165 ? '#1f2937' : '#ffffff' }
}

async function run(label: string, fn: () => Promise<void>) {
  busy.value = true
  busyText.value = label
  message.value = ''
  try { await fn() } catch (e) {
    message.value = `错误：${e instanceof Error ? e.message : String(e)}`
  } finally { busy.value = false; busyText.value = '' }
}

/** 表头归一化：去空白、统一全角空格 */
function normHeader(s: string): string {
  return String(s || '').replace(/\s|　/g, '')
}

/** 表头签名：按列顺序拼接表头（归一化后），完全一致才视为同一套表头 */
function headerSignature(headers: string[]): string {
  return headers.map(normHeader).join('\u0001')
}

/**
 * 表头判同：只认「表头完全一致」（列名集合相同，顺序可不同）。
 * 只要多一列或少一列，就是另一套表单，不按覆盖率做模糊匹配。
 */
function headersCompatible(a: string[], b: string[]): boolean {
  const sa = [...new Set(a.map(normHeader).filter(Boolean))].sort()
  const sb = [...new Set(b.map(normHeader).filter(Boolean))].sort()
  if (!sa.length) return false
  return sa.length === sb.length && sa.every((h, i) => h === sb[i])
}

/** 依据当前模板与基准表头建立「基准列 → 当前模板列」映射，只保留表头一致的列 */
function buildColumnMap(info: TemplateInfo): Record<string, string> | null {
  const base = canonicalHeaderByCol.value
  if (!base) return null
  const targetByHeader = new Map<string, string>()
  for (const [col, h] of Object.entries(info.headerByCol)) {
    const n = normHeader(h)
    if (n) targetByHeader.set(n, col)
  }
  const map: Record<string, string> = {}
  for (const [col, h] of Object.entries(base)) {
    const target = targetByHeader.get(normHeader(h))
    if (target) map[col] = target
  }
  return map
}

/** 字段（token）→ 显示单元格（原文），按列映射只写表头一致的列 */
async function toDisplayCells(fields: CaseFields): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  for (const c of cellsForForm(fields)) {
    const col = columnMap.value?.[c.col] ?? c.col
    if (columnMap.value && !columnMap.value[c.col]) continue
    out[col] = c.numeric ? String(c.value) : await detokenize(String(c.value))
  }
  return out
}

/** 统计真正从文档识别、写入表格的字段条数（排除自动编号与固定填写的「自然人」） */
function countWrittenFields(fields: CaseFields): number {
  return cellsForForm(fields).filter((c) => {
    if (c.col === 'A') return false
    if (columnMap.value && !columnMap.value[c.col]) return false
    const v = String(c.value ?? '').trim()
    return !!v && v !== '自然人'
  }).length
}

/** 表单数据签名：按列拼接实际写入的值，忽略随行变化的案件编号 A 列 */
function dataSignature(fields: CaseFields): string {
  return cellsForForm(fields)
    .filter((c) => c.col !== 'A')
    .map((c) => `${c.col}=${String(c.value ?? '').trim()}`)
    .sort()
    .join('|')
}

/** 顶栏「添加」：可多选文档，每个文档生成一行；无打开表单时提示先打开 */
async function openPicker() {
  if (formClosed.value) { message.value = '请先选择历史表单或上传新表单'; return }
  const picked = await open({
    multiple: true, title: '选择案件文档或同表单表格（xlsx 按表头匹配写入当前表单）',
    filters: [{ name: '文档与表格', extensions: ['docx', 'pdf', 'txt', 'md', 'csv', 'png', 'jpg', 'jpeg', 'xlsx', 'xls'] }],
  })
  const paths = typeof picked === 'string' ? [picked] : (picked || [])
  await addPaths(paths)
}

/** 表格数据签名：按目标列拼接值（不含自动编号），用于判重 */
function signatureOfCells(cells: Record<string, string>): string {
  return Object.entries(cells)
    .filter(([col]) => col !== 'A')
    .map(([col, v]) => `${col}=${String(v ?? '').trim()}`)
    .sort()
    .join('|')
}

/** 把 xlsx 的数据行按「表头文字」逐列匹配到当前表单，写入表格（表头多/少均以打开的表单为准） */
async function importSheetRows(name: string, bytes: Uint8Array, path = '', source = ''): Promise<number> {
  const target = templateInfo.value?.headerByCol
  if (!target || !Object.keys(target).length) { message.value = '请先打开表单'; return 0 }
  const table = readSheetTable(bytes)
  const targetByHeader = new Map<string, string>()
  for (const [col, h] of Object.entries(target)) {
    const n = normHeader(h)
    if (n) targetByHeader.set(n, col)
  }
  const srcToTarget: Record<string, string> = {}
  for (const [col, h] of Object.entries(table.headerByCol)) {
    const dst = targetByHeader.get(normHeader(h))
    if (dst) srcToTarget[col] = dst
  }
  if (!Object.keys(srcToTarget).length) {
    message.value = `${name}：表头与当前表单没有一致的列，未导入`
    return 0
  }
  const caseTypeCol = Object.entries(target).find(([, h]) => normHeader(h).includes('案由'))?.[0]
  let added = 0
  for (const row of table.rows) {
    const cells: Record<string, string> = {}
    for (const [src, val] of Object.entries(row)) {
      const dst = srcToTarget[src]
      if (dst && String(val).trim()) cells[dst] = String(val).trim()
    }
    if (!Object.keys(cells).length) continue
    const f = emptyCase()
    f.startNo = startNo.value + docs.value.length
    if (!cells['A']) cells['A'] = String(f.startNo) // 表格自带编号则沿用，否则顺排
    if (caseTypeCol && cells[caseTypeCol]) f.caseType = cells[caseTypeCol]
    const fieldCount = Object.keys(cells)
      .filter((c) => c !== 'A' && String(cells[c]).trim() && cells[c] !== '自然人').length
    const signature = signatureOfCells(cells)
    const duplicate = fieldCount > 0 && docs.value.some((d) => d.signature === signature)
    const id = nextId++
    docs.value.push({
      id, name, path: path || name, fields: f, cells, fieldCount, signature, duplicate,
      rawCells: cells, source: source || `sheet:${id}`,
    })
    added++
  }
  if (added) activeId.value = docs.value[docs.value.length - added].id
  else message.value = `${name}：没有可导入的数据行`
  return added
}

/** 一份文书 → 表格一行：脱敏 → 规则抽取 → 写入。返回是否成功（失败原因写 message） */
async function pushDocRow(ing: { name: string; text: string }, path: string, srcKey: string): Promise<boolean> {
  await tokenize(ing.text)
  const r = await extractFieldsByLocalRules(ing.text)
  if (!r.ok || !r.fields) { message.value = `${ing.name} 抽取失败：${r.error}`; return false }
  const f = r.fields
  f.startNo = startNo.value + docs.value.length
  const cells = await toDisplayCells(f)
  const fieldCount = countWrittenFields(f)
  const signature = dataSignature(f)
  // 只按写入表格的数据判重：数据完全相同则后续文档标灰；无字段的文档保留浅红状态
  const duplicate = fieldCount > 0 && docs.value.some((d) => d.signature === signature)
  const id = nextId++
  docs.value.push({
    id, name: ing.name, path, fields: f, cells, fieldCount, signature, duplicate, source: srcKey,
  })
  return true
}

/** 一个待导入来源：磁盘路径（对话框/原生拖放）或内存字节（HTML5 拖入的 File） */
interface Source { name: string; path?: string; bytes?: Uint8Array }

/** 把拖入/选择的文件逐个解析为表格行（与顶栏添加共用） */
async function addSources(sources: Source[]) {
  if (!sources.length) return
  if (formClosed.value) { message.value = '请先选择历史表单或上传新表单'; return }
  await run('正在读取文档…', async () => {
    const before = docs.value.length
    let added = 0
    let failed = 0
    for (const src of sources) {
      // xlsx 视为「同表单的表格数据」：按表头匹配列后直接写入，不再走文书规则抽取
      const srcKey = `src:${Date.now()}:${Math.random().toString(36).slice(2, 7)}`
      if (/\.(xlsx|xlsm|xls)$/i.test(src.name)) {
        const bytes = src.bytes ?? (src.path ? await readBytes(src.path) : null)
        if (!bytes) { failed++; continue }
        added += await importSheetRows(src.name, bytes, src.path, srcKey)
        continue
      }
      try {
        // 老式 .doc/.dot 是 OLE2 二进制，先转成临时 .docx 再解析；拖入的 File 没有路径，先落盘
        let readPath = src.path || ''
        if (/\.(doc|dot)$/i.test(src.name)) {
          if (!readPath) {
            if (!src.bytes) { failed++; continue }
            readPath = await writeTemp(src.bytes, 'doc')
          }
          const conv = await getConverted(readPath)
          if ('error' in conv) { message.value = `${src.name}：${conv.error}`; failed++; continue }
          readPath = conv.path
        }
        const ing = readPath ? await ingestFile(readPath) : await ingestBytes(src.name, src.bytes!)
        const okRow = await pushDocRow({ name: src.name, text: ing.text }, src.path || ing.name, srcKey)
        if (!okRow) { failed++; continue }
        added++
      } catch (e) {
        failed++
        message.value = `读取失败：${e instanceof Error ? e.message : String(e)}`
      }
    }
    if (added) {
      activeId.value = docs.value[before]?.id ?? docs.value[docs.value.length - 1].id
    } else if (failed && !message.value) {
      message.value = '没有可导入的内容'
    }
  })
}

function addPaths(paths: string[]) {
  return addSources(paths.map((p) => ({ name: p.split(/[\\/]/).pop() || p, path: p })))
}

/** 可以读进来的扩展名（与 ingest.ts 的能力保持一致） */
const DROP_EXTS = new Set([
  'docx', 'doc', 'dot', 'pdf', 'txt', 'md', 'csv', 'json', 'xml', 'log',
  'png', 'jpg', 'jpeg', 'bmp', 'webp', 'xlsx', 'xls', 'xlsm',
])
const DROP_HINT = '支持 docx / doc / pdf / 图片 / xlsx / xls'

/** HTML5 拖入的 File（dragDropEnabled=false 时的兜底）：File 只带内容，直接读字节 */
async function addFiles(files: File[]) {
  if (!files.length) { message.value = '没有拖入文件，请把文档拖到窗口内容区'; return }
  const bad: string[] = []
  const empty: string[] = []
  const usable: File[] = []
  for (const f of files) {
    if (!DROP_EXTS.has(extOfName(f.name))) { bad.push(f.name); continue }
    if (f.size === 0) { empty.push(f.name); continue }
    usable.push(f)
  }
  if (bad.length) message.value = `不支持的文件：${listNames(bad)}（${DROP_HINT}）`
  else if (empty.length) message.value = `文件是空的，无法读取：${listNames(empty)}`
  if (!usable.length) return
  const sources: Source[] = []
  for (const f of usable) {
    const path = (f as File & { path?: string }).path
    if (path) { sources.push({ name: f.name || path.split(/[\\/]/).pop() || path, path }); continue }
    try {
      sources.push({ name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) })
    } catch {
      message.value = `读取失败：${f.name}（文件可能已被占用或损坏）`
    }
  }
  if (!sources.length) return
  return addSources(sources)
}

/** 顶栏「清空」：清空所有文档与表格行 */
function clearAll() {
  docs.value = []
  selectedRows.value = new Set()
  activeId.value = null
  findMatches.value = []
  findCellHits.value = {}
  message.value = '已清空全部文档与表格行'
}

/** 顶栏「关闭」：有数据时先询问是否下载到本地（与浏览页一致），确认后关闭表单 */
function requestCloseForm() {
  if (formClosed.value) return
  if (docs.value.length) closeFormPrompt.value = true
  else doCloseForm()
}

/** 关闭确认收尾：download=true 时先下载；取消保存则不关闭 */
async function onCloseFormPrompt(download: boolean) {
  closeFormPrompt.value = false
  if (download) {
    const ok = await exportXlsx()
    if (!ok) return // 用户取消保存或导出失败 → 不关闭
  }
  doCloseForm()
}

/** 真正关闭当前表单：保存空表单到历史 → 清空文档 → 进入表单选择态 */
function doCloseForm() {
  rememberCurrentForm()
  clearAll()
  activeId.value = null
  selectedCol.value = ''
  findQuery.value = ''
  findCellHits.value = {}
  filterQuery.value = ''
  resetTools()
  formClosed.value = true
}

/** 把当前模板作为「只有表头的空表单」存入本地历史（表头判同则复用同一条） */
function rememberCurrentForm() {
  if (!templateBytes.value || !templateInfo.value) return
  const headers = templateInfo.value.headers
  const sig = headerSignature(headers)
  const decoded = (b64: string) => {
    const bin = atob(b64)
    const out = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
    return out
  }
  const same = savedForms.value.find((f) => {
    if (f.headerSig === sig) return true
    try { return headersCompatible(headers, Array.from(readTemplateInfo(decoded(f.b64)).headers)) } catch { return false }
  })
  const rec: SavedForm = {
    id: same?.id || `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    name: templateName.value || CASE_FORM_NAME,
    path: templatePath.value,
    b64: bytesToBase64(templateBytes.value),
    headerSig: sig,
    headers: [...headers],
    savedAt: Date.now(),
  }
  if (same) Object.assign(same, rec)
  else savedForms.value.unshift(rec)
  persistForms()
}

/** 打开历史表单（只有表头的空表单） */
async function openSavedForm(id: string) {
  const rec = savedForms.value.find((f) => f.id === id)
  if (!rec) return
  await run('正在打开表单…', async () => {
    const bin = atob(rec.b64)
    const bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
    templateBytes.value = bytes
    templatePath.value = rec.path
    templateName.value = rec.name
    await applyTemplateBytes(bytes)
    formClosed.value = false
  })
}

function persistForms() {
  try { localStorage.setItem(HISTORY_KEY, JSON.stringify(savedForms.value)) } catch { /* 容量不足时忽略 */ }
}

/** 内置表（案管导入表 / 调解协议登记表）不允许删除；其余用户上传的新表单可删 */
function isBuiltinForm(f: SavedForm): boolean {
  const p = String(f.path || '').replace(/\\/g, '/').toLowerCase()
  if (p.startsWith('builtin:')) return true
  const d = DEFAULT_TEMPLATE.replace(/\\/g, '/').toLowerCase()
  const fb = FALLBACK_TEMPLATE.replace(/\\/g, '/').toLowerCase()
  const ag = AGREEMENT_TEMPLATE.replace(/\\/g, '/').toLowerCase()
  if (p && (p === d || p === fb || p === ag)) return true
  return f.name === CASE_FORM_NAME || f.name === '默认表' || f.name === AGREEMENT_FORM_NAME
}

/** 从表单库删除用户上传的表单（只删记录，不动磁盘上的模板文件） */
function deleteForm(id: string) {
  const i = savedForms.value.findIndex((f) => f.id === id)
  if (i < 0) return
  savedForms.value.splice(i, 1)
  persistForms()
  message.value = '已从表单库移除'
}

function restoreForms() {
  try {
    const raw = localStorage.getItem(HISTORY_KEY)
    const arr = raw ? JSON.parse(raw) : []
    if (Array.isArray(arr)) savedForms.value = arr.filter((f) => f && f.b64 && Array.isArray(f.headers))
  } catch { savedForms.value = [] }
}

/** 随安装包分发的内置模板（Rust 侧从 resources/templates 读取） */
interface BuiltinTemplate { key: string; name: string; b64: string }

function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

/**
 * 内置表登记：把两张随包模板写进表单库。
 * 按表头判同，已存在的记录只更新名字/字节（保留用户此前改的名字之外的结构），
 * 这样旧版本留下的「默认表」记录会自动变成「调解组织案管批量导入表」。
 */
async function ensureBuiltinForms(): Promise<void> {
  const list = await invoke<BuiltinTemplate[]>('builtin_templates')
  if (!Array.isArray(list) || !list.length) throw new Error('没有内置模板')
  for (const t of list) {
    let info: TemplateInfo
    try { info = readTemplateInfo(b64ToBytes(t.b64)) } catch { continue }
    const sig = headerSignature(info.headers)
    const path = `builtin:${t.key}`
    const same = savedForms.value.find((f) => f.headerSig === sig || headersCompatible(f.headers, info.headers))
    if (same) {
      same.name = t.name
      same.path = path
      same.b64 = t.b64
      same.headerSig = sig
      same.headers = [...info.headers]
    } else {
      savedForms.value.unshift({
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        name: t.name, path, b64: t.b64, headerSig: sig, headers: [...info.headers], savedAt: Date.now(),
      })
    }
  }
  // 内置表固定排在表单库最前（协议登记表 → 案管导入表），用户自传表顺延
  const order = list.map((t) => `builtin:${t.key}`)
  savedForms.value.sort((a, b) => {
    const ia = order.indexOf(a.path), ib = order.indexOf(b.path)
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib)
  })
  persistForms()
}

/** 按当前顺序重排「行」号与导出的 A 列编号 */
function renumber() {
  docs.value.forEach((d, i) => {
    d.fields.startNo = startNo.value + i
    d.cells['A'] = String(d.fields.startNo)
  })
}

/** 选中某个来源（左侧卡片）：滚到该文件的第一行 */
function selectGroup(key: string) {
  const cur = docs.value.find((d) => d.id === activeId.value && d.source === key)
  const first = cur || docs.value.find((d) => d.source === key)
  if (!first) return
  activeId.value = first.id
  scrollToActive()
}

/** 删除某个来源：该文件写入的所有行一起移除 */
function removeGroup(key: string) {
  const n = docs.value.filter((d) => d.source === key).length
  if (!n) return
  docs.value = docs.value.filter((d) => d.source !== key)
  selectedRows.value = new Set()
  renumber()
  if (!docs.value.some((d) => d.id === activeId.value)) activeId.value = docs.value.length ? docs.value[0].id : null
  message.value = `已移除该文件及其 ${n} 行数据，编号已重排`
}

/* ---- 行多选与排序 ---- */

/** 当前可见行（筛选时只针对可见行操作） */
const viewRows = computed(() => (filterQuery.value.trim() ? filteredDocs.value : docs.value))
const allRowsSelected = computed(() =>
  viewRows.value.length > 0 && viewRows.value.every((d) => selectedRows.value.has(d.id)))
let lastRowIdx = -1

function toggleRow(id: number, shiftKey = false) {
  const list = viewRows.value
  const idx = list.findIndex((d) => d.id === id)
  if (idx < 0) return
  const next = new Set(selectedRows.value)
  if (shiftKey && lastRowIdx >= 0) {
    const [a, b] = lastRowIdx < idx ? [lastRowIdx, idx] : [idx, lastRowIdx]
    for (let i = a; i <= b; i++) next.add(list[i].id)
  } else if (next.has(id)) {
    next.delete(id)
  } else {
    next.add(id)
  }
  selectedRows.value = next
  lastRowIdx = idx
}

function toggleAllRows() {
  selectedRows.value = allRowsSelected.value ? new Set() : new Set(viewRows.value.map((d) => d.id))
}

function clearSelection() { selectedRows.value = new Set() }

/** 上移 / 下移：选中行整体移动一格；不连续时各段独立挤位 */
function moveSelected(dir: -1 | 1) {
  const sel = selectedRows.value
  if (!sel.size) return
  const list = docs.value
  if (dir < 0) {
    for (let i = 1; i < list.length; i++) {
      const cur = list[i], prev = list[i - 1]
      if (sel.has(cur.id) && !sel.has(prev.id)) { list[i - 1] = cur; list[i] = prev }
    }
  } else {
    for (let i = list.length - 2; i >= 0; i--) {
      const cur = list[i], next = list[i + 1]
      if (sel.has(cur.id) && !sel.has(next.id)) { list[i] = next; list[i + 1] = cur }
    }
  }
  lastRowIdx = -1
  renumber()
  message.value = dir < 0 ? '已上移所选行' : '已下移所选行'
}

/** 选中行里是否还有「上方是未选中行」的，有才可能上移（整块挤位） */
const canMoveUp = computed(() => {
  const list = docs.value
  for (let i = 1; i < list.length; i++) {
    if (selectedRows.value.has(list[i].id) && !selectedRows.value.has(list[i - 1].id)) return true
  }
  return false
})
/** 同理：选中行下方还有未选中行才可能下移 */
const canMoveDown = computed(() => {
  const list = docs.value
  for (let i = list.length - 2; i >= 0; i--) {
    if (selectedRows.value.has(list[i].id) && !selectedRows.value.has(list[i + 1].id)) return true
  }
  return false
})

function deleteSelected() {
  const sel = selectedRows.value
  if (!sel.size) return
  const n = sel.size
  docs.value = docs.value.filter((d) => !sel.has(d.id))
  selectedRows.value = new Set()
  lastRowIdx = -1
  renumber()
  if (!docs.value.some((d) => d.id === activeId.value)) activeId.value = docs.value.length ? docs.value[0].id : null
  message.value = `已删除 ${n} 行，编号已重排`
}

/** 表格行点击：高亮 + 滚动；按住 Ctrl/⌘/Shift 时切换多选 */
function onRowClick(d: DocEntry, e: MouseEvent) {
  selectDoc(d.id, true)
  if (e.ctrlKey || e.metaKey || e.shiftKey) toggleRow(d.id, e.shiftKey)
}

/** 顶栏「下载」：按模板批量写行并还原敏感字段；返回是否成功保存（供关闭流程判断） */
async function exportXlsx(): Promise<boolean> {
  let saved = false
  await run('正在生成 Excel…', async () => {
    if (!templateBytes.value) { message.value = '请先载入案管导入模板'; return }
    if (!docs.value.length) { message.value = '没有可导出的文档'; return }
    const r = await buildXlsxRows(
      templateBytes.value,
      docs.value.map((d) => (d.rawCells ? { cells: d.rawCells } : { cells: d.cells })),
      templateInfo.value?.dataStartRow || 2,
      columnMap.value || undefined,
    )
    const base = templateName.value.replace(/\.xlsx?$/i, '') || '表单'
    const target = await save({
      title: '保存表单', defaultPath: `${base}.xlsx`,
      filters: [{ name: 'Excel', extensions: ['xlsx'] }],
    })
    if (!target) { message.value = '已取消保存'; return }
    await writeBytes(target, r.bytes)
    saved = true
    message.value = `已生成 ${docs.value.length} 行：${target}${r.warnings.length ? ' · ' + r.warnings.length + ' 处告警' : ''}`
  })
  return saved
}

/** 表单选择态「上传新表单」：只认表头完全一致（顺序可不同），否则作为新表单 */
async function pickTemplate() {
  const picked = await open({
    multiple: false, title: '选择表单模板（xlsx / xls，表头决定字段映射）',
    filters: [{ name: 'Excel', extensions: ['xlsx', 'xls'] }],
  })
  if (!picked || typeof picked !== 'string') return
  await run('正在读取表单模板…', async () => {
    const raw = await readBytes(picked)
    // 旧版 .xls：转成 OOXML 再用（原字体/边框/隐藏列无法保留）
    const legacy = !isOoxml(raw)
    const bytes = legacy ? legacyXlsToXlsx(raw) : raw
    const info = readTemplateInfo(bytes)
    const sig = headerSignature(info.headers)
    let name = picked.split(/[\\/]/).pop()?.replace(/\.xlsx?$/i, '') || '新表单'
    const same = savedForms.value.find((f) => {
      if (f.headerSig === sig) return true
      return headersCompatible(f.headers, info.headers)
    })
    if (same) name = same.name // 同一表单沿用原名与历史条目
    templateBytes.value = bytes
    templatePath.value = picked
    templateName.value = name
    await applyTemplateBytes(bytes)
    rememberCurrentForm()
    clearAll()
    formClosed.value = false
    if (legacy) message.value = '旧版 .xls 已转为 .xlsx 使用：数据可正常写入，原字体/边框/隐藏列需另存为 .xlsx 才保留'
  })
}

async function loadTemplate(path: string) {
  const bytes = await readBytes(path)
  templateBytes.value = bytes
  templatePath.value = path
  await applyTemplateBytes(bytes)
}

/** 根据模板字节解析表头并建立列映射；同类型表单的首次表头作为基准 */
async function applyTemplateBytes(bytes: Uint8Array) {
  const info = readTemplateInfo(bytes)
  templateInfo.value = info
  const kind = formKind(info)
  // 案管表与协议登记表列结构完全不同：换类型时基准必须重置，
  // 否则 columnMap 只映射到少数同名列，整张表会显示为空。
  if (!canonicalHeaderByCol.value || canonicalKind !== kind) {
    canonicalHeaderByCol.value = { ...info.headerByCol }
    canonicalKind = kind
  }
  columnMap.value = buildColumnMap(info)
  // 协议登记表 142 列，默认只显示有值的列，避免一屏塞满空白列
  if (kind === 'agreement') hideEmptyCols.value = true
  resetTools()
}

/** 右栏工具随表单切换复位：查找/筛选/求和都回到新表的列，避免显示上一张表的统计值 */
function resetTools() {
  findQuery.value = ''
  findCellHits.value = {}
  filterQuery.value = ''
  filterCol.value = colOptions.value[0]?.col || ''
  sumCol.value = numericCols.value[0]?.col || colOptions.value[0]?.col || ''
}

/** 右栏「表单名称」输入：实时写入，失焦时去空格、空名兜底 */
function onNameInput(event: Event) {
  templateName.value = (event.target as HTMLInputElement).value
}
function normalizeName() {
  const v = templateName.value.trim() || '未命名表单'
  templateName.value = v
  // 表单库里的同表头记录同步改名，回到表单列表时看到的也是新名字
  const info = templateInfo.value
  if (!info) return
  const rec = savedForms.value.find((f) => f.headerSig === headerSignature(info.headers))
  if (rec && rec.name !== v) { rec.name = v; persistForms() }
}

/** 拖入文件：Tauri 原生拖放已关闭时收不到事件，这里只留作配置改回时的兜底 */
function attachDragListener(): void {
  attachHtml5Drag()
  const token = ++dragToken
  void getCurrentWebview().onDragDropEvent((event) => {
    const payload = event.payload
    if (payload.type === 'enter') dragging.value = true
    else if (payload.type === 'leave') dragging.value = false
    else if (payload.type === 'drop') {
      dragging.value = false
      const paths = (payload as { paths?: string[] }).paths ?? []
      if (paths.length) void addPaths(paths)
    }
  }).then((unlisten) => {
    if (disposed || token !== dragToken || unlistenDrop) unlisten()
    else unlistenDrop = unlisten
  }).catch(() => { /* 非 Tauri 环境由 HTML5 拖放兜底 */ })
}
function detachDragListener(): void {
  detachHtml5Drag()
  dragToken++
  unlistenDrop?.()
  unlistenDrop = null
}

/**
 * HTML5 拖放：挂在 window 上，顶栏/左中右栏都能接。
 * 只处理带 Files 的拖拽，避免拖动选中文字时误弹提示。
 */
let dragDepth = 0
let html5Attached = false
function hasFiles(e: DragEvent): boolean {
  return Array.from(e.dataTransfer?.types ?? []).includes('Files')
}
function onWindowDragEnter(event: DragEvent): void {
  if (!hasFiles(event)) return
  dragDepth++
  dragging.value = true
}
function onWindowDragOver(event: DragEvent): void {
  if (!hasFiles(event)) return
  event.preventDefault() // 不阻止默认行为，浏览器不会派发 drop
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
  if (!dragging.value) dragging.value = true
}
function onWindowDragLeave(event: DragEvent): void {
  if (!hasFiles(event) && !dragging.value) return
  dragDepth = Math.max(0, dragDepth - 1)
  if (!dragDepth) dragging.value = false
}
function onWindowDrop(event: DragEvent): void {
  if (!hasFiles(event)) return
  event.preventDefault()
  dragDepth = 0
  dragging.value = false
  const { files, folders } = collectDropped(event.dataTransfer)
  if (folders.length) message.value = foldersNotice(folders)
  if (files.length) void addFiles(files)
  else if (!folders.length) message.value = '没有拖入文件，请把文档拖到窗口内容区'
}
function attachHtml5Drag(): void {
  if (html5Attached) return
  html5Attached = true
  window.addEventListener('dragenter', onWindowDragEnter)
  window.addEventListener('dragover', onWindowDragOver)
  window.addEventListener('dragleave', onWindowDragLeave)
  window.addEventListener('drop', onWindowDrop)
}
function detachHtml5Drag(): void {
  if (!html5Attached) return
  html5Attached = false
  window.removeEventListener('dragenter', onWindowDragEnter)
  window.removeEventListener('dragover', onWindowDragOver)
  window.removeEventListener('dragleave', onWindowDragLeave)
  window.removeEventListener('drop', onWindowDrop)
  dragDepth = 0
  dragging.value = false
}

onMounted(() => {
  disposed = false
  attachDragListener()
  restoreForms()
  if (templateBytes.value) return // KeepAlive 恢复，不重复载入
  // 默认进入表单库：登记随包内置表（协议登记表 / 案管导入表），不直接打开表格
  formClosed.value = true
  ensureBuiltinForms().catch(() => {
    // 读不到内置模板（老包或开发态资源缺失）时退回桌面模板
    loadTemplate(DEFAULT_TEMPLATE).then(() => {
      templateName.value = CASE_FORM_NAME
      rememberCurrentForm()
    }).catch(() => {
      loadTemplate(FALLBACK_TEMPLATE).then(() => {
        templateName.value = CASE_FORM_NAME
        rememberCurrentForm()
      }).catch(() => { message.value = '默认模板未找到' })
    })
  })
})
onActivated(() => attachDragListener())
onDeactivated(() => detachDragListener())
onBeforeUnmount(() => {
  disposed = true
  if (noticeTimer) { window.clearTimeout(noticeTimer); noticeTimer = undefined }
  detachDragListener()
})

/* ---- 右栏工具 ---- */
function applyFind() {
  const q = findQuery.value.trim().toLowerCase()
  findMatches.value = []
  findCellHits.value = {}
  if (!q) return
  for (const d of docs.value) {
    const hits = new Set<string>()
    for (const [col, val] of Object.entries(d.cells)) {
      if (String(val).toLowerCase().includes(q)) hits.add(col)
    }
    if (hits.size) {
      findMatches.value.push(d.id)
      findCellHits.value[d.id] = hits
    }
  }
}

const filteredDocs = computed(() => {
  const col = filterCol.value
  const q = filterQuery.value.trim().toLowerCase()
  if (!col || !q) return docs.value
  return docs.value.filter((d) => String(d.cells[col] || '').toLowerCase().includes(q))
})

const sumValue = computed(() => {
  const col = sumCol.value
  if (!col) return 0
  return docs.value.reduce((s, d) => {
    const n = Number(String(d.cells[col] || '').replace(/[^\d.-]/g, ''))
    return s + (Number.isFinite(n) ? n : 0)
  }, 0)
})

function jumpFind(dir: number) {
  if (!findMatches.value.length || activeId.value == null) return
  const i = findMatches.value.indexOf(activeId.value)
  const next = (i + dir + findMatches.value.length) % findMatches.value.length
  activeId.value = findMatches.value[next]
  scrollToActive()
}

function selectDoc(id: number, fromTable = false) {
  activeId.value = id
  scrollToActive(fromTable)
}

/**
 * 让选中项在两处都可见：
 * - 左栏卡片：滚到可见（不牵动表格）
 * - 表格：把对应行滚到表头下沿；选第一行即回到最顶部
 * 之前用 document.querySelector('[data-doc-id]') 只命中了左栏卡片（DOM 里在前），表格从不滚动。
 */
function scrollToActive(skipTable = false) {
  const id = activeId.value
  if (id == null) return
  requestAnimationFrame(() => {
    const cur = docs.value.find((d) => d.id === id)
    if (cur) {
      document.querySelector(`.doc-item[data-card-id="${cur.source}"]`)
        ?.scrollIntoView({ block: 'nearest' })
    }
    if (skipTable) return
    const wrap = tableWrapRef.value
    const row = wrap?.querySelector<HTMLElement>(`tr[data-row-id="${id}"]`)
    if (!wrap || !row) return
    const headH = wrap.querySelector('thead')?.getBoundingClientRect().height ?? 0
    const top = row.getBoundingClientRect().top - wrap.getBoundingClientRect().top + wrap.scrollTop - headH
    wrap.scrollTo({ top: Math.max(0, top), behavior: 'smooth' })
  })
}

function zoomIn() { zoom.value = Math.min(160, zoom.value + 10) }
function zoomOut() { zoom.value = Math.max(60, zoom.value - 10) }
function zoomFit() { zoom.value = 100 }

function getItemCount() { return docs.value.length }

defineExpose({ openPicker, openAddPicker: openPicker, clearAll, exportXlsx, getItemCount, requestCloseForm })

function cellOf(d: DocEntry, col: string): string { return d.cells[col] || '' }
function isHit(d: DocEntry, col: string): boolean { return !!findCellHits.value[d.id]?.has(col) }
function hasValue(col: string): boolean { return nonEmptyCols.value.has(col) }
</script>

<template>
<div class="ewb"
  :class="{ 'queue-hidden': props.queueCollapsed, 'tools-hidden': props.toolsCollapsed, dragging }"
  :style="{ '--ctx-w': (props.ctxWidth || 240) + 'px', '--tools-w': (props.toolsWidth || 300) + 'px' }">
  <!-- 拖入效果：一张正在写入新行的表格 -->
  <div v-if="dragging" class="xl-drop">
    <div class="xl-sheet" aria-hidden="true">
      <span class="hdr"></span><span class="hdr"></span><span class="hdr"></span><span class="hdr"></span>
      <span></span><span></span><span></span><span></span>
      <span></span><span></span><span></span><span></span>
      <span class="new"></span><span class="new"></span><span class="new"></span><span class="new"></span>
    </div>
    <div class="xl-text">
      <strong>松开导入文档</strong>
      <span>docx / pdf / 图片 / xlsx · 每份文书写一行</span>
    </div>
  </div>
  <!-- 左栏：导入文档列表 -->
  <aside v-if="!props.queueCollapsed" class="ewb-left">
    <div class="ewb-pane-head">
      <strong>导入文档</strong>
      <span class="cnt">{{ docGroups.length }}</span>
    </div>
    <div class="ewb-left-body">
      <button class="btn primary wide" :disabled="busy" @click="openPicker">
        <Upload :size="14" /> 选择文档
      </button>
      <div v-if="!docGroups.length" class="empty-hint">尚未导入文档<br />每个文件按行写入表格</div>
      <div v-for="g in docGroups" :key="g.key" class="doc-item" :data-card-id="g.key"
        :class="{ active: g.active, matched: g.matched, 'no-fields': g.noFields, duplicate: g.duplicate }"
        @click="selectGroup(g.key)">
        <div class="doc-row1">
          <FileText :size="14" />
          <span class="doc-name" :title="g.path">{{ g.name }}</span>
          <button class="x" :title="g.rows > 1 ? '移除该文件及对应行' : '删除并清空对应行'"
            @click.stop="removeGroup(g.key)"><X :size="13" /></button>
        </div>
        <div class="doc-meta">
          <template v-if="g.fromSheet">表格数据 · {{ g.rows }} 行</template>
          <template v-else>{{ g.caseType || '未识别案由' }}</template>
        </div>
        <div class="doc-note"><ShieldCheck :size="11" />
          <template v-if="g.fromSheet">每行匹配 {{ g.fieldCount }} 列字段写入表中</template>
          <template v-else>从文档中识别 {{ g.fieldCount }} 条字段写入表中</template>
        </div>
      </div>
    </div>
  </aside>

  <!-- 中栏：表单选择态（关闭后）/ 表格工作态 -->
  <main class="ewb-main">
    <!-- 关闭后：选择历史表单或上传新表单 -->
    <template v-if="formClosed">
      <div class="ewb-topbar">
        <div class="tb-left"><FileSpreadsheet :size="15" /> <span class="tb-title">表单库</span></div>
        <div class="tb-right">
          <button class="form-new-btn" @click="pickTemplate"><Upload :size="14" /> 上传新表单</button>
        </div>
      </div>
      <div class="form-library">
        <div class="fl-hint">选择一个历史表单打开（只含表头，文档已清空），或上传新表单开始</div>
        <div v-if="!savedForms.length" class="empty-hint">暂无历史表单 · 点击右上角「上传新表单」</div>
        <div v-for="f in savedForms" :key="f.id" class="form-card" @click="openSavedForm(f.id)">
          <FileSpreadsheet :size="16" />
          <span class="fc-main">
            <strong class="fc-name">{{ f.name }}</strong>
            <span class="fc-meta">{{ f.headers.length }} 列 · {{ new Date(f.savedAt).toLocaleString('zh-CN') }}</span>
          </span>
          <button v-if="!isBuiltinForm(f)" class="fc-del" title="从表单库删除" @click.stop="deleteForm(f.id)">
            <Trash2 :size="14" />
          </button>
          <ChevronRight :size="15" class="fc-arrow" />
        </div>
      </div>
    </template>

    <!-- 工作态：顶栏 + 表格 + 底栏 -->
    <template v-else>
    <div class="ewb-topbar" :class="{ 'busy-disabled': busy }">
      <div class="tb-left">
        <FileSpreadsheet :size="15" />
        <span class="tb-title" :title="templateName">{{ shortName }}</span>
      </div>
      <div v-if="selectedRows.size" class="tb-sel">
        <span class="rb-count">已选 {{ selectedRows.size }} 行</span>
        <button :disabled="!canMoveUp" :title="canMoveUp ? '所选行整体上移一格' : '已在最上方，无法再上移'"
          @click="moveSelected(-1)"><ArrowUp :size="13" /> 上移</button>
        <button :disabled="!canMoveDown" :title="canMoveDown ? '所选行整体下移一格' : '已在最下方，无法再下移'"
          @click="moveSelected(1)"><ArrowDown :size="13" /> 下移</button>
        <span class="rb-sep"></span>
        <button class="danger" @click="deleteSelected"><Trash2 :size="13" /> 删除</button>
        <button class="ghost" @click="clearSelection">取消选择</button>
        <span class="rb-hint">Ctrl/⌘ 点选 · Shift 连选</span>
      </div>
      <div class="tb-right">
        <button class="rt-icon-btn" :class="{ on: hideEmptyCols }"
          :title="hideEmptyCols ? '显示空内容列' : '隐藏空内容列'"
          @click="hideEmptyCols = !hideEmptyCols">
          <EyeOff v-if="hideEmptyCols" :size="15" />
          <Eye v-else :size="15" />
        </button>
        <span class="tb-sep"></span>
        <button class="rt-icon-btn" title="关闭当前表单" @click="requestCloseForm"><X :size="16" /></button>
      </div>
    </div>

    <div ref="tableWrapRef" class="table-wrap">
      <table v-if="templateInfo" class="grid" :style="{ fontSize: (11 * zoom / 100) + 'px' }">
        <thead>
          <tr>
            <th class="selcol">
              <input type="checkbox" :checked="allRowsSelected" title="全选 / 取消全选" @change="toggleAllRows" />
            </th>
            <th class="rowno">行</th>
            <th v-for="col in visibleCols" :key="col"
              :class="{ 'col-active': selectedCol === col, 'no-value': !hasValue(col) }"
              :style="headerStyle(col)"
              @click="selectedCol = selectedCol === col ? '' : col">
              <span class="col-letter">{{ col }}</span>
              <span class="col-label">{{ templateInfo.headerByCol[col] }}</span>
            </th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="d in viewRows" :key="d.id"
            :data-row-id="d.id"
            :class="{ active: d.id === activeId, 'row-selected': selectedRows.has(d.id) }"
            @click="onRowClick(d, $event)">
            <td class="selcol">
              <input type="checkbox" :checked="selectedRows.has(d.id)" @click.stop
                @change="toggleRow(d.id, ($event as MouseEvent).shiftKey)" />
            </td>
            <td class="rowno">{{ d.fields.startNo }}</td>
            <td v-for="col in visibleCols" :key="col"
              :class="{ hit: isHit(d, col), 'col-active': selectedCol === col, 'no-value': !cellOf(d, col) }"
              :title="cellOf(d, col)">
              {{ cellOf(d, col) }}
            </td>
          </tr>
          <tr v-if="!viewRows.length" class="placeholder">
            <td :colspan="visibleCols.length + 2">导入文档后，抽取的字段会按模板列格式逐行填入</td>
          </tr>
        </tbody>
      </table>
      <div v-else class="table-empty">未载入模板 · 点击右上角「选择模板」载入表单</div>
    </div>

    <div class="ewb-statusbar">
      <div class="sb-left">
        <span class="sb-file"><FileSpreadsheet :size="13" /> {{ docGroups.length }} 个文件 · {{ docs.length }} 行</span>
        <span class="sb-sep">|</span>
        <span v-if="templateInfo">显示 {{ visibleCols.length }} / {{ templateInfo.headers.length }} 列</span>
      </div>
      <div class="sb-right">
        <button class="rt-icon-btn" title="缩小" @click="zoomOut"><ZoomOut :size="14" /></button>
        <input class="zoom-range" type="range" min="60" max="160" step="10" :value="zoom"
          @input="zoom = Number(($event.target as HTMLInputElement).value)" />
        <button class="rt-icon-btn" title="放大" @click="zoomIn"><ZoomIn :size="14" /></button>
        <span class="zoom-value">{{ zoom }}%</span>
        <button class="rt-icon-btn" title="适应 100%" @click="zoomFit"><Maximize2 :size="14" /></button>
      </div>
    </div>

    <div v-if="busy" class="busy-bar">{{ busyText }}</div>
    </template>
  </main>

  <!-- 右栏：表格工具 -->
  <aside v-if="!props.toolsCollapsed" class="ewb-right">
    <div class="ewb-pane-head"><strong>表格工具</strong></div>
    <div class="ewb-right-body">
      <section v-if="!formClosed" class="tool-block">
        <div class="tool-title"><FileSpreadsheet :size="13" /> 表单</div>
        <label class="field-label">名称
          <input :value="templateName" maxlength="40" placeholder="表单名称"
            @input="onNameInput" @blur="normalizeName"
            @keydown.enter.prevent="($event.target as HTMLInputElement).blur()" />
        </label>
        <div class="tool-foot">
          <span class="hint">{{ templateInfo?.headers.length || 0 }} 列 · {{ docs.length }} 行</span>
          <span class="hint">关闭表单后回到表单库</span>
        </div>
      </section>

      <section v-if="formClosed" class="tool-block">
        <div class="tool-title"><FileSpreadsheet :size="13" /> 未打开表单</div>
        <div class="hint">在左侧选择历史表单，或点「上传新表单」开始；打开后这里显示当前表单名称。</div>
      </section>

      <section v-if="!formClosed" class="tool-block">
        <div class="tool-title"><Search :size="13" /> 查找</div>
        <div class="input-row">
          <input v-model="findQuery" placeholder="输入关键词" @input="applyFind" @keyup.enter="jumpFind(1)" />
        </div>
        <div class="tool-foot">
          <span v-if="findQuery" class="hit-count">{{ findMatches.length }} 行命中</span>
          <span v-else class="hint">回车跳到下一处</span>
          <span v-if="findMatches.length" class="jump">
            <button @click="jumpFind(-1)"><ChevronLeft :size="13" /></button>
            <button @click="jumpFind(1)"><ChevronRight :size="13" /></button>
          </span>
        </div>
      </section>

      <section v-if="!formClosed" class="tool-block">
        <div class="tool-title"><Sigma :size="13" /> 求和</div>
        <label class="field-label">数值列
          <select v-model="sumCol">
            <option v-for="o in numericCols" :key="o.col" :value="o.col">{{ o.label }}（{{ o.col }}）</option>
          </select>
        </label>
        <div class="sum-result">合计 <b>{{ sumValue.toLocaleString('zh-CN') }}</b></div>
      </section>

      <section v-if="!formClosed" class="tool-block">
        <div class="tool-title"><Filter :size="13" /> 筛选</div>
        <label class="field-label">按列
          <select v-model="filterCol">
            <option v-for="o in colOptions" :key="o.col" :value="o.col">{{ o.label }}（{{ o.col }}）</option>
          </select>
        </label>
        <div class="input-row">
          <input v-model="filterQuery" placeholder="包含文字" />
          <button v-if="filterQuery" class="x" @click="filterQuery = ''"><X :size="13" /></button>
        </div>
        <div class="tool-foot"><span class="hint">显示 {{ filteredDocs.length }} / {{ docs.length }} 行</span></div>
      </section>

    </div>
  </aside>

  <!-- 操作提示：拖入无效、表头不匹配、导出结果等都在这里出现 -->
  <div v-if="notice" class="eb-notice" :class="notice.kind">{{ notice.text }}</div>

  <!-- 关闭确认：与浏览页「下载并关闭 / 直接关闭 / 取消」一致 -->
  <div v-if="closeFormPrompt" class="cf-overlay" @click.self="closeFormPrompt = false">
    <div class="cf-card">
      <strong>关闭当前表单</strong>
      <span class="cf-text">当前表格有 {{ docs.length }} 行数据尚未下载到本地。关闭会清空已导入文档并保存当前空表单到历史，是否先下载到本地？</span>
      <div class="cf-actions">
        <button class="primary" :disabled="busy" @click="onCloseFormPrompt(true)">下载并关闭</button>
        <button :disabled="busy" @click="onCloseFormPrompt(false)">直接关闭</button>
        <button class="ghost" :disabled="busy" @click="closeFormPrompt = false">取消</button>
      </div>
    </div>
  </div>
</div>
</template>

<style scoped>
.ewb { position: relative; display: flex; height: 100%; min-height: 0; background: var(--bg); }
/* 拖入效果：表格 + 新行写入的扫光 */
.xl-drop { position: absolute; inset: 0; z-index: 50; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 18px; background: rgba(212,222,235,.92); backdrop-filter: blur(3px); pointer-events: none; animation: xl-fade .16s ease-out; }
.xl-sheet { position: relative; display: grid; grid-template-columns: repeat(4, 46px); grid-auto-rows: 24px; gap: 3px; padding: 9px; overflow: hidden; background: #fff; border: 1px solid var(--border); border-radius: 9px; box-shadow: 0 16px 34px rgba(15,23,42,.13); }
.xl-sheet span { border-radius: 3px; background: #eef2f7; }
.xl-sheet .hdr { background: var(--accent); opacity: .82; }
.xl-sheet .new { background: #cfe6f6; animation: xl-new 1.6s ease-in-out infinite; }
.xl-sheet .new:nth-last-child(3) { animation-delay: .09s; }
.xl-sheet .new:nth-last-child(2) { animation-delay: .18s; }
.xl-sheet .new:nth-last-child(1) { animation-delay: .27s; }
.xl-sheet::after { content: ''; position: absolute; top: 0; bottom: 0; width: 58px; background: linear-gradient(90deg, transparent, rgba(53,111,150,.30), transparent); animation: xl-sweep 1.7s linear infinite; }
.xl-text { display: flex; flex-direction: column; align-items: center; gap: 5px; }
.xl-text strong { font-size: 15px; color: #1f3b52; letter-spacing: .2px; }
.xl-text span { font-size: 11.5px; color: var(--muted); }
@keyframes xl-new { 0%,100% { background: #e6eff7; } 45% { background: #9fcbe8; } }
@keyframes xl-sweep { from { left: -58px; } to { left: 100%; } }
@keyframes xl-fade { from { opacity: 0; } to { opacity: 1; } }
.ewb.queue-hidden .ewb-left, .ewb.tools-hidden .ewb-right { display: none; }
.ewb-left { width: var(--ctx-w); flex: none; display: flex; flex-direction: column; min-height: 0; background: var(--panel); border-right: 1px solid var(--border); }
.ewb-right { width: var(--tools-w); flex: none; display: flex; flex-direction: column; min-height: 0; background: var(--panel); border-left: 1px solid var(--border); }
.ewb-pane-head { flex: none; height: 38px; display: flex; align-items: center; gap: 8px; padding: 0 12px; border-bottom: 1px solid var(--border); font-size: 12px; }
.ewb-pane-head .cnt { margin-left: auto; color: var(--muted); background: var(--panel-alt); border-radius: 10px; padding: 1px 7px; font-size: 11px; }
.ewb-left-body, .ewb-right-body { flex: 1; min-height: 0; overflow-y: auto; padding: 10px; }

.btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; padding: 7px 11px; border-radius: 6px; border: 1px solid var(--border); background: #fff; font-size: 12px; }
.btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
.btn.ghost:hover { background: var(--accent-soft); }
.btn.wide { width: 100%; margin-bottom: 10px; }
.empty-hint { color: var(--muted); font-size: 11px; line-height: 1.7; text-align: center; padding: 24px 8px; }

.doc-item { border: 1px solid var(--border); border-radius: 8px; padding: 8px 9px; margin-bottom: 8px; cursor: pointer; background: #fff; }
.doc-item:hover { border-color: var(--accent); }
.doc-item.active { border-color: var(--accent); background: var(--accent-soft); }
.doc-item.no-fields { background: #fff1f2; border-color: #fecdd3; }
.doc-item.duplicate { background: #f3f4f6; border-color: #e5e7eb; }
.doc-item.no-fields.duplicate { background: #fff1f2; border-color: #fecdd3; }
.doc-item.no-fields.active, .doc-item.duplicate.active { border-color: var(--accent); }
.doc-item.matched { box-shadow: inset 3px 0 0 var(--amber); }
.doc-row1 { display: flex; align-items: center; gap: 6px; }
.doc-name { flex: 1; min-width: 0; font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.doc-row1 .x { border: none; background: transparent; color: var(--muted); cursor: pointer; padding: 2px; display: grid; place-items: center; }
.doc-row1 .x:hover { color: var(--red); }
.doc-meta { font-size: 11px; color: var(--text); margin: 5px 0 3px; }
.doc-note { display: flex; align-items: center; gap: 4px; font-size: 10px; color: var(--green); }

.ewb-main { flex: 1; min-width: 0; min-height: 0; display: flex; flex-direction: column; position: relative; }
.ewb-topbar { flex: none; height: 44px; display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 0 14px; background: var(--panel); border-bottom: 1px solid var(--border); }
.ewb-topbar.busy-disabled { pointer-events: none; opacity: .6; }
.tb-left { display: flex; align-items: center; gap: 8px; min-width: 0; color: var(--accent); }
.tb-title { font-size: 13px; color: var(--text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 45vw; cursor: default; }
.tb-right { display: flex; align-items: center; gap: 4px; }
.tb-sep { width: 1px; height: 18px; background: var(--border); margin: 0 4px; }
.rt-icon-btn { width: 30px; height: 30px; display: grid; place-items: center; border: none; background: transparent; border-radius: 6px; color: var(--muted); cursor: pointer; }
.rt-icon-btn:hover:not(:disabled) { background: var(--panel-alt); color: var(--accent); }
.rt-icon-btn.on { background: var(--accent-soft); color: var(--accent); }
.rt-icon-btn:disabled { opacity: .35; cursor: not-allowed; }

.table-wrap { flex: 1; min-height: 0; overflow: auto; background: #fff; }
/* 列少时铺满中栏（避免右侧留白），列多时按内容宽度横向滚动 */
.grid { width: 100%; min-width: max-content; border-collapse: separate; border-spacing: 0; white-space: nowrap; }
.grid th, .grid td { border-right: 1px solid var(--border); border-bottom: 1px solid var(--border); padding: 6px 8px; max-width: 180px; overflow: hidden; text-overflow: ellipsis; }
.grid thead th { position: sticky; top: 0; z-index: 4; font-weight: 500; text-align: left; cursor: pointer; background: var(--panel-alt); }
.grid thead th.no-value { opacity: .72; }
.grid thead th.col-active, .grid td.col-active { box-shadow: inset 0 0 0 2px var(--accent); }
.col-letter { display: block; font-size: .82em; font-weight: 600; opacity: .8; }
.col-label { display: block; font-weight: 400; }
.grid td { background: #fff; cursor: pointer; }
.grid tbody tr:hover td { background: var(--panel-alt); }
.grid tbody tr.active td { background: rgba(59,130,246,.14); }
.grid td.hit { background: rgba(245,158,11,.28); }
.grid td.no-value { color: transparent; }
.grid th.rowno, .grid td.rowno { position: sticky; left: 34px; z-index: 3; text-align: center; color: var(--muted); background: var(--panel-alt); min-width: 42px; cursor: default; }
.grid thead th.rowno { z-index: 6; }
/* 多选列：贴左固定，行号列顺延 */
.grid th.selcol, .grid td.selcol { position: sticky; left: 0; z-index: 3; width: 34px; min-width: 34px; max-width: 34px; padding: 0; text-align: center; vertical-align: middle; cursor: default; background: var(--panel-alt); }
.grid thead th.selcol { z-index: 7; cursor: pointer; }
.grid td.selcol { background: #fff; }
.grid td.selcol input { accent-color: var(--accent); cursor: pointer; }
.grid tbody tr.row-selected td { background: rgba(59,130,246,.10); }
.grid tbody tr.row-selected.active td { background: rgba(59,130,246,.18); }

/* 选中行后的操作条 */
/* 选中行后的操作组：直接放在表格工具栏里，不再单独占一条 */
.tb-sel { display: flex; align-items: center; gap: 6px; min-width: 0; overflow: hidden; font-size: 12px; animation: tb-sel-in .14s ease-out; }
.tb-sel .rb-count { flex: none; font-weight: 600; color: var(--accent); white-space: nowrap; }
.tb-sel button { flex: none; display: inline-flex; align-items: center; gap: 4px; height: 24px; padding: 0 8px; border: 1px solid var(--border); border-radius: 6px; background: #fff; font-size: 11.5px; color: var(--text); white-space: nowrap; }
.tb-sel button:hover:not(:disabled) { border-color: var(--accent); color: var(--accent); }
.tb-sel button.danger:hover:not(:disabled) { border-color: #dc2626; color: #dc2626; background: #fef2f2; }
.tb-sel button.ghost { border-color: transparent; background: transparent; color: var(--muted); }
.tb-sel button.ghost:hover { color: var(--text); border-color: var(--border); }
.tb-sel button:disabled { opacity: .35; cursor: not-allowed; border-color: var(--border); color: var(--muted); }
.tb-sel .rb-sep { flex: none; width: 1px; height: 16px; background: var(--border); margin: 0 2px; }
.tb-sel .rb-hint { font-size: 11px; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
@keyframes tb-sel-in { from { opacity: 0; } to { opacity: 1; } }
.grid tr.placeholder td { text-align: center; color: var(--muted); padding: 24px; cursor: default; background: #fff; }
.table-empty { padding: 40px; text-align: center; color: var(--muted); font-size: 12px; }

.ewb-statusbar { flex: none; height: 40px; display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 0 12px; background: var(--panel); border-top: 1px solid var(--border); font-size: 11px; color: var(--muted); }
.sb-left, .sb-right { display: flex; align-items: center; gap: 8px; }
.sb-file { display: flex; align-items: center; gap: 5px; }
.sb-sep { color: var(--border); }
.zoom-range { width: 110px; }

.tool-block { background: #fff; border: 1px solid var(--border); border-radius: 8px; padding: 10px; margin-bottom: 10px; }
.tool-title { display: flex; align-items: center; gap: 6px; font-size: 12px; color: var(--accent); margin-bottom: 8px; }
.field-label { display: flex; flex-direction: column; gap: 4px; font-size: 11px; color: var(--muted); margin-bottom: 8px; }
.field-label select, .field-label input, .input-row input { width: 100%; }
.input-row { display: flex; gap: 6px; align-items: center; }
.input-row .x { border: none; background: transparent; color: var(--muted); cursor: pointer; }
.tool-foot { display: flex; align-items: center; justify-content: space-between; margin-top: 7px; min-height: 18px; }
.hint { color: var(--muted); font-size: 10px; }
.hit-count { color: var(--amber); font-size: 11px; }
.jump { display: flex; gap: 3px; }
.jump button { width: 24px; height: 22px; border: 1px solid var(--border); background: #fff; border-radius: 5px; cursor: pointer; display: grid; place-items: center; }
.sum-result { font-size: 12px; color: var(--muted); background: var(--panel-alt); border-radius: 6px; padding: 8px 10px; }
.sum-result b { color: var(--accent); font-size: 15px; margin-left: 6px; }
.busy-bar { position: fixed; top: 46px; left: 64px; right: 0; background: var(--accent-soft); color: var(--accent); padding: 6px 14px; font-size: 12px; z-index: 20; }

/* 操作提示条：白底描边胶囊，错误红边红字（与 OCR / PDF 页完全一致） */
.eb-notice {
  position: absolute; left: 50%; bottom: 42px; transform: translateX(-50%); z-index: 20;
  max-width: min(80%, 640px); padding: 7px 12px; border-radius: 8px; font-size: 11.5px;
  color: #475569; background: #fff; border: 1px solid var(--border);
  box-shadow: 0 6px 18px rgba(15,23,42,.10);
  animation: eb-notice-in .16s ease-out;
}
.eb-notice.error { border-color: var(--red); color: var(--red); }
@keyframes eb-notice-in { from { opacity: 0; transform: translate(-50%, 4px); } to { opacity: 1; transform: translate(-50%, 0); } }

/* 表单选择态 */
.form-new-btn { display: inline-flex; align-items: center; gap: 6px; height: 30px; padding: 0 11px; border: 1px solid var(--accent); background: var(--accent); color: #fff; border-radius: 6px; font-size: 12px; cursor: pointer; }
.form-new-btn:hover { filter: brightness(1.05); }
.form-library { flex: 1; min-height: 0; overflow-y: auto; padding: 18px 20px; background: var(--bg); }
.fl-hint { font-size: 11px; color: var(--muted); line-height: 1.6; margin-bottom: 14px; }
.form-card { display: flex; align-items: center; gap: 11px; width: 100%; max-width: 560px; text-align: left; border: 1px solid var(--border); background: #fff; border-radius: 10px; padding: 12px 14px; margin-bottom: 10px; cursor: pointer; color: var(--accent); }
.form-card:hover { border-color: var(--accent); background: var(--accent-soft); }
.fc-main { display: flex; flex-direction: column; gap: 3px; flex: 1; min-width: 0; }
.fc-name { font-size: 13px; color: var(--text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.fc-meta { font-size: 10px; color: var(--muted); }
.fc-arrow { color: var(--muted); flex: none; }
.fc-del { flex: none; display: inline-flex; align-items: center; justify-content: center; width: 26px; height: 26px; border: 1px solid transparent; background: transparent; color: var(--muted); border-radius: 6px; cursor: pointer; }
.fc-del:hover { border-color: var(--border); background: #fff; color: #c0392b; }

/* 关闭确认弹窗 */
.cf-overlay { position: fixed; inset: 0; z-index: 60; display: grid; place-items: center; background: rgba(0,0,0,.34); }
.cf-card { width: min(460px, 90vw); display: flex; flex-direction: column; gap: 12px; background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 20px; box-shadow: 0 12px 40px rgba(0,0,0,.18); }
.cf-card strong { font-size: 14px; color: var(--text); }
.cf-text { font-size: 12px; color: var(--muted); line-height: 1.7; }
.cf-actions { display: flex; gap: 8px; justify-content: flex-end; margin-top: 4px; }
.cf-actions button { padding: 7px 13px; border-radius: 6px; border: 1px solid var(--border); background: #fff; color: var(--text); font-size: 12px; cursor: pointer; }
.cf-actions button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
.cf-actions button.ghost { background: transparent; color: var(--muted); }
.cf-actions button:disabled { opacity: .5; cursor: not-allowed; }
</style>
