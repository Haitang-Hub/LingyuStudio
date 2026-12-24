<script setup lang="ts">
import { ref, reactive, computed, watch, nextTick, onMounted, onActivated, onDeactivated, onBeforeUnmount } from 'vue'
import { open, save } from '@tauri-apps/plugin-dialog'
import { getCurrentWebview } from '@tauri-apps/api/webview'
import {
  writeBytes, readText, writeText, getConverted, writeTemp, join, replaceDocxTextPairsFile,
} from '@lingyu/mask-core'
import {
  FilePlus2, FileText, X, Search, UserRoundSearch,
  AlertTriangle, CheckCircle2, MapPin, Layers3, ChevronLeft, ChevronRight, Scale,
  Replace, Wand2, Undo2, FolderOpen, ChevronDown, ChevronUp, LoaderCircle, Download,
} from 'lucide-vue-next'
import { ingestFile, ingestBytes } from './ai/ingest'
import { collectDropped, foldersNotice, listNames, extOfName } from './dropFiles'
import {
  extractUserInfo, hasConflict, buildUserInfoExport,
  buildReplacementRows, placeholderFor, replacementPairs, applyTextReplacements,
  defaultTemplateFill, defaultExecuteTime, deriveRepayDates, TEMPLATE_SAVED_FIELDS, TEMPLATE_INPUT_FIELDS,
  FIELD_LABELS, PERSON_FIELD_ORDER,
  type ExtractResult, type FieldValue, type ExtractedPerson, type CaseFact, type ReplacementRow,
  type UserExportFormat, type TemplateFill,
} from './userinfo/extract'

const props = defineProps<{
  queueCollapsed?: boolean; toolsCollapsed?: boolean
  ctxWidth?: number; toolsWidth?: number
}>()
/** 导出要素模板成功后，可选择带着导出内容进入「制作」页生成文书 */
const emit = defineEmits<{
  (e: 'go-template', payload: { text: string; fileName: string }): void
}>()

interface SourceDoc {
  id: number
  name: string
  path: string
  /** HTML5 拖入的 File 没有磁盘路径，保留字节以便「重新提取」 */
  bytes?: Uint8Array
  text: string
  result: ExtractResult
}

/** 一个待提取来源：磁盘路径（对话框/原生拖放）或内存字节（HTML5 拖入的 File） */
interface SourceInput { name: string; path?: string; bytes?: Uint8Array }

const SUPPORTED = [
  'docx', 'doc', 'dot', 'pdf', 'txt', 'md', 'csv', 'json', 'xml', 'log',
  'xlsx', 'xlsm', 'xls', 'png', 'jpg', 'jpeg', 'bmp', 'webp',
]
const PREVIEW_PAGE = 80

const sources = ref<SourceDoc[]>([])
const activeId = ref<number | null>(null)
const selectedPersonId = ref('')
/** 右栏展开查看详情的人员 id（点击人物卡片展开 / 收起） */
const expandedPersonId = ref('')
const query = ref('')
const previewPage = ref(0)
const focusLine = ref<number | null>(null)
const previewBody = ref<HTMLElement | null>(null)
/** 原文预览：可隐藏；点任意定位入口自动唤出 */
const showPreview = ref(true)

/** 多处出现时的跳转列表（上一个/下一个），每项 = 一次出现位置 */
interface JumpOccurrence { where: string; doc: string; lineNo: number }
const jumpList = ref<JumpOccurrence[]>([])
const jumpIndex = ref(0)
const jumpLabel = ref('')
const busy = ref('')
/** 提取进度：当前第几个 / 总数、当前文件名 */
const busyStep = ref('')
const busyFile = ref('')
const busyPercent = ref(0)
const notice = ref<{ text: string; kind: 'ok' | 'error' } | null>(null)
const dragging = ref(false)
let noticeTimer: number | undefined
let seq = 1

/* ---- 人员信息批量替换：改动都在中栏完成，右栏保持只读查看 ---- */
const replaceRows = ref<ReplacementRow[]>([])
const replaceExpanded = ref<Record<string, boolean>>({})
const replaceCard = ref<HTMLElement | null>(null)
const replaceBusy = ref('')
const undoSnapshot = ref<Array<{ id: number; text: string; result: ExtractResult }> | null>(null)
const TEXT_EXTS = new Set(['txt', 'md', 'csv', 'json', 'xml', 'log'])

interface ReplaceGroup { id: string; name: string; roles: string; rows: ReplacementRow[] }
const replaceGroups = computed<ReplaceGroup[]>(() => {
  const map = new Map<string, ReplaceGroup>()
  for (const r of replaceRows.value) {
    let g = map.get(r.personId)
    if (!g) { g = { id: r.personId, name: r.person, roles: r.roles, rows: [] }; map.set(r.personId, g) }
    g.rows.push(r)
  }
  return [...map.values()]
})
const activePairs = computed(() => replacementPairs(replaceRows.value))
/** 预计改动量：只按当前所选文档的文本估算（替换范围=当前文档），docx 以跨 run 匹配为准，故标「约」 */
const plannedHits = computed(() =>
  activeSource.value ? applyTextReplacements(activeSource.value.text, activePairs.value).count : 0)
const affectedDocs = computed(() => (activeSource.value && plannedHits.value > 0 ? 1 : 0))
const plannedValues = computed(() => new Set(activePairs.value.map((p) => p.from)).size)
/** 同一原文取值出现在多个字段且目标不同时，界面提示按首条替换 */
const duplicateTargets = computed(() => {
  const map = new Map<string, string>()
  let n = 0
  for (const r of replaceRows.value) {
    if (!r.enabled || !r.target.trim()) continue
    for (const from of r.values) {
      const to = r.target.trim()
      if (from === to) continue
      if (map.has(from)) { if (map.get(from) !== to) n++ }
      else map.set(from, to)
    }
  }
  return n
})

function groupExpanded(id: string): boolean {
  return replaceExpanded.value[id] ?? (id === selectedPerson.value?.id)
}
function toggleGroup(id: string): void {
  replaceExpanded.value = { ...replaceExpanded.value, [id]: !groupExpanded(id) }
}
function setAllGroups(open: boolean): void {
  const next: Record<string, boolean> = {}
  for (const g of replaceGroups.value) next[g.id] = open
  replaceExpanded.value = next
}
function jumpToReplace(): void {
  void nextTick(() => replaceCard.value?.scrollIntoView({ behavior: 'smooth', block: 'start' }))
}

function fillPlaceholders(): void {
  const index = new Map<string, number>()
  let n = 0
  for (const r of replaceRows.value) {
    if (!index.has(r.personId)) index.set(r.personId, ++n)
    r.target = placeholderFor(r.key, r.label, index.get(r.personId)!)
    r.enabled = !!r.target
  }
  setAllGroups(true)
  message(`已为 ${n} 位人员生成脱敏占位符，可逐行修改后再执行`)
}
function usePreferredValues(): void {
  let n = 0
  for (const r of replaceRows.value) {
    if (!r.conflict) continue
    r.target = r.values[0] || ''
    r.enabled = !!r.target
    n++
  }
  message(n ? `已把 ${n} 处不一致字段设为出现次数最多的取值` : '当前没有需要统一的冲突字段')
  if (n) setAllGroups(true)
}
function clearReplaceTargets(): void {
  for (const r of replaceRows.value) { r.target = ''; r.enabled = true }
}
function adoptValue(person: string, label: string, value: string): void {
  const row = replaceRows.value.find((r) => r.person === person && r.label === label && r.values.includes(value))
  if (!row) { message('未找到对应字段，可能已在中栏调整过', 'error'); return }
  row.target = value
  row.enabled = true
  replaceExpanded.value = { ...replaceExpanded.value, [row.personId]: true }
  jumpToReplace()
  message(`已把「${person} · ${label}」设为 ${value}，可在中栏继续调整`)
}

/** 找到可直接改写的源文件：磁盘路径 / 内存字节落临时文件；老式 .doc 先转换 */
async function readableSource(s: SourceDoc): Promise<{ path: string; kind: 'docx' | 'text' | 'other'; outExt: string }> {
  const ext = extOfName(s.name)
  let path = s.path || ''
  if (!path || path === s.name) {
    if (!s.bytes) throw new Error('缺少原始文件内容，无法另存副本')
    path = await writeTemp(s.bytes, ext)
  }
  if (ext === 'doc' || ext === 'dot') {
    const conv = await getConverted(path)
    if ('error' in conv) throw new Error(conv.error)
    return { path: conv.path, kind: 'docx', outExt: 'docx' }
  }
  if (ext === 'docx') return { path, kind: 'docx', outExt: 'docx' }
  if (TEXT_EXTS.has(ext)) return { path, kind: 'text', outExt: ext }
  return { path, kind: 'other', outExt: ext }
}

/**
 * 批量替换并另存：只处理「当前所选文档」，产物写到用户选择的目录（xxx_已替换.ext），原文件永不覆盖。
 * 成功后把同样的替换同步到本页该文档文本并重新提取，中栏核对与右栏人员立即反映新值；
 * 保留一份快照可撤销「本页」改动，已落盘的副本不受影响。
 */
async function applyBatchReplace(): Promise<void> {
  const pairs = activePairs.value
  if (!pairs.length) { message('请先填写「替换为」，或点「生成脱敏占位符 / 采用首选值」', 'error'); return }
  const s = activeSource.value
  if (!s) { message('请先选择文档', 'error'); return }
  const picked = await open({ directory: true, multiple: false, title: '选择替换后文档的保存目录' })
  const outDir = Array.isArray(picked) ? picked[0] : picked
  if (!outDir) return

  replaceBusy.value = '正在替换并另存副本…'
  const snapshot = [{ id: s.id, text: s.text, result: s.result }]
  try {
    const src = await readableSource(s)
    if (src.kind === 'other') { message(`.${src.outExt} 暂不支持文本替换`, 'error'); return }
    const stem = s.name.replace(/\.[^.\\/]+$/, '')
    const out = join(outDir, `${stem}_已替换.${src.outExt}`)
    let total = 0
    if (src.kind === 'docx') {
      const r = await replaceDocxTextPairsFile(src.path, pairs, out)
      if (!r.ok) { message(`替换失败：${r.reason || '未知原因'}`, 'error'); return }
      total = r.count || 0
    } else {
      const t = await readText(src.path)
      const res = applyTextReplacements(t.text, pairs)
      if (!res.count) { message('当前文档未找到要替换的文本', 'error'); return }
      await writeText(out, res.text, t.encoding, t.bom)
      total = res.count
    }
    // 同步本页当前文档的纯文本并重新提取
    const res = applyTextReplacements(s.text, pairs)
    if (res.count) { s.text = res.text; s.result = extractUserInfo(s.text, s.name) }
    undoSnapshot.value = snapshot
    clearReplaceTargets()
    message(`已另存「${s.name}」的副本到 ${outDir}，替换 ${total} 处；本页结果已同步更新`)
  } catch (e) {
    message(`替换失败：${e instanceof Error ? e.message : String(e)}`, 'error')
  } finally {
    replaceBusy.value = ''
  }
}

