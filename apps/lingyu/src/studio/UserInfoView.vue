<script setup lang="ts">
import { ref, computed, watch, nextTick, onMounted, onActivated, onDeactivated, onBeforeUnmount } from 'vue'
import { open, save } from '@tauri-apps/plugin-dialog'
import { getCurrentWebview } from '@tauri-apps/api/webview'
import {
  writeBytes, readText, writeText, getConverted, writeTemp, join, replaceDocxTextPairsFile,
} from '@lingyu/mask-core'
import {
  FilePlus2, FileText, X, Search, UserRoundSearch,
  AlertTriangle, CheckCircle2, MapPin, Layers3, ChevronLeft, ChevronRight, Scale,
  Replace, Wand2, Undo2, FolderOpen, ChevronDown, ChevronUp, Pencil,
} from 'lucide-vue-next'
import { ingestFile, ingestBytes } from './ai/ingest'
import { collectDropped, foldersNotice, listNames, extOfName } from './dropFiles'
import {
  extractUserInfo, mergeResults, FIELD_LABELS, hasConflict, buildUserInfoCsv, PERSON_FIELD_ORDER,
  buildReplacementRows, placeholderFor, replacementPairs, applyTextReplacements,
  type ExtractResult, type FieldValue, type ExtractedPerson, type CaseFact, type ReplacementRow,
} from './userinfo/extract'

