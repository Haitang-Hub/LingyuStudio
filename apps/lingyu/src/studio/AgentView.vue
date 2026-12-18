<script setup lang="ts">
import { ref, computed, watch, nextTick, onMounted, onActivated, onDeactivated, onBeforeUnmount } from 'vue'
import { invoke } from '@tauri-apps/api/core'
import { getCurrentWebview } from '@tauri-apps/api/webview'
import { open } from '@tauri-apps/plugin-dialog'
import {
  Bot, User, Paperclip, Send, ShieldCheck, Settings2, Check, Wrench, FileText, Plus,
  X, Search, ChevronRight, Sparkles, FileSpreadsheet, FolderOpen, Clock, Trash2,
  Command, CornerDownLeft, FileSearch, BadgeCheck, ScanEye, ExternalLink,
  LoaderCircle, MessageSquare, Layers3, FilePlus2,
} from 'lucide-vue-next'
import { AI_PROVIDER_PRESETS, DEFAULT_AI_MODEL, matchAiProvider } from '@lingyu/shared'
import { getModelConfig, fetchModels, testModel, type ChatMessage } from './ai/model'
import { tokenize, detokenize, assertClean } from './ai/pipeline'
import { attachFile, newAgentContext, runAgent, type AgentContext } from './ai/tools'
import { ingestBytes, readTemplate } from './ai/ingest'
import { collectDropped, foldersNotice, listNames, extOfName } from './dropFiles'
import { saveMaskSettings } from './mask-actions'

const props = defineProps<{ queueCollapsed?: boolean; toolsCollapsed?: boolean; ctxWidth?: number; toolsWidth?: number }>()

interface DisplayMsg {
  id: number
  role: 'user' | 'assistant' | 'system' | 'tool'
  text: string
  tool?: string
  skill?: string
  time: string
}

interface AgentSession {
  id: number
  title: string
  /** 工作文件名（留空表示未关联文件），用于左栏分组 */
  file: string
  messages: DisplayMsg[]
  ctx: AgentContext
  secrets: string[]
  attached: string[]
  updatedAt: number
}

interface SkillItem {
  id: string
  command: string
  name: string
  desc: string
  prompt: string
  icon: typeof Sparkles
}

const WELCOME = '已启用脱敏边界：上传的文档会先在本机替换为编码，模型只看到占位符；回复与产物回到本机后自动还原。'
const SYSTEM_PROMPT = `你是灵屿法律文书助手，运行在严格脱敏环境中。
规则：
1. 你看到的〔类型·编码〕是敏感信息占位符，必须原样引用，禁止猜测、补全或改写；
2. 需要读取文档时调用 read_document；抽取起诉状字段用 extract_case_fields；
3. 校验用 validate_fields；生成案管 Excel 用 generate_excel（模板由用户在界面载入）；
4. 编写调解笔录时：先用 read_document 读取起诉状与示例文档，参照示例的笔录框架起草全文（每行一段），再把全文交给 write_minutes_doc 保存为本地 DOCX；全文中的〔类型·编码〕必须原样引用，本机负责还原；
5. 用户可能使用 /read /extract /validate /excel /minutes /privacy /summary 快捷指令，收到后优先调用对应本地工具；
6. 回答简洁、分点；不要输出未给出的事实；
7. 不要要求用户提供被遮蔽的原文——原文只存在用户本机。`

const SKILLS: SkillItem[] = [
  {
    id: 'read', command: '/read', name: '读取工作文件', desc: '读取当前工作文件的脱敏文本并总结',
    prompt: '请调用 read_document 工具读取当前工作文件，并用简短分点总结内容要点。',
    icon: FileSearch,
  },
  {
    id: 'extract', command: '/extract', name: '抽取案件字段', desc: '从起诉状抽取当事人、金额、案由',
    prompt: '请调用 extract_case_fields 工具从当前工作文件抽取案件字段，并汇报抽取结果。',
    icon: BadgeCheck,
  },
  {
    id: 'validate', command: '/validate', name: '校验字段', desc: '本地校验金额、证件、利率口径',
    prompt: '请调用 validate_fields 工具对当前案件字段做本地规则校验，并解释需要处理的问题。',
    icon: ScanEye,
  },
  {
    id: 'excel', command: '/excel', name: '生成导入表', desc: '按模板生成案管导入 Excel',
    prompt: '请调用 generate_excel 工具，按当前模板把案件字段写入案管导入表，并告诉我文件保存位置。',
    icon: FileSpreadsheet,
  },
  {
    id: 'minutes', command: '/minutes', name: '生成调解笔录', desc: '参照示例格式，按起诉状生成笔录 DOCX',
    prompt: '请先调用 read_document 分别读取起诉状和示例文档，参照示例的调解笔录框架，用起诉状中的信息起草一份完整调解笔录（每行一段，〔类型·编码〕占位符原样保留、不得猜测原文），最后调用 write_minutes_doc 保存为本地 DOCX 并告诉我文件位置。',
    icon: FileText,
  },
  {
    id: 'privacy', command: '/privacy', name: '脱敏概况', desc: '查看当前会话的编码保护情况',
    prompt: '请调用 describe_mapping 工具说明当前会话的脱敏编码概况，不要输出任何原文。',
    icon: ShieldCheck,
  },
  {
    id: 'summary', command: '/summary', name: '生成工作摘要', desc: '汇总当前会话的进展与产物',
    prompt: '请根据当前会话已读取的文档与已生成的产物，整理一份简明工作摘要。',
    icon: Layers3,
  },
]

const TOOL_META = [
  { name: 'read_document', label: '读取文档', desc: '读取已上传文档（本地脱敏后）', icon: FileSearch, prompt: '请调用 read_document 工具读取当前工作文件，并总结要点。' },
  { name: 'extract_case_fields', label: '抽取字段', desc: '从起诉状抽取案件字段', icon: BadgeCheck, prompt: '请调用 extract_case_fields 工具抽取当前工作文件的案件字段。' },
  { name: 'validate_fields', label: '字段校验', desc: '校验金额、证件、利率口径', icon: ScanEye, prompt: '请调用 validate_fields 工具校验当前案件字段。' },
  { name: 'generate_excel', label: '生成导入表', desc: '按模板生成案管导入表', icon: FileSpreadsheet, prompt: '请调用 generate_excel 工具按当前模板生成案管导入表。' },
  { name: 'describe_mapping', label: '脱敏概况', desc: '查看本地脱敏映射概况', icon: ShieldCheck, prompt: '请调用 describe_mapping 工具说明当前会话的脱敏概况。' },
  { name: 'write_minutes_doc', label: '生成调解笔录', desc: '按起诉状与示例生成本地 DOCX', icon: FileText, prompt: '请调用 read_document 读取起诉状与示例文档，起草调解笔录后调用 write_minutes_doc 保存。' },
]

let seq = 1
let sessionSeq = 2

function now() { return new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) }
function shortTime(ts: number) { return new Date(ts).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) }
function baseName(path: string) { return path.split(/[\\/]/).pop() || path }

function makeSession(title = '未命名会话', file = ''): AgentSession {
  return {
    id: sessionSeq++,
    title,
    file,
    messages: [{ id: seq++, role: 'system', text: WELCOME, time: now() }],
    ctx: newAgentContext(),
    secrets: [],
    attached: [],
    updatedAt: Date.now(),
  }
}

const initialSession = makeSession('自由会话')
const sessions = ref<AgentSession[]>([initialSession])
const activeSessionId = ref(initialSession.id)

const activeSession = computed(() => sessions.value.find(s => s.id === activeSessionId.value) || sessions.value[0])
const history = computed(() => activeSession.value.messages)
const ctx = computed(() => activeSession.value.ctx)
const attached = computed(() => activeSession.value.attached)

const input = ref('')
const busy = ref(false)
const step = ref('')