function undoBatchReplace(): void {
  const snap = undoSnapshot.value
  if (!snap) return
  for (const item of snap) {
    const s = sources.value.find((x) => x.id === item.id)
    if (s) { s.text = item.text; s.result = item.result }
  }
  undoSnapshot.value = null
  clearReplaceTargets()
  message('已撤销本页替换结果；已另存的副本不受影响')
}

/* ---- 拖入文件：原生拖放关闭时用 HTML5 拖放兜底 ---- */
let dragDepth = 0
let html5Attached = false
let dragToken = 0
let unlistenDrop: (() => void) | null = null
let disposed = false

function message(text: string, kind: 'ok' | 'error' = 'ok'): void {
  if (noticeTimer) window.clearTimeout(noticeTimer)
  notice.value = text ? { text, kind } : null
  if (text) noticeTimer = window.setTimeout(() => { notice.value = null }, 6000)
}

const activeSource = computed(() => sources.value.find((s) => s.id === activeId.value) || sources.value[0] || null)
/** 当前所选文档的提取结果：中栏核对/替换、右栏人员均以此为准 */
const activeResult = computed<ExtractResult>(() =>
  activeSource.value?.result ?? { persons: [], facts: [], conflicts: [], recordCount: 0, deduped: 0 })
const activeTexts = computed(() => (activeSource.value ? [activeSource.value.text] : []))

/** 当前文档结果/文本变化时重建替换行；同文档重提保留已填目标值，切换文档则清空 */
watch([activeResult, activeTexts], () => {
  const prev = new Map(replaceRows.value.map((r) => [r.id, r]))
  replaceRows.value = buildReplacementRows(activeResult.value.persons, activeTexts.value)
    .map((r) => {
      const old = prev.get(r.id)
      return old ? { ...r, target: old.target, enabled: old.enabled } : r
    })
}, { immediate: true })

/** 右栏人员列表 = 当前所选文档识别出的人员（整页跟随左栏选择） */
const persons = computed(() => {
  const q = query.value.trim().toLowerCase()
  const list = activeResult.value.persons
  if (!q) return list
  return list.filter((p) =>
    p.name.toLowerCase().includes(q)
    || p.roles.some((r) => r.toLowerCase().includes(q))
    || p.documents.some((d) => d.toLowerCase().includes(q))
    || Object.values(p.fields).some((vals) => vals.some((v) => v.value.toLowerCase().includes(q))))
})
/** 选中人员从当前文档人员里按 id 命中，列表为空时取当前文档第一位 */
const selectedPerson = computed<ExtractedPerson | null>(() =>
  activeResult.value.persons.find((p) => p.id === selectedPersonId.value) || persons.value[0] || null)
/** 前后不匹配只显示当前所选文档内的不一致 */
const conflicts = computed(() => activeResult.value.conflicts)
/** 原文行保留真实段号，与抽取器标注的「第 N 段」一一对应 */
const allPreviewLines = computed(() =>
  (activeSource.value?.text || '').replace(/\r/g, '').split('\n')
    .map((text, i) => ({ no: i + 1, text }))
    .filter((l) => l.text.trim()))
const previewLines = computed(() => {
  const start = Math.min(previewPage.value * PREVIEW_PAGE, Math.max(0, allPreviewLines.value.length - 1))
  return allPreviewLines.value.slice(start, start + PREVIEW_PAGE)
})
const previewTotalPages = computed(() =>
  Math.max(1, Math.ceil(allPreviewLines.value.length / PREVIEW_PAGE)))

/** 左右栏宽度严格跟随外层拖拽把手（与 Excel / Agent 页一致），不再自带更大的最小宽度 */
const leftWidth = computed(() => `${props.ctxWidth || 230}px`)
const rightWidth = computed(() => `${props.toolsWidth || 300}px`)

/** 出现位置按「文书 + 段号」去重展示 */
function whereList(where: string[]): string[] {
  return [...new Set(where)]
}

function docName(where: string): string { return where.split(' · ')[0] || '' }

function shortDoc(name: string): string {
  return name.replace(/\.(docx?|dot|pdf|txt|md|csv|json|xml|log|xlsx|xlsm|xls|png|jpe?g|bmp|webp)$/i, '')
}

function baseName(path: string): string { return path.split(/[\\/]/).pop() || path }

function isHighlighted(line: string): boolean {
  const name = selectedPerson.value?.name
  return !!name && name.length >= 2 && line.includes(name)
}

/** 案件要素按文档分组：每份文书单独核对，不同案件之间不互相比对 */
interface FactGroup { doc: string; values: FieldValue[]; conflict: boolean }
function factGroups(f: CaseFact): FactGroup[] {
  const map = new Map<string, FieldValue[]>()
  for (const v of f.values) {
    for (const doc of [...new Set(v.where.map(docName))]) {
      const list = map.get(doc) ?? []
      if (!list.some((x) => x.value === v.value)) list.push(v)
      map.set(doc, list)
    }
  }
  return [...map.entries()].map(([doc, values]) => ({
    doc, values, conflict: hasConflict(f.key, values),
  }))
}

function whereInDoc(v: FieldValue, doc: string): string {
  return v.where.find((w) => docName(w) === doc) || v.where[0] || ''
}

/** 左栏卡片展示用：案件要素取出现次数最多的主值（同名合并后按频次排序，取首个） */
function factMainValue(f: CaseFact): string {
  return f.values[0]?.value || ''
}
/** 左栏卡片不展示长文本叙述章节；中栏核对与导出仍保留 */
const CARD_HIDDEN_FACT_KEYS = new Set(['claimBasis', 'statement', 'evidence'])
/** 左栏卡片展示用：前 n 项案件要素，隐藏诉讼请求和依据 / 事实和理由 / 证据清单 */
function cardFacts(s: SourceDoc): CaseFact[] {
  return s.result.facts.slice(0, 5).filter((f) => !CARD_HIDDEN_FACT_KEYS.has(f.key))
}
/** 左栏卡片展示用：人员姓名 + 首个身份 */
function cardPersons(s: SourceDoc): Array<{ id: string; name: string; role: string }> {
  return s.result.persons.slice(0, 8).map((p) => ({ id: p.id, name: p.name, role: p.roles[0] || '' }))
}

function focusPerson(subject: string): void {
  const p = activeResult.value.persons.find((x) => x.name === subject)
  if (!p) return
  selectedPersonId.value = p.id
  query.value = ''
}

/** 点右栏人员：选中该人，并以他的全部出现位置建立跳转序列、唤出原文预览 */
function selectPerson(p: ExtractedPerson): void {
  selectedPersonId.value = p.id
  locateWhere(p.where, undefined, `${p.name} · 出现位置`)
}

/** 右栏点击人物：展开/收起该人的字段详情；展开时同步选中并定位原文 */
function togglePerson(p: ExtractedPerson): void {
  if (expandedPersonId.value === p.id) {
    expandedPersonId.value = ''
    return
  }
  expandedPersonId.value = p.id
  selectPerson(p)
}

/** 右栏人员详情里展示的字段列表：按固定顺序排列，未列出的字段排后面 */
function personFieldList(p: ExtractedPerson): Array<{ key: string; label: string; values: FieldValue[]; conflict: boolean }> {
  const keys = Object.keys(p.fields).filter((k) => k !== 'name')
  const ordered = [
    ...PERSON_FIELD_ORDER.filter((k) => keys.includes(k)),
    ...keys.filter((k) => !PERSON_FIELD_ORDER.includes(k)).sort(),
  ]
  return ordered.map((key) => {
    const values = p.fields[key] || []
    return { key, label: FIELD_LABELS[key] || key, values, conflict: hasConflict(key, values) }
  })
}

function selectSource(id: number): void {
  activeId.value = id
  previewPage.value = 0
  focusLine.value = null
  jumpList.value = []
  jumpIndex.value = -1
  jumpLabel.value = ''
  expandedPersonId.value = ''
  // 整页跟随所选文档：切换后清空关键词并选中该文档第一位人员
  query.value = ''
  const doc = sources.value.find((s) => s.id === id)
  selectedPersonId.value = doc?.result.persons[0]?.id || ''
}

/** 把「文档 · 环节 · 第N段」的出处串解析成可定位的文档名 + 段号 */
function parseWhere(where: string): { doc: string; no: number } {
  const m = /^(.*?) · .*? · 第(\d+)段$/.exec(where)
  const doc = m?.[1] || docName(where)
  const no = Number(m?.[2] || 0)
  return { doc, no }
}

/** 依据出处列表构建跳转序列，并把预览定位到指定下标（默认第 0 个） */
function buildJump(wheres: string[], clicked?: string, label = ''): void {
  const seen = new Set<string>()
  const list: JumpOccurrence[] = []
  for (const w of whereList(wheres)) {
    const { doc, no } = parseWhere(w)
    if (!sources.value.some((s) => s.name === doc) || !no) continue
    const key = `${doc}#${no}`
    if (seen.has(key)) continue
    seen.add(key)
    list.push({ where: w, doc, lineNo: no })
  }
  jumpList.value = list
  jumpLabel.value = label
  if (!list.length) { jumpIndex.value = -1; focusLine.value = null; return }
  const at = clicked ? list.findIndex((o) => parseWhere(o.where).doc === parseWhere(clicked).doc && o.lineNo === parseWhere(clicked).no) : 0
  focusOccurrence(at >= 0 ? at : 0)
}

