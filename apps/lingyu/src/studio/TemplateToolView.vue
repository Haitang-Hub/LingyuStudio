<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { open, save } from '@tauri-apps/plugin-dialog'
import { emit } from '@tauri-apps/api/event'
import {
  AlertCircle, CheckCircle2, FileText,
  Plus, Search, ShieldCheck, Trash2, UploadCloud,
} from 'lucide-vue-next'
import {
  maskFile, readBytes, readText, writeBytes, writeTemp,
} from '@lingyu/mask-core'
import { EVENT } from '@lingyu/shared'
import { ensureStore, maskStore } from './mask-actions'
import { collectDropped, extOfName, foldersNotice, listNames } from './dropFiles'
import {
  COMMON_HEAD, COMMON_TAIL, PARTY_TYPE_LABELS, agentKeys, agentLabels, emptyPartyMeta, extractDocxTemplateFields,
  fillDocxTemplate, inferPartyMeta, isLongField, labelsForParty, nextPartyKey, parseDecodedFields,
  partyKeys,
  type PartyMeta, type PartyRole, type PartyType,
} from './doc-template'
import salesTemplateUrl from './assets/mediation-sales.docx?url'
import loanTemplateUrl from './assets/mediation-loan.docx?url'

type TemplateKind = 'sales' | 'loan'

const props = defineProps<{
  /** 由提取页导出要素模板后带入的数据：token 变化即视为新一次带入 */
  seed?: { token: number; text: string; fileName: string } | null
}>()

interface PartyView {
  key: string
  type: PartyType
  fields: string[]
}

interface AgentView {
  key: string
  side: PartyRole
  fields: string[]
}

const PARTY_TYPES: PartyType[] = ['person', 'individual', 'company']
const TEMPLATE_OPTIONS: Array<{ key: TemplateKind; label: string; multiplier: string }> = [
  { key: 'sales', label: '买卖合同', multiplier: '1.5' },
  { key: 'loan', label: '民间借贷', multiplier: '4' },
]
const PARTY_PLACEHOLDER_RE = /^(申请人|被申请人|经营者|法人|代理人)\d+/

const templateKind = ref<TemplateKind>('sales')
const interestMultiplier = ref('1.5')
const templates = ref<Record<TemplateKind, Uint8Array | null>>({ sales: null, loan: null })
const templateBytes = computed(() => templates.value[templateKind.value])
const templateLabel = computed(() => TEMPLATE_OPTIONS.find((o) => o.key === templateKind.value)?.label || '')
const values = ref<Record<string, string>>({})
const partyMeta = ref<PartyMeta>(emptyPartyMeta())
const dataFileName = ref('')
const query = ref('')
const filter = ref<'all' | 'unfilled' | 'filled'>('all')
const busy = ref('')
const notice = ref<{ text: string; kind: 'ok' | 'error' } | null>(null)
const dragging = ref(false)
let dragDepth = 0

const applicantViews = computed<PartyView[]>(() =>
  partyKeys(partyMeta.value, 'applicant').map((key) => ({
    key, type: partyMeta.value.types[key] || 'person',
    fields: labelsForParty(key, partyMeta.value.types[key] || 'person', partyMeta.value),
  })),
)
const respondentViews = computed<PartyView[]>(() =>
  partyKeys(partyMeta.value, 'respondent').map((key) => ({
    key, type: partyMeta.value.types[key] || 'person',
    fields: labelsForParty(key, partyMeta.value.types[key] || 'person', partyMeta.value),
  })),
)
const agentViews = computed<AgentView[]>(() =>
  agentKeys(partyMeta.value).map((key) => ({
    key, side: partyMeta.value.agents[key] || 'applicant', fields: agentLabels(key),
  })),
)
/** 当前文书模板中的非当事人专用占位符（如标的物、借款日期、律师费等），自动作为补充字段 */
const templateExtraFields = computed<string[]>(() => {
  const bytes = templateBytes.value
  if (!bytes) return []
  const known = new Set<string>([...COMMON_HEAD, ...COMMON_TAIL])
  return extractDocxTemplateFields(bytes).filter((label) => !known.has(label) && !PARTY_PLACEHOLDER_RE.test(label))
})
const extraLabels = computed(() => {
  const known = new Set<string>([
    ...COMMON_HEAD, ...COMMON_TAIL, ...templateExtraFields.value,
    ...applicantViews.value.flatMap((p) => p.fields),
    ...respondentViews.value.flatMap((p) => p.fields),
    ...agentViews.value.flatMap((a) => a.fields),
    ...agentKeys(partyMeta.value).map((k) => `${k}归属`),
  ])
  return Object.keys(values.value).filter((label) => !known.has(label))
})
const allLabels = computed(() => [
  ...COMMON_HEAD, ...COMMON_TAIL, ...templateExtraFields.value,
  ...applicantViews.value.flatMap((p) => p.fields),
  ...respondentViews.value.flatMap((p) => p.fields),
  ...agentViews.value.flatMap((a) => a.fields),
  ...extraLabels.value,
])
const filledCount = computed(() => allLabels.value.filter((label) => values.value[label]?.trim()).length)
const totalCount = computed(() => allLabels.value.length)
const progress = computed(() => (totalCount.value ? Math.round((filledCount.value / totalCount.value) * 100) : 0))
const unfilledCount = computed(() => totalCount.value - filledCount.value)
const canDownload = computed(() => Boolean(templateBytes.value && filledCount.value && !busy.value))