/** 拖入文档先落在输入框（附件 chip），发送时才做本地脱敏并 attach 到会话 */
interface PendingDoc { id: number; name: string; path?: string; bytes?: Uint8Array }
const AGENT_DROP_EXTS = ['docx', 'pdf', 'txt', 'md', 'csv', 'json', 'xml', 'log', 'png', 'jpg', 'jpeg', 'bmp', 'webp', 'xlsx', 'xlsm', 'xls']
const AGENT_DROP_HINT = '支持 Word / PDF / 表格 / 文本 / 图片，可一次拖入多份'
const pendingDocs = ref<PendingDoc[]>([])
const dragging = ref(false)
const dropNotice = ref<{ text: string; error: boolean } | null>(null)
let pendingSeq = 1
let dragDepth = 0
let dropNoticeTimer: number | undefined
let viewActive = true
let disposed = false
let dropToken = 0
let unlistenDrop: (() => void) | null = null

const cfg = ref({ ...DEFAULT_AI_MODEL })
const providerId = ref(matchAiProvider(cfg.value.baseUrl))
const showSettings = ref(false)
const settingsMsg = ref('')
const modelOptions = ref<string[]>([])
/** 用户手动新增的模型，追加在候选列表末尾（随配置持久化） */
const extraModels = ref<string[]>([])
/** 用户移除的模型名，重新拉取/重开弹窗仍保持隐藏（随配置持久化） */
const hiddenModels = ref<string[]>([])
const modelInput = ref('')
const modelQuery = ref('')
const modelsLoading = ref(false)
const testing = ref(false)
const modelsFetchFailed = ref(false)
const currentPreset = computed(() =>
  AI_PROVIDER_PRESETS.find(p => p.id === providerId.value) || AI_PROVIDER_PRESETS[AI_PROVIDER_PRESETS.length - 1])
/** 拉取到的列表优先；未拉取到时用服务商预设的常见模型兜底；末尾拼接手动新增项，剔除已移除项 */
const modelChoices = computed(() => {
  const base = modelOptions.value.length ? modelOptions.value : currentPreset.value.models
  return [...new Set([...base, ...extraModels.value])].filter(m => !hiddenModels.value.includes(m))
})
/** 搜索关键字过滤后的可见模型 */
const visibleModels = computed(() => {
  const q = modelQuery.value.trim().toLowerCase()
  return q ? modelChoices.value.filter(m => m.toLowerCase().includes(q)) : modelChoices.value
})
const modelRadio = ref('')
/**
 * 候选变化时保持选中有效：
 * 已保存的模型若只是暂时不在候选（如重开弹窗、拉取列表尚未回来），补进候选并保持选中；
 * 只有被用户主动移除（hidden）或本来为空时才落到第一项。
 */
function syncModelRadio() {
  const choices = modelChoices.value
  const current = cfg.value.model?.trim() || ''
  if (current && !hiddenModels.value.includes(current)) {
    if (!choices.includes(current)) extraModels.value = [...extraModels.value, current]
    modelRadio.value = current
  } else {
    const next = choices[0] || ''
    cfg.value.model = next
    modelRadio.value = next
  }
}
function chooseModel(v: string) {
  modelRadio.value = v
  cfg.value.model = v
}
/** 添加模型：追加到列表末尾并选中；同名曾被移除则自动恢复 */
function addModel() {
  const name = modelInput.value.trim()
  if (!name) { settingsMsg.value = '请先输入模型名称'; return }
  if (hiddenModels.value.includes(name)) hiddenModels.value = hiddenModels.value.filter(m => m !== name)
  if (!extraModels.value.includes(name) && !modelChoices.value.includes(name)) {
    extraModels.value = [...extraModels.value, name]
  }
  modelInput.value = ''
  chooseModel(name)
  settingsMsg.value = ''
}
/** 移除模型：从候选隐藏；移除的是当前选中项时切到剩余第一项 */
function removeModel(name: string) {
  const rest = modelChoices.value.filter(m => m !== name)
  if (cfg.value.model === name) cfg.value.model = rest[0] || ''
  if (!hiddenModels.value.includes(name)) hiddenModels.value = [...hiddenModels.value, name]
  extraModels.value = extraModels.value.filter(m => m !== name)
  settingsMsg.value = `已移除 ${name}，可重新添加`
}
/** 清空当前模型列表（保留已移除名单），随后可拉取或手动添加 */
function clearModels() {
  cfg.value.model = ''
  modelOptions.value = []
  extraModels.value = []
  modelInput.value = ''
  modelQuery.value = ''
  modelRadio.value = ''
  settingsMsg.value = '已清空模型，可拉取或手动添加'
}
watch(modelChoices, syncModelRadio)
/** 新增/移除结果写回配置，随「保存」一起落盘 */
watch([extraModels, hiddenModels], () => {
  cfg.value.customModels = [...extraModels.value]
  cfg.value.hiddenModels = [...hiddenModels.value]
})
const settingsDialog = ref<HTMLElement | null>(null)
const listEl = ref<HTMLElement | null>(null)
const inputEl = ref<HTMLTextAreaElement | null>(null)

const sessionQuery = ref('')
const collapsedGroups = ref<Set<string>>(new Set())
const showSkillPicker = ref(false)
const skillIndex = ref(0)

function touch() { activeSession.value.updatedAt = Date.now() }

function pushMessage(msg: Omit<DisplayMsg, 'id' | 'time'>) {
  history.value.push({ id: seq++, time: now(), ...msg })
  touch()
}

async function scroll() { await nextTick(); listEl.value?.scrollTo({ top: listEl.value.scrollHeight }) }

/* ---------------- 会话分组 ---------------- */

const sessionGroups = computed(() => {
  const q = sessionQuery.value.trim().toLowerCase()
  const list = sessions.value.filter(s =>
    !q || s.title.toLowerCase().includes(q) || s.file.toLowerCase().includes(q)
      || s.messages.some(m => m.text.toLowerCase().includes(q)))
  const map = new Map<string, AgentSession[]>()
  for (const s of list) {
    const key = s.file || '未关联文件'
    if (!map.has(key)) map.set(key, [])
    map.get(key)!.push(s)
  }
  return [...map.entries()]
    .map(([key, items]) => ({
      key,
      label: key === '未关联文件' ? '未关联文件' : key,
      items: [...items].sort((a, b) => b.updatedAt - a.updatedAt),
    }))
    .sort((a, b) => {
      if (a.key === '未关联文件') return 1
      if (b.key === '未关联文件') return -1
      return b.items[0].updatedAt - a.items[0].updatedAt
    })
})

function toggleGroup(key: string) {
  const next = new Set(collapsedGroups.value)
  if (next.has(key)) next.delete(key)
  else next.add(key)
  collapsedGroups.value = next
}

async function switchSession(id: number) {
  activeSessionId.value = id
  showSkillPicker.value = false
  pendingDocs.value = []
  dropNotice.value = null
  await scroll()
}

function newSession() {
  const s = makeSession()
  sessions.value.push(s)
  activeSessionId.value = s.id
  showSkillPicker.value = false
  input.value = ''
  pendingDocs.value = []
  dropNotice.value = null
}

function deleteSession(id: number) {
  if (sessions.value.length <= 1) return
  const idx = sessions.value.findIndex(s => s.id === id)
  if (idx < 0) return
  sessions.value.splice(idx, 1)
  if (activeSessionId.value === id) {
    activeSessionId.value = sessions.value[Math.max(0, idx - 1)].id
  }
}

/* ---------------- 模型设置 ---------------- */

watch(() => cfg.value.baseUrl, v => {
  const matched = matchAiProvider(v)
  if (matched !== providerId.value) providerId.value = matched
})