/** 定位到跳转序列中的某一项：切文档、翻页、高亮；并唤出原文预览 */
function focusOccurrence(index: number): void {
  if (!jumpList.value.length) return
  const i = (index + jumpList.value.length) % jumpList.value.length
  jumpIndex.value = i
  const occ = jumpList.value[i]
  const src = sources.value.find((s) => s.name === occ.doc)
  if (!src) return
  showPreview.value = true
  if (activeId.value !== src.id) {
    activeId.value = src.id
    previewPage.value = 0
    focusLine.value = null
  }
  const idx = allPreviewLines.value.findIndex((l) => l.no === occ.lineNo)
  if (idx >= 0) {
    previewPage.value = Math.floor(idx / PREVIEW_PAGE)
    focusLine.value = occ.lineNo
  } else focusLine.value = null
}

function nextOccurrence(): void { if (jumpList.value.length) focusOccurrence(jumpIndex.value + 1) }
function prevOccurrence(): void { if (jumpList.value.length) focusOccurrence(jumpIndex.value - 1) }

/**
 * 统一入口：点人员 / 出处 / 字段取值 / 替换取值时，收集该内容的所有出现位置，
 * 唤出原文预览并可用「上一个 / 下一个」逐个跳转。
 */
function locateWhere(wheres: string | string[], subject?: string, label?: string, clicked?: string): void {
  const list = Array.isArray(wheres) ? wheres : [wheres]
  if (subject && subject !== '案件信息') {
    const p = activeResult.value.persons.find((x) => x.name === subject)
    if (p) selectedPersonId.value = p.id
  }
  buildJump(list, clicked || (typeof wheres === 'string' ? wheres : undefined), label || subject || '')
}

watch([previewPage, focusLine, activeId], async () => {
  if (focusLine.value === null) return
  await nextTick()
  previewBody.value?.querySelector('.preview-line.target')?.scrollIntoView({ block: 'center' })
})

/** 老式 .doc/.dot 先转临时 .docx；其余按磁盘路径或内存字节读取 */
async function readIngest(src: SourceInput): Promise<{ name: string; text: string; note?: string }> {
  let path = src.path || ''
  if (/\.(doc|dot)$/i.test(src.name)) {
    if (!path) {
      if (!src.bytes) throw new Error('缺少文件内容')
      path = await writeTemp(src.bytes, extOfName(src.name))
    }
    const conv = await getConverted(path)
    if ('error' in conv) throw new Error(conv.error)
    path = conv.path
  }
  if (path) {
    const ing = await ingestFile(path)
    return { name: src.name || ing.name, text: ing.text, note: ing.note }
  }
  if (src.bytes) {
    const ing = await ingestBytes(src.name, src.bytes)
    return { name: src.name || ing.name, text: ing.text, note: ing.note }
  }
  throw new Error('缺少文件路径或内容')
}

async function addSources(items: SourceInput[]): Promise<void> {
  if (!items.length) return
  busy.value = '正在提取文档信息…'
  busyStep.value = ''
  busyFile.value = ''
  busyPercent.value = 0
  let added = 0
  try {
    const total = items.length
    for (let i = 0; i < total; i++) {
      const src = items[i]!
      busyStep.value = `${i + 1} / ${total}`
      busyFile.value = src.name
      busyPercent.value = Math.round((i / total) * 100)
      const ext = extOfName(src.name)
      if (!SUPPORTED.includes(ext)) {
        message(`${src.name}：暂不支持 .${ext}，请选 Word / PDF / 表格 / 文本 / 图片`, 'error')
        continue
      }
      const key = src.path || src.name
      // 同一个文件重复添加时刷新原结果，不产生第二张卡片
      const dup = sources.value.find((s) => s.path === key || s.name === src.name)
      try {
        const ing = await readIngest(src)
        const name = src.name || ing.name
        const result = extractUserInfo(ing.text, name)
        const noteTip = ing.note ? `（${ing.note}）` : ''
        if (dup) {
          dup.text = ing.text
          dup.result = result
          dup.bytes = src.bytes
          message(`已重新提取 ${name}${noteTip}`)
        } else {
          const doc: SourceDoc = { id: seq++, name, path: key, bytes: src.bytes, text: ing.text, result }
          sources.value.push(doc)
          selectSource(doc.id)
          message(`已提取 ${name}：${result.persons.length} 人，${result.conflicts.length} 处不一致${noteTip}`)
        }
        added++
      } catch (e) {
        message(`${src.name}：${e instanceof Error ? e.message : String(e)}`, 'error')
      }
    }
    busyPercent.value = 100
    if (added && !selectedPersonId.value) selectedPersonId.value = activeResult.value.persons[0]?.id || ''
  } finally {
    busy.value = ''
    busyStep.value = ''
    busyFile.value = ''
    busyPercent.value = 0
  }
}

function addPaths(paths: string[]): Promise<void> {
  return addSources(paths.map((p) => ({ name: baseName(p), path: p })))
}

/** HTML5 拖入的 File：优先用 File.path（若 Tauri 暴露），否则读字节 */
async function addFiles(files: File[]): Promise<void> {
  const bad: string[] = []
  const empty: string[] = []
  const usable: File[] = []
  for (const f of files) {
    if (!SUPPORTED.includes(extOfName(f.name))) { bad.push(f.name); continue }
    if (f.size === 0) { empty.push(f.name); continue }
    usable.push(f)
  }
  if (bad.length) message(`不支持的文件：${listNames(bad)}（支持 Word / PDF / 表格 / 文本 / 图片）`, 'error')
  else if (empty.length) message(`文件是空的，无法读取：${listNames(empty)}`, 'error')
  if (!usable.length) return

  const items: SourceInput[] = []
  for (const f of usable) {
    const path = (f as File & { path?: string }).path
    if (path) { items.push({ name: f.name, path }); continue }
    try {
      items.push({ name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) })
    } catch {
      message(`读取失败：${f.name}（文件可能已被占用或损坏）`, 'error')
    }
  }
  await addSources(items)
}

async function openAddPicker(): Promise<void> {
  const picked = await open({
    multiple: true,
    title: '选择要提取用户信息的文档',
    filters: [{ name: 'Word / PDF / 表格 / 文本 / 图片', extensions: SUPPORTED }],
  })
  const paths = Array.isArray(picked) ? picked : picked ? [picked] : []
  await addPaths(paths)
}

/** Tauri 原生拖放若日后启用，也同步接住；当前配置关闭，主要靠 HTML5 兜底 */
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
  event.preventDefault()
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
  if (folders.length) message(foldersNotice(folders), 'error')
  if (files.length) void addFiles(files)
  else if (!folders.length) message('没有拖入文件，请把文档拖到窗口内容区', 'error')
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

function removeSource(id: number): void {
  sources.value = sources.value.filter((s) => s.id !== id)
  if (activeId.value === id) {
    activeId.value = sources.value[sources.value.length - 1]?.id ?? null
    previewPage.value = 0
    focusLine.value = null
  }
  selectedPersonId.value = ''
  expandedPersonId.value = ''
  undoSnapshot.value = null
  replaceRows.value = []
  message('已移除该文档的提取结果')
}

function clearAll(): void {
  sources.value = []
  activeId.value = null
  selectedPersonId.value = ''
  expandedPersonId.value = ''
  query.value = ''
  previewPage.value = 0
  focusLine.value = null
  undoSnapshot.value = null
  replaceRows.value = []
  replaceExpanded.value = {}
  message('已清空全部提取结果')
}

async function reextract(): Promise<void> {
  if (!sources.value.length) return
  const items: SourceInput[] = sources.value.map((s) =>
    s.path && s.path !== s.name
      ? { name: s.name, path: s.path }
      : { name: s.name, bytes: s.bytes })
  clearAll()
  await addSources(items)
}

/* ---- 要素模板填写：保存型字段持久化，协议条款每次输入 ---- */
const TEMPLATE_STORE_KEY = 'lingyu-template-fill'
const templateOpen = ref(false)
const templateFill = ref<TemplateFill>(defaultTemplateFill())
/** 导出成功后的引导步骤：记录已导出的内容，供用户选择是否进入「制作」页 */
const exportDone = ref<{ fileName: string; docName: string; content: string } | null>(null)
/** 三个还款日期字段被用户手动改过就不再自动覆盖；点「按分期自动填入」重置 */
const dateTouched = reactive({ repayTerm: false, firstTime: false, lastTime: false })

/** 打开面板：保存型取上次填入值（无则用默认值），输入型每次清空 */
function openTemplateDialog(): void {
  if (!activeSource.value) { message('请先在左侧选择一份文档', 'error'); return }
  exportDone.value = null
  const base = defaultTemplateFill()
  try {
    const raw = localStorage.getItem(TEMPLATE_STORE_KEY)
    if (raw) {
      const saved = JSON.parse(raw) as Partial<TemplateFill>
      for (const f of TEMPLATE_SAVED_FIELDS) {
        const value = saved[f.key]
        if (typeof value === 'string') base[f.key] = value
      }
    }
  } catch { /* 本地存储不可用就用默认值 */ }
  // 年份恒为当前年份，不受上次保存值影响
  base.year = String(new Date().getFullYear())
  // 执行时间按当天推算；没有沿用值，每次打开都重新算
  base.executeTime = defaultExecuteTime()
  templateFill.value = base
  autoFillDates(true)
  templateOpen.value = true
}

function closeTemplateDialog(): void {
  templateOpen.value = false
  exportDone.value = null
}

/** 用户手改了还款日期就标记，后续改分期/执行时间不再覆盖 */
function markDateTouched(key: keyof TemplateFill): void {
  if (key === 'repayTerm' || key === 'firstTime' || key === 'lastTime') dateTouched[key] = true
}

/** 按执行时间 + 分期推算还款期限/首期时间/尾期时间；force 时覆盖手改值 */
function autoFillDates(force = false): void {
  const derived = deriveRepayDates(templateFill.value)
  for (const key of ['repayTerm', 'firstTime', 'lastTime'] as const) {
    if (force || !dateTouched[key]) templateFill.value[key] = derived[key] ?? ''
  }
  if (force) {
    dateTouched.repayTerm = false
    dateTouched.firstTime = false
    dateTouched.lastTime = false
  }
}

watch(
  () => [templateFill.value.executeTime, templateFill.value.installments, templateFill.value.first, templateFill.value.last],
  () => autoFillDates(false),
)

/** 保存型字段落盘；输入型不保存，下次打开仍为空 */
function persistTemplateSaved(): void {
  const saved: Record<string, string> = {}
  for (const f of TEMPLATE_SAVED_FIELDS) saved[f.key] = templateFill.value[f.key]
  try { localStorage.setItem(TEMPLATE_STORE_KEY, JSON.stringify(saved)) } catch { /* 容量不足忽略 */ }
}