function isVisible(label: string): boolean {
  const value = values.value[label] || ''
  if (filter.value === 'filled' && !value.trim()) return false
  if (filter.value === 'unfilled' && value.trim()) return false
  const key = query.value.trim().toLowerCase()
  return !key || label.toLowerCase().includes(key) || value.toLowerCase().includes(key)
}

/** 展示用短字段名：申请人1姓名 → 姓名，经营者1身份证 → 经营者身份证 */
function shortLabel(label: string): string {
  return label.replace(/^(申请人|被申请人|经营者|法人|代理人)\d+/, (m, role: string) =>
    /^(经营者|法人|代理人)$/.test(role) ? role : '',
  )
}

function message(text: string, kind: 'ok' | 'error' = 'ok'): void {
  notice.value = { text, kind }
}

function stemOf(name: string): string {
  return (name.split(/[\\/]/).pop() || name)
    .replace(/\.[^.]+$/, '')
    .replace(/[-_](调解要素采集|解码|基础稿|屏蔽)$/, '')
}

function defaultMultiplier(kind: TemplateKind): string {
  return TEMPLATE_OPTIONS.find((opt) => opt.key === kind)?.multiplier || '1.5'
}

function detectTemplateKind(caseType: string): TemplateKind | null {
  if (/借贷|借款/.test(caseType)) return 'loan'
  if (/买卖|货款/.test(caseType)) return 'sales'
  return null
}

function switchTemplate(kind: TemplateKind): void {
  if (busy.value || kind === templateKind.value) return
  templateKind.value = kind
  interestMultiplier.value = defaultMultiplier(kind)
  message(`已切换到${TEMPLATE_OPTIONS.find((opt) => opt.key === kind)?.label}模板，后续利息默认 ${interestMultiplier.value} 倍`)
}