async function openSettings() {
  const c = await getModelConfig()
  cfg.value = { ...c }
  providerId.value = matchAiProvider(c.baseUrl)
  if (!cfg.value.model.trim() && currentPreset.value.models.length) cfg.value.model = currentPreset.value.models[0]
  extraModels.value = [...(c.customModels || [])]
  hiddenModels.value = [...(c.hiddenModels || [])]
  modelInput.value = ''
  modelQuery.value = ''
  modelOptions.value = []
  syncModelRadio()
  settingsMsg.value = ''
  modelsFetchFailed.value = false
  showSettings.value = true
  await nextTick()
  settingsDialog.value?.focus()
  void loadModels()
}

function closeSettings() { showSettings.value = false }

/** 切换服务商：填好地址与常见模型；有地址就顺手拉取实时列表 */
function onProviderChange(e?: Event) {
  const id = (e?.target as HTMLSelectElement | undefined)?.value || providerId.value
  const p = AI_PROVIDER_PRESETS.find(x => x.id === id) || currentPreset.value
  cfg.value.baseUrl = p.baseUrl
  modelOptions.value = []
  // 模型列表随服务商切换整体重置：手动新增 / 已移除名单不跨服务商残留
  extraModels.value = []
  hiddenModels.value = []
  modelInput.value = ''
  modelQuery.value = ''
  modelsFetchFailed.value = false
  // 预设服务商默认选中其首个常见模型；自定义不预置任何模型，避免沿用上一服务商的模型
  cfg.value.model = p.models[0] || ''
  modelRadio.value = cfg.value.model
  if (p.baseUrl) {
    void loadModels()
  } else {
    settingsMsg.value = '请填写自定义 API 地址'
  }
}

/** 拉取模型列表，同时完成连接测试；成功后模型改为下拉选择 */
async function loadModels() {
  if (!cfg.value.baseUrl.trim()) {
    modelOptions.value = []
    modelsFetchFailed.value = false
    settingsMsg.value = '请先填写 API 地址'
    return
  }
  if (!cfg.value.apiKey.trim()) {
    modelOptions.value = []
    modelsFetchFailed.value = false
    settingsMsg.value = '请先填写 API Key'
    return
  }
  modelsLoading.value = true
  modelsFetchFailed.value = false
  settingsMsg.value = '正在拉取模型列表…'
  try {
    const r = await fetchModels({ ...cfg.value })
    if (r.ok) {
      modelOptions.value = r.models
      if (!cfg.value.model.trim()) cfg.value.model = r.models[0] || ''
      syncModelRadio()
      settingsMsg.value = r.message
    } else {
      modelOptions.value = []
      modelsFetchFailed.value = true
      syncModelRadio()
      settingsMsg.value = currentPreset.value.models.length
        ? `${r.message}；显示预设模型`
        : r.message
    }
  } catch (e) {
    modelOptions.value = []
    modelsFetchFailed.value = true
    syncModelRadio()
    settingsMsg.value = `拉取失败：${e instanceof Error ? e.message : String(e)}`
  } finally {
    modelsLoading.value = false
  }
}

/** 测试连接：验证当前选中模型能否真正完成一次 chat 调用 */
async function testConnection() {
  if (!cfg.value.model.trim()) { settingsMsg.value = '请先选择或添加模型'; return }
  testing.value = true
  settingsMsg.value = `正在测试 ${cfg.value.model}…`
  try {
    const r = await testModel({ ...cfg.value })
    settingsMsg.value = r.message
  } finally {
    testing.value = false
  }
}

async function saveSettings() {
  if (!cfg.value.model.trim()) {
    settingsMsg.value = '请先选择或添加模型'
    return
  }
  await saveMaskSettings({ ai: { ...cfg.value } })
  settingsMsg.value = '已保存到本机 settings'
}

/* ---------------- 工作文件与模板 ---------------- */

function ensureWorkspaceSession(paths: string[]) {
  const current = activeSession.value
  const reusable = current.title === '自由会话'
    && !current.messages.some(m => m.role === 'user')
    && !current.attached.length
  const name = baseName(paths[0] || '')
  if (reusable) {
    current.title = name
    current.file = name
    return
  }
  const s = makeSession(name, name)
  sessions.value.push(s)
  activeSessionId.value = s.id
}

async function addFiles() {
  const picked = await open({
    multiple: true, title: '上传文档（先本地脱敏）',
    filters: [{ name: '文档与图片', extensions: ['docx', 'pdf', 'txt', 'md', 'csv', 'png', 'jpg', 'jpeg', 'xlsx'] }],
  })
  const paths = Array.isArray(picked) ? picked : picked ? [picked] : []
  if (!paths.length) return
  ensureWorkspaceSession(paths)
  for (const p of paths) {
    try {
      const r = await attachFile(p, ctx.value)
      activeSession.value.secrets.push(...r.secrets)
      activeSession.value.attached.push(r.name)
      pushMessage({
        role: 'system',
        text: `已上传 ${r.name} · 本地脱敏 ${r.secrets.length} 类${r.note ? ' · ' + r.note : ''}`,
      })
    } catch (e) {
      pushMessage({ role: 'system', text: `上传失败：${e instanceof Error ? e.message : String(e)}` })
    }
  }
  await scroll()
}

/* ---------------- 拖入文档：先落到输入框，发送时统一脱敏上传 ---------------- */

function showDropNotice(text: string, error = false): void {
  dropNotice.value = { text, error }
  if (dropNoticeTimer) window.clearTimeout(dropNoticeTimer)
  dropNoticeTimer = window.setTimeout(() => { dropNotice.value = null }, 5000)
}

function clearDropNotice(): void {
  dropNotice.value = null
  if (dropNoticeTimer) window.clearTimeout(dropNoticeTimer)
}

function hasFiles(e: DragEvent): boolean {
  return Array.from(e.dataTransfer?.types ?? []).includes('Files')
}

function onDragEnter(e: DragEvent): void {
  if (!hasFiles(e)) return
  dragDepth++
  dragging.value = true
}

function onDragOver(e: DragEvent): void {
  if (!hasFiles(e)) return
  e.preventDefault()
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
  if (!dragging.value) dragging.value = true
}

function onDragLeave(e: DragEvent): void {
  if (!hasFiles(e) && !dragging.value) return
  dragDepth = Math.max(0, dragDepth - 1)
  if (!dragDepth) dragging.value = false
}

function onDrop(e: DragEvent): void {
  if (!hasFiles(e)) return
  e.preventDefault()
  dragDepth = 0
  dragging.value = false
  const { files, folders } = collectDropped(e.dataTransfer)
  if (folders.length) showDropNotice(foldersNotice(folders), true)
  if (files.length) void addDropped(files)
  else if (!folders.length) showDropNotice('没有拖入文件，请把文档拖到页面添加到输入框', true)
}

/** HTML5 的 File 通常没有磁盘路径，直接读字节；有路径时保留路径供 ingestFile 走编码探测 */
async function addDropped(files: File[]): Promise<void> {
  const usable: PendingDoc[] = []
  const bad: string[] = []
  const empty: string[] = []
  for (const f of files) {
    if (!AGENT_DROP_EXTS.includes(extOfName(f.name))) { bad.push(f.name); continue }
    if (!f.size) { empty.push(f.name); continue }
    const path = (f as File & { path?: string }).path
    if (path) {
      usable.push({ id: pendingSeq++, name: baseName(path), path })
      continue
    }
    try {
      usable.push({ id: pendingSeq++, name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) })
    } catch {
      bad.push(f.name)
    }
  }
  if (bad.length) showDropNotice(`不支持的文件：${listNames(bad)}（${AGENT_DROP_HINT}）`, true)
  else if (empty.length) showDropNotice(`文件是空的，无法添加：${listNames(empty)}`, true)
  else clearDropNotice() // 全部有效：附件 chip 本身就是反馈，清掉可能残留的旧提示
  if (!usable.length) return
  pendingDocs.value.push(...usable)
}