/** 确认填写：只导出当前选中文档；先保存固定信息，再写出模板文件 */
async function confirmTemplateExport(): Promise<void> {
  const doc = activeSource.value
  if (!doc) { message('请先在左侧选择一份文档', 'error'); return }
  const docs = [{ name: doc.name, result: doc.result }]
  persistTemplateSaved()
  const content = buildUserInfoExport(docs, 'template', templateFill.value)
  // 默认文件名沿用当前打开文档名（去扩展名）+「-调解要素采集」
  const stem = doc.name.replace(/\.[^.\\/]+$/, '') || '调解要素采集'
  const target = await save({
    title: '保存调解要素采集文件', defaultPath: `${stem}-调解要素采集.txt`,
    filters: [{ name: 'TXT 文本', extensions: ['txt'] }],
  })
  if (!target) return
  try {
    await writeBytes(target, new TextEncoder().encode(content))
    exportDone.value = {
      fileName: target.split(/[\\/]/).pop() || `${stem}-调解要素采集.txt`,
      docName: doc.name,
      content,
    }
    message(`已导出调解要素采集文件：${doc.name}`)
  } catch (e) {
    message(`导出失败：${e instanceof Error ? e.message : String(e)}`, 'error')
  }
}

/** 导出成功后选择进入「制作」页：把刚导出的要素内容一并带过去自动填写 */
function goTemplateFromExport(): void {
  const done = exportDone.value
  if (!done) return
  emit('go-template', { text: done.content, fileName: done.fileName })
  exportDone.value = null
  templateOpen.value = false
}

/** 导出全部文档（CSV / TXT）；模板导出走中栏标题栏，只导出当前文档 */
async function exportData(format: Exclude<UserExportFormat, 'template'>): Promise<void> {
  const docs = sources.value.map((s) => ({ name: s.name, result: s.result }))
  const personCount = docs.reduce((n, d) => n + d.result.persons.length, 0)
  const factCount = docs.reduce((n, d) => n + d.result.facts.length, 0)
  if (!personCount && !factCount) { message('没有可导出的案件要素或人员信息', 'error'); return }
  const ext = format === 'csv' ? 'csv' : 'txt'
  const content = buildUserInfoExport(docs, format)
  const target = await save({
    title: '保存提取结果', defaultPath: `用户信息提取.${ext}`,
    filters: [{ name: format === 'csv' ? 'CSV 表格' : 'TXT 文本', extensions: [ext] }],
  })
  if (!target) return
  try {
    await writeBytes(target, new TextEncoder().encode(content))
    message(`已导出 ${docs.length} 份文档：${factCount} 项案件要素、${personCount} 人（按文档分类）`)
  } catch (e) {
    message(`导出失败：${e instanceof Error ? e.message : String(e)}`, 'error')
  }
}

async function exportCsv(): Promise<void> {
  await exportData('csv')
}

defineExpose({ openAddPicker, clearAll, reextract, exportCsv, exportData, getItemCount: () => sources.value.length })

onMounted(() => {
  disposed = false
  attachDragListener()
})
onActivated(() => attachDragListener())
onDeactivated(() => detachDragListener())
onBeforeUnmount(() => {
  disposed = true
  if (noticeTimer) window.clearTimeout(noticeTimer)
  detachDragListener()
})
</script>