const props = defineProps<{
  queueCollapsed?: boolean; toolsCollapsed?: boolean
  ctxWidth?: number; toolsWidth?: number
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
const PERSON_FIELDS = PERSON_FIELD_ORDER
const PREVIEW_PAGE = 80

const sources = ref<SourceDoc[]>([])
const activeId = ref<number | null>(null)
const selectedPersonId = ref('')
const query = ref('')
const previewPage = ref(0)
const focusLine = ref<number | null>(null)
const previewBody = ref<HTMLElement | null>(null)
const busy = ref('')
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
const sourceTexts = computed(() => sources.value.map((s) => s.text))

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
/** 预计改动量：用本页已解析的文本估算，docx 以跨 run 匹配为准，故标「约」 */
const plannedHits = computed(() =>
  sources.value.reduce((n, s) => n + applyTextReplacements(s.text, activePairs.value).count, 0))
const affectedDocs = computed(() =>
  sources.value.filter((s) => applyTextReplacements(s.text, activePairs.value).count > 0).length)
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
function jumpToPersonReplace(p: ExtractedPerson): void {
  replaceExpanded.value = { ...replaceExpanded.value, [p.id]: true }
  jumpToReplace()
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
 * 批量替换并另存：所有产物写到用户选择的目录（xxx_已替换.ext），原文件永不覆盖。
 * 成功后把同样的替换同步到本页纯文本并重新提取，右栏人员卡片与左栏原文预览立即反映新值；
 * 保留一份快照可撤销「本页」改动，已落盘的副本不受影响。
 */
async function applyBatchReplace(): Promise<void> {
  const pairs = activePairs.value
  if (!pairs.length) { message('请先填写「替换为」，或点「生成脱敏占位符 / 采用首选值」', 'error'); return }
  if (!sources.value.length) { message('请先添加文档', 'error'); return }
  const picked = await open({ directory: true, multiple: false, title: '选择替换后文档的保存目录' })
  const outDir = Array.isArray(picked) ? picked[0] : picked
  if (!outDir) return

  replaceBusy.value = '正在批量替换并另存副本…'
  const snapshot = sources.value.map((s) => ({ id: s.id, text: s.text, result: s.result }))
  let saved = 0, total = 0
  const savedIds = new Set<number>()
  const notes: string[] = []
  try {
    for (const s of sources.value) {
      try {
        const src = await readableSource(s)
        if (src.kind === 'other') { notes.push(`${s.name}：.${src.outExt} 暂不支持文本替换`); continue }
        const stem = s.name.replace(/\.[^.\\/]+$/, '')
        const out = join(outDir, `${stem}_已替换.${src.outExt}`)
        if (src.kind === 'docx') {
          const r = await replaceDocxTextPairsFile(src.path, pairs, out)
          if (!r.ok) { notes.push(`${s.name}：${r.reason || '替换失败'}`); continue }
          total += r.count || 0
        } else {
          const t = await readText(src.path)
          const res = applyTextReplacements(t.text, pairs)
          if (!res.count) { notes.push(`${s.name}：未找到要替换的文本`); continue }
          await writeText(out, res.text, t.encoding, t.bom)
          total += res.count
        }
        saved++
        savedIds.add(s.id)
      } catch (e) {
        notes.push(`${s.name}：${e instanceof Error ? e.message : String(e)}`)
      }
    }
    if (!saved) {
      message(`没有生成任何副本：${notes.join('；')}`, 'error')
      return
    }
    // 只同步真正生成了副本的文档，避免 PDF 等未改写文件却显示已替换的假象
    for (const s of sources.value) {
      if (!savedIds.has(s.id)) continue
      const res = applyTextReplacements(s.text, pairs)
      if (!res.count) continue
      s.text = res.text
      s.result = extractUserInfo(s.text, s.name)
    }
    undoSnapshot.value = snapshot
    clearReplaceTargets()
    const tail = notes.length ? `；${notes[0]}${notes.length > 1 ? ` 等 ${notes.length} 项未处理` : ''}` : ''
    message(`已另存 ${saved} 份副本到 ${outDir}，共替换 ${total} 处；本页结果已同步更新${tail}`)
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

const merged = computed(() => mergeResults(sources.value.map((s) => s.result)))

/** 提取结果变化时重建替换行，保留用户已填的目标值与勾选状态 */
watch([merged, sourceTexts], () => {
  const prev = new Map(replaceRows.value.map((r) => [r.id, r]))
  replaceRows.value = buildReplacementRows(merged.value.persons, sourceTexts.value)
    .map((r) => {
      const old = prev.get(r.id)
      return old ? { ...r, target: old.target, enabled: old.enabled } : r
    })
}, { immediate: true })

const persons = computed(() => {
  const q = query.value.trim().toLowerCase()
  const list = merged.value.persons
  if (!q) return list
  return list.filter((p) =>
    p.name.toLowerCase().includes(q)
    || p.roles.some((r) => r.toLowerCase().includes(q))
    || p.documents.some((d) => d.toLowerCase().includes(q))
    || Object.values(p.fields).some((vals) => vals.some((v) => v.value.toLowerCase().includes(q))))
})
const selectedPerson = computed<ExtractedPerson | null>(() =>
  merged.value.persons.find((p) => p.id === selectedPersonId.value) || persons.value[0] || null)
const conflicts = computed(() => merged.value.conflicts)
const personConflicts = computed(() => {
  const name = selectedPerson.value?.name
  return name ? conflicts.value.filter((c) => c.scope === 'person' && c.subject === name) : []
})
const activeSource = computed(() => sources.value.find((s) => s.id === activeId.value) || sources.value[0] || null)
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

/** 人员字段在详情里的显示顺序，冲突项单独标记 */
function fieldRows(p: ExtractedPerson): Array<{ key: string; label: string; values: FieldValue[]; conflict: boolean }> {
  return Object.entries(p.fields)
    .filter(([key]) => key !== 'name')
    .map(([key, values]) => ({
      key,
      label: FIELD_LABELS[key] || key,
      values,
      conflict: hasConflict(key, values),
    }))
    .sort((a, b) => {
      const ai = PERSON_FIELDS.indexOf(a.key), bi = PERSON_FIELDS.indexOf(b.key)
      return (ai < 0 ? 999 : ai) - (bi < 0 ? 999 : bi)
    })
}

function focusPerson(subject: string): void {
  const p = merged.value.persons.find((x) => x.name === subject)
  if (!p) return
  selectedPersonId.value = p.id
  query.value = ''
  document.querySelector('.pane-people')?.scrollTo({ top: 0, behavior: 'smooth' })
}

function selectSource(id: number): void {
  activeId.value = id
  previewPage.value = 0
  focusLine.value = null
}

/** 点击冲突取值 / 案件要素出处，跳到左栏对应文档的对应段落 */
function locateWhere(where: string, subject?: string): void {
  const m = /^(.*?) · .*? · 第(\d+)段$/.exec(where)
  const target = m?.[1] || docName(where)
  const no = Number(m?.[2] || 0)
  const src = sources.value.find((s) => s.name === target)
  if (src) {
    if (activeId.value !== src.id) selectSource(src.id)
    const idx = allPreviewLines.value.findIndex((l) => l.no === no)
    if (idx >= 0) {
      previewPage.value = Math.floor(idx / PREVIEW_PAGE)
      focusLine.value = no
    } else focusLine.value = null
  }
  if (subject && subject !== '案件信息') focusPerson(subject)
}

watch([previewPage, focusLine, activeId], async () => {
  if (focusLine.value === null) return
  await nextTick()
  previewBody.value?.querySelector('.preview-line.target')?.scrollIntoView({ block: 'center' })
})

/** 老式 .doc/.dot 先转临时 .docx；其余按磁盘路径或内存字节读取 */
async function readIngest(src: SourceInput): Promise<{ name: string; text: string }> {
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
    return { name: src.name || ing.name, text: ing.text }
  }
  if (src.bytes) {
    const ing = await ingestBytes(src.name, src.bytes)
    return { name: src.name || ing.name, text: ing.text }
  }
  throw new Error('缺少文件路径或内容')
}

async function addSources(items: SourceInput[]): Promise<void> {
  if (!items.length) return
  busy.value = '正在提取文档信息…'
  let added = 0
  try {
    for (const src of items) {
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
        if (dup) {
          dup.text = ing.text
          dup.result = result
          dup.bytes = src.bytes
          message(`已重新提取 ${name}`)
        } else {
          const doc: SourceDoc = { id: seq++, name, path: key, bytes: src.bytes, text: ing.text, result }
          sources.value.push(doc)
          selectSource(doc.id)
          message(`已提取 ${name}：${result.persons.length} 人，${result.conflicts.length} 处不一致`)
        }
        added++
      } catch (e) {
        message(`${src.name}：${e instanceof Error ? e.message : String(e)}`, 'error')
      }
    }
    if (added && !selectedPersonId.value) selectedPersonId.value = merged.value.persons[0]?.id || ''
  } finally {
    busy.value = ''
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
  undoSnapshot.value = null
  replaceRows.value = []
  message('已移除该文档的提取结果')
}

function clearAll(): void {
  sources.value = []
  activeId.value = null
  selectedPersonId.value = ''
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

async function exportCsv(): Promise<void> {
  const count = merged.value.persons.length
  if (!count) { message('没有可导出的用户信息', 'error'); return }
  const csv = buildUserInfoCsv(merged.value)
  const target = await save({
    title: '保存用户信息', defaultPath: '用户信息提取.csv',
    filters: [{ name: 'CSV', extensions: ['csv'] }],
  })
  if (!target) return
  try {
    await writeBytes(target, new TextEncoder().encode(csv))
    message(`已导出 ${count} 人，含字段出处与冲突明细`)
  } catch (e) {
    message(`导出失败：${e instanceof Error ? e.message : String(e)}`, 'error')
  }
}

defineExpose({ openAddPicker, clearAll, reextract, exportCsv, getItemCount: () => sources.value.length })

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

  <!-- 左栏：文档 + 原文预览（点击中栏出处可跳转定位） -->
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
      </div>
      <div v-if="!sources.length" class="side-empty">尚未添加文档<br />可直接拖入，或从顶栏「添加文档」选择</div>
    </div>

    <template v-if="activeSource">
      <div class="preview-head">
        <span>原文预览</span>
        <span class="preview-nav">
          <button :disabled="previewPage <= 0" title="上一页" @click="previewPage--"><ChevronLeft :size="13" /></button>
          <em>{{ previewPage + 1 }}/{{ previewTotalPages }}</em>
          <button :disabled="previewPage + 1 >= previewTotalPages" title="下一页" @click="previewPage++"><ChevronRight :size="13" /></button>
        </span>
      </div>
      <div ref="previewBody" class="preview-body">
        <div v-for="line in previewLines" :key="line.no" class="preview-line"
          :class="{ hit: isHighlighted(line.text), target: line.no === focusLine }">
          <span class="line-no">{{ line.no }}</span><span class="line-text">{{ line.text }}</span>
        </div>
      </div>
      <div class="preview-foot">蓝色高亮为定位段落，黄色高亮含当前人员姓名</div>
    </template>
  </aside>

  <!-- 中栏：一致性核对 + 人员信息批量替换（本页所有改动都在这里完成） -->
  <main class="pane pane-consistency">
    <header class="main-topbar">
      <div class="tb-left"><Scale :size="15" /><span class="tb-title">一致性核对 · 批量替换</span></div>
      <div class="tb-stats">
        <span v-if="conflicts.length" class="warn"><AlertTriangle :size="12" /> {{ conflicts.length }} 处不一致</span>
        <span v-else-if="sources.length" class="ok"><CheckCircle2 :size="12" /> 未发现不一致</span>
        <span><b>{{ sources.length }}</b> 文档</span>
        <span><b>{{ merged.persons.length }}</b> 人</span>
        <span><b>{{ merged.deduped }}</b> 重复合并</span>
      </div>
    </header>

    <div class="main-body" :class="{ empty: !sources.length }">
      <div v-if="conflicts.length" class="conflict-banner">
        <AlertTriangle :size="15" />
        <span>发现 {{ conflicts.length }} 处前后不匹配：{{ conflicts.slice(0, 2).map((c) => `${c.subject}·${c.field}`).join('、') }}{{ conflicts.length > 2 ? ' 等' : '' }}；点击出处可跳到原文。</span>
      </div>
      <div v-else-if="sources.length" class="ok-banner"><CheckCircle2 :size="15" /> 已核对全部字段，未发现前后不匹配</div>

      <div v-if="!sources.length" class="big-empty">
        <div class="empty-glyph"><UserRoundSearch :size="34" /></div>
        <h3>添加文书，自动提取人员并核对一致性</h3>
        <p>可直接把 Word / PDF / 表格拖入窗口。左栏看原文、中栏核对前后表述并批量替换人员信息、右栏看去重后的人员与字段；同一人跨文书会合并并标注出现位置。</p>
        <button class="btn primary" @click="openAddPicker"><FilePlus2 :size="14" /> 添加文档</button>
      </div>

      <template v-else>
        <section class="card">
          <div class="card-head">
            <div><h3>前后不匹配</h3><span class="role-line">人员字段按人核对 · 案件要素按单份文书核对</span></div>
            <span class="count-badge" :class="{ warn: conflicts.length }">{{ conflicts.length }} 处</span>
          </div>
          <div v-if="!conflicts.length" class="check-ok"><CheckCircle2 :size="24" /><b>未发现前后不匹配</b><span>同一人员与同一文书内的要素取值均一致</span></div>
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
                <button v-for="w in whereList(v.where)" :key="w" class="where-link" title="定位到原文"
                  @click.stop="locateWhere(w, c.subject)"><MapPin :size="10" /> {{ w }}</button>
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
              将替换 <b>{{ plannedValues }}</b> 个取值 · 约 <b>{{ plannedHits }}</b> 处 · 影响 <b>{{ affectedDocs }}</b> 份文档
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

        <section v-if="merged.facts.length" class="card">
          <div class="card-head"><div><h3>案件要素</h3><span class="role-line">按文书分别列出，点击出处定位原文；不同文书之间不比对</span></div>
            <Layers3 :size="15" class="muted-icon" /></div>
          <div class="fact-list">
            <div v-for="f in merged.facts" :key="f.key" class="fact-row">
              <span class="fact-label">{{ f.label }}</span>
              <div class="fact-groups">
                <div v-for="g in factGroups(f)" :key="g.doc" class="fact-group" :class="{ conflict: g.conflict }">
                  <span class="fact-doc">{{ shortDoc(g.doc) }}</span>
                  <button v-for="(v, vi) in g.values" :key="vi" class="fact-value" title="定位到原文"
                    @click="locateWhere(whereInDoc(v, g.doc))">
                    {{ v.value }}
                  </button>
                  <span v-if="g.conflict" class="fact-flag">该文书内不一致</span>
                </div>
              </div>
            </div>
          </div>
        </section>
      </template>
    </div>
  </main>

  <!-- 右栏：人员信息（本页主结果） -->
  <aside v-if="!props.toolsCollapsed" class="pane pane-people">
    <div class="pane-head">
      <div class="pane-title"><UserRoundSearch :size="14" /><strong>人员信息</strong><span class="cnt">{{ persons.length }}</span></div>
      <span class="dedup-tag">{{ merged.deduped }} 条重复已合并</span>
    </div>
    <div class="side-search"><Search :size="13" /><input v-model="query" placeholder="搜索姓名 / 身份 / 文档" /></div>
    <div class="people-scroll">
      <div class="person-list">
        <button v-for="p in persons" :key="p.id" class="person-item" :class="{ active: p.id === selectedPerson?.id }"
          @click="selectedPersonId = p.id">
          <span class="person-avatar">{{ p.name.slice(0, 1) }}</span>
          <span class="person-copy">
            <b>{{ p.name }}</b>
            <small>{{ p.roles.join(' / ') }}</small>
            <small class="doc-line">{{ p.documents.map(shortDoc).join('、') }}</small>
          </span>
          <span class="person-count">×{{ p.occurrences }}</span>
        </button>
        <div v-if="sources.length && !persons.length" class="side-empty">没有匹配的人员</div>
      </div>

      <section v-if="selectedPerson" class="person-detail">
        <div class="detail-head">
          <div><h3>{{ selectedPerson.name }}</h3><span class="role-line">{{ selectedPerson.roles.join(' / ') }}</span></div>
          <span class="occ-badge">文中出现 {{ selectedPerson.occurrences }} 处</span>
        </div>
        <button class="detail-edit" @click="jumpToPersonReplace(selectedPerson)"><Pencil :size="11" /> 字段改动请到中栏「批量替换」</button>
        <div class="doc-block">
          <span class="block-label">出现在文档</span>
          <div class="doc-chips">
            <span v-for="d in selectedPerson.documents" :key="d" class="doc-chip"><FileText :size="10" /> {{ shortDoc(d) }}</span>
            <span v-if="!selectedPerson.documents.length" class="muted-text">未标注</span>
          </div>
        </div>
        <div v-if="personConflicts.length" class="person-warn"><AlertTriangle :size="12" /> 当前人员有 {{ personConflicts.length }} 处不一致，请核对原文</div>
        <div class="field-grid">
          <div v-for="row in fieldRows(selectedPerson)" :key="row.key" class="field-cell" :class="{ conflict: row.conflict }">
            <span class="field-label">{{ row.label }}</span>
            <span class="field-value">{{ row.values.map((v) => v.value).join(' / ') }}</span>
            <small v-if="row.conflict" class="field-flag">取值不一致</small>
          </div>
          <div v-if="!fieldRows(selectedPerson).length" class="field-empty">没有识别到更多字段</div>
        </div>
        <div class="where-block">
          <div class="block-head"><span class="block-label">出现位置</span><em>{{ whereList(selectedPerson.where).length }} 处</em></div>
          <div class="where-list">
            <button v-for="w in whereList(selectedPerson.where)" :key="w" class="where-chip" title="定位到原文"
              @click="locateWhere(w, selectedPerson.name)"><MapPin :size="11" /> {{ w }}</button>
          </div>
        </div>
      </section>
      <div v-else-if="sources.length" class="small-empty">选择一位人员查看字段详情</div>
    </div>
  </aside>

  <div v-if="busy" class="busy-mask"><span>{{ busy }}</span></div>
  <div v-if="notice" class="toast" :class="notice.kind">{{ notice.text }}</div>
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
.tb-stats { display: flex; align-items: center; justify-content: flex-end; gap: 12px; min-width: 0; overflow: hidden; font-size: 11px; color: var(--muted); }
.tb-stats b { color: var(--text); font-weight: 600; }
.tb-stats span { display: inline-flex; align-items: center; gap: 4px; white-space: nowrap; flex: none; }
.tb-stats .warn { color: var(--amber); }
.tb-stats .ok { color: var(--green); }
/* 两栏拖宽后中栏变窄时允许横向滚动，避免替换表格被压扁 */
.main-body { flex: 1; min-height: 0; overflow: auto; padding: 12px 16px 22px; }
/* 未添加文档时，空状态在中间栏水平垂直居中（上下留白对称，避免偏下） */
.main-body.empty { display: flex; flex-direction: column; align-items: center; justify-content: center; padding: 16px; }

.pane-head { flex: none; height: 42px; display: flex; align-items: center; justify-content: space-between; padding: 0 12px; border-bottom: 1px solid var(--border); }
.pane-title { display: flex; align-items: center; gap: 6px; font-size: 12px; color: var(--accent); }
.pane-title strong { font-weight: 600; color: var(--text); }
.pane-title .cnt { min-width: 18px; padding: 1px 6px; border-radius: 10px; background: var(--panel-alt); color: var(--muted); font-size: 11px; text-align: center; }
.icon-btn { border: none; background: transparent; color: var(--muted); border-radius: 6px; width: 24px; height: 24px; display: inline-grid; place-items: center; }
.icon-btn:hover { background: var(--accent-soft); color: var(--accent); }
.side-empty { padding: 16px 10px; text-align: center; font-size: 11px; line-height: 1.7; color: var(--muted); }

.source-list { flex: none; max-height: 172px; overflow-y: auto; padding: 8px; border-bottom: 1px solid var(--border); }
.source-card { padding: 7px 8px; margin-bottom: 5px; border: 1px solid var(--border); border-radius: 8px; cursor: pointer; background: #fff; }
.source-card:hover { border-color: var(--accent); }
.source-card.active { background: var(--accent-soft); border-color: var(--accent); }
.source-top { display: flex; align-items: center; gap: 5px; color: var(--accent); }
.source-name { flex: 1; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; font-size: 11px; color: var(--text); }
.source-del { border: 0; background: transparent; color: var(--muted); padding: 0; opacity: 0; }
.source-card:hover .source-del { opacity: 1; }
.source-del:hover { color: var(--red); }
.source-meta { margin-top: 3px; padding-left: 18px; font-size: 10px; color: var(--muted); }

.preview-head { flex: none; display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 4px; padding: 8px 8px 5px; font-size: 11px; color: var(--muted); }
.preview-nav { display: flex; align-items: center; gap: 3px; flex: none; }
.preview-nav button { width: 20px; height: 20px; display: grid; place-items: center; border: 1px solid var(--border); border-radius: 5px; background: #fff; color: var(--muted); padding: 0; }
.preview-nav button:disabled { opacity: .35; }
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

.person-detail { margin: 0 8px; padding: 9px; background: #fff; border: 1px solid var(--border); border-radius: 9px; }
.detail-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; margin-bottom: 8px; }
.detail-head > div { min-width: 0; }
.detail-head h3 { margin: 0 0 3px; font-size: 14px; font-weight: 600; }
.detail-head .role-line { display: block; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.doc-block, .where-block { padding: 7px 0; border-top: 1px dashed var(--border); }
.block-label { display: block; margin-bottom: 5px; font-size: 10px; color: var(--muted); }
.doc-chips { display: flex; flex-wrap: wrap; gap: 5px; }
.doc-chip { display: inline-flex; align-items: center; gap: 3px; padding: 3px 7px; border: 1px solid #cfe2ee; border-radius: 999px; background: var(--accent-soft); color: var(--accent); font-size: 10px; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.muted-text { font-size: 10px; color: var(--muted); }
.person-warn { display: flex; align-items: center; gap: 5px; margin: 6px 0; padding: 6px 8px; border-radius: 6px; background: #fff7ed; color: var(--amber); font-size: 10px; }
.field-grid { display: grid; grid-template-columns: 1fr; gap: 6px; padding: 7px 0; }
.field-cell { display: grid; grid-template-columns: 56px minmax(0, 1fr); align-items: start; gap: 6px; padding: 6px 8px; border: 1px solid var(--border); border-radius: 7px; background: var(--panel-alt); }
.field-cell.conflict { background: #fff7ed; border-color: #f5d9ae; }
.field-label { font-size: 10px; color: var(--muted); }
.field-value { font-size: 11px; word-break: break-all; }
.field-flag { grid-column: 1 / -1; font-size: 10px; color: var(--red); }
.field-empty { font-size: 11px; color: var(--muted); }
.block-head { display: flex; align-items: center; justify-content: space-between; }
.block-head em { font-style: normal; font-size: 10px; color: var(--accent); }
.where-list { display: flex; flex-wrap: wrap; gap: 5px; }
.where-chip { display: inline-flex; align-items: center; gap: 4px; padding: 3px 7px; border: 1px solid var(--border); border-radius: 999px; background: var(--panel-alt); color: var(--muted); }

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
.detail-edit { width: 100%; display: inline-flex; align-items: center; justify-content: center; gap: 5px; margin: 0 0 7px; padding: 5px; border: 1px dashed #cfe2ee; border-radius: 6px; background: var(--accent-soft); color: var(--accent); font-size: 10px; cursor: pointer; }
.detail-edit:hover { border-style: solid; }
@media (max-width: 1180px) {
  .replace-header, .replace-row { grid-template-columns: 66px minmax(0, 1fr) minmax(90px, 140px) 30px 26px; gap: 5px; }
}

.busy-mask { position: absolute; inset: 0; display: grid; place-items: center; background: rgba(238, 241, 246, .6); z-index: 20; font-size: 12px; color: var(--accent); }
.toast { position: absolute; left: 50%; bottom: 16px; transform: translateX(-50%); z-index: 30; max-width: 70%; padding: 8px 14px; border-radius: 8px; box-shadow: 0 6px 20px rgba(15,23,42,.16); font-size: 11px; background: var(--text); color: #fff; }
.toast.error { background: var(--red); }
</style>