function addDroppedPaths(paths: string[]): void {
  const usable: PendingDoc[] = []
  const bad: string[] = []
  for (const p of paths) {
    if (!AGENT_DROP_EXTS.includes(extOfName(baseName(p)))) { bad.push(baseName(p)); continue }
    usable.push({ id: pendingSeq++, name: baseName(p), path: p })
  }
  if (bad.length) showDropNotice(`不支持的文件：${listNames(bad)}（${AGENT_DROP_HINT}）`, true)
  else clearDropNotice()
  if (!usable.length) return
  pendingDocs.value.push(...usable)
}

function removePending(id: number): void {
  pendingDocs.value = pendingDocs.value.filter(d => d.id !== id)
}

/** 发送前才处理附件：本地 ingest + tokenize，原文不进会话/不出网 */
async function attachPending(): Promise<string[]> {
  const docs = [...pendingDocs.value]
  pendingDocs.value = []
  const names: string[] = []
  for (const d of docs) {
    try {
      let name = d.name
      let secrets: string[]
      let note: string | undefined
      if (d.path) {
        const r = await attachFile(d.path, ctx.value)
        name = r.name
        secrets = r.secrets
        note = r.note
      } else {
        const doc = await ingestBytes(d.name, d.bytes ?? new Uint8Array())
        const t = await tokenize(doc.text)
        secrets = t.secrets
        note = doc.note
        ctx.value.docs.set(doc.name, t.masked)
      }
      activeSession.value.secrets.push(...secrets)
      if (!activeSession.value.attached.includes(name)) activeSession.value.attached.push(name)
      pushMessage({
        role: 'system',
        text: `已添加 ${name} · 本地脱敏 ${secrets.length} 类${note ? ' · ' + note : ''}`,
      })
      names.push(name)
    } catch (e) {
      pushMessage({ role: 'system', text: `添加失败：${d.name}（${e instanceof Error ? e.message : String(e)}）` })
    }
  }
  return names
}

/** 主窗口当前关闭了原生拖放，这里只作兜底；HTML5 拖放是主路径 */
function attachNativeDrop(): void {
  const token = ++dropToken
  void getCurrentWebview().onDragDropEvent((event) => {
    if (!viewActive || disposed) return
    const payload = event.payload
    if (payload.type === 'enter') dragging.value = true
    else if (payload.type === 'leave') dragging.value = false
    else if (payload.type === 'drop') {
      dragging.value = false
      const paths = (payload as { paths?: string[] }).paths ?? []
      if (paths.length) addDroppedPaths(paths)
    }
  }).then((unlisten) => {
    if (disposed || token !== dropToken || unlistenDrop) unlisten()
    else unlistenDrop = unlisten
  }).catch(() => { /* 非 Tauri 环境由 HTML5 拖放兜底 */ })
}

function detachNativeDrop(): void {
  dropToken++
  unlistenDrop?.()
  unlistenDrop = null
}

async function pickTemplate() {
  const picked = await open({
    multiple: false, title: '选择案管导入模板（供工具生成 Excel）',
    filters: [{ name: 'Excel', extensions: ['xlsx'] }],
  })
  if (!picked || typeof picked !== 'string') return
  ctx.value.templatePath = picked
  ctx.value.templateBytes = await readTemplate(picked)
  pushMessage({ role: 'system', text: `模板已载入：${baseName(picked)}` })
  await scroll()
}

async function openOutput(path: string) {
  try { await invoke('app_open_path', { path }) } catch { /* 环境不支持时忽略 */ }
}

/* ---------------- 技能与输入 ---------------- */

const skillQuery = computed(() => {
  if (!input.value.startsWith('/')) return ''
  return input.value.slice(1).split(/\s+/)[0].toLowerCase()
})

const filteredSkills = computed(() => SKILLS.filter(s =>
  !skillQuery.value
  || s.command.slice(1).toLowerCase().includes(skillQuery.value)
  || s.name.toLowerCase().includes(skillQuery.value)))

watch(filteredSkills, () => { skillIndex.value = 0 })
watch(input, v => { if (!v.startsWith('/')) showSkillPicker.value = false })

function openSkillPicker() {
  if (!input.value.startsWith('/')) input.value = '/'
  showSkillPicker.value = true
  skillIndex.value = 0
  nextTick(() => inputEl.value?.focus())
}

function usePrompt(text: string) {
  input.value = text
  showSkillPicker.value = false
  nextTick(() => inputEl.value?.focus())
}

function applySkill(skill: SkillItem) { usePrompt(skill.prompt) }

function moveSkill(delta: number) {
  const n = filteredSkills.value.length
  if (!n) return
  skillIndex.value = (skillIndex.value + delta + n) % n
}

function resolveSkill(raw: string): { text: string; skill?: string } {
  const [head, ...rest] = raw.trim().split(/\s+/)
  const skill = SKILLS.find(s => s.command.toLowerCase() === head?.toLowerCase())
  if (!skill) return { text: raw.trim() }
  const tail = rest.join(' ').trim()
  return { text: tail ? `${skill.prompt}\n补充要求：${tail}` : skill.prompt, skill: skill.id }
}

function onComposerKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape' && showSkillPicker.value) {
    e.preventDefault()
    showSkillPicker.value = false
    return
  }
  // 输入法组合中按回车是「选词」，不能触发发送
  if (e.isComposing || e.keyCode === 229) return
  // Shift+Enter 换行：不拦截，交给 textarea 的默认行为
  if (e.key === 'Enter' && e.shiftKey) return
  // 保留旧的 Ctrl/Cmd+Enter 发送习惯
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
    e.preventDefault()
    void send()
    return
  }
  if (showSkillPicker.value && filteredSkills.value.length) {
    if (e.key === 'ArrowDown') { e.preventDefault(); moveSkill(1); return }
    if (e.key === 'ArrowUp') { e.preventDefault(); moveSkill(-1); return }
    if (e.key === 'Enter') {
      e.preventDefault()
      applySkill(filteredSkills.value[skillIndex.value])
      return
    }
  }
  // 回车发送
  if (e.key === 'Enter') {
    e.preventDefault()
    void send()
  }
}

/* ---------------- 对话 ---------------- */

function docSecrets(): string[] { return activeSession.value.secrets }

async function send() {
  const raw = input.value.trim()
  const hasPending = pendingDocs.value.length > 0
  if ((!raw && !hasPending) || busy.value) return
  const c = await getModelConfig()
  if (!c.baseUrl || !c.apiKey) {
    pushMessage({ role: 'system', text: '请点击右上角「模型设置」填写 API 地址与 Key' })
    await scroll()
    return
  }

  // 附件先落会话：关联工作文件 → 本地 ingest + tokenize（原文只留本机）
  const pendingNames = pendingDocs.value.map(d => d.name)
  if (pendingNames.length) ensureWorkspaceSession(pendingNames)
  const attachedNames = await attachPending()
  const question = raw || `请阅读已添加的文档${attachedNames.length ? `（${attachedNames.join('、')}）` : ''}并总结要点`
  const { text, skill } = resolveSkill(question)

  input.value = ''
  showSkillPicker.value = false
  if (activeSession.value.title === '未命名会话' || activeSession.value.title === '自由会话') {
    const label = raw || attachedNames[0] || '文档会话'
    activeSession.value.title = label.length > 18 ? label.slice(0, 18) + '…' : label
  }

  const t = await tokenize(text)
  const secrets = [...new Set([...t.secrets, ...docSecrets()])]
  assertClean(t.masked, secrets)
  pushMessage({ role: 'user', text: question, skill })

  const work: ChatMessage[] = [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: t.masked },
  ]
  if (skill) {
    work.push({ role: 'system', content: `用户选择了技能 /${skill}，请优先调用对应的本地工具。` })
  }
  if (ctx.value.docs.size) {
    const names = [...ctx.value.docs.keys()].join('、')
    work.push({ role: 'system', content: `当前会话已上传文档：${names}。可用工具 read_document / extract_case_fields 读取。` })
  }

  busy.value = true
  step.value = '准备请求…'
  try {
    const r = await runAgent(work, ctx.value, secrets, (label, detail) => {
      step.value = detail ? `${label} · ${detail}` : label
    })
    if (!r.ok) {
      pushMessage({ role: 'system', text: `调用失败：${r.error}` })
    } else if (r.answer) {
      pushMessage({ role: 'assistant', text: r.answer })
    }
    for (const m of r.messages) {
      if (m.role === 'tool') {
        let display = m.content || ''
        try { display = await detokenize(display) } catch { /* 保持原样 */ }
        pushMessage({ role: 'tool', tool: m.name || 'tool', text: display })
      }
    }
  } catch (e) {
    pushMessage({ role: 'system', text: `错误：${e instanceof Error ? e.message : String(e)}` })
  } finally {
    busy.value = false
    step.value = ''
    await scroll()
  }
}