<template>
<div class="ui" :class="{ 'queue-hidden': props.queueCollapsed, 'tools-hidden': props.toolsCollapsed, dragging }"
  :style="{ '--ctx-w': leftWidth, '--tools-w': rightWidth }">
  <!-- 拖入遮罩：拖到窗口任意内容区都可放下 -->
  <div v-if="dragging" class="ui-drop">
    <div class="drop-glyph"><FilePlus2 :size="30" :stroke-width="1.5" /></div>
    <strong>松开提取用户信息</strong>
    <span>支持 Word / PDF / 表格 / 文本 / 图片；可一次拖入多份文档</span>
  </div>

  <!-- 左栏：仅文档列表（选择后中栏显示该文档原文与 extracted 信息） -->
  <aside v-if="!props.queueCollapsed" class="pane pane-docs">
    <div class="pane-head">
      <div class="pane-title"><FileText :size="14" /><strong>文档</strong><span class="cnt">{{ sources.length }}</span></div>
      <button class="icon-btn" title="添加文档" @click="openAddPicker"><FilePlus2 :size="15" /></button>
    </div>
    <div class="source-list">
      <div v-for="s in sources" :key="s.id" class="source-card" :class="{ active: s.id === activeId }" @click="selectSource(s.id)">
        <div class="source-top"><FileText :size="13" /><span class="source-name" :title="s.path">{{ s.name }}</span>
          <button class="source-del" title="移除" @click.stop="removeSource(s.id)"><X :size="11" /></button></div>
        <div class="source-meta">{{ s.result.persons.length }} 人 · 合并 {{ s.result.deduped }} 条 · {{ s.result.conflicts.length }} 处不一致</div>
        <div v-if="cardFacts(s).length" class="sc-facts">
          <div v-for="f in cardFacts(s)" :key="f.key" class="sc-fact">
            <span class="sc-fact-k">{{ f.label }}</span><span class="sc-fact-v" :title="factMainValue(f)">{{ factMainValue(f) || '—' }}</span>
          </div>
        </div>
        <div v-if="cardPersons(s).length" class="sc-people">
          <span v-for="p in cardPersons(s)" :key="p.id" class="sc-person" :title="p.role || p.name">{{ p.name }}</span>
          <span v-if="s.result.persons.length > 8" class="sc-more">+{{ s.result.persons.length - 8 }} 人</span>
        </div>
        <div v-if="!cardFacts(s).length && !cardPersons(s).length" class="sc-none">未提取到案件要素或人员</div>
      </div>
      <div v-if="!sources.length" class="side-empty">尚未添加文档<br />可直接拖入，或从顶栏「添加文档」选择</div>
    </div>
  </aside>

  <!-- 中栏：一致性核对 + 人员信息批量替换（本页所有改动都在这里完成） -->
  <main class="pane pane-consistency">
    <header class="main-topbar">
      <div class="tb-left"><Scale :size="15" /><span class="tb-title">一致性核对 · 批量替换</span></div>
      <div class="tb-right">
        <div class="tb-stats">
          <span v-if="conflicts.length" class="warn"><AlertTriangle :size="12" /> {{ conflicts.length }} 处不一致</span>
          <span v-else-if="sources.length" class="ok"><CheckCircle2 :size="12" /> 未发现不一致</span>
          <span><b>{{ persons.length }}</b> 人</span>
          <span><b>{{ activeResult.deduped }}</b> 重复合并</span>
        </div>
        <button class="mini-btn tb-export" :disabled="!activeSource" title="按当前选中文档导出调解要素采集文件"
          @click="openTemplateDialog"><Download :size="12" /> 导出要素模板</button>
      </div>
    </header>

    <!-- 定位工具条：原文预览开关 + 多处出现的上一个/下一个跳转 -->
    <div v-if="sources.length" class="viewbar">
      <button class="vb-chip" :class="{ on: showPreview }" title="显示/隐藏原文预览" @click="showPreview = !showPreview">
        <FileText :size="12" /> 原文预览
      </button>
      <template v-if="jumpList.length">
        <span class="vb-sep"></span>
        <span class="vb-jump-label" :title="jumpLabel">{{ jumpLabel || '出现位置' }}</span>
        <button class="vb-step" :disabled="jumpIndex <= 0" title="上一个位置" @click="prevOccurrence"><ChevronLeft :size="12" /> 上一个</button>
        <em class="vb-pos">{{ jumpIndex + 1 }}/{{ jumpList.length }}</em>
        <button class="vb-step" :disabled="jumpIndex >= jumpList.length - 1" title="下一个位置" @click="nextOccurrence">下一个 <ChevronRight :size="12" /></button>
      </template>
      <span class="vb-spacer"></span>
      <span class="vb-hint">点人员 / 出处 / 取值即可定位原文</span>
    </div>

    <div class="main-body" :class="{ empty: !sources.length }">
      <div v-if="!sources.length" class="big-empty">
        <div class="empty-glyph"><UserRoundSearch :size="34" /></div>
        <h3>添加文书，自动提取人员并核对一致性</h3>
        <p>可直接把 Word / PDF / 表格拖入窗口。左栏点选文档后，中栏核对与批量替换、右栏人员都只显示这份文档的内容；原文预览按需唤出，点人员或出处即可定位，多次出现可用「上一个 / 下一个」逐个跳转。</p>
        <button class="btn primary" @click="openAddPicker"><FilePlus2 :size="14" /> 添加文档</button>
      </div>

      <template v-else>
        <!-- 左右分区：左=核对替换工作区，右=可隐藏的原文预览 -->
        <div class="workarea" :class="{ 'preview-hidden': !showPreview }">
        <div class="main-scroll">
        <div v-if="conflicts.length" class="conflict-banner">
          <AlertTriangle :size="15" />
          <span>当前文档发现 {{ conflicts.length }} 处前后不匹配：{{ conflicts.slice(0, 2).map((c) => `${c.subject}·${c.field}`).join('、') }}{{ conflicts.length > 2 ? ' 等' : '' }}；点击出处可跳到下方核对列表。</span>
        </div>
        <div v-else class="ok-banner"><CheckCircle2 :size="15" /> 已核对全部字段，未发现前后不匹配</div>

        <section class="card">
          <div class="card-head">
            <div><h3>前后不匹配</h3><span class="role-line">仅核对人员与标的总额</span></div>
            <span class="count-badge" :class="{ warn: conflicts.length }">{{ conflicts.length }} 处</span>
          </div>
          <div v-if="!conflicts.length" class="check-ok"><CheckCircle2 :size="24" /><b>未发现前后不匹配</b><span>人员与标的总额取值均一致</span></div>
          <div v-else class="conflict-list">
            <article v-for="(c, i) in conflicts" :key="`${c.scope}-${c.subject}-${c.field}-${i}`" class="conflict-row">
              <div class="conflict-head" :class="{ clickable: c.scope === 'person' }"
                @click="c.scope === 'person' && focusPerson(c.subject)">
                <AlertTriangle :size="13" />
                <b>{{ c.subject }} · {{ c.field }}</b>
                <span class="scope-tag">{{ c.scope === 'person' ? '人员字段' : '文书内' }}</span>
                <span class="doc-tag">{{ c.documents.map(shortDoc).join('、') }}</span>
                <span class="val-count">{{ c.values.length }} 个取值</span>
              </div>
              <div v-for="(v, vi) in c.values" :key="vi" class="value-row">
                <span class="value-badge">值 {{ vi + 1 }}</span>
                <b class="value-text">{{ v.value }}</b>
                <button v-for="w in whereList(v.where)" :key="w" class="where-link"
                  @click.stop="locateWhere(v.where, c.subject, `${c.subject} · ${v.value}`, w)"><MapPin :size="10" /> {{ w }}</button>
                <button v-if="c.scope === 'person'" class="adopt-btn" title="用这个取值统一替换原文中的其他取值"
                  @click.stop="adoptValue(c.subject, c.field, v.value)"><Replace :size="10" /> 采用并替换</button>
              </div>
            </article>
          </div>
        </section>

        <!-- 人员信息批量替换工作台：本页唯一的编辑入口 -->
        <section v-if="replaceGroups.length" ref="replaceCard" class="card replace-card">
          <div class="card-head">
            <div><h3>人员信息批量替换</h3><span class="role-line">按「人员 × 字段」生成替换对照；改动写入另存的副本，原文件保持不变</span></div>
            <Replace :size="15" class="muted-icon" />
          </div>
          <div class="replace-tools">
            <button class="mini-btn" @click="fillPlaceholders"><Wand2 :size="12" /> 生成脱敏占位符</button>
            <button class="mini-btn" :disabled="!conflicts.some((c) => c.scope === 'person')" @click="usePreferredValues"><CheckCircle2 :size="12" /> 采用首选值（统一冲突）</button>
            <button class="mini-btn" @click="clearReplaceTargets"><X :size="12" /> 清空</button>
            <span class="tool-spacer"></span>
            <button class="mini-btn" @click="setAllGroups(true)">展开全部</button>
            <button class="mini-btn" @click="setAllGroups(false)">折叠全部</button>
          </div>
          <div v-if="duplicateTargets" class="replace-note">
            <AlertTriangle :size="12" /> 有 {{ duplicateTargets }} 个原文取值同时出现在多个字段且目标不同，将按第一条替换（例如姓名同时作为收件人）。
          </div>
          <div class="replace-groups">
            <div v-for="g in replaceGroups" :key="g.id" class="replace-group">
              <button class="group-head" @click="toggleGroup(g.id)">
                <ChevronDown v-if="groupExpanded(g.id)" :size="13" /><ChevronUp v-else :size="13" />
                <b>{{ g.name }}</b><span class="group-role">{{ g.roles }}</span>
                <span class="group-count">{{ g.rows.filter((r) => r.enabled && r.target.trim()).length }}/{{ g.rows.length }} 项</span>
              </button>
              <div v-if="groupExpanded(g.id)" class="group-body">
                <div class="replace-header"><span>字段</span><span>原文取值（点击采用）</span><span>替换为</span><span>命中</span><span>启用</span></div>
                <div v-for="r in g.rows" :key="r.id" class="replace-row" :class="{ off: !r.enabled, conflict: r.conflict }">
                  <span class="rr-label" :title="r.label">{{ r.label }}</span>
                  <span class="rr-values">
                    <button v-for="v in r.values" :key="v" class="rr-value" :class="{ warn: r.conflict }"
                      :title="r.conflict ? '点击采用此取值' : '点击填入替换为'" @click="r.target = v; r.enabled = true">{{ v }}</button>
                  </span>
                  <input v-model="r.target" class="rr-input" placeholder="替换为…" />
                  <span class="rr-hits">{{ r.hits }}</span>
                  <input v-model="r.enabled" type="checkbox" class="rr-check" title="是否参与替换" />
                </div>
              </div>
            </div>
          </div>
          <div class="replace-foot">
            <div class="replace-summary">
              当前文档将替换 <b>{{ plannedValues }}</b> 个取值 · 约 <b>{{ plannedHits }}</b> 处 · 影响 <b>{{ affectedDocs }}</b> 份文档
              <span v-if="!activePairs.length" class="replace-hint">填写「替换为」后可另存</span>
            </div>
            <div class="replace-actions">
              <button v-if="undoSnapshot" class="mini-btn" @click="undoBatchReplace"><Undo2 :size="12" /> 撤销本页改动</button>
              <button class="btn primary" :disabled="!activePairs.length || !!replaceBusy" @click="applyBatchReplace">
                <FolderOpen :size="13" /> {{ replaceBusy || '批量替换并另存' }}
              </button>
            </div>
          </div>
        </section>

        <section v-if="activeResult.facts.length" class="card">
          <div class="card-head"><div><h3>案件要素</h3><span class="role-line">固定要素可点击定位原文；长文本章节整段展示，不同文书之间不比对</span></div>
            <Layers3 :size="15" class="muted-icon" /></div>
          <div class="fact-list">
            <div v-for="f in activeResult.facts" :key="f.key" class="fact-row">
              <span class="fact-label">{{ f.label }}</span>
              <div v-if="f.noLocate" class="fact-fulltext">{{ f.values.map((v) => v.value).join('\n') }}</div>
              <div v-else class="fact-groups">
                <div v-for="g in factGroups(f)" :key="g.doc" class="fact-group" :class="{ conflict: g.conflict }">
                  <span class="fact-doc">{{ shortDoc(g.doc) }}</span>
                  <button v-for="(v, vi) in g.values" :key="vi" class="fact-value"
                    @click="locateWhere(v.where, '案件信息', `${f.label} · ${v.value}`, whereInDoc(v, g.doc))">
                    {{ v.value }}
                  </button>
                  <span v-if="g.conflict" class="fact-flag">该文书内不一致</span>
                </div>
              </div>
            </div>
          </div>
        </section>
        </div><!-- /.main-scroll -->

        <!-- 右侧原文预览：可隐藏，点定位入口自动唤出 -->
        <aside v-if="showPreview" class="preview-panel">
          <div class="inspect-head">
            <div class="inspect-title"><FileText :size="13" /><strong>原文预览</strong>
              <span class="inspect-doc" :title="activeSource?.path">{{ shortDoc(activeSource?.name || '') }}</span></div>
            <span class="preview-nav">
              <button :disabled="previewPage <= 0" title="上一页" @click="previewPage--"><ChevronLeft :size="13" /></button>
              <em>{{ previewPage + 1 }}/{{ previewTotalPages }}</em>
              <button :disabled="previewPage + 1 >= previewTotalPages" title="下一页" @click="previewPage++"><ChevronRight :size="13" /></button>
              <button class="pn-close" title="隐藏原文预览" @click="showPreview = false"><X :size="13" /></button>
            </span>
          </div>
          <div v-if="jumpList.length" class="preview-locate">
            <button :disabled="jumpIndex <= 0" title="上一个位置" @click="prevOccurrence"><ChevronLeft :size="12" /></button>
            <span :title="jumpLabel">{{ jumpLabel || '定位' }} · {{ jumpIndex + 1 }}/{{ jumpList.length }}</span>
            <button :disabled="jumpIndex >= jumpList.length - 1" title="下一个位置" @click="nextOccurrence"><ChevronRight :size="12" /></button>
          </div>
          <div ref="previewBody" class="preview-body">
            <div v-for="line in previewLines" :key="line.no" class="preview-line"
              :class="{ hit: isHighlighted(line.text), target: line.no === focusLine }">
              <span class="line-no">{{ line.no }}</span><span class="line-text">{{ line.text }}</span>
            </div>
          </div>
          <div class="preview-foot">蓝色高亮为定位段落，黄色高亮含当前人员姓名</div>
        </aside>
        </div><!-- /.workarea -->
      </template>
    </div>
  </main>

  <!-- 右栏：人员信息（本页主结果） -->
  <aside v-if="!props.toolsCollapsed" class="pane pane-people">
    <div class="pane-head">
      <div class="pane-title"><UserRoundSearch :size="14" /><strong>人员信息</strong><span class="cnt">{{ persons.length }}</span></div>
      <span class="dedup-tag">{{ activeResult.deduped }} 条重复已合并</span>
    </div>
    <div class="side-search"><Search :size="13" /><input v-model="query" placeholder="搜索姓名 / 身份 / 文档" /></div>
    <div class="people-scroll">
      <div class="person-list">
        <div v-for="p in persons" :key="p.id" class="person-card" :class="{ expanded: expandedPersonId === p.id }">
          <button class="person-item" :class="{ active: p.id === selectedPerson?.id }"
            :aria-expanded="expandedPersonId === p.id" @click="togglePerson(p)">
            <span class="person-avatar">{{ p.name.slice(0, 1) }}</span>
            <span class="person-copy">
              <b>{{ p.name }}</b>
              <small>{{ p.roles.join(' / ') }}</small>
              <small class="doc-line">{{ p.documents.map(shortDoc).join('、') }}</small>
            </span>
            <span class="person-count">×{{ p.occurrences }}</span>
            <ChevronDown v-if="expandedPersonId === p.id" :size="13" class="person-chevron" />
            <ChevronRight v-else :size="13" class="person-chevron" />
          </button>
          <div v-if="expandedPersonId === p.id" class="person-detail">
            <div class="pd-meta">
              <span>身份：{{ p.roles.join(' / ') || '—' }}</span>
              <span>出现 {{ p.occurrences }} 次</span>
            </div>
            <div v-if="personFieldList(p).length" class="pd-fields">
              <div v-for="f in personFieldList(p)" :key="f.key" class="pd-row" :class="{ conflict: f.conflict }">
                <span class="pd-label">{{ f.label }}</span>
                <span class="pd-values">
                  <button v-for="(v, vi) in f.values" :key="vi" class="pd-value"
                    :title="`${f.label}：${v.value}\n${v.where.join('\n')}`"
                    @click.stop="locateWhere(v.where, p.name, `${p.name} · ${f.label}`, v.where[0])">{{ v.value }}</button>
                </span>
              </div>
            </div>
            <div v-else class="pd-empty">未提取到该人员的详细字段</div>
            <div class="pd-docs">来源文档：{{ p.documents.map(shortDoc).join('、') || '—' }}</div>
          </div>
        </div>
        <div v-if="sources.length && !persons.length" class="side-empty">没有匹配的人员</div>
      </div>
      <div v-if="sources.length && !selectedPerson" class="small-empty">选择一位人员，在中栏查看详情</div>
    </div>
  </aside>

  <div v-if="busy" class="busy-mask">
    <div class="busy-card">
      <LoaderCircle :size="26" class="spin busy-spin" />
      <div class="busy-title">{{ busy }}</div>
      <div v-if="busyFile" class="busy-file" :title="busyFile">{{ busyFile }}</div>
      <div class="busy-track"><span :style="{ width: busyPercent + '%' }"></span></div>
      <div class="busy-meta">
        <span>{{ busyStep || '准备中…' }}</span>
        <span>{{ busyPercent }}%</span>
      </div>
    </div>
  </div>
  <div v-if="notice" class="toast" :class="notice.kind">{{ notice.text }}</div>

  <!-- 要素模板填写：固定信息可保存复用，协议条款每次填写 -->
  <div v-if="templateOpen" class="tpl-mask">
    <div class="tpl-dialog">
      <header class="tpl-head">
        <div class="tpl-title">{{ exportDone ? '导出完成' : '填写调解要素采集模板' }}</div>
        <button class="tpl-close" title="关闭" @click="closeTemplateDialog"><X :size="15" /></button>
      </header>
      <div v-if="!exportDone" class="tpl-body">
        <section class="tpl-section">
          <div class="tpl-sec-head"><strong>固定信息</strong><span>填入后保存，下次自动带出；年份恒为当前年份</span></div>
          <div class="tpl-grid">
            <label v-for="f in TEMPLATE_SAVED_FIELDS" :key="f.key" class="tpl-field">
              <span class="tpl-label">{{ f.label }}</span>
              <input v-model="templateFill[f.key]" class="tpl-input" :placeholder="f.hint" />
              <small class="tpl-hint">{{ f.hint }}</small>
            </label>
          </div>
        </section>
        <section class="tpl-section">
          <div class="tpl-sec-head"><strong>调解条款</strong><span>每次导出重新输入，输入框内提示内容 / 格式</span>
            <button class="tpl-autofill" title="按执行时间与分期重新推算还款期限/首期时间/尾期时间" @click="autoFillDates(true)">按分期自动填入</button>
          </div>
          <div class="tpl-grid">
            <label v-for="f in TEMPLATE_INPUT_FIELDS" :key="f.key" class="tpl-field" :class="{ wide: f.key === 'agreement' || f.key === 'installments' }">
              <span class="tpl-label">{{ f.label }}</span>
              <input v-model="templateFill[f.key]" class="tpl-input" :placeholder="f.hint" @input="markDateTouched(f.key)" />
              <small class="tpl-hint">{{ f.hint }}</small>
            </label>
          </div>
        </section>
      </div>
      <div v-else class="tpl-body tpl-done">
        <div class="tpl-done-icon"><CheckCircle2 :size="30" /></div>
        <strong class="tpl-done-title">已导出调解要素采集文件</strong>
        <span class="tpl-done-file" :title="exportDone.fileName">{{ exportDone.fileName }}</span>
        <p class="tpl-done-desc">已按「{{ exportDone.docName }}」生成要素采集模板。是否进入「制作」页，自动带入这份要素并继续生成 Word 文书？</p>
      </div>
      <footer class="tpl-foot">
        <template v-if="!exportDone">
          <span class="tpl-note">固定信息会保存到本机；协议条款仅用于本次导出</span>
          <button class="tpl-btn" @click="closeTemplateDialog">取消</button>
          <button class="tpl-btn primary" @click="confirmTemplateExport">保存并导出调解要素采集.txt</button>
        </template>
        <template v-else>
          <span class="tpl-note">进入制作页后将自动填写当事人与案件要素，可直接下载普通版 / 屏蔽版文书</span>
          <button class="tpl-btn" @click="closeTemplateDialog">暂不，留在提取页</button>
          <button class="tpl-btn primary" @click="goTemplateFromExport">进入制作 →</button>
        </template>
      </footer>
    </div>
  </div>