/** 文档命名：申请人诉被申请人（多人用顿号连接） */
function documentBaseName(): string {
  const get = (label: string): string => String(values.value[label] ?? '').trim()
  const applicants = partyKeys(partyMeta.value, 'applicant').map((k) => get(`${k}姓名`)).filter(Boolean)
  const respondents = partyKeys(partyMeta.value, 'respondent').map((k) => get(`${k}姓名`)).filter(Boolean)
  const name = `${applicants.join('、') || '申请人'}诉${respondents.join('、') || '被申请人'}`
    .replace(/[\\/:*?"<>|\r\n]/g, '')
  return name || '调解文书'
}

function setType(key: string, type: PartyType): void {
  partyMeta.value = { ...partyMeta.value, types: { ...partyMeta.value.types, [key]: type } }
}

function addParty(role: PartyRole): void {
  const key = nextPartyKey(partyMeta.value, role)
  partyMeta.value = { ...partyMeta.value, types: { ...partyMeta.value.types, [key]: 'person' } }
  message(`已添加${role === 'applicant' ? '申请人' : '被申请人'}${key.replace(/\D/g, '')}，请选择主体类型并填写信息`)
}

function removeParty(key: string): void {
  const siblings = partyKeys(partyMeta.value, key.startsWith('被申请人') ? 'respondent' : 'applicant')
  if (siblings.length <= 1) return
  const removedFields = labelsForParty(key, partyMeta.value.types[key] || 'person', partyMeta.value)
  const nextMeta = { ...partyMeta.value, types: { ...partyMeta.value.types }, auxOwner: { ...partyMeta.value.auxOwner } }
  delete nextMeta.types[key]
  for (const [aux, owner] of Object.entries(nextMeta.auxOwner)) {
    if (owner === key) delete nextMeta.auxOwner[aux]
  }
  partyMeta.value = nextMeta
  const nextValues = { ...values.value }
  for (const label of removedFields) delete nextValues[label]
  values.value = nextValues
}

function addAgent(): void {
  const max = agentKeys(partyMeta.value).reduce((m, k) => Math.max(m, Number(k.replace(/\D/g, '')) || 0), 0)
  const key = `代理人${max + 1}`
  partyMeta.value = {
    ...partyMeta.value,
    agents: { ...partyMeta.value.agents, [key]: 'applicant' },
  }
  values.value = { ...values.value, [`${key}归属`]: '申请人' }
  message(`已添加${key}（律师），可选择代理申请人方或被申请人方`)
}

function setAgentSide(key: string, side: PartyRole): void {
  partyMeta.value = {
    ...partyMeta.value,
    agents: { ...partyMeta.value.agents, [key]: side },
  }
  values.value = { ...values.value, [`${key}归属`]: side === 'applicant' ? '申请人' : '被申请人' }
}

function removeAgent(key: string): void {
  const nextAgents = { ...partyMeta.value.agents }
  delete nextAgents[key]
  partyMeta.value = { ...partyMeta.value, agents: nextAgents }
  const nextValues = { ...values.value }
  for (const label of [...agentLabels(key), `${key}归属`]) delete nextValues[label]
  values.value = nextValues
}

function applyDecodedText(text: string, fileName: string, replace = false): string {
  const fields = parseDecodedFields(text)
  if (!fields.length) throw new Error('没有识别到「字段：值」内容')
  const flat: Record<string, string> = replace ? {} : { ...values.value }
  for (const field of fields) flat[field.label] = field.value
  values.value = flat
  partyMeta.value = inferPartyMeta(fields.map((field) => field.label), flat)
  dataFileName.value = stemOf(fileName)
  const detected = detectTemplateKind(String(flat['案由'] || ''))
  if (detected) {
    templateKind.value = detected
    interestMultiplier.value = defaultMultiplier(detected)
  }
  const matched = fields.filter((field) => allLabels.value.includes(field.label)).length
  const suffix = detected ? `，已匹配${TEMPLATE_OPTIONS.find((opt) => opt.key === detected)?.label}模板` : ''
  return `已带入 ${fields.length} 项调解要素（匹配 ${matched} 项）${suffix}，可继续修改`
}

/* ---------------- 从提取页带入要素模板 ---------------- */
let templatesReady = false
let appliedSeedToken = 0

/** 应用提取页带入的要素内容（整份替换，避免上一份案件的残留字段混入） */
function applySeed(): void {
  const seed = props.seed
  if (!seed || seed.token === appliedSeedToken || !templatesReady) return
  appliedSeedToken = seed.token
  try {
    const note = applyDecodedText(seed.text, seed.fileName, true)
    message(`已从「提取」页带入要素模板：${note}`)
  } catch (e) {
    message(e instanceof Error ? e.message : String(e), 'error')
  }
}

watch(() => props.seed, applySeed)

async function openDataPicker(): Promise<void> {
  if (busy.value) return
  const picked = await open({
    multiple: false,
    title: '上传调解要素采集 TXT',
    filters: [{ name: '调解要素采集文本', extensions: ['txt'] }],
  })
  if (!picked || Array.isArray(picked)) return
  busy.value = '正在读取解码数据…'
  try {
    const result = await readText(picked)
    message(applyDecodedText(result.text, picked))
  } catch (e) {
    message(e instanceof Error ? e.message : String(e), 'error')
  } finally {
    busy.value = ''
  }
}

/* ---------------- 拖放导入解码 TXT ---------------- */

function hasFiles(e: DragEvent): boolean {
  return Array.from(e.dataTransfer?.types ?? []).includes('Files')
}

function onDragEnter(e: DragEvent): void {
  if (!hasFiles(e)) return
  e.preventDefault()
  e.stopPropagation()
  dragDepth++
  dragging.value = true
}

function onDragOver(e: DragEvent): void {
  if (!hasFiles(e)) return
  e.preventDefault()
  e.stopPropagation()
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
  dragging.value = true
}

function onDragLeave(e: DragEvent): void {
  if (!hasFiles(e) && !dragging.value) return
  dragDepth = Math.max(0, dragDepth - 1)
  if (!dragDepth) dragging.value = false
}

function onDrop(e: DragEvent): void {
  if (!hasFiles(e)) return
  e.preventDefault()
  e.stopPropagation()
  dragDepth = 0
  dragging.value = false
  const { files, folders } = collectDropped(e.dataTransfer)
  if (folders.length) message(foldersNotice(folders), 'error')
  if (files.length) void importDroppedFiles(files)
  else if (!folders.length) message('没有拖入文件，请拖入调解要素采集 TXT', 'error')
}

async function importDroppedFiles(files: File[]): Promise<void> {
  if (busy.value) return
  const txts = files.filter((f) => extOfName(f.name) === 'txt')
  const bad = files.filter((f) => extOfName(f.name) !== 'txt').map((f) => f.name)
  if (!txts.length) {
    message(`仅支持拖入调解要素采集 TXT${bad.length ? `，已忽略：${listNames(bad)}` : ''}`, 'error')
    return
  }
  busy.value = '正在读取解码文件…'
  const notes: string[] = []
  try {
    for (const file of txts) {
      const path = (file as File & { path?: string }).path
      const text = path ? (await readText(path)).text : await file.text()
      notes.push(applyDecodedText(text, file.name))
    }
    if (bad.length) notes.push(`已忽略不支持的文件：${listNames(bad)}`)
    message(notes.join('；'))
  } catch (e) {
    message(e instanceof Error ? e.message : String(e), 'error')
  } finally {
    busy.value = ''
  }
}

function setField(label: string, event: Event): void {
  values.value[label] = (event.target as HTMLInputElement | HTMLTextAreaElement).value
}

function clearFields(): void {
  values.value = {}
  partyMeta.value = emptyPartyMeta()
  dataFileName.value = ''
  query.value = ''
  filter.value = 'all'
  message('已清空填写内容，可拖入调解要素采集 TXT 或直接手动填写')
}

/** 下载替换后的 DOCX：普通版为字段填充文书，屏蔽版经本机脱敏引擎生成并与屏蔽稿共用映射库 */
async function downloadDocument(kind: 'plain' | 'masked'): Promise<void> {
  if (!templateBytes.value || !canDownload.value) return
  busy.value = '正在生成替换后的文书…'
  try {
    const multiplier = interestMultiplier.value.trim() || defaultMultiplier(templateKind.value)
    const result = fillDocxTemplate(templateBytes.value, values.value, partyMeta.value, {
      interestMultiplier: multiplier,
    })
    if (!result.replacements) throw new Error('没有可写入的字段，请检查填写内容')
    const stem = documentBaseName()
    const target = await save({
      title: kind === 'masked' ? '保存屏蔽版文书（DOCX）' : '保存普通版文书（DOCX）',
      defaultPath: `${stem}${kind === 'masked' ? '-屏蔽' : ''}.docx`,
      filters: [{ name: 'Word 文档', extensions: ['docx'] }],
    })
    if (!target) return
    let output = result.bytes
    let maskedCount = 0
    if (kind === 'masked') {
      await ensureStore()
      const temp = await writeTemp(result.bytes, 'docx')
      const masked = await maskFile(
        temp, maskStore.vault, maskStore.settings.toggles, undefined, undefined,
        { strictResidual: !!maskStore.settings.strictResidual, maskStyle: 'generic' },
      )
      if (!masked.ok) throw new Error(`屏蔽版生成失败：${masked.reason || '未知原因'}`)
      maskedCount = masked.count || 0
      if (masked.skipped !== 'no-pii') output = await readBytes(masked.path)
      if (maskedCount > 0) {
        await maskStore.persistVault()
        await emit(EVENT.VAULT_CHANGED, { size: maskStore.vault.size })
      }
    }
    await writeBytes(target, output)
    message(
      kind === 'masked'
        ? `已保存屏蔽版文书：屏蔽 ${maskedCount} 处敏感信息`
        : `已保存替换后的文书：写入 ${result.filledFields} 项，保留 ${result.remainingFields.length} 个未填字段`,
    )
  } catch (e) {
    message(e instanceof Error ? e.message : String(e), 'error')
  } finally {
    busy.value = ''
  }
}

async function loadTemplateBytes(url: string): Promise<Uint8Array> {
  const response = await fetch(url)
  if (!response.ok) throw new Error('内置模板读取失败')
  return new Uint8Array(await response.arrayBuffer())
}

onMounted(async () => {
  busy.value = '正在载入内置模板…'
  try {
    const [sales, loan] = await Promise.all([loadTemplateBytes(salesTemplateUrl), loadTemplateBytes(loanTemplateUrl)])
    templates.value = { sales, loan }
    templatesReady = true
    applySeed()
  } catch (e) {
    message(e instanceof Error ? e.message : String(e), 'error')
  } finally {
    busy.value = ''
  }
})

defineExpose({
  openDataPicker, downloadPlain: () => downloadDocument('plain'),
  downloadMasked: () => downloadDocument('masked'),
  clearFields, busy, getItemCount: () => filledCount.value,
})
</script>

<template>
  <section
    class="template-tool"
    @dragenter="onDragEnter" @dragover="onDragOver" @dragleave="onDragLeave" @drop="onDrop"
  >
    <div v-if="dragging" class="drop-overlay" aria-hidden="true">
      <div class="drop-overlay-card">
        <UploadCloud :size="32" />
        <strong>松开即可导入调解要素采集 TXT</strong>
        <span>自动识别申请人、被申请人及其主体类型</span>
      </div>
    </div>

    <div class="tool-inner">
      <header class="tool-head">
        <div>
          <h1>通用模板制作</h1>
          <p>与《买卖合同模板》《民间借贷模板》保持一致：在「提取」页导出要素模板后可直接带入本页，也可拖入调解要素采集 TXT，自动带入当事人、律师与字段；每位申请人、被申请人均生成确认送达地址，原被告均可委托多位律师，可下载替换后的普通版/屏蔽版 Word 文书。</p>
        </div>
        <div class="head-tools">
          <div class="template-switch" role="tablist" title="选择文书模板">
            <button
              v-for="opt in TEMPLATE_OPTIONS" :key="opt.key" role="tab"
              :class="{ on: templateKind === opt.key }" :disabled="!!busy"
              @click="switchTemplate(opt.key)"
            >{{ opt.label }}模板</button>
          </div>
          <label class="rate-box" title="后续利息按 LPR 的倍数计算；买卖合同默认 1.5 倍，民间借贷默认 4 倍">
            <span>后续利息</span>
            <input v-model="interestMultiplier" inputmode="decimal" aria-label="后续利息倍数" />
            <span>倍</span>
          </label>
          <span class="local-badge"><ShieldCheck :size="14" /> 本地规则填充</span>
        </div>
      </header>

      <div class="tool-layout">
        <main class="field-panel">
          <div class="panel-head">
            <div class="panel-title">
              <strong>字段填写</strong>
              <span>已填 {{ filledCount }} / {{ totalCount }} 项</span>
              <span class="party-summary">申请人 {{ applicantViews.length }} 位 · 被申请人 {{ respondentViews.length }} 位 · 代理人 {{ agentViews.length }} 位</span>
            </div>
            <div class="panel-tools">
              <div class="filter-tabs">
                <button :class="{ on: filter === 'all' }" @click="filter = 'all'">全部</button>
                <button :class="{ on: filter === 'unfilled' }" @click="filter = 'unfilled'">未填 {{ unfilledCount }}</button>
                <button :class="{ on: filter === 'filled' }" @click="filter = 'filled'">已填 {{ filledCount }}</button>
              </div>
              <label class="search-box">
                <Search :size="13" />
                <input v-model="query" placeholder="搜索字段名或内容" />
              </label>
            </div>
          </div>
          <div class="progress-track"><div class="progress-fill" :style="{ width: `${progress}%` }"></div></div>

          <div v-if="!templateBytes" class="empty-state">
            <FileText :size="30" />
            <strong>{{ busy || '正在载入内置模板…' }}</strong>
          </div>
          <div v-else class="field-scroll">
            <section class="form-section">
              <div class="section-head"><i></i><strong>案件基本信息</strong><small>机构、案号与调解人员</small></div>
              <div class="field-grid">
                <label v-for="label in COMMON_HEAD" v-show="isVisible(label)" :key="label" class="field-item" :class="{ filled: values[label]?.trim() }">
                  <span class="field-label">{{ label }}</span>
                  <input :value="values[label] || ''" :placeholder="`填写${label}`" @input="setField(label, $event)" />
                </label>
              </div>
            </section>

            <section class="form-section">
              <div class="section-head">
                <i></i><strong>申请人</strong><small>自然人 / 个体工商户 / 公司，可添加多位</small>
                <button class="add-btn" @click="addParty('applicant')"><Plus :size="13" /> 添加申请人</button>
              </div>
              <div v-for="party in applicantViews" :key="party.key" class="party-card">
                <div class="party-head">
                  <span class="party-index">{{ party.key }}</span>
                  <div class="type-switch">
                    <button v-for="type in PARTY_TYPES" :key="type" :class="{ on: party.type === type }" @click="setType(party.key, type)">
                      {{ PARTY_TYPE_LABELS[type] }}
                    </button>
                  </div>
                  <button class="remove-btn" :disabled="applicantViews.length <= 1" title="删除该申请人" @click="removeParty(party.key)">
                    <Trash2 :size="13" /> 删除
                  </button>
                </div>
                <div class="field-grid">
                  <label v-for="label in party.fields" v-show="isVisible(label)" :key="label" class="field-item" :class="{ wide: isLongField(label), filled: values[label]?.trim() }">
                    <span class="field-label">{{ shortLabel(label) }}<small>{{ label }}</small></span>
                    <textarea v-if="isLongField(label)" :value="values[label] || ''" rows="3" :placeholder="`填写${shortLabel(label)}`" @input="setField(label, $event)"></textarea>
                    <input v-else :value="values[label] || ''" :placeholder="`填写${shortLabel(label)}`" @input="setField(label, $event)" />
                  </label>
                </div>
              </div>
            </section>

            <section class="form-section">
              <div class="section-head">
                <i></i><strong>被申请人</strong><small>同样支持三种主体类型与多位当事人</small>
                <button class="add-btn" @click="addParty('respondent')"><Plus :size="13" /> 添加被申请人</button>
              </div>
              <div v-for="party in respondentViews" :key="party.key" class="party-card">
                <div class="party-head">
                  <span class="party-index respondent">{{ party.key }}</span>
                  <div class="type-switch">
                    <button v-for="type in PARTY_TYPES" :key="type" :class="{ on: party.type === type }" @click="setType(party.key, type)">
                      {{ PARTY_TYPE_LABELS[type] }}
                    </button>
                  </div>
                  <button class="remove-btn" :disabled="respondentViews.length <= 1" title="删除该被申请人" @click="removeParty(party.key)">
                    <Trash2 :size="13" /> 删除
                  </button>
                </div>
                <div class="field-grid">
                  <label v-for="label in party.fields" v-show="isVisible(label)" :key="label" class="field-item" :class="{ wide: isLongField(label), filled: values[label]?.trim() }">
                    <span class="field-label">{{ shortLabel(label) }}<small>{{ label }}</small></span>
                    <textarea v-if="isLongField(label)" :value="values[label] || ''" rows="3" :placeholder="`填写${shortLabel(label)}`" @input="setField(label, $event)"></textarea>
                    <input v-else :value="values[label] || ''" :placeholder="`填写${shortLabel(label)}`" @input="setField(label, $event)" />
                  </label>
                </div>
              </div>
            </section>

            <section class="form-section">
              <div class="section-head">
                <i></i><strong>代理人（律师）</strong><small>独立于当事人：原告方、被告方均可委托多位律师</small>
                <button class="add-btn" @click="addAgent"><Plus :size="13" /> 添加代理人</button>
              </div>
              <div v-if="!agentViews.length" class="agent-empty">可拖入要素采集 TXT 自动带入，或点击「添加代理人」填写律师姓名与律所</div>
              <div v-for="agent in agentViews" :key="agent.key" class="party-card">
                <div class="party-head">
                  <span class="party-index agent">{{ agent.key }}</span>
                  <div class="type-switch">
                    <button :class="{ on: agent.side === 'applicant' }" @click="setAgentSide(agent.key, 'applicant')">申请人方</button>
                    <button :class="{ on: agent.side === 'respondent' }" @click="setAgentSide(agent.key, 'respondent')">被申请人方</button>
                  </div>
                  <button class="remove-btn" title="删除该代理人" @click="removeAgent(agent.key)">
                    <Trash2 :size="13" /> 删除
                  </button>
                </div>
                <div class="field-grid">
                  <label v-for="label in agent.fields" v-show="isVisible(label)" :key="label" class="field-item" :class="{ filled: values[label]?.trim() }">
                    <span class="field-label">{{ shortLabel(label) }}<small>{{ label }}</small></span>
                    <input :value="values[label] || ''" :placeholder="`填写${shortLabel(label)}`" @input="setField(label, $event)" />
                  </label>
                </div>
              </div>
            </section>

            <section v-if="templateExtraFields.length" class="form-section">
              <div class="section-head"><i></i><strong>{{ templateLabel }}模板字段</strong><small>按模板占位符自动读取，选填</small></div>
              <div class="field-grid">
                <label v-for="label in templateExtraFields" v-show="isVisible(label)" :key="label" class="field-item" :class="{ filled: values[label]?.trim() }">
                  <span class="field-label">{{ label }}</span>
                  <input :value="values[label] || ''" :placeholder="`填写${label}`" @input="setField(label, $event)" />
                </label>
              </div>
            </section>

            <section class="form-section">
              <div class="section-head"><i></i><strong>金额、条款与其他内容</strong><small>金额、还款方式与起诉状要素</small></div>
              <div class="field-grid">
                <label v-for="label in [...COMMON_TAIL, ...extraLabels]" v-show="isVisible(label)" :key="label" class="field-item" :class="{ wide: isLongField(label), filled: values[label]?.trim() }">
                  <span class="field-label">{{ label }}</span>
                  <textarea v-if="isLongField(label)" :value="values[label] || ''" rows="3" :placeholder="`填写${label}`" @input="setField(label, $event)"></textarea>
                  <input v-else :value="values[label] || ''" :placeholder="`填写${label}`" @input="setField(label, $event)" />
                </label>
              </div>
            </section>
          </div>
        </main>
      </div>
    </div>

    <div v-if="notice" class="tool-notice" :class="notice.kind">
      <AlertCircle v-if="notice.kind === 'error'" :size="14" />
      <CheckCircle2 v-else :size="14" />
      <span>{{ notice.text }}</span>
    </div>
  </section>
</template>

<style scoped>
.template-tool { position: relative; height: 100%; min-height: 0; overflow: auto; padding: 20px 24px 28px; background: var(--bg); color: var(--text); font-size: 13px; }
.tool-inner { max-width: 1520px; margin: 0 auto; }.tool-head { display: flex; align-items: center; justify-content: space-between; gap: 16px; margin: 0 0 18px; flex-wrap: wrap; }
.tool-head h1 { margin: 0 0 6px; font-size: 19px; font-weight: 600; letter-spacing: .2px; }
.tool-head p { margin: 0; color: var(--muted); line-height: 1.5; }
.head-tools { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.template-switch { display: inline-flex; padding: 2px; border: 1px solid var(--border); border-radius: 8px; background: #fff; }
.template-switch button { padding: 5px 11px; border: 0; border-radius: 6px; background: transparent; color: var(--muted); font-size: 12px; white-space: nowrap; }
.template-switch button.on { background: var(--accent); color: #fff; font-weight: 500; }
.template-switch button:disabled { opacity: .6; }
.rate-box { display: inline-flex; align-items: center; gap: 5px; padding: 4px 9px; border: 1px solid var(--border); border-radius: 8px; background: #fff; color: var(--muted); font-size: 12px; white-space: nowrap; }
.rate-box input { width: 46px; padding: 3px 6px; border: 1px solid var(--border); border-radius: 5px; background: #fff; color: var(--text); font-size: 12px; text-align: center; }
.rate-box input:focus { outline: none; border-color: var(--accent); }
.local-badge { display: inline-flex; align-items: center; gap: 5px; padding: 6px 10px; border: 1px solid #b9ddcb; border-radius: 999px; background: #eef8f2; color: #287550; font-size: 12px; white-space: nowrap; }

.field-panel { overflow: hidden; min-height: 520px; border: 1px solid var(--border); border-radius: 12px; background: var(--panel); box-shadow: 0 1px 3px rgba(15, 23, 42, .04); }
.panel-head { display: flex; align-items: center; justify-content: space-between; gap: 14px; padding: 13px 16px; border-bottom: 1px solid var(--border); background: var(--panel-alt); }
.panel-title { display: flex; align-items: baseline; gap: 10px; flex-wrap: wrap; }
.panel-title strong { font-size: 14px; }
.panel-title span { color: var(--muted); font-size: 12px; }
.party-summary { padding-left: 10px; border-left: 1px solid var(--border); }
.panel-tools { display: flex; align-items: center; gap: 10px; }
.filter-tabs { display: inline-flex; padding: 2px; border: 1px solid var(--border); border-radius: 7px; background: #fff; }
.filter-tabs button { padding: 4px 9px; border: 0; border-radius: 5px; background: transparent; color: var(--muted); font-size: 12px; }
.filter-tabs button.on { background: var(--accent-soft); color: var(--accent); font-weight: 500; }
.search-box { display: flex; align-items: center; gap: 6px; width: 196px; padding: 0 9px; border: 1px solid var(--border); border-radius: 7px; background: #fff; color: var(--muted); }
.search-box:focus-within { border-color: var(--accent); }
.search-box input { width: 100%; border: 0; padding: 5px 0; }
.progress-track { height: 3px; background: var(--border); }
.progress-fill { height: 100%; background: var(--green); transition: width .2s ease; }

.field-scroll { padding: 4px 16px 20px; }
.form-section { margin-top: 18px; }
.section-head { display: flex; align-items: center; gap: 8px; margin-bottom: 10px; padding-bottom: 8px; border-bottom: 1px dashed var(--border); }
.section-head i { width: 3px; height: 13px; border-radius: 2px; background: var(--accent); }
.section-head strong { font-size: 13px; font-weight: 600; }
.section-head small { color: var(--muted); font-size: 11px; }
.add-btn { margin-left: auto; display: inline-flex; align-items: center; gap: 4px; padding: 4px 9px; border: 1px solid var(--border); border-radius: 6px; background: #fff; color: var(--accent); font-size: 12px; }
.add-btn:hover { background: var(--accent-soft); border-color: var(--border-strong); }

.party-card { margin-bottom: 12px; padding: 12px 14px 14px; border: 1px solid var(--border); border-radius: 9px; background: var(--panel-alt); }
.party-head { display: flex; align-items: center; gap: 12px; margin-bottom: 12px; }
.party-index { padding: 3px 8px; border-radius: 5px; background: var(--accent-soft); color: var(--accent); font-size: 12px; font-weight: 600; white-space: nowrap; }
.party-index.respondent { background: #fdf1e6; color: #b36a22; }
.party-index.agent { background: #eef2ff; color: #4f5bd5; }
.agent-empty { padding: 12px 14px; border: 1px dashed var(--border); border-radius: 8px; color: var(--muted); font-size: 12px; }
.type-switch { display: inline-flex; padding: 2px; border: 1px solid var(--border); border-radius: 7px; background: #fff; }
.type-switch button { padding: 4px 10px; border: 0; border-radius: 5px; background: transparent; color: var(--muted); font-size: 12px; }
.type-switch button.on { background: var(--accent); color: #fff; font-weight: 500; }
.remove-btn { margin-left: auto; display: inline-flex; align-items: center; gap: 4px; padding: 4px 8px; border: 1px solid transparent; border-radius: 6px; background: transparent; color: var(--muted); font-size: 12px; }
.remove-btn:hover:not(:disabled) { border-color: #e6b9b6; background: #fff5f4; color: var(--red); }

.field-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px 16px; }
.field-item { display: flex; flex-direction: column; gap: 5px; min-width: 0; }
.field-item.wide { grid-column: 1 / -1; }
.field-label { display: flex; align-items: center; justify-content: space-between; gap: 8px; color: #415066; font-weight: 500; }
.field-label small { overflow: hidden; color: #a0acba; font-size: 10px; font-weight: 400; text-overflow: ellipsis; white-space: nowrap; }
.field-item input, .field-item textarea { width: 100%; font-size: 13px; line-height: 1.55; transition: border-color .15s, background .15s; }
.field-item textarea { resize: vertical; min-height: 72px; }
.field-item.filled input, .field-item.filled textarea { border-color: #b8d9c8; background: #fbfefc; }

.empty-state { min-height: 380px; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 9px; padding: 30px; color: var(--muted); text-align: center; }
.empty-state strong { color: var(--text); font-weight: 500; }

.drop-overlay { position: absolute; inset: 0; z-index: 20; display: grid; place-items: center; pointer-events: none; background: rgba(232, 242, 248, .78); backdrop-filter: blur(2px); }
.drop-overlay-card { display: flex; flex-direction: column; align-items: center; gap: 8px; min-width: 320px; padding: 28px 36px; border: 2px dashed var(--accent); border-radius: 16px; background: #fff; color: var(--accent); box-shadow: 0 16px 48px rgba(15, 23, 42, .16); }
.drop-overlay-card strong { font-size: 16px; }
.drop-overlay-card span { color: var(--muted); font-size: 12px; }
.tool-notice { position: fixed; right: 20px; bottom: 20px; z-index: 30; display: flex; align-items: flex-start; gap: 7px; max-width: min(560px, 80%); padding: 10px 12px; border: 1px solid #b9ddcb; border-radius: 8px; background: #f2faf5; color: #287550; line-height: 1.5; box-shadow: 0 6px 20px rgba(15, 23, 42, .1); }
.tool-notice.error { border-color: #e6b9b6; background: #fff5f4; color: var(--red); }

@media (max-width: 1100px) {
  .panel-head { align-items: flex-start; flex-direction: column; }
  .panel-tools { width: 100%; justify-content: space-between; }
}
@media (max-width: 620px) {
  .template-tool { padding: 12px; }
  .field-grid { grid-template-columns: 1fr; }
  .tool-head { align-items: flex-start; }
  .local-badge { display: none; }
  .panel-tools { flex-direction: column; align-items: stretch; }
  .search-box { width: 100%; }
  .party-head { flex-wrap: wrap; }
}
</style>