const canSuggest = computed(() => !history.value.some(m => m.role === 'user' || m.role === 'assistant'))

function onKeydown(e: KeyboardEvent) {
  if (e.key !== 'Escape') return
  if (showSkillPicker.value) { showSkillPicker.value = false; return }
  if (showSettings.value) closeSettings()
}

onMounted(() => {
  window.addEventListener('keydown', onKeydown)
  attachNativeDrop()
})
onActivated(() => { viewActive = true })
onDeactivated(() => {
  viewActive = false
  dragDepth = 0
  dragging.value = false
})
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown)
  disposed = true
  detachNativeDrop()
  if (dropNoticeTimer) window.clearTimeout(dropNoticeTimer)
})
</script>

<template>
<div class="ag" :class="{ 'queue-hidden': props.queueCollapsed, 'tools-hidden': props.toolsCollapsed }"
  :style="{ '--ctx-w': (props.ctxWidth || 250) + 'px', '--tools-w': (props.toolsWidth || 290) + 'px' }"
  @dragenter.stop="onDragEnter" @dragover.stop="onDragOver" @dragleave.stop="onDragLeave" @drop.stop="onDrop">
  <div v-if="dragging" class="ag-drop">
    <div class="ag-drop-glyph"><FilePlus2 :size="30" :stroke-width="1.5" /></div>
    <strong>松开添加到输入框</strong>
    <span>{{ AGENT_DROP_HINT }}</span>
  </div>
  <!-- 左栏：工作文件 / 历史会话 -->
  <aside v-if="!props.queueCollapsed" class="ag-left">
    <div class="side-head">
      <strong>历史会话</strong>
      <button class="icon-btn" title="新建会话" @click="newSession"><Plus :size="15" /></button>
    </div>
    <div class="side-search">
      <Search :size="13" />
      <input v-model="sessionQuery" placeholder="搜索会话或文件" />
    </div>

    <div class="side-scroll">
      <section v-for="group in sessionGroups" :key="group.key" class="session-group">
        <button class="group-head" @click="toggleGroup(group.key)">
          <ChevronRight :size="13" :class="{ expanded: !collapsedGroups.has(group.key) }" />
          <FileText :size="13" />
          <span class="group-name">{{ group.label }}</span>
          <small>{{ group.items.length }}</small>
        </button>
        <div v-if="!collapsedGroups.has(group.key)" class="group-items">
          <div v-for="s in group.items" :key="s.id" class="session-item" :class="{ active: s.id === activeSessionId }"
            role="button" tabindex="0" @click="switchSession(s.id)" @keydown.enter="switchSession(s.id)">
            <div class="session-top">
              <MessageSquare :size="12" />
              <span class="session-title">{{ s.title }}</span>
              <button class="session-del" title="删除会话" @click.stop="deleteSession(s.id)"><Trash2 :size="11" /></button>
            </div>
            <div class="session-meta"><Clock :size="10" /> {{ shortTime(s.updatedAt) }} · {{ s.messages.length }} 条</div>
          </div>
        </div>
      </section>
      <div v-if="!sessionGroups.length" class="side-empty">没有匹配的会话</div>
    </div>

    <div class="side-files">
      <div class="side-subhead">
        <span>当前工作文件</span>
        <button class="icon-btn" title="添加文档" @click="addFiles"><Plus :size="14" /></button>
      </div>
      <div v-if="!attached.length" class="side-empty small">尚未上传文档</div>
      <div v-for="(name, i) in attached" :key="i" class="work-file"><FileText :size="12" /> {{ name }}</div>
    </div>
  </aside>

  <!-- 中栏：对话 -->
  <main class="ag-main">
    <header class="ag-main-head">
      <div class="chat-title">
        <h2><Bot :size="16" /> AI Agent</h2>
        <p>
          <span class="file-chip"><FileText :size="11" /> {{ activeSession.file || '未关联工作文件' }}</span>
          <span>上传先脱敏 · 工具本地执行 · 产物还原生成</span>
        </p>
      </div>
      <div class="ag-head-actions">
        <button class="btn ghost" @click="openSettings"><Settings2 :size="14" /> 模型设置</button>
      </div>
    </header>

    <div class="privacy-banner">
      <ShieldCheck :size="15" />
      <span>出网前强制断言：载荷中若出现任何原文敏感片段，请求会被直接阻断。</span>
    </div>

    <div ref="listEl" class="messages">
      <div v-if="canSuggest" class="suggestions">
        <div class="suggestions-title"><Sparkles :size="13" /> 试试这些技能</div>
        <div class="suggestion-row">
          <button v-for="sk in SKILLS.slice(0, 4)" :key="sk.id" class="suggestion" @click="usePrompt(sk.prompt)">
            <component :is="sk.icon" :size="13" /> {{ sk.name }}
          </button>
        </div>
      </div>

      <div v-for="m in history" :key="m.id" class="msg" :class="m.role">
        <div class="avatar">
          <Bot v-if="m.role === 'assistant'" :size="15" />
          <User v-else-if="m.role === 'user'" :size="15" />
          <Wrench v-else-if="m.role === 'tool'" :size="15" />
          <ShieldCheck v-else :size="15" />
        </div>
        <div class="body">
          <div class="meta">
            <b>{{ m.role === 'assistant' ? '助手' : m.role === 'user' ? '我' : m.tool || (m.role === 'tool' ? '工具' : '系统') }}</b>
            <span v-if="m.skill" class="skill-tag">/{{ m.skill }}</span>
            <span>{{ m.time }}</span>
          </div>
          <div class="text">{{ m.text }}</div>
        </div>
      </div>
      <div v-if="busy" class="msg system thinking">
        <div class="avatar"><LoaderCircle :size="15" class="spin" /></div>
        <div class="body"><div class="text">{{ step || '处理中…' }}</div></div>
      </div>
    </div>

    <div class="composer">
      <div v-if="showSkillPicker" class="skill-menu">
        <div class="skill-menu-head">
          <Command :size="13" /> 技能
          <small>↑↓ 选择 · Enter 插入 · Esc 关闭</small>
        </div>
        <button v-for="(sk, i) in filteredSkills" :key="sk.id" class="skill-option" :class="{ active: i === skillIndex }"
          @mouseenter="skillIndex = i" @click="applySkill(sk)">
          <component :is="sk.icon" :size="14" />
          <span class="skill-option-name">{{ sk.command }}</span>
          <span class="skill-option-desc">{{ sk.name }} · {{ sk.desc }}</span>
        </button>
        <div v-if="!filteredSkills.length" class="skill-empty">没有匹配的技能</div>
      </div>

      <div class="composer-tools">
        <button class="tool-chip" @click="openSkillPicker"><Command :size="13" /> 技能</button>
        <button class="tool-chip" @click="addFiles"><Paperclip :size="13" /> 文档</button>
        <button class="tool-chip" @click="pickTemplate"><FileSpreadsheet :size="13" /> 模板</button>
        <span class="composer-spacer"></span>
        <span class="draft-hint"><CornerDownLeft :size="11" /> Enter 发送 · Shift+Enter 换行</span>
      </div>
      <div v-if="pendingDocs.length" class="pending-docs">
        <span class="pending-label"><Paperclip :size="11" /> 待发送附件</span>
        <span v-for="d in pendingDocs" :key="d.id" class="pending-chip">
          <FileText :size="12" /> <span class="pending-name">{{ d.name }}</span>
          <button class="pending-remove" type="button" :title="`移除 ${d.name}`" @click="removePending(d.id)"><X :size="11" /></button>
        </span>
      </div>
      <div v-if="dropNotice" class="drop-notice" :class="{ error: dropNotice.error }">{{ dropNotice.text }}</div>
      <div class="input-row">
        <textarea ref="inputEl" v-model="input" rows="3"
          placeholder="描述你想做的事，或输入 / 调用技能…（可把文档直接拖到页面）"
          @keydown="onComposerKeydown"></textarea>
        <button class="btn primary send" :disabled="busy || (!input.trim() && !pendingDocs.length)" @click="send"><Send :size="15" /> 发送</button>
      </div>
    </div>
  </main>

  <!-- 右栏：工具、技能与生成文件 -->
  <aside v-if="!props.toolsCollapsed" class="ag-right">
    <div class="side-head"><strong>工具与文件</strong><Wrench :size="14" /></div>
    <div class="right-scroll">
      <section class="right-block">
        <div class="right-title"><Wrench :size="12" /> 可调用工具 <small>本地执行</small></div>
        <button v-for="t in TOOL_META" :key="t.name" class="tool-card" @click="usePrompt(t.prompt)">
          <span class="tool-icon"><component :is="t.icon" :size="13" /></span>
          <span class="tool-copy">
            <b>{{ t.label }}</b>
            <small>{{ t.desc }}</small>
          </span>
        </button>
      </section>

      <section class="right-block">
        <div class="right-title"><Sparkles :size="12" /> 技能 <small>/ 调用</small></div>
        <button v-for="sk in SKILLS" :key="sk.id" class="skill-card" @click="usePrompt(sk.prompt)">
          <span class="skill-icon"><component :is="sk.icon" :size="13" /></span>
          <span class="skill-copy">
            <b>{{ sk.command }} <em>{{ sk.name }}</em></b>
            <small>{{ sk.desc }}</small>
          </span>
        </button>
      </section>

      <section class="right-block">
        <div class="right-title"><FolderOpen :size="12" /> 生成文件 <small>{{ ctx.outputs.length }}</small></div>
        <button class="template-card" @click="pickTemplate">
          <FileSpreadsheet :size="14" />
          <span>
            <b>导入模板</b>
            <small>{{ ctx.templatePath ? baseName(ctx.templatePath) : '未载入模板' }}</small>
          </span>
        </button>
        <div v-if="!ctx.outputs.length" class="right-empty">暂无生成文件</div>
        <button v-for="(p, i) in ctx.outputs" :key="i" class="output-card" @click="openOutput(p)">
          <FileSpreadsheet :size="13" />
          <span>{{ baseName(p) }}</span>
          <ExternalLink :size="11" />
        </button>
      </section>

      <section class="safe-note">
        <ShieldCheck :size="14" />
        <div>文档与输入在出网前均做 token 替换；回复与产物回到本机后自动还原。映射库仅存本机。</div>
      </section>
    </div>
  </aside>

  <!-- 模型设置弹窗 -->
  <div v-if="showSettings" class="settings-overlay">
    <div ref="settingsDialog" class="settings-dialog" role="dialog" aria-modal="true" aria-labelledby="settings-title" tabindex="-1"
      @keydown.esc.stop="closeSettings">
      <header class="settings-head">
        <div>
          <h3 id="settings-title"><Settings2 :size="15" /> 模型设置</h3>
          <p>配置仅保存在本机，不会随对话出网。</p>
        </div>
        <button class="icon-btn" title="关闭" @click="closeSettings"><X :size="15" /></button>
      </header>
      <div class="settings-form">
        <label>服务商
          <select v-model="providerId" @change="onProviderChange">
            <option v-for="p in AI_PROVIDER_PRESETS" :key="p.id" :value="p.id">{{ p.name }}</option>
          </select>
        </label>
        <label>API 地址
          <input v-model="cfg.baseUrl" placeholder="https://api.deepseek.com" autocomplete="off" spellcheck="false" />
        </label>
        <label>API Key
          <input v-model="cfg.apiKey" type="password" placeholder="sk-..." autocomplete="off" spellcheck="false" />
        </label>
        <div class="model-block">
          <span class="model-label">模型</span>
          <div class="model-add-row">
            <input v-model="modelInput" placeholder="输入模型名称，例如 deepseek-chat" autocomplete="off"
              spellcheck="false" @keydown.enter.prevent="addModel" />
            <button class="btn ghost" @click="addModel">添加模型</button>
          </div>
          <div class="model-search-row">
            <Search :size="13" />
            <input v-model="modelQuery" placeholder="搜索模型" autocomplete="off" spellcheck="false" />
            <button v-if="modelQuery" class="model-search-clear" type="button" title="清除搜索" @click="modelQuery = ''">
              <X :size="12" />
            </button>
          </div>
          <div class="model-list-row">
            <div class="model-radio-list">
              <div v-for="m in visibleModels" :key="m" class="model-radio" :class="{ active: modelRadio === m }">
                <input type="radio" name="ai-model" :value="m" :checked="modelRadio === m" @change="chooseModel(m)" />
                <span :title="m" @click="chooseModel(m)">{{ m }}</span>
                <button class="model-remove" type="button" :title="`移除 ${m}`" @click.stop="removeModel(m)">
                  <X :size="12" />
                </button>
              </div>
              <p v-if="!visibleModels.length" class="model-empty">
                {{ modelQuery.trim() ? '没有匹配的模型' : '暂无模型，可拉取或手动添加' }}
              </p>
            </div>
            <div class="model-actions">
              <button class="btn ghost" :disabled="modelsLoading || testing || !cfg.baseUrl.trim()" @click="loadModels">
                {{ modelsLoading ? '拉取中…' : (modelChoices.length ? '重新拉取' : '拉取模型') }}
              </button>
              <button class="btn ghost" :disabled="modelsLoading || testing || !modelChoices.length" @click="clearModels">
                清空模型
              </button>
            </div>
          </div>
        </div>
      </div>
      <footer class="settings-footer">
        <span v-if="settingsMsg" class="settings-msg">{{ settingsMsg }}</span>
        <div class="settings-actions">
          <button class="btn ghost" :disabled="modelsLoading || testing || !cfg.model.trim()" @click="testConnection">
            {{ testing ? '测试中…' : '测试连接' }}
          </button>
          <button class="btn primary" @click="saveSettings"><Check :size="14" /> 保存</button>
        </div>
      </footer>
    </div>
  </div>