</div>
</template>

<style scoped>
.ui { display: flex; height: 100%; min-height: 0; background: var(--bg); position: relative; }
.ui-drop { position: absolute; inset: 0; z-index: 50; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 8px; background: rgba(212,222,235,.92); backdrop-filter: blur(3px); pointer-events: none; }
.drop-glyph { width: 62px; height: 62px; display: grid; place-items: center; border-radius: 18px; background: #fff; color: var(--accent); box-shadow: 0 14px 30px rgba(15,23,42,.13); }
.ui-drop strong { font-size: 15px; color: #1f3b52; }
.ui-drop span { font-size: 11px; color: var(--muted); }
.ui.queue-hidden .pane-docs, .ui.tools-hidden .pane-people { display: none; }
.pane { flex: none; min-width: 0; overflow: hidden; display: flex; flex-direction: column; min-height: 0; background: var(--panel); }
.pane-docs { width: var(--ctx-w); border-right: 1px solid var(--border); }
.pane-people { width: var(--tools-w); border-left: 1px solid var(--border); }
.pane-consistency { flex: 1; min-width: 0; min-height: 0; display: flex; flex-direction: column; background: var(--bg); }

/* 与其他工具页一致的 44px 顶栏 + 浅灰底白卡片 */
.main-topbar { flex: none; height: 44px; display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 0 14px; background: var(--panel); border-bottom: 1px solid var(--border); }
.tb-left { display: flex; align-items: center; gap: 8px; min-width: 0; color: var(--accent); }
.tb-title { font-size: 13px; color: var(--text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.tb-right { display: flex; align-items: center; gap: 12px; min-width: 0; }
.tb-stats { display: flex; align-items: center; justify-content: flex-end; gap: 12px; min-width: 0; overflow: hidden; font-size: 11px; color: var(--muted); }
.tb-export { flex: none; }
.tb-stats b { color: var(--text); font-weight: 600; }
.tb-stats span { display: inline-flex; align-items: center; gap: 4px; white-space: nowrap; flex: none; }
.tb-stats .warn { color: var(--amber); }
.tb-stats .ok { color: var(--green); }
/* 中栏改为纵向：上排「原文预览 + 人员信息」固定高度，下方核对/替换独立滚动 */
.main-body { flex: 1; min-height: 0; display: flex; flex-direction: column; overflow: hidden; padding: 0 12px; }
/* 未添加文档时，空状态在中间栏水平垂直居中（上下留白对称，避免偏下） */
.main-body.empty { display: flex; flex-direction: column; align-items: center; justify-content: center; padding: 16px; }

/* 功能区显示开关条 */
/* 定位工具条：原文预览开关 + 多处出现的上一个/下一个 */
.viewbar { flex: none; display: flex; align-items: center; gap: 6px; height: 34px; padding: 0 14px; background: var(--panel); border-bottom: 1px solid var(--border); overflow-x: auto; }
.vb-chip { display: inline-flex; align-items: center; gap: 4px; flex: none; padding: 3px 8px; border: 1px solid var(--border); border-radius: 999px; background: #fff; color: var(--muted); font-size: 10px; white-space: nowrap; }
.vb-chip.on { background: var(--accent-soft); border-color: var(--accent); color: var(--accent); }
.vb-sep { flex: none; width: 1px; height: 16px; background: var(--border); }
.vb-jump-label { flex: none; max-width: 160px; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; font-size: 10px; color: var(--text); }
.vb-step { display: inline-flex; align-items: center; gap: 2px; flex: none; padding: 2px 6px; border: 1px solid var(--border); border-radius: 5px; background: #fff; color: var(--accent); font-size: 10px; white-space: nowrap; }
.vb-step:disabled { opacity: .35; cursor: default; }
.vb-pos { flex: none; font-style: normal; font-size: 10px; color: var(--muted); font-variant-numeric: tabular-nums; }
.vb-spacer { flex: 1; min-width: 8px; }
.vb-hint { flex: none; font-size: 10px; color: var(--muted); white-space: nowrap; }

/* 左右分区：核对替换（左，可滚动） | 原文预览（右，可隐藏） */
.workarea { flex: 1; min-height: 0; display: flex; gap: 10px; padding-top: 10px; }
.workarea.preview-hidden .main-scroll { padding-right: 0; }
.main-scroll { flex: 1 1 auto; min-width: 0; min-height: 0; overflow-y: auto; padding-right: 2px; }
.workarea .main-scroll > :first-child { margin-top: 0; }
.preview-panel { flex: 0 0 42%; max-width: 520px; min-width: 240px; display: flex; flex-direction: column; background: #fff; border: 1px solid var(--border); border-radius: 9px; overflow: hidden; }
.inspect-head { flex: none; height: 34px; display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 0 10px; border-bottom: 1px solid var(--border); }
.inspect-title { display: flex; align-items: center; gap: 6px; min-width: 0; color: var(--accent); }
.inspect-title strong { font-size: 12px; color: var(--text); font-weight: 600; white-space: nowrap; }
.inspect-doc { min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; font-size: 10px; color: var(--muted); }
.preview-locate { flex: none; display: flex; align-items: center; gap: 6px; padding: 5px 8px; background: var(--accent-soft); border-bottom: 1px solid var(--border); font-size: 10px; color: var(--accent); }
.preview-locate span { flex: 1; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; text-align: center; }
.preview-locate button { width: 20px; height: 20px; display: grid; place-items: center; border: 1px solid var(--border); border-radius: 5px; background: #fff; color: var(--accent); padding: 0; }
.preview-locate button:disabled { opacity: .35; cursor: default; }

.pane-head { flex: none; height: 42px; display: flex; align-items: center; justify-content: space-between; padding: 0 12px; border-bottom: 1px solid var(--border); }
.pane-title { display: flex; align-items: center; gap: 6px; font-size: 12px; color: var(--accent); }
.pane-title strong { font-weight: 600; color: var(--text); }
.pane-title .cnt { min-width: 18px; padding: 1px 6px; border-radius: 10px; background: var(--panel-alt); color: var(--muted); font-size: 11px; text-align: center; }
.icon-btn { border: none; background: transparent; color: var(--muted); border-radius: 6px; width: 24px; height: 24px; display: inline-grid; place-items: center; }
.icon-btn:hover { background: var(--accent-soft); color: var(--accent); }
.side-empty { padding: 16px 10px; text-align: center; font-size: 11px; line-height: 1.7; color: var(--muted); }

/* 左栏文档列表占满剩余高度：卡片内展示案件要素 + 人员，尽可能看到文档内容 */
.source-list { flex: 1; min-height: 0; overflow-y: auto; padding: 8px; border-bottom: 1px solid var(--border); }
.source-card { padding: 7px 8px; margin-bottom: 6px; border: 1px solid var(--border); border-radius: 8px; cursor: pointer; background: #fff; }
.source-card:hover { border-color: var(--accent); }
.source-card.active { background: var(--accent-soft); border-color: var(--accent); }
.source-top { display: flex; align-items: center; gap: 5px; color: var(--accent); }
.source-name { flex: 1; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; font-size: 11px; color: var(--text); }
.source-del { border: 0; background: transparent; color: var(--muted); padding: 0; opacity: 0; }
.source-card:hover .source-del { opacity: 1; }
.source-del:hover { color: var(--red); }
.source-meta { margin-top: 3px; padding-left: 18px; font-size: 10px; color: var(--muted); }
.sc-facts { margin-top: 6px; padding: 5px 6px; border-radius: 6px; background: var(--panel-alt); display: grid; gap: 3px; }
.sc-fact { display: grid; grid-template-columns: 38px minmax(0, 1fr); gap: 5px; align-items: baseline; font-size: 10px; line-height: 1.35; }
.sc-fact-k { color: var(--muted); white-space: nowrap; }
.sc-fact-v { color: var(--text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; word-break: break-all; }
.sc-people { margin-top: 6px; display: flex; flex-wrap: wrap; gap: 4px; }
.sc-person { display: inline-flex; align-items: center; padding: 2px 6px; border: 1px solid #cfe2ee; border-radius: 999px; background: #fff; color: var(--accent); font-size: 10px; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.source-card.active .sc-person { background: #fff; }
.sc-more { display: inline-flex; align-items: center; font-size: 10px; color: var(--muted); }
.sc-none { margin-top: 6px; font-size: 10px; color: var(--muted); }

.preview-head { flex: none; display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 4px; padding: 8px 8px 5px; font-size: 11px; color: var(--muted); }
.preview-nav { display: flex; align-items: center; gap: 3px; flex: none; }
.preview-nav button { width: 20px; height: 20px; display: grid; place-items: center; border: 1px solid var(--border); border-radius: 5px; background: #fff; color: var(--muted); padding: 0; }
.preview-nav button:disabled { opacity: .35; }
.preview-nav button.pn-close { margin-left: 3px; }
.preview-nav em { font-style: normal; font-size: 10px; }
.preview-body { flex: 1; min-height: 0; overflow-y: auto; overflow-x: hidden; padding: 0 6px 8px; }
.preview-line { display: flex; gap: 5px; padding: 3px 3px; border-radius: 4px; font-size: 10px; line-height: 1.5; color: var(--text); }
.preview-line:nth-child(even) { background: var(--panel-alt); }
.preview-line.hit { background: #fff4df; color: #8a5300; }
.preview-line.target { background: var(--accent-soft); color: var(--accent); box-shadow: inset 3px 0 0 var(--accent); }
.line-no { flex: none; width: 20px; text-align: right; color: var(--muted); font-variant-numeric: tabular-nums; }
.line-text { flex: 1; min-width: 0; word-break: break-all; white-space: pre-wrap; }
.preview-foot { flex: none; padding: 6px 8px; border-top: 1px solid var(--border); font-size: 10px; line-height: 1.5; color: var(--muted); }

.conflict-banner, .ok-banner { display: flex; align-items: center; gap: 8px; margin-top: 10px; padding: 8px 11px; border-radius: 8px; font-size: 11px; }
.conflict-banner { background: #fff7ed; border: 1px solid #f5d9ae; color: var(--amber); }
.ok-banner { background: #f0faf5; border: 1px solid #cfeadd; color: var(--green); }

.big-empty { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 10px; text-align: center; color: var(--muted); }
.empty-glyph { display: grid; place-items: center; color: inherit; }
.big-empty h3 { margin: 0; font-size: 15px; font-weight: 500; color: var(--text); }
.big-empty p { margin: 0; font-size: 11px; max-width: 460px; line-height: 1.7; }
.btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; padding: 7px 11px; border-radius: 6px; border: 1px solid var(--border); background: #fff; font-size: 12px; }
.btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
.btn:hover:not(:disabled) { background: var(--accent-soft); }
.btn.primary:hover:not(:disabled) { background: var(--accent); border-color: var(--accent); color: #fff; filter: brightness(1.06); }
.small-empty { padding: 24px; text-align: center; font-size: 11px; color: var(--muted); }

.card { margin-top: 10px; padding: 12px 14px; background: #fff; border: 1px solid var(--border); border-radius: 9px; }
.card-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; margin-bottom: 9px; }
.card-head h3 { margin: 0 0 3px; font-size: 13px; font-weight: 600; }
.role-line { font-size: 10px; color: var(--muted); }
.count-badge, .occ-badge { flex: none; padding: 3px 8px; border-radius: 999px; background: var(--accent-soft); color: var(--accent); font-size: 10px; }
.count-badge.warn { background: #fff2d6; color: var(--amber); }
.muted-icon { color: var(--muted); }
.check-ok { display: flex; flex-direction: column; align-items: center; gap: 6px; padding: 22px 12px; color: var(--green); text-align: center; }
.check-ok b { font-size: 12px; font-weight: 500; }
.check-ok span { font-size: 10px; color: var(--muted); }

/* 冲突改为紧凑列表：一条冲突一行标题 + 若干取值，避免满屏告警卡片 */
.conflict-list { display: flex; flex-direction: column; gap: 8px; }
.conflict-row { border: 1px solid var(--border); border-left: 3px solid var(--amber); border-radius: 7px; background: var(--panel-alt); overflow: hidden; }
.conflict-head { display: flex; align-items: center; flex-wrap: wrap; gap: 7px; padding: 7px 9px; background: #fff; color: var(--amber); font-size: 11px; }
.conflict-head.clickable { cursor: pointer; }
.conflict-head.clickable:hover { background: var(--accent-soft); }
.conflict-head b { color: var(--text); font-size: 12px; font-weight: 600; }
.scope-tag, .doc-tag, .val-count { padding: 1px 6px; border-radius: 4px; font-size: 10px; }
.scope-tag { background: #fff2d6; color: var(--amber); }
.doc-tag { background: var(--accent-soft); color: var(--accent); }
.val-count { margin-left: auto; color: var(--muted); }
.value-row { display: flex; align-items: flex-start; flex-wrap: wrap; gap: 6px; padding: 6px 9px; border-top: 1px dashed var(--border); }
.value-badge { flex: none; padding: 1px 5px; border-radius: 4px; background: var(--panel-alt); color: var(--muted); font-size: 9px; }
.value-text { font-size: 12px; font-weight: 600; word-break: break-all; }
.where-link, .fact-value, .where-chip { border: 1px solid transparent; background: transparent; color: var(--muted); cursor: pointer; font-size: 10px; }
.where-link { display: inline-flex; align-items: center; gap: 3px; padding: 1px 4px; border-radius: 4px; line-height: 1.5; word-break: break-all; text-align: left; }
.where-link:hover, .fact-value:hover, .where-chip:hover { background: var(--accent-soft); color: var(--accent); border-color: #cfe2ee; }

/* 案件要素按文档分组 */
.fact-list { display: flex; flex-direction: column; gap: 2px; }
.fact-row { display: flex; align-items: flex-start; gap: 10px; padding: 7px 2px; border-bottom: 1px solid var(--border); font-size: 11px; }
.fact-row:last-child { border-bottom: none; }
.fact-label { flex: none; width: 88px; padding-top: 2px; color: var(--muted); }
.fact-groups { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 4px; }
.fact-group { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; padding: 4px 7px; border: 1px solid var(--border); border-radius: 6px; background: var(--panel-alt); }
.fact-group.conflict { background: #fff7ed; border-color: #f5d9ae; }
.fact-doc { flex: none; padding: 1px 6px; border-radius: 4px; background: #fff; border: 1px solid var(--border); color: var(--accent); font-size: 10px; }
.fact-value { padding: 1px 5px; border-radius: 4px; color: var(--text); font-size: 11px; font-weight: 600; }
.fact-fulltext { flex: 1; min-width: 0; padding: 6px 8px; border: 1px solid var(--border); border-radius: 6px; background: var(--panel-alt); color: var(--text); font-size: 11px; line-height: 1.7; white-space: pre-wrap; word-break: break-word; }
.fact-flag { font-size: 10px; color: var(--amber); }

.side-search { flex: none; display: flex; align-items: center; gap: 6px; margin: 8px 8px; padding: 0 8px; border: 1px solid var(--border); border-radius: 7px; color: var(--muted); background: var(--panel-alt); overflow: hidden; }
.side-search input { flex: 1; min-width: 0; border: none; background: transparent; padding: 6px 0; font-size: 11px; outline: none; }
.dedup-tag { flex: none; padding: 2px 7px; border-radius: 10px; background: var(--panel-alt); color: var(--muted); font-size: 10px; }
.people-scroll { flex: 1; min-height: 0; overflow-y: auto; padding-bottom: 10px; }
.person-list { padding: 0 6px 8px; }
.person-item { width: 100%; display: flex; align-items: center; gap: 6px; padding: 6px; margin-bottom: 4px; border: 1px solid transparent; border-radius: 7px; background: transparent; text-align: left; }
.person-item:hover { background: var(--panel-alt); }
.person-item.active { background: var(--accent-soft); border-color: #cfe2ee; }
.person-avatar { width: 26px; height: 26px; flex: none; display: grid; place-items: center; border-radius: 50%; background: var(--accent-soft); color: var(--accent); font-size: 12px; font-weight: 600; }
.person-copy { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.person-copy b { font-size: 12px; font-weight: 500; color: var(--text); }
.person-copy small { font-size: 10px; color: var(--muted); overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.person-copy .doc-line { color: var(--accent); }
.person-count { flex: none; font-size: 10px; color: var(--muted); }
.person-card { margin-bottom: 4px; border: 1px solid transparent; border-radius: 7px; overflow: hidden; }
.person-card.expanded { border-color: #cfe2ee; background: var(--panel-alt); }
.person-card .person-item { margin-bottom: 0; border-radius: 7px; }
.person-card.expanded .person-item { background: var(--accent-soft); }
.person-chevron { flex: none; color: var(--muted); }
.person-card.expanded .person-chevron { color: var(--accent); }
.person-detail { padding: 6px 8px 8px 10px; border-top: 1px dashed var(--border); display: grid; gap: 5px; }
.pd-meta { display: flex; flex-wrap: wrap; gap: 4px 10px; font-size: 10px; color: var(--muted); }
.pd-fields { display: grid; gap: 4px; }
.pd-row { display: grid; grid-template-columns: 58px minmax(0, 1fr); gap: 6px; align-items: start; }
.pd-label { font-size: 10px; color: var(--muted); line-height: 1.6; }
.pd-values { display: flex; flex-wrap: wrap; gap: 4px; min-width: 0; }
.pd-value { max-width: 100%; padding: 1px 6px; border: 1px solid var(--border); border-radius: 4px; background: #fff; color: var(--text); font-size: 10px; line-height: 1.6; text-align: left; word-break: break-all; cursor: pointer; }
.pd-value:hover { color: var(--accent); border-color: #cfe2ee; }
.pd-row.conflict .pd-label { color: var(--amber); }
.pd-row.conflict .pd-value { border-color: #f5d9ae; background: #fff7ed; color: #8a5300; }
.pd-empty { font-size: 10px; color: var(--muted); }
.pd-docs { font-size: 10px; color: var(--muted); line-height: 1.5; word-break: break-all; }

/* 冲突取值一键采用 */
.adopt-btn { display: inline-flex; align-items: center; gap: 3px; margin-left: auto; padding: 2px 7px; border: 1px solid #cfe2ee; border-radius: 5px; background: #fff; color: var(--accent); font-size: 10px; cursor: pointer; }
.adopt-btn:hover { background: var(--accent-soft); }

/* 中栏批量替换工作台 */
.replace-card { padding-bottom: 11px; }
.replace-tools { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin: 2px 0 10px; }
.tool-spacer { flex: 1; }
.mini-btn { display: inline-flex; align-items: center; gap: 4px; padding: 4px 8px; border: 1px solid var(--border); border-radius: 6px; background: #fff; color: var(--text); font-size: 11px; cursor: pointer; white-space: nowrap; }
.mini-btn:hover:not(:disabled) { background: var(--accent-soft); color: var(--accent); border-color: #cfe2ee; }
.mini-btn:disabled { opacity: .45; cursor: not-allowed; }
.replace-note { display: flex; align-items: center; gap: 6px; margin-bottom: 8px; padding: 6px 8px; border-radius: 6px; background: #fff7ed; color: var(--amber); font-size: 10px; }
.replace-groups { display: flex; flex-direction: column; gap: 8px; min-width: 290px; }
.replace-group { border: 1px solid var(--border); border-radius: 8px; overflow: hidden; }
.group-head { width: 100%; display: flex; align-items: center; gap: 7px; padding: 7px 9px; border: 0; background: var(--panel-alt); color: var(--muted); cursor: pointer; text-align: left; }
.group-head:hover { background: var(--accent-soft); }
.group-head b { flex: none; font-size: 12px; font-weight: 600; color: var(--text); }
.group-role { min-width: 0; flex: 1; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; font-size: 10px; color: var(--muted); }
.group-count { flex: none; font-size: 10px; color: var(--accent); }
.group-body { padding: 4px 9px 9px; }
.replace-header, .replace-row { display: grid; grid-template-columns: 76px minmax(0, 1fr) minmax(110px, 180px) 38px 30px; gap: 7px; align-items: center; }
.replace-header { padding: 2px 0 4px; font-size: 10px; color: var(--muted); }
.replace-row { padding: 5px 0; border-top: 1px dashed var(--border); }
.replace-row.off { opacity: .5; }
.replace-row.conflict .rr-label { color: var(--amber); }
.rr-label { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; font-size: 11px; color: var(--muted); }
.rr-values { display: flex; flex-wrap: wrap; gap: 4px; min-width: 0; }
.rr-value { max-width: 100%; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; padding: 2px 6px; border: 1px solid var(--border); border-radius: 4px; background: var(--panel-alt); color: var(--text); font-size: 10px; cursor: pointer; }
.rr-value.warn { border-color: #f5d9ae; background: #fff7ed; color: #8a5300; }
.rr-value:hover { color: var(--accent); border-color: #cfe2ee; }
.rr-input { width: 100%; min-width: 0; padding: 5px 7px; border: 1px solid var(--border); border-radius: 6px; background: #fff; color: var(--text); font-size: 11px; outline: none; }
.rr-input:focus { border-color: var(--accent); box-shadow: 0 0 0 2px var(--accent-soft); }
.rr-hits { text-align: center; font-size: 10px; color: var(--muted); font-variant-numeric: tabular-nums; }
.rr-check { accent-color: var(--accent); cursor: pointer; }
.replace-foot { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px; margin-top: 10px; padding-top: 10px; border-top: 1px solid var(--border); }
.replace-summary { font-size: 11px; color: var(--muted); }
.replace-summary b { color: var(--text); font-weight: 600; }
.replace-hint { margin-left: 8px; color: var(--amber); }
.replace-actions { display: flex; align-items: center; gap: 6px; }
@media (max-width: 1180px) {
  .replace-header, .replace-row { grid-template-columns: 66px minmax(0, 1fr) minmax(90px, 140px) 30px 26px; gap: 5px; }
  .preview-panel { flex-basis: 38%; min-width: 200px; }
  .vb-hint { display: none; }
}

.busy-mask { position: absolute; inset: 0; display: grid; place-items: center; background: rgba(238, 241, 246, .72); backdrop-filter: blur(2px); z-index: 20; }
.busy-card { width: min(300px, 82%); display: flex; flex-direction: column; align-items: center; gap: 10px; padding: 22px 24px 18px; background: var(--panel); border: 1px solid var(--border); border-radius: 12px; box-shadow: 0 14px 36px rgba(15,23,42,.16); }
.busy-spin { color: var(--accent); animation: ui-spin 1s linear infinite; }
.busy-title { font-size: 13px; font-weight: 600; color: var(--text); }
.busy-file { max-width: 100%; font-size: 11px; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.busy-track { width: 100%; height: 5px; margin-top: 2px; border-radius: 999px; background: var(--bg); overflow: hidden; }
.busy-track span { display: block; height: 100%; border-radius: 999px; background: var(--accent); transition: width .25s ease; }
.busy-meta { width: 100%; display: flex; justify-content: space-between; font-size: 10px; color: var(--muted); font-variant-numeric: tabular-nums; }
@keyframes ui-spin { to { transform: rotate(360deg); } }
.toast { position: absolute; left: 50%; bottom: 16px; transform: translateX(-50%); z-index: 30; max-width: 70%; padding: 8px 14px; border-radius: 8px; box-shadow: 0 6px 20px rgba(15,23,42,.16); font-size: 11px; background: var(--text); color: #fff; }
.toast.error { background: var(--red); }
/* 要素模板填写面板 */
.tpl-mask { position: absolute; inset: 0; z-index: 40; display: grid; place-items: center; background: rgba(15, 23, 42, .34); backdrop-filter: blur(2px); }
.tpl-dialog { width: min(720px, 92%); max-height: 88%; display: flex; flex-direction: column; background: var(--panel); border: 1px solid var(--border); border-radius: 12px; box-shadow: 0 20px 60px rgba(15,23,42,.25); overflow: hidden; }
.tpl-head { flex: none; height: 44px; display: flex; align-items: center; justify-content: space-between; padding: 0 16px; border-bottom: 1px solid var(--border); }
.tpl-title { font-size: 13px; font-weight: 600; color: var(--text); }
.tpl-close { display: grid; place-items: center; width: 24px; height: 24px; border: 0; border-radius: 6px; background: transparent; color: var(--muted); cursor: pointer; }
.tpl-close:hover { background: var(--bg); color: var(--text); }
.tpl-body { flex: 1; min-height: 0; overflow: auto; padding: 12px 16px; }
.tpl-section + .tpl-section { margin-top: 16px; }
.tpl-sec-head { display: flex; align-items: baseline; gap: 10px; margin-bottom: 8px; }
.tpl-sec-head strong { font-size: 12px; color: var(--accent); }
.tpl-sec-head span { font-size: 10px; color: var(--muted); }
.tpl-autofill { margin-left: auto; height: 22px; padding: 0 8px; font-size: 10px; color: var(--accent); background: var(--panel); border: 1px solid var(--border); border-radius: 5px; cursor: pointer; white-space: nowrap; }
.tpl-autofill:hover { background: var(--bg); }
.tpl-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px 14px; }
.tpl-field { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
.tpl-field.wide { grid-column: 1 / -1; }
.tpl-label { font-size: 11px; color: var(--text); }
.tpl-input { width: 100%; box-sizing: border-box; height: 30px; padding: 0 9px; font-size: 11px; color: var(--text); background: var(--bg); border: 1px solid var(--border); border-radius: 6px; outline: none; }
.tpl-input:focus { border-color: var(--accent); }
.tpl-input::placeholder { color: var(--muted); opacity: .75; }
.tpl-hint { font-size: 10px; color: var(--muted); line-height: 1.4; }
.tpl-foot { flex: none; display: flex; align-items: center; gap: 8px; padding: 10px 16px; border-top: 1px solid var(--border); }
.tpl-note { flex: 1; font-size: 10px; color: var(--muted); }
.tpl-btn { height: 30px; padding: 0 14px; font-size: 11px; color: var(--text); background: var(--panel); border: 1px solid var(--border); border-radius: 6px; cursor: pointer; }
.tpl-btn:hover { background: var(--bg); }
.tpl-btn.primary { color: #fff; background: var(--accent); border-color: var(--accent); }
.tpl-btn.primary:hover { filter: brightness(1.06); }
.tpl-done { display: flex; flex-direction: column; align-items: center; gap: 8px; padding: 26px 24px 24px; text-align: center; }
.tpl-done-icon { width: 52px; height: 52px; display: grid; place-items: center; border-radius: 50%; background: #eef8f2; color: var(--green); }
.tpl-done-title { font-size: 14px; font-weight: 600; color: var(--text); }
.tpl-done-file { max-width: 100%; padding: 3px 10px; border-radius: 999px; background: var(--bg); color: var(--muted); font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tpl-done-desc { max-width: 460px; margin: 4px 0 0; font-size: 12px; line-height: 1.7; color: var(--muted); }
.tpl-foot .tpl-btn.primary { white-space: nowrap; }
</style>