</div>
</template>

<style scoped>
.ag { position: relative; display: flex; height: 100%; min-height: 0; background: var(--bg); }
.ag.queue-hidden .ag-left, .ag.tools-hidden .ag-right { display: none; }
.ag-drop { position: absolute; inset: 0; z-index: 60; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 12px; background: rgba(212,222,235,.92); backdrop-filter: blur(3px); pointer-events: none; animation: ag-fade .16s ease-out; }
.ag-drop-glyph { width: 62px; height: 62px; display: grid; place-items: center; border-radius: 18px; background: #fff; color: var(--accent); box-shadow: 0 14px 30px rgba(15,23,42,.13); }
.ag-drop strong { font-size: 15px; color: #1f3b52; }
.ag-drop span { font-size: 11px; color: var(--muted); }
@keyframes ag-fade { from { opacity: 0; } to { opacity: 1; } }

/* ---------- 侧栏通用 ---------- */
.ag-left, .ag-right { flex: none; display: flex; flex-direction: column; min-height: 0; background: var(--panel); }
.ag-left { width: var(--ctx-w); border-right: 1px solid var(--border); }
.ag-right { width: var(--tools-w); border-left: 1px solid var(--border); }
.side-head { flex: none; height: 42px; display: flex; align-items: center; justify-content: space-between; padding: 0 12px; border-bottom: 1px solid var(--border); font-size: 12px; }
.side-head strong { display: flex; align-items: center; gap: 6px; font-weight: 600; }
.icon-btn { display: inline-grid; place-items: center; width: 24px; height: 24px; border: none; border-radius: 6px; background: transparent; color: var(--muted); }
.icon-btn:hover { background: var(--accent-soft); color: var(--accent); }
.side-scroll, .right-scroll { flex: 1; min-height: 0; overflow-y: auto; padding: 10px; }
.side-search { flex: none; display: flex; align-items: center; gap: 6px; margin: 10px 10px 2px; padding: 0 8px; border: 1px solid var(--border); border-radius: 7px; color: var(--muted); background: var(--panel-alt); }
.side-search input { flex: 1; min-width: 0; border: none; background: transparent; padding: 7px 0; font-size: 11px; outline: none; }
.side-scroll { padding-top: 6px; }

/* 左栏分组 */
.session-group { margin-bottom: 8px; }
.group-head { width: 100%; display: flex; align-items: center; gap: 6px; padding: 6px; border: none; background: transparent; color: var(--muted); font-size: 11px; text-align: left; border-radius: 6px; }
.group-head:hover { background: var(--panel-alt); }
.group-head svg:first-child { transition: transform .15s; }
.group-head svg.expanded { transform: rotate(90deg); }
.group-name { flex: 1; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; color: var(--text); }
.group-head small { color: var(--muted); font-size: 10px; }
.group-items { padding: 2px 0 4px 10px; }
.session-item { padding: 8px 9px; border-radius: 7px; border: 1px solid transparent; cursor: pointer; }
.session-item:hover { background: var(--panel-alt); }
.session-item.active { background: var(--accent-soft); border-color: #cfe2ee; }
.session-top { display: flex; align-items: center; gap: 5px; color: var(--accent); }
.session-title { flex: 1; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; font-size: 12px; color: var(--text); }
.session-del { border: none; background: transparent; color: var(--muted); padding: 1px; opacity: 0; }
.session-item:hover .session-del { opacity: 1; }
.session-del:hover { color: var(--red); }
.session-meta { display: flex; align-items: center; gap: 4px; margin-top: 4px; padding-left: 17px; font-size: 10px; color: var(--muted); }
.side-empty { padding: 14px 8px; text-align: center; font-size: 11px; color: var(--muted); }
.side-empty.small { padding: 6px 2px; text-align: left; }
.side-files { flex: none; border-top: 1px solid var(--border); padding: 10px 12px 12px; background: var(--panel-alt); }
.side-subhead { display: flex; align-items: center; justify-content: space-between; font-size: 11px; color: var(--muted); margin-bottom: 6px; }
.work-file { display: flex; align-items: center; gap: 5px; padding: 5px 7px; margin-top: 4px; background: #fff; border: 1px solid var(--border); border-radius: 6px; font-size: 11px; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }

/* 中栏 */
.ag-main { flex: 1; min-width: 0; min-height: 0; display: flex; flex-direction: column; padding: 14px 16px 12px; }
.ag-main-head { display: flex; justify-content: space-between; align-items: flex-start; flex: none; margin-bottom: 10px; }
.ag-main-head h2 { display: flex; align-items: center; gap: 8px; font-size: 16px; font-weight: 500; margin: 0 0 5px; }
.ag-main-head p { display: flex; align-items: center; gap: 8px; margin: 0; color: var(--muted); font-size: 11px; }
.file-chip { display: inline-flex; align-items: center; gap: 4px; max-width: 260px; padding: 2px 7px; background: var(--accent-soft); color: var(--accent); border-radius: 999px; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.ag-head-actions { display: flex; gap: 8px; }
.btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; padding: 7px 11px; border-radius: 6px; border: 1px solid var(--border); background: #fff; font-size: 12px; }
.btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
.btn.ghost:hover { background: var(--accent-soft); }
.privacy-banner { display: flex; align-items: center; gap: 8px; background: var(--accent-soft); color: var(--accent); border-radius: 8px; padding: 8px 12px; font-size: 11px; margin-bottom: 10px; flex: none; }
.messages { flex: 1; overflow-y: auto; display: flex; flex-direction: column; gap: 12px; padding: 2px 4px 2px 2px; }
.suggestions { align-self: flex-start; width: 100%; max-width: 680px; background: #fff; border: 1px dashed var(--border-strong); border-radius: 10px; padding: 11px 12px; }
.suggestions-title { display: flex; align-items: center; gap: 6px; font-size: 11px; color: var(--muted); margin-bottom: 8px; }
.suggestion-row { display: flex; flex-wrap: wrap; gap: 7px; }
.suggestion { display: inline-flex; align-items: center; gap: 5px; padding: 5px 9px; border: 1px solid var(--border); border-radius: 999px; background: var(--panel-alt); color: var(--accent); font-size: 11px; }
.suggestion:hover { background: var(--accent-soft); }
.msg { display: flex; gap: 10px; max-width: 88%; }
.msg.user { align-self: flex-end; flex-direction: row-reverse; }
.msg .avatar { width: 28px; height: 28px; border-radius: 8px; background: var(--accent-soft); color: var(--accent); display: grid; place-items: center; flex: none; }
.msg.assistant .avatar { background: var(--accent); color: #fff; }
.msg.tool .avatar { background: #eef2ff; color: #4f46e5; }
.msg .body { background: #fff; border: 1px solid var(--border); border-radius: 10px; padding: 9px 12px; min-width: 0; box-shadow: 0 1px 2px rgba(15, 23, 42, .03); }
.msg.user .body { background: var(--accent); color: #fff; border-color: var(--accent); }
.msg .meta { display: flex; gap: 8px; align-items: baseline; font-size: 11px; margin-bottom: 5px; color: var(--muted); }
.msg.user .meta { color: rgba(255,255,255,.8); }
.msg .meta b { font-weight: 500; }
.skill-tag { padding: 1px 5px; background: rgba(53,111,150,.14); color: var(--accent); border-radius: 4px; font-size: 10px; }
.msg.user .skill-tag { background: rgba(255,255,255,.2); color: #fff; }
.msg .text { font-size: 13px; line-height: 1.7; white-space: pre-wrap; word-break: break-word; }
.msg.system { max-width: 100%; }
.msg.system .body { background: var(--panel-alt); border-style: dashed; font-size: 12px; color: var(--muted); box-shadow: none; }
.msg.tool .body { background: #f8faff; border-color: #dbe4ff; }
.msg.thinking .text { color: var(--accent); }
.spin { animation: spin 1.1s linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }

/* 输入区 */
.composer { position: relative; flex: none; margin-top: 10px; background: #fff; border: 1px solid var(--border); border-radius: 12px; padding: 8px 10px 10px; box-shadow: 0 2px 10px rgba(15, 23, 42, .04); }
.composer-tools { display: flex; align-items: center; gap: 6px; margin-bottom: 6px; }
.pending-docs { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-bottom: 6px; padding: 5px 7px; border: 1px dashed var(--border-strong); border-radius: 8px; background: var(--panel-alt); }
.pending-label { display: inline-flex; align-items: center; gap: 4px; font-size: 10px; color: var(--muted); }
.pending-chip { display: inline-flex; align-items: center; gap: 4px; max-width: 240px; padding: 3px 5px 3px 7px; border: 1px solid #cfe2ee; border-radius: 999px; background: #fff; color: var(--accent); font-size: 11px; }
.pending-name { min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.pending-remove { display: inline-grid; place-items: center; width: 16px; height: 16px; padding: 0; border: none; border-radius: 50%; background: transparent; color: var(--muted); }
.pending-remove:hover { background: var(--accent-soft); color: var(--red); }
.drop-notice { margin-bottom: 6px; padding: 5px 8px; border-radius: 6px; background: var(--accent-soft); color: var(--accent); font-size: 11px; line-height: 1.5; }
.drop-notice.error { background: #fff1f0; color: var(--red); }
.tool-chip { display: inline-flex; align-items: center; gap: 4px; padding: 4px 8px; border: 1px solid var(--border); border-radius: 999px; background: var(--panel-alt); color: var(--muted); font-size: 11px; }
.tool-chip:hover { background: var(--accent-soft); color: var(--accent); border-color: #cfe2ee; }
.composer-spacer { flex: 1; }
.draft-hint { display: inline-flex; align-items: center; gap: 4px; font-size: 10px; color: var(--muted); }
.input-row { display: flex; gap: 8px; align-items: flex-end; }
.input-row textarea { flex: 1; resize: none; border: none; padding: 6px 4px; font-size: 13px; line-height: 1.6; }
.input-row textarea:focus { border: none; }
.send { height: 36px; min-width: 82px; }
.skill-menu { position: absolute; left: 10px; right: 10px; bottom: calc(100% + 8px); z-index: 20; max-height: 310px; overflow-y: auto; padding: 6px; background: #fff; border: 1px solid var(--border); border-radius: 10px; box-shadow: 0 12px 30px rgba(15, 23, 42, .14); }
.skill-menu-head { display: flex; align-items: center; gap: 6px; padding: 6px 8px; font-size: 11px; color: var(--muted); border-bottom: 1px solid var(--border); }
.skill-menu-head small { margin-left: auto; font-size: 10px; }
.skill-option { width: 100%; display: flex; align-items: center; gap: 8px; padding: 7px 8px; border: none; border-radius: 6px; background: transparent; text-align: left; color: var(--accent); }
.skill-option.active { background: var(--accent-soft); }
.skill-option-name { font-size: 12px; font-weight: 500; color: var(--text); }
.skill-option-desc { flex: 1; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; font-size: 11px; color: var(--muted); }
.skill-empty { padding: 14px; text-align: center; font-size: 11px; color: var(--muted); }

/* 右栏 */
.right-block { margin-bottom: 14px; }
.right-title { display: flex; align-items: center; gap: 5px; padding: 0 2px 7px; font-size: 11px; color: var(--muted); }
.right-title small { margin-left: auto; font-size: 10px; color: var(--accent); }
.tool-card, .skill-card, .template-card, .output-card { width: 100%; display: flex; align-items: center; gap: 8px; padding: 8px; margin-bottom: 6px; border: 1px solid var(--border); border-radius: 8px; background: #fff; text-align: left; }
.tool-card:hover, .skill-card:hover, .output-card:hover { background: var(--accent-soft); border-color: #cfe2ee; }
.tool-icon, .skill-icon { width: 24px; height: 24px; display: grid; place-items: center; flex: none; border-radius: 6px; background: var(--accent-soft); color: var(--accent); }
.tool-copy, .skill-copy { min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.tool-copy b, .skill-copy b { font-size: 11px; font-weight: 500; color: var(--text); }
.tool-copy small, .skill-copy small { font-size: 10px; color: var(--muted); line-height: 1.4; }
.skill-copy em { font-style: normal; color: var(--muted); font-weight: 400; margin-left: 3px; }
.template-card { border-style: dashed; background: var(--panel-alt); }
.template-card b { display: block; font-size: 11px; font-weight: 500; }
.template-card small { display: block; font-size: 10px; color: var(--muted); margin-top: 2px; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; max-width: 180px; }
.output-card span { flex: 1; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; font-size: 11px; }
.right-empty { padding: 10px; text-align: center; font-size: 11px; color: var(--muted); border: 1px dashed var(--border); border-radius: 8px; }
.safe-note { display: flex; gap: 7px; align-items: flex-start; padding: 9px; background: #f0faf5; border: 1px solid #cfeadd; border-radius: 8px; color: var(--green); font-size: 10px; line-height: 1.6; }

/* 设置弹窗 */
.settings-overlay { position: fixed; inset: 0; z-index: 1000; display: grid; place-items: center; padding: 20px; background: rgba(15, 23, 42, .38); backdrop-filter: blur(2px); }
.settings-dialog { width: min(520px, 100%); max-height: calc(100vh - 40px); overflow: auto; background: var(--panel); border: 1px solid var(--border); border-radius: 12px; box-shadow: 0 18px 50px rgba(15, 23, 42, .22); outline: none; }
.settings-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; padding: 16px 18px 13px; border-bottom: 1px solid var(--border); background: var(--panel-alt); }
.settings-head h3 { display: flex; align-items: center; gap: 7px; margin: 0 0 4px; font-size: 14px; font-weight: 600; color: var(--text); }
.settings-head p { margin: 0; font-size: 11px; color: var(--muted); }
.settings-form { padding: 16px 18px; display: flex; flex-direction: column; gap: 14px; }
.settings-form label { display: flex; flex-direction: column; gap: 6px; font-size: 11px; color: var(--muted); }
.settings-form input, .settings-form select { width: 100%; }
.model-block { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.model-label { font-size: 11px; color: var(--muted); }
.model-add-row { display: flex; gap: 8px; min-width: 0; }
.model-add-row input { flex: 1; width: auto; min-width: 0; }
.model-add-row .btn { flex: none; white-space: nowrap; }
.model-list-row { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: start; gap: 10px; }
.model-radio-list { max-height: 132px; overflow-y: auto; padding: 6px; border: 1px solid var(--border); border-radius: 6px; background: #fff; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 2px 8px; }
.model-radio { display: flex; align-items: center; gap: 6px; min-width: 0; padding: 3px 2px; border-radius: 4px; font-size: 11px; color: var(--text); cursor: pointer; }
.model-radio:hover { background: var(--accent-soft); }
.model-radio.active { background: var(--accent-soft); }
.model-radio input { width: 14px; height: 14px; flex: none; margin: 0; accent-color: var(--accent); }
.model-radio span { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.model-remove { flex: none; display: inline-flex; align-items: center; justify-content: center; width: 17px; height: 17px; padding: 0; border: 0; border-radius: 3px; background: transparent; color: var(--muted); cursor: pointer; opacity: .45; }
.model-radio:hover .model-remove, .model-radio.active .model-remove { opacity: 1; }
.model-remove:hover { background: var(--accent); color: #fff; }
.model-empty { grid-column: 1 / -1; margin: 0; padding: 6px 2px; font-size: 11px; color: var(--muted); }
.model-search-row { position: relative; display: flex; align-items: center; min-width: 0; }
.model-search-row > svg { position: absolute; left: 9px; color: var(--muted); pointer-events: none; }
.model-search-row input { padding-left: 28px; padding-right: 28px; font-size: 11px; }
.model-search-clear { position: absolute; right: 6px; display: inline-flex; align-items: center; justify-content: center; width: 18px; height: 18px; padding: 0; border: 0; border-radius: 3px; background: transparent; color: var(--muted); cursor: pointer; }
.model-search-clear:hover { background: var(--accent-soft); color: var(--text); }
.model-actions { display: flex; flex-direction: column; gap: 6px; flex: none; }
.model-actions .btn { white-space: nowrap; }
.settings-footer { display: flex; justify-content: flex-end; align-items: center; gap: 12px; padding: 12px 18px; border-top: 1px solid var(--border); background: var(--panel-alt); min-width: 0; }
.settings-actions { display: flex; gap: 8px; flex: none; }
.settings-actions .btn { white-space: nowrap; }
.settings-msg { flex: 1; min-width: 0; word-break: break-word; font-size: 11px; line-height: 1.5; color: var(--accent); }
</style>
