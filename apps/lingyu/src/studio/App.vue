<script setup lang="ts">
import { ref, computed, watch, onMounted, onUnmounted, nextTick, shallowRef } from 'vue'
import {
  FilePlus2, Download,
  ZoomIn, ZoomOut, ChevronLeft, ChevronRight, ChevronsLeft,
  ChevronUp, ChevronDown, Search, Info,
  BookOpen, LayoutGrid, Compass,
  ListChecks, FileStack, FileText, PanelLeft, PanelRight, X, Maximize2,
  RefreshCw, Columns2, Layers,
  Wrench, Shield, RotateCcw, FileDown, FileSpreadsheet, Bot, UserRoundSearch,
  Undo2, Redo2, ScanSearch, SquareDashedMousePointer, Replace,
  Trash2, ImagePlus, ClipboardPaste, Star, ExternalLink,
} from 'lucide-vue-next'
import { invoke } from '@tauri-apps/api/core'
import { getCurrentWebview } from '@tauri-apps/api/webview'
import { getVersion } from '@tauri-apps/api/app'
import { check } from '@tauri-apps/plugin-updater'
import { pdfjs } from '@lingyu/engine'
import { readBytes, writeTemp, writeBytes, removeFile, docxToPdf, buildFieldMasked, maskText, restoreText } from '@lingyu/mask-core'
import type { DocHeadingHint, DocTextItem, NormalizedRect, DocIR, DocReadingUnit } from '@lingyu/shared'
import { openDocument } from './api'
import { studio } from './stores/studio'
import { collectDropped, foldersNotice, listNames, extOfName } from './dropFiles'
import type { Block } from './stores/studio'
import PdfToolView from './PdfToolView.vue'
import OcrScanView from './OcrScanView.vue'
import IslandGuideView from './IslandGuideView.vue'
import ExcelToolView from './ExcelToolView.vue'
import UserInfoView from './UserInfoView.vue'
import TemplateToolView from './TemplateToolView.vue'
import AgentView from './AgentView.vue'
import ReaderPane from './ReaderPane.vue'
import {
  detectDoc, docHasCodes, docCodeEntries, ensureStore, maskStore, saveMaskSettings,
  TYPE_LABEL,
  type DetectSummary, type DetectEntry, type CodeEntry, type MaskOutcome,
} from './mask-actions'

const s = studio.state
const doc = studio.currentDoc
const canUndo = studio.canUndo
const canRedo = studio.canRedo

/* ---------------- 关于 / 版本更新 ---------------- */
const REPO_URL = 'https://github.com/Haitang-Hub/LingyuStudio'
const RELEASES_URL = `${REPO_URL}/releases`
const appVersion = ref('—')
/** 更新发生时侧栏「关于」按钮持续显示角标，直到安装完成或检查显示已是最新 */
const aboutHasUpdate = ref(false)
const updateState = ref<'idle' | 'checking' | 'available' | 'downloading' | 'done' | 'error'>('idle')
const updateInfo = ref<{ version: string; notes?: string; date?: string } | null>(null)
const updateMessage = ref('')
const updateProgress = ref<number | null>(null)
interface ReleaseItem {
  tag_name: string
  name: string | null
  body: string | null
  published_at: string | null
  html_url: string
}
/** 内置版本记录：网络受限或离线时仍有内容，在线拉取成功后自动覆盖 */
const RELEASE_NOTES_V010 = [
  '灵屿工作室 v0.1.0 —— 首个正式版本。文档解析、脱敏判定、编码映射与 PDF / 图片遮盖全部在本机完成，内容不出机。',
  '',
  '【工作室主窗】五个视图',
  '· 浏览：Word / PDF / 文本阅读、搜索替换、双栏对比、敏感信息高亮、查找屏蔽与还原、PDF 框选涂黑、撤销重做',
  '· PDF 工具：图片与 PDF 页混排、拖拽排序 / 旋转 / 删除、批量操作、页面设置，导出保留矢量',
  '· OCR 扫描：本机 RapidOCR 识别文字行与定位框、排除区域、按行 / 段落 / 全文校对、导出 TXT',
  '· 灵屿岛：整体开关胶囊与面板、编辑空闲文案（每行 16 字、最多 60 条）、内置使用说明',
  '· 关于：版本与更新状态、项目功能与安全要点、版本记录、检查更新与给仓库点 Star',
  '',
  '【灵屿岛胶囊与面板】',
  '· 胶囊常驻顶部：拖入文件即处理、剪贴板编码识别并还原、拖动换位、右键 / 超时收起、悬停唤回',
  '· 面板五页签：概览、快速查找、文本恢复、外观（8 套主题与自定义背景）、设置（15 类检测项）',
  '· 托盘：显隐工作室、启用灵屿岛、位置复位、快速查找、开机自启、退出',
  '· 开机自启只唤起胶囊，工作室默认隐藏；双击程序或点托盘图标再打开工作室',
  '',
  '【脱敏与还原】',
  '· 15 类检测项：手机号、身份证、银行卡、邮箱、姓名、地址、护照、车牌、案号、执业证号、机构、固话、籍贯、统一社会信用代码、社交账号（默认关闭）；性别、年龄、生日、民族依法不屏蔽',
  '· 三种屏蔽方式：labeled 保留残片可还原、generic 版式影响小可还原、plain 不可还原',
  '· 45+ 文本格式与 docx / xlsx / pptx；PDF / 图片经 OCR 定位后不可逆涂黑',
  '· vault.bin 由 Windows DPAPI 按用户加密，映射库是还原的唯一钥匙',
  '· 交付前残留复检；产物写入根目录 xxx_屏蔽.ext / xxx_还原.ext，原文件永不改动',
  '',
  '【技术与发布】',
  '· Tauri 2 + Vue 3.5 + TypeScript；Rust 负责原生能力，TS 负责检测判定与界面，三窗口共享配置与映射库',
  '· v* 标签触发 GitHub Actions，仅出 NSIS 安装包，签名校验 + latest.json，安装界面简体中文',
  '',
  `完整记录：${REPO_URL}/commits/v0.1.0`,
].join('\n')
const RELEASE_NOTES_V020 = [
  '灵屿工作室 v0.2.0 —— 新增「提取」「Excel 工具」「AI Agent」三页本地工作台，完善案管表抽取与脱敏还原。',
  '',
  '【新增页面】',
  '· 提取：本地解析 Word / PDF / 文本中的当事人信息与案件要素，按证件号 / 姓名跨文书去重合并，同一字段前后不一致会标出冲突与出处',
  '· 提取 · 批量替换：按「人员 × 字段」填写新值或一键生成 〔姓名1〕〔证件号1〕等占位符，一次改写 Word 正文、页眉页脚、脚注尾注与批注，另存为 xxx_已替换.docx',
  '· Excel 工具：本地规则从起诉状、调解协议书、调解笔录与拍照件抽取字段，按内置案管批量导入表 / 调解协议登记表直接生成 xlsx，多文档合并多行',
  '· AI Agent：多会话对话助手，可上传文档（上传前本地脱敏、产物回本地还原），通过工具调用读文档、抽取字段、校验并生成表格；支持 OpenAI-compatible 服务商预设与系统代理',
  '',
  '【修复与完善】',
  '· 案管表抽取：法人证件号优先取营业执照统一社会信用代码并去掉「（1-1）」等括号内容，多个联系电话只填第一个，标的额取起诉状标的总额与调解协议合计的最高值',
  '· 提取页支持直接拖入多格式文档（含老式 .doc / .dot），CSV 导出按实际字段动态生成表头并防止科学计数法、日期变形与公式注入',
  '· 老式 .doc 的查找屏蔽、定向还原、全文替换改读转换副本；中文姓名检测收敛更多误判',
  '· 启动脚本新增源码变动检测与已安装副本自动同步，任务栏保持灵屿图标',
  '',
  `完整记录：${REPO_URL}/releases/tag/v0.2.0`,
].join('\n')
const RELEASE_NOTES_V021 = [
  '灵屿工作室 v0.2.1 —— 信息提取页重排为「左文档 / 右人员 / 中栏核对替换」，案管导入表模板与法人申请人抽取更新。',
  '',
  '【提取页重排】',
  '· 左栏只保留文档列表、右栏只保留人员列表，人员列表只显示当前所选文档识别出的人员，切换文档自动选中第一位',
  '· 中栏改为左右分区：左侧核对 / 批量替换工作区独立滚动，右侧原文预览可随时隐藏 / 唤出',
  '· 点人员、冲突出处、案件要素取值等定位入口自动唤出预览并高亮段落；同一内容出现多次时可「上一个 / 下一个」逐个跳转',
  '',
  '【案管表与抽取】',
  '· 案管导入表模板替换为最新版「调解组织案管批量导入表.xlsx」，表头、列宽与数据验证范围逐项一致',
  '· 申请人为法人 / 非法人组织时，「申请人」取单位名称、「申请人身份证号」取统一社会信用代码，不再被经营者 / 法定代表人顶替',
  '· 修复换行合并后单位名称、地址与下一个字段标签粘连的问题；表单类 docx 阅读视图按表格行列还原',
  '',
  `完整记录：${REPO_URL}/releases/tag/v0.2.1`,
].join('\n')
const RELEASE_NOTES_V022 = [
  '灵屿工作室 v0.2.2 —— 信息提取页整页跟随所选文档，Word 屏蔽后阅读视图即时刷新，AI Agent 支持拖入文档。',
  '',
  '【提取页】',
  '· 整页跟随左栏所选文档：前后不匹配、案件要素、批量替换与人员列表都只显示当前文档，替换统计同步为当前文档口径',
  '· 「批量替换并另存」只处理当前文档；左栏卡片直接展示该文档的案件要素与人员摘要；顶栏「导出 CSV」仍导出全部文档',
  '· AI 字段抽取新增自然人 / 法人主体类型，法人按单位名称与统一社会信用代码填写，不再被经营者 / 法定代表人顶替',
  '',
  '【修复】',
  '· Word 屏蔽 / 还原 / 替换后阅读视图即时刷新，段落与表格单元格同步更新，无需重开文档',
  '· OCR 修正阜阳地名「颍泉 / 颍东 / 颍州 / 颍上」被误识别为「颖X」的问题',
  '· 修复开发模式窗口白屏（Vite 监听地址不匹配）',
  '',
  `完整记录：${REPO_URL}/releases/tag/v0.2.2`,
].join('\n')
const RELEASE_NOTES_V026 = [
  '灵屿工作室 v0.2.6 —— 新增「制作」页调解文书模板生成，调解要素采集格式规范化，PDF 去背景按页勾选，OCR 视觉行排序与跨行抽取修复。',
  '',
  '【新增】',
  '· 主窗新增「制作」视图：内置「买卖合同 / 民间借贷」两份调解 Word 模板，导入《调解要素采集.txt》或拖入要素文件自动填充，支持主体类型（自然人 / 个体工商户 / 公司法人）、代理人归属、字段增删与完成度进度，一键下载普通版或脱敏屏蔽版文书',
  '· 提取页导出调解要素采集文件后，可直接点「进入制作 →」把刚导出的要素自动带入制作页',
  '',
  '【体验优化】',
  '· 调解要素采集文件默认名为「文档名-调解要素采集.txt」，字段与顺序按《调解要素采集.txt》槽位对齐：机构 1~4 置顶，未填写人员整块跳过，法人与代理人同段；补充信用代码、经营者完整字段与代理人归属',
  '· PDF 工具「去背景」弹窗改为按页勾选应用范围（默认勾选当前选中图片，支持缩略图预览、仅当前 / 全选 / 清空），同一组参数一次套用多张图片页',
  '',
  '【修复】',
  '· 图片型 PDF 本机 OCR 结果按识别框视觉行排序，避免表格左列标签排到右列取值之后',
  '· OCR 跨行的「合同约定 / 法律规定 / 事实和理由」完整拼回，剔除左列标签残片与「年月日」落款碎片，证据清单不再被污染',
  '',
  `完整记录：${REPO_URL}/releases/tag/v0.2.6`,
].join('\n')
const RELEASE_NOTES_V025 = [
  '灵屿工作室 v0.2.5 —— OCR 与用户信息提取页体验优化，抽取与核对修复，图片型 PDF 支持本机 OCR，脱敏标签与目录同步修复。',
  '',
  '【体验优化】',
  '· OCR 扫描页载入 PDF 逐页显示进度（第 p / N 页），多文件载入显示进度遮罩',
  '· 用户信息提取页右栏人员卡片可点击展开字段详情（可定位原文），提取过程显示百分比进度',
  '· 要素模板导出只导出当前选中文档（按钮移至中栏，默认文件名「文档名-调解要素采集.txt」）；调解条款按执行时间与分期自动推算还款日期',
  '',
  '【修复】',
  '· 「前后不匹配」只核对人员角色与标的总额；叙述章节整合为连贯段落；借款细项 / 利率 / 时间节点不再抽取',
  '· 脱敏：「机构2/3/4 名称」复合标签不再漏识别，「地点」按地址识别；屏蔽后目录增量同步标题，含屏蔽编码的标题不再丢失',
  '· 无文本层的图片型 PDF 导入时逐页栅格化走本机 OCR',
  '',
  `完整记录：${REPO_URL}/releases/tag/v0.2.5`,
].join('\n')
const RELEASE_NOTES_V024 = [
  '灵屿工作室 v0.2.4 —— 脱敏引擎修复《解码.docx》实测发现的 8 类问题，新增回归测试；用户信息导出新增「导出要素模板」。',
  '',
  '【脱敏修复】',
  '· 修复字段标签误判、异常格式手机号漏屏、角色姓名漏屏、姓名整值截断、机构名吞字、模板案号漏屏、信用代码分支未保留、「驻」前缀误吞',
  '· 新增正文完整性闸口，脱敏后校验正文结构不被破坏；配套 mask-core 回归测试覆盖上述缺陷',
  '',
  '【导出要素模板】',
  '· 用户信息提取页新增「导出要素模板」：扁平「字段：值」格式，区分自然人 / 企业当事人，支持手动填写组与保存组',
  '· 检测项文案统一：「家庭住址 / 住址」改为「通讯地址 / 地址」',
  '',
  '【关于页】',
  '· 版本记录改为垂直时间线，按版本分区展示摘要与条目，最新版高亮',
  '',
  `完整记录：${REPO_URL}/releases/tag/v0.2.4`,
].join('\n')
const RELEASE_NOTES_V023 = [
  '灵屿工作室 v0.2.3 —— 用户信息导出重构为 CSV / TXT 两种格式，OCR 屏蔽与还原合并为切换按钮。',
  '',
  '【提取页导出】',
  '· 导出菜单改为「CSV / TXT」下拉：CSV 为单表头筛查表（来源文档 + 全部案件要素列 + 全部人员字段列，每位人员一行），便于筛选核对',
  '· TXT 按文档分段展示案件要素与人员，便于人工阅读；导出范围始终为全部文档',
  '',
  '【OCR 扫描】',
  '· 「屏蔽全文 / 还原全文」合并为一个切换按钮，按当前是否已屏蔽自动切换动作，并补充「恢复原文」入口',
  '',
  `完整记录：${REPO_URL}/releases/tag/v0.2.3`,
].join('\n')
const FALLBACK_RELEASES: ReleaseItem[] = [
  {
    tag_name: 'v0.2.6',
    name: '灵屿工作室 v0.2.6',
    body: RELEASE_NOTES_V026,
    published_at: '2026-12-24T14:05:00Z',
    html_url: 'https://github.com/Haitang-Hub/LingyuStudio/releases/tag/v0.2.6',
  },
  {
    tag_name: 'v0.2.5',
    name: '灵屿工作室 v0.2.5',
    body: RELEASE_NOTES_V025,
    published_at: '2026-12-22T13:40:00Z',
    html_url: 'https://github.com/Haitang-Hub/LingyuStudio/releases/tag/v0.2.5',
  },
  {
    tag_name: 'v0.2.4',
    name: '灵屿工作室 v0.2.4',
    body: RELEASE_NOTES_V024,
    published_at: '2026-12-22T00:45:00Z',
    html_url: 'https://github.com/Haitang-Hub/LingyuStudio/releases/tag/v0.2.4',
  },
  {
    tag_name: 'v0.2.3',
    name: '灵屿工作室 v0.2.3',
    body: RELEASE_NOTES_V023,
    published_at: '2026-12-20T03:30:00Z',
    html_url: 'https://github.com/Haitang-Hub/LingyuStudio/releases/tag/v0.2.3',
  },
  {
    tag_name: 'v0.2.2',
    name: '灵屿工作室 v0.2.2',
    body: RELEASE_NOTES_V022,
    published_at: '2026-12-18T14:00:00Z',
    html_url: 'https://github.com/Haitang-Hub/LingyuStudio/releases/tag/v0.2.2',
  },
  {
    tag_name: 'v0.2.1',
    name: '灵屿工作室 v0.2.1',
    body: RELEASE_NOTES_V021,
    published_at: '2026-12-17T14:00:00Z',
    html_url: 'https://github.com/Haitang-Hub/LingyuStudio/releases/tag/v0.2.1',
  },
  {
    tag_name: 'v0.2.0',
    name: '灵屿工作室 v0.2.0',
    body: RELEASE_NOTES_V020,
    published_at: '2026-12-15T14:40:00Z',
    html_url: 'https://github.com/Haitang-Hub/LingyuStudio/releases/tag/v0.2.0',
  },
  {
    tag_name: 'v0.1.0',
    name: '灵屿工作室 v0.1.0',
    body: RELEASE_NOTES_V010,
    published_at: '2026-12-06T12:00:00Z',
    html_url: 'https://github.com/Haitang-Hub/LingyuStudio/releases/tag/v0.1.0',
  },
]
const releaseHistory = ref<ReleaseItem[]>([...FALLBACK_RELEASES])
const releasesLoaded = ref(true)
const releasesError = ref('')
let releasesRequested = false
let pendingUpdate: Awaited<ReturnType<typeof check>> | null = null
let updateCheckTimer: number | undefined

function openExternal(url: string) {
  invoke('app_open_path', { path: url }).catch(() => {
    window.open(url, '_blank', 'noopener')
  })
}

async function loadAppVersion() {
  try {
    appVersion.value = await getVersion()
  } catch {
    appVersion.value = '0.2.6'
  }
}

/** silent=true：启动后的静默检查，不打断用户；结果仍显示在「关于」页 */
async function checkUpdate(silent = false) {
  if (updateState.value === 'checking' || updateState.value === 'downloading') return
  updateState.value = 'checking'
  updateMessage.value = ''
  try {
    const update = await check()
    pendingUpdate = update
    if (!update) {
      updateState.value = 'idle'
      updateInfo.value = null
      aboutHasUpdate.value = false
      updateMessage.value = silent ? '' : `当前已是最新版本 v${appVersion.value}`
      return
    }
    updateInfo.value = {
      version: update.version,
      notes: update.body || undefined,
      date: update.date || undefined,
    }
    updateState.value = 'available'
    aboutHasUpdate.value = true
    updateMessage.value = silent ? '' : `发现新版本 v${update.version}`
  } catch (error) {
    updateState.value = 'error'
    updateMessage.value = silent ? '' : `检查更新失败：${error instanceof Error ? error.message : String(error)}`
  }
}

async function installUpdate() {
  if (updateState.value === 'downloading') return
  try {
    if (!pendingUpdate) {
      await checkUpdate(true)
      if (!pendingUpdate) return
    }
    updateState.value = 'downloading'
    updateProgress.value = 0
    updateMessage.value = '正在下载更新包…'
    let downloaded = 0
    let contentLength = 0
    await pendingUpdate.downloadAndInstall((event: any) => {
      if (event.event === 'Started') {
        contentLength = event.data.contentLength || 0
        updateProgress.value = 0
      } else if (event.event === 'Progress') {
        downloaded += event.data.chunkLength || 0
        updateProgress.value = contentLength ? Math.min(100, Math.round(downloaded / contentLength * 100)) : null
      } else if (event.event === 'Finished') {
        updateProgress.value = 100
        updateMessage.value = '更新已安装，正在重启…'
      }
    })
    updateState.value = 'done'
    aboutHasUpdate.value = false
    await invoke('app_restart').catch(() => {})
  } catch (error) {
    updateState.value = 'error'
    updateMessage.value = `安装更新失败：${error instanceof Error ? error.message : String(error)}`
    updateProgress.value = null
  }
}

function openAbout() {
  studio.setView('about')
  if (updateState.value === 'idle') void checkUpdate(true)
  void loadReleaseHistory()
}

/** 关于页的「版本记录」：GitHub Releases 最近 5 条；直连失败时走镜像，仍失败则引导到发布页 */
const RELEASES_API = 'https://api.github.com/repos/Haitang-Hub/LingyuStudio/releases?per_page=5'
const RELEASES_API_MIRRORS = [
  RELEASES_API,
  `https://ghproxy.net/${RELEASES_API}`,
  `https://gh-proxy.com/${RELEASES_API}`,
]

async function loadReleaseHistory() {
  if (releasesRequested) return
  releasesRequested = true
  for (const url of RELEASES_API_MIRRORS) {
    try {
      const res = await fetch(url, { headers: { Accept: 'application/vnd.github+json' } })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const data = (await res.json()) as ReleaseItem[]
      if (Array.isArray(data) && data.length) {
        releaseHistory.value = data
        releasesError.value = ''
      }
      return
    } catch { /* 依次尝试下一个镜像；全部失败则保留内置版本记录 */ }
  }
}

/** 把发布说明纯文本解析成时间线用的结构化内容 */
interface ReleaseSection { title: string; items: string[] }
interface ParsedReleaseBody { summary: string; sections: ReleaseSection[]; loose: string[]; link: string }
function parseReleaseBody(body: string | null): ParsedReleaseBody {
  const lines = String(body || '').replace(/\r\n/g, '\n').split('\n')
  const result: ParsedReleaseBody = { summary: '', sections: [], loose: [], link: '' }
  let current: ReleaseSection | null = null
  for (const raw of lines) {
    const line = raw.trim()
    if (!line) continue
    const linkMatch = line.match(/完整记录[：:]\s*(https?:\/\/\S+)/)
    if (linkMatch) { result.link = linkMatch[1].replace(/[),，。]+$/, ''); continue }
    const secMatch = line.match(/^【(.+?)】$/) || line.match(/^#{1,4}\s+(.+)$/)
    if (secMatch) { current = { title: secMatch[1], items: [] }; result.sections.push(current); continue }
    const itemMatch = line.match(/^[·•\-*]\s+(.+)$/)
    if (itemMatch) { (current ? current.items : result.loose).push(itemMatch[1]); continue }
    if (!result.summary) {
      const dash = line.indexOf('——')
      result.summary = dash >= 0 ? line.slice(dash + 2).trim() : line
      continue
    }
    result.loose.push(line)
  }
  return result
}
const timelineReleases = computed(() =>
  [...releaseHistory.value]
    .sort((a, b) => String(b.published_at || '').localeCompare(String(a.published_at || '')))
    .map((rel, i) => ({ ...rel, parsed: parseReleaseBody(rel.body), isLatest: i === 0 })),
)

const updateButtonLabel = computed(() => {
  if (updateState.value === 'checking') return '检查中…'
  if (updateState.value === 'downloading') return `下载中${updateProgress.value == null ? '' : ` ${updateProgress.value}%`}`
  if (updateState.value === 'available') return `更新到 v${updateInfo.value?.version || ''}`
  if (updateState.value === 'done') return '正在重启…'
  return '检查更新'
})

const PAGE_SIZE = 8
const currentPage = ref(0)
const leftTab = ref<'pages' | 'outline'>('pages')
const contextCollapsed = ref(false)
const toolsCollapsed = ref(false)
/** 右侧工具栏分区：文本处理（独立文本屏蔽/还原）与文档工具（检测/屏蔽/查找/转换） */
const toolsTab = ref<'text' | 'doc'>('text')
/** OCR 扫描页左侧队列：在顶栏单独收起 / 展开 */
const queueCollapsed = ref(false)
/** 侧栏开合按页面独立：切换视图时保存上一页、恢复当前页，互不串扰 */
interface PaneState { context: boolean; tools: boolean; queue: boolean }
const paneStates = new Map<string, PaneState>()
function paneStateFor(view: string): PaneState {
  let st = paneStates.get(view)
  if (!st) { st = { context: false, tools: false, queue: false }; paneStates.set(view, st) }
  return st
}
watch(() => s.view, (next, prev) => {
  if (prev) {
    const old = paneStateFor(prev)
    old.context = contextCollapsed.value
    old.tools = toolsCollapsed.value
    old.queue = queueCollapsed.value
  }
  const cur = paneStateFor(next)
  contextCollapsed.value = cur.context
  toolsCollapsed.value = cur.tools
  queueCollapsed.value = cur.queue
})
/** PDF 工具页实例：顶栏的添加 / 清空 / 生成按钮直接调用其暴露的方法 */
const pdfToolRef = ref<InstanceType<typeof PdfToolView> | null>(null)
/** OCR 扫描页实例：顶栏添加 / 清空直接调用其暴露的方法 */
const ocrScanRef = ref<InstanceType<typeof OcrScanView> | null>(null)
/** Excel 工具页实例：顶栏打开 / 下载 / 清空直接调用其暴露的方法 */
const excelToolRef = ref<InstanceType<typeof ExcelToolView> | null>(null)
/** 信息提取页实例：顶栏添加 / 重新提取 / 清空直接调用其暴露的方法 */
const userInfoRef = ref<InstanceType<typeof UserInfoView> | null>(null)
/** 通用模板页实例：顶栏上传、清空与下载调解要素采集文件 */
const templateToolRef = ref<InstanceType<typeof TemplateToolView> | null>(null)
/** 提取页导出要素模板后带入「制作」页的数据（token 每次递增，便于制作页识别新一次带入） */
const templateSeed = ref<{ token: number; text: string; fileName: string } | null>(null)
let templateSeedToken = 0
/** 提取页导出要素模板后选择「进入制作」：把导出内容带入制作页并切换过去 */
function openTemplateFromExtract(payload: { text: string; fileName: string }): void {
  templateSeed.value = { token: ++templateSeedToken, text: payload.text, fileName: payload.fileName }
  studio.setView('doc-template')
}
const readerScroll = ref<HTMLElement | null>(null)
const readerZoom = ref(1)
const searchQuery = ref('')
const currentHitIndex = ref(-1)
const searchOpen = ref(false)
const searchInput = ref<HTMLInputElement | null>(null)
/** 查找弹窗内联替换行（VS Code 风格；仅 Word 显示，固定完全匹配） */
const replaceExpanded = ref(false)
const replaceWith = ref('')
const replaceInput = ref<HTMLInputElement | null>(null)
const replaceError = ref('')
const isWord = computed(() => doc.value?.format === 'docx')

/** 替换命中与搜索命中口径一致：忽略空白、区分大小写（完全匹配） */
const replaceHits = computed(() => isWord.value ? hitsForField(searchQuery.value, true) : [])
const replaceCount = computed(() => replaceHits.value.length)
const downloadOpen = ref(false)
const downloadWrapRef = ref<HTMLElement | null>(null)
/** 人员信息页导出菜单：CSV / TXT（全量导出）；要素模板按当前文档从页面中栏导出 */
const userExportOpen = ref(false)
const userExportWrapRef = ref<HTMLElement | null>(null)
/** 通用模板页替换后文书下载菜单：普通版 / 屏蔽版 */
const templateExportOpen = ref(false)
const templateExportWrapRef = ref<HTMLElement | null>(null)

/* ---------------- 原文件 / 修改后对比分栏 ---------------- */
const compareOn = ref(false)
const compareLoading = ref(false)
const compareError = ref('')
const originalDoc = shallowRef<DocIR | null>(null)
/** 进入分栏前的侧栏展开状态，退出时还原 */
const preComparePanes = { context: false, tools: false }
const compareLeftPane = ref<InstanceType<typeof ReaderPane> | null>(null)

const PANE_MIN = { ctx: 180, tools: 240 }
const PANE_MAX = { ctx: 480, tools: 420 }
function loadPaneWidths() {
  try {
    const raw = localStorage.getItem('lingyu-pane-widths')
    if (!raw) return null
    const saved = JSON.parse(raw) as { ctx?: number; ins?: number }
    return {
      ctx: Math.max(PANE_MIN.ctx, Math.min(PANE_MAX.ctx, Number(saved.ctx) || 230)),
      tools: Math.max(PANE_MIN.tools, Math.min(PANE_MAX.tools, Number(saved.ins) || 300)),
    }
  } catch {
    return null
  }
}
const savedPaneWidths = loadPaneWidths()
const ctxWidth = ref(savedPaneWidths?.ctx ?? 230)
const toolsWidth = ref(savedPaneWidths?.tools ?? 300)
const resizingPane = ref(false)

/** Word 可下载当前效果或转 PDF；PDF 只下载当前效果（不提供 PDF→Word） */
const downloadFormats = computed(() => {
  const current = s.workingPath ? '当前效果' : '原文件'
  return doc.value?.format === 'pdf'
    ? [{ key: 'source', label: current }]
    : [
      { key: 'source', label: current },
      { key: 'pdf', label: 'PDF' },
    ]
})

/* ---------------- 右侧工具栏：敏感信息屏蔽（与灵屿岛共享设置/映射库） ---------------- */

const DETECT_ITEMS: Array<[string, string]> = [
  ['phone', '手机号'], ['idCard', '身份证号'], ['bank', '银行卡号'],
  ['email', '电子邮箱'], ['name', '中文姓名'], ['address', '通讯地址'],
  ['passport', '护照号'], ['plate', '车牌号'],
  ['caseNo', '案号'], ['license', '执业证号'], ['org', '机构名称'],
  ['landline', '固定电话/传真'], ['im', '微信/QQ'],
  ['native', '籍贯'], ['uscc', '统一社会信用代码'],
]
const MASK_STYLES: Array<{ key: string; label: string; desc: string }> = [
  { key: 'labeled', label: '类型编码', desc: '张*〔姓名·编码〕：可还原，保留残片' },
  { key: 'generic', label: '通用编码', desc: '〔姓名·编码〕：可还原，不保留残片' },
  { key: 'plain', label: '仅已屏蔽', desc: '〔已屏蔽〕：产物不含编码，无法自动还原' },
]
const maskStyle = ref<string>(String(maskStore.settings.maskStyle || 'labeled'))
const toggles = ref<Record<string, boolean>>({ ...maskStore.settings.toggles })
const detectInfo = ref<DetectSummary>({ total: 0, items: [], entries: [] })
const detectOpen = ref(false)
/** 选择性屏蔽/还原下拉面板 */
const selectOpen = ref(false)
const selectedMaskKeys = ref<string[]>([])
const selectedRestoreCodes = ref<string[]>([])
const lastOutcome = ref<MaskOutcome | null>(null)
const convertOutcome = ref<MaskOutcome | null>(null)
/** 当前文档含〔编码〕→ 「还原」可用（PDF 屏蔽不可逆，另在模板禁用） */
const hasCodes = computed(() => docHasCodes(doc.value))
const detectOnCount = computed(() => DETECT_ITEMS.filter(([k]) => toggles.value[k]).length)
const maskStyleDesc = computed(() => MASK_STYLES.find((m) => m.key === maskStyle.value)?.desc ?? '')

/** PDF 遮挡样式：黑/白块、上方类型标注、严格复核（默认关闭，避免误拦截） */
const PDF_BLOCK_COLORS = [
  { key: 'black', label: '黑块' },
  { key: 'white', label: '白块' },
]
const pdfBlockColor = ref(String(maskStore.settings.pdfRedact?.blockColor || 'black'))
const pdfShowLabel = ref(!!maskStore.settings.pdfRedact?.showLabel)
const pdfStrict = ref(!!maskStore.settings.pdfRedact?.strict)
async function setPdfRedact(patch: Record<string, unknown>): Promise<void> {
  const next = { ...(maskStore.settings.pdfRedact || {}), ...patch }
  pdfBlockColor.value = String(next.blockColor || 'black')
  pdfShowLabel.value = !!next.showLabel
  pdfStrict.value = !!next.strict
  await applyMaskSettings({ pdfRedact: next })
}

/**
 * 设置装载完成后回同步界面 refs。
 * setup 阶段 Store 尚未 init（settings.json 异步装载），上面的 ref 初始化
 * 拿到的是默认值；不回同步就会出现「勾选框显示未勾选、实际遮盖却带文字」、
 * 「切换黑/白块时勾选框被落盘值改写」这类界面与真实设置脱节的现象。
 */
function syncSettingsRefs() {
  maskStyle.value = String(maskStore.settings.maskStyle || 'labeled')
  toggles.value = { ...maskStore.settings.toggles }
  const pr = (maskStore.settings.pdfRedact || {}) as Record<string, unknown>
  pdfBlockColor.value = String(pr.blockColor || 'black')
  pdfShowLabel.value = !!pr.showLabel
  pdfStrict.value = !!pr.strict
}

/** 选择性处理列表：按「类型 + 原值」勾选；还原列表来自文档现有编码 */
const detectEntries = computed<DetectEntry[]>(() => detectInfo.value.entries || [])
const codeEntries = computed<CodeEntry[]>(() => docCodeEntries(doc.value))
function maskEntryKey(e: Pick<DetectEntry, 'type' | 'value'>): string {
  return `${e.type}\u0000${e.value}`
}
const selectedMaskEntries = computed(() =>
  detectEntries.value.filter((e) => selectedMaskKeys.value.includes(maskEntryKey(e))))
const selectedRestoreEntries = computed(() =>
  codeEntries.value.filter((e) => selectedRestoreCodes.value.includes(e.code)))
const allMaskSelected = computed(() =>
  detectEntries.value.length > 0 && selectedMaskEntries.value.length === detectEntries.value.length)
const allRestoreSelected = computed(() =>
  codeEntries.value.length > 0 && selectedRestoreEntries.value.length === codeEntries.value.length)
function toggleMaskEntry(e: DetectEntry, on: boolean): void {
  const key = maskEntryKey(e)
  const next = new Set(selectedMaskKeys.value)
  if (on) next.add(key)
  else next.delete(key)
  selectedMaskKeys.value = [...next]
}
function toggleAllMask(on: boolean): void {
  selectedMaskKeys.value = on ? detectEntries.value.map(maskEntryKey) : []
}
function toggleRestoreEntry(code: string, on: boolean): void {
  const next = new Set(selectedRestoreCodes.value)
  if (on) next.add(code)
  else next.delete(code)
  selectedRestoreCodes.value = [...next]
}
function toggleAllRestore(on: boolean): void {
  selectedRestoreCodes.value = on ? codeEntries.value.map((e) => e.code) : []
}

/** 检测预览：对当前文档跑一遍 16 类敏感信息检测（纯内存，不动文件）
 *  resetSelection=true（新文档/重载）：检测条目默认全选；
 *  否则保留用户已勾/已取消的条目，只把新出现的条目默认选上。 */
function refreshDetect(resetSelection = false) {
  const previousSelected = new Set(selectedMaskKeys.value)
  const knownKeys = new Set(detectEntries.value.map(maskEntryKey))
  detectInfo.value = detectDoc(doc.value)
  const keys = detectInfo.value.entries.map(maskEntryKey)
  selectedMaskKeys.value = resetSelection
    ? keys
    : keys.filter((k) => previousSelected.has(k) || !knownKeys.has(k))
}

/** 修改共享设置（灵屿岛同步生效）并刷新检测预览 */
async function applyMaskSettings(patch: Record<string, unknown>) {
  await saveMaskSettings(patch)
  refreshDetect()
}
function setMaskStyle(key: string) {
  maskStyle.value = key
  void applyMaskSettings({ maskStyle: key })
}
function flipToggle(key: string) {
  toggles.value = { ...toggles.value, [key]: !toggles.value[key] }
  void applyMaskSettings({ toggles: toggles.value })
}

/**
 * 执行一次屏蔽/还原并立即在阅读器展示修改后的工作副本。
 * doc 变更会触发 watch 清空 lastOutcome，故展示完成后再恢复结果提示。
 */
async function showOutcome(outcome: MaskOutcome): Promise<void> {
  lastOutcome.value = null
  try {
    if (outcome.ok && outcome.outPath) {
      if (doc.value?.format === 'docx') {
        // Word 文本编辑已增量同步到内存文档，无需重开文件/重建页面
        await nextTick()
      } else {
        await studio.showWorking(outcome.outPath)
        await nextTick()
      }
    }
  } finally {
    lastOutcome.value = outcome
  }
}
async function runMask() {
  await showOutcome(await studio.maskDoc())
}
async function runRestore() {
  await showOutcome(await studio.restoreDoc())
}

/** 仅屏蔽/遮盖勾选的检测条目：Word 按原值替换，PDF 汇总命中矩形后涂黑 */
async function runSelectedMask(): Promise<void> {
  if (s.busy) return
  // 按「类型 + 原值」去重，并把检测类型一路透传给编码生成（〔姓名·编码〕而非〔文本·编码〕）
  const targets = [...new Map(selectedMaskEntries.value.map((e) => [
    `${e.type}\u0000${e.value}`, { value: e.value, type: e.type },
  ])).values()]
    .sort((a, b) => b.value.length - a.value.length) // 长值先处理，避免短值先屏蔽后长值无法匹配
  if (!targets.length) return
  if (doc.value?.format === 'pdf') {
    const merged: Record<number, NormalizedRect[]> = {}
    for (const target of targets) {
      const rects = rectsFromHits(hitsForField(target.value), 1)
      for (const [page, list] of Object.entries(rects)) {
        const n = Number(page)
        ;(merged[n] ??= []).push(...list)
      }
    }
    if (!Object.keys(merged).length) {
      lastOutcome.value = { ok: false, message: '未在 PDF 文本层定位到所选条目' }
      return
    }
    await showOutcome(await studio.redactRects(merged))
    return
  }
  await showOutcome(await studio.maskTexts(targets))
}

/** 仅还原勾选的编码（Word；PDF 涂黑不可逆） */
async function runSelectedRestore(): Promise<void> {
  if (s.busy) return
  const codes = selectedRestoreEntries.value.map((e) => e.code)
  if (!codes.length) return
  await showOutcome(await studio.restoreCodes(codes))
}

/* ---------------- 查找屏蔽 / 全部还原（输入字段 → 预检计数 → 全部处理） ---------------- */

const fieldQuery = ref('')
/** 输入中的编码：〔类型·hex〕或裸 hex；有编码即视为「还原」意图 */
const fieldCodes = computed<string[]>(() => {
  const q = fieldQuery.value
  if (!q) return []
  const out: string[] = []
  const re = /〔[^〕·]{1,6}·([0-9a-fA-F]{6,14})〕/g
  let m
  while ((m = re.exec(q)) !== null) out.push(m[1].toLowerCase())
  if (!out.length) {
    const bare = q.trim().toLowerCase()
    if (/^[0-9a-f]{6,14}$/.test(bare)) out.push(bare)
  }
  return [...new Set(out)]
})
const fieldIsRestore = computed(() => fieldCodes.value.length > 0)
/** 第一个编码在映射库中的原文（还原预检用） */
const fieldVaultHit = computed(() => {
  if (!fieldCodes.value.length) return null
  const hit = maskStore.vault.lookup(fieldCodes.value[0]) as { type?: string; value?: string } | null
  return hit && hit.value ? { type: String(hit.type || 'text'), value: String(hit.value) } : null
})
const fieldMaskCount = computed(() => (fieldIsRestore.value ? 0 : hitsForField(fieldQuery.value).length))
/** 还原计数：文档中该编码括号的出现次数（屏蔽形态 = 修饰 + 括号） */
const fieldRestoreCount = computed(() => {
  if (!fieldIsRestore.value || doc.value?.format === 'pdf') return 0
  let n = 0
  for (const code of fieldCodes.value) {
    const re = new RegExp(`〔[^〕]*·${code}〕`, 'gi')
    for (const pg of pages.value) {
      const t = pg.text || ''
      let m: RegExpExecArray | null
      while ((m = re.exec(t)) !== null) {
        n++
        if (m.index === re.lastIndex) re.lastIndex++
      }
    }
  }
  return n
})
const fieldHintOk = computed(() =>
  fieldIsRestore.value
    ? Boolean(fieldVaultHit.value) && fieldRestoreCount.value > 0
    : fieldMaskCount.value > 0,
)
const fieldHint = computed(() => {
  const q = fieldQuery.value.trim()
  if (!q) return '输入原文字段可全部屏蔽（≤4字按字数用*，≥5字用......尾两字）；粘贴〔类型·编码〕可还原'
  if (fieldIsRestore.value) {
    if (!fieldVaultHit.value) return '映射库中查不到该编码，无法还原'
    const label = (TYPE_LABEL as Record<string, string>)[fieldVaultHit.value.type] || fieldVaultHit.value.type
    const found = `找到 ${fieldRestoreCount.value} 处（${label}：${fieldVaultHit.value.value}）`
    return doc.value?.format === 'pdf' ? `${found} · PDF 遮盖不可还原` : found
  }
  if (doc.value?.format === 'pdf') {
    return fieldMaskCount.value > 0
      ? `找到 ${fieldMaskCount.value} 处，将以黑框遮盖`
      : '未在文档中找到该字段（扫描页无文本层时无法定位）'
  }
  return fieldMaskCount.value > 0 ? `找到 ${fieldMaskCount.value} 处` : '未在文档中找到该字段'
})
/** 输入预览：屏蔽时展示屏蔽形态，粘贴编码时展示还原后的原文 */
const fieldPreview = computed(() => {
  const q = fieldQuery.value.trim()
  if (!q) return ''
  if (fieldIsRestore.value) {
    return fieldVaultHit.value ? `还原为：${fieldVaultHit.value.value}` : '映射库中查不到该编码'
  }
  const masked = buildFieldMasked(q, 'a1b2c3', { type: 'text', maskStyle: maskStyle.value })
  return `屏蔽为：${masked}`
})
/** 单一动作按钮：输入原文→屏蔽，粘贴编码→还原 */
const fieldRunLabel = computed(() => {
  const n = fieldIsRestore.value ? fieldRestoreCount.value : fieldMaskCount.value
  return n > 0
    ? `${fieldIsRestore.value ? '全部还原' : '全部屏蔽'} ${n} 处`
    : (fieldIsRestore.value ? '全部还原' : '全部屏蔽')
})
const fieldRunReady = computed(() =>
  !s.busy && (fieldIsRestore.value ? fieldRestoreCount.value > 0 : fieldMaskCount.value > 0),
)

async function maskFieldAll() {
  const q = fieldQuery.value.trim()
  if (!q || s.busy) return
  if (doc.value?.format === 'pdf') {
    // redactPdfRects 使用 1 基页码；命中矩形必须按 1 基索引传入，否则会盖错页
    const rects = rectsFromHits(hitsForField(q), 1)
    if (!Object.keys(rects).length) return
    const outcome = await studio.redactRects(rects)
    if (outcome.ok && outcome.outPath) void studio.showWorking(outcome.outPath)
    return
  }
  // Word 文本改动已增量同步到内存，不再重开文件重建页面
  await studio.maskTexts([q])
}

async function restoreFieldAll() {
  if (!fieldCodes.value.length || s.busy) return
  // Word 文本改动已增量同步到内存，不再重开文件重建页面
  await studio.restoreCodes(fieldCodes.value)
}

function onFieldEnter() {
  if (fieldIsRestore.value) {
    if (fieldRestoreCount.value > 0) void restoreFieldAll()
  } else if (fieldMaskCount.value > 0) {
    void maskFieldAll()
  }
}

/* ---------------- 免文档文本处理：上方输入、下方实时屏蔽 / 还原 ---------------- */

type StandaloneMode = 'mask' | 'restore'
const standaloneMode = ref<StandaloneMode>('mask')
const standaloneInput = ref('')
const standaloneOutput = ref('')
const standaloneBusy = ref(false)
const standaloneOutcome = ref<MaskOutcome | null>(null)
const standaloneModeLabel = computed(() => standaloneMode.value === 'mask' ? '屏蔽' : '还原')
const standaloneStatus = computed(() => {
  if (!standaloneInput.value.trim()) return '输入文本后自动生成结果'
  if (standaloneBusy.value) return '正在实时处理…'
  if (standaloneOutcome.value) return standaloneOutcome.value.message
  return ''
})
const standaloneStatusKind = computed(() => {
  if (standaloneOutcome.value && !standaloneOutcome.value.ok) return 'fail'
  if (standaloneOutcome.value?.ok) return 'ok'
  return 'idle'
})

let standaloneTimer = 0
let standaloneRun = 0

function isDesktopRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
}

async function readClipboardText(): Promise<string> {
  if (isDesktopRuntime()) return await invoke<string>('clipboard_read_text')
  return await navigator.clipboard.readText()
}

async function writeClipboardText(text: string): Promise<void> {
  if (isDesktopRuntime()) {
    const ok = await invoke<boolean>('clipboard_write_text', { text })
    if (!ok) throw new Error('系统剪贴板写入失败')
    return
  }
  await navigator.clipboard.writeText(text)
}

/** 输入、模式或共享设置变化后，短延迟合并连续输入再重算结果 */
function scheduleStandaloneRender(): void {
  window.clearTimeout(standaloneTimer)
  const run = ++standaloneRun
  if (!standaloneInput.value.trim()) {
    standaloneOutput.value = ''
    standaloneOutcome.value = null
    standaloneBusy.value = false
    return
  }
  standaloneBusy.value = true
  standaloneOutcome.value = null
  standaloneTimer = window.setTimeout(() => { void renderStandalone(run) }, 120)
}

async function renderStandalone(run: number): Promise<void> {
  const source = standaloneInput.value
  if (!source.trim()) {
    if (run === standaloneRun) standaloneBusy.value = false
    return
  }
  try {
    await ensureStore()
    if (run !== standaloneRun) return
    if (standaloneMode.value === 'mask') {
      const result = maskText(source, maskStore.vault, {
        toggles: maskStore.settings.toggles,
        maskStyle: maskStore.settings.maskStyle,
      })
      if (result.items.length) await maskStore.persistVault()
      if (run !== standaloneRun) return
      standaloneOutput.value = result.masked
      standaloneOutcome.value = {
        ok: true,
        count: result.items.length,
        message: result.items.length ? `已屏蔽 ${result.items.length} 处敏感信息` : '未检测到敏感信息，已保留原文',
      }
    } else {
      const result = restoreText(source, maskStore.vault)
      if (run !== standaloneRun) return
      standaloneOutput.value = result.text
      standaloneOutcome.value = {
        ok: true,
        count: result.resolved,
        message: result.resolved
          ? `已还原 ${result.resolved} 处${result.missing.length ? `，${result.missing.length} 处编码缺失` : ''}`
          : '没有可还原的屏蔽编码，已保留原文',
      }
    }
  } catch (error) {
    if (run === standaloneRun) {
      standaloneOutcome.value = { ok: false, message: `处理失败：${error instanceof Error ? error.message : String(error)}` }
    }
  } finally {
    if (run === standaloneRun) standaloneBusy.value = false
  }
}

watch([standaloneInput, standaloneMode, maskStyle, toggles], scheduleStandaloneRender)

/** 粘贴文本时去掉空行，保留段内空格与原有顺序 */
function stripBlankLines(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .join('\n')
}

async function pasteStandaloneText(): Promise<void> {
  try {
    standaloneInput.value = stripBlankLines(await readClipboardText())
  } catch (error) {
    standaloneOutcome.value = { ok: false, message: `读取剪贴板失败：${error instanceof Error ? error.message : String(error)}` }
  }
}

/** 在输入框内直接 Ctrl+V 粘贴时也去掉空行 */
async function onStandalonePaste(event: ClipboardEvent): Promise<void> {
  event.preventDefault()
  const target = event.target as HTMLTextAreaElement
  const start = target.selectionStart ?? standaloneInput.value.length
  const end = target.selectionEnd ?? start
  let text = event.clipboardData?.getData('text/plain') || ''
  if (!text) {
    try {
      text = await readClipboardText()
    } catch (error) {
      standaloneOutcome.value = { ok: false, message: `读取剪贴板失败：${error instanceof Error ? error.message : String(error)}` }
      return
    }
  }
  const cleaned = stripBlankLines(text)
  standaloneInput.value = standaloneInput.value.slice(0, start) + cleaned + standaloneInput.value.slice(end)
  await nextTick()
  const caret = start + cleaned.length
  target.selectionStart = caret
  target.selectionEnd = caret
  target.focus()
}

async function copyStandaloneOutput(): Promise<void> {
  const output = standaloneOutput.value || standaloneInput.value
  if (!output) return
  try {
    await writeClipboardText(output)
    standaloneOutcome.value = { ok: true, message: '已复制处理结果' }
  } catch (error) {
    standaloneOutcome.value = { ok: false, message: `复制失败：${error instanceof Error ? error.message : String(error)}` }
  }
}

function clearStandaloneText(): void {
  standaloneInput.value = ''
}

/* ---------------- PDF 框选遮盖（拖完立即生效） ---------------- */

const redactMode = ref(false)
interface BoxDrag { page: number; x0: number; y0: number; x1: number; y1: number }
const boxDrag = ref<BoxDrag | null>(null)
const dragRectStyle = computed(() => {
  const d = boxDrag.value
  if (!d) return {}
  const x = Math.min(d.x0, d.x1)
  const y = Math.min(d.y0, d.y1)
  return {
    left: `${x * 100}%`,
    top: `${y * 100}%`,
    width: `${Math.abs(d.x1 - d.x0) * 100}%`,
    height: `${Math.abs(d.y1 - d.y0) * 100}%`,
  }
})

function onBoxPointerDown(event: PointerEvent, index: number) {
  if (!redactMode.value || s.busy || doc.value?.format !== 'pdf' || readerMode.value !== 'layout') return
  const el = event.currentTarget as HTMLElement
  const rect = el.getBoundingClientRect()
  if (!rect.width || !rect.height) return
  const x0 = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width))
  const y0 = Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height))
  boxDrag.value = { page: index, x0, y0, x1: x0, y1: y0 }
  // 捕获指针：拖出页面边界仍能持续跟踪
  try { el.setPointerCapture(event.pointerId) } catch { /* 忽略 */ }
  event.preventDefault()
}

function onBoxPointerMove(event: PointerEvent) {
  const d = boxDrag.value
  if (!d) return
  const el = event.currentTarget as HTMLElement
  const rect = el.getBoundingClientRect()
  if (!rect.width || !rect.height) return
  d.x1 = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width))
  d.y1 = Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height))
}

async function onBoxPointerUp() {
  const d = boxDrag.value
  boxDrag.value = null
  if (!d) return
  const x = Math.min(d.x0, d.x1)
  const y = Math.min(d.y0, d.y1)
  const width = Math.abs(d.x1 - d.x0)
  const height = Math.abs(d.y1 - d.y0)
  if (width < 0.004 || height < 0.004) return // 过小视为误触
  const outcome = await studio.redactRects({ [d.page + 1]: [{ x, y, width, height }] })
  if (outcome.ok && outcome.outPath) void studio.showWorking(outcome.outPath)
}

function cancelBoxDrag() {
  boxDrag.value = null
}

/** 框选遮盖模式下右键 = 取消当前拖选并退出框选模式，无需再点工具栏按钮 */
function onRedactContextMenu(event: MouseEvent) {
  if (!redactMode.value) return
  event.preventDefault()
  cancelBoxDrag()
  redactMode.value = false
}

/* ---------------- 顶部左侧：撤销 / 回退 / 敏感信息高亮 ---------------- */

/** 高亮开关：版式页叠加浅红色矩形，阅读模式给命中片段上浅红底色 */
const piiHighlightOn = ref(false)

/** 忽略空白的字面命中：归一化后查找，再把偏移映射回原文字符区间（跨 run 排版也能定位） */
function rangesInText(text: string, needles: string[]): Array<{ start: number; end: number }> {
  const chars: string[] = []
  const map: number[] = []
  for (let i = 0; i < text.length; i++) {
    if (/\s/.test(text[i])) continue
    chars.push(text[i])
    map.push(i)
  }
  const norm = chars.join('')
  const found: Array<{ start: number; end: number }> = []
  for (const raw of needles) {
    const q = raw.replace(/\s+/g, '')
    if (!q) continue
    let from = 0
    while (from <= norm.length - q.length) {
      const at = norm.indexOf(q, from)
      if (at < 0) break
      found.push({ start: map[at], end: map[at + q.length - 1] + 1 })
      from = at + Math.max(1, q.length)
    }
  }
  return found
}

/** 敏感信息命中（文本偏移，阅读模式切分与版式矩形共用）：
 *  只高亮「选择性屏蔽/还原面板里选中的条目」和「查找屏蔽/还原输入框里输入的条目」。 */
const piiHitsByPage = computed(() => {
  const map = new Map<number, Array<{ start: number; end: number }>>()
  if (!piiHighlightOn.value || !doc.value) return map

  const needles: string[] = []
  // 选中的屏蔽条目：按检测原值定位
  for (const e of selectedMaskEntries.value) if (e.value) needles.push(e.value)
  // 选中的还原条目：映射库原文定位；文档里现有的编码括号单独按正则定位
  for (const e of selectedRestoreEntries.value) if (e.value) needles.push(e.value)
  if (fieldIsRestore.value && fieldVaultHit.value) needles.push(fieldVaultHit.value.value)
  // 查找屏蔽输入框：明文按原值定位
  if (!fieldIsRestore.value && fieldQuery.value.trim()) needles.push(fieldQuery.value.trim())

  const codes = [...selectedRestoreEntries.value.map((e) => e.code), ...fieldCodes.value]
  const codeRes = [...new Set(codes)].map((code) => new RegExp(`〔[^〕·]{1,6}·${code}〕`, 'gi'))

  pages.value.forEach((pg, i) => {
    if (!pg.text) return
    const ranges = rangesInText(pg.text, needles)
    for (const re of codeRes) {
      re.lastIndex = 0
      let m: RegExpExecArray | null
      while ((m = re.exec(pg.text)) !== null) {
        ranges.push({ start: m.index, end: m.index + m[0].length })
        if (m.index === re.lastIndex) re.lastIndex++
      }
    }
    if (!ranges.length) return
    ranges.sort((a, b) => a.start - b.start)
    const merged: Array<{ start: number; end: number }> = []
    for (const r of ranges) {
      const last = merged[merged.length - 1]
      if (last && r.start <= last.end) last.end = Math.max(last.end, r.end)
      else merged.push(r)
    }
    map.set(i, merged)
  })
  return map
})

/** 版式页叠加用的归一化矩形（与搜索高亮同一套字符换算） */
const piiRectsByPage = computed(() => {
  const out = new Map<number, NormalizedRect[]>()
  for (const [page, items] of piiHitsByPage.value) {
    const pseudo: SearchHit[] = items.map((r, k) => ({
      pageIndex: page, key: `pii-${page}-${k}`, start: r.start, end: r.end,
    }))
    const rects = rectsFromHits(pseudo)[page]
    if (rects?.length) out.set(page, rects)
  }
  return out
})

function isPiiKey(key: string | null | undefined): boolean {
  return Boolean(key && key.startsWith('pii-'))
}

interface PageView {
  id: string
  kind: 'text' | 'word' | 'pdf'
  blocks: Block[]
  text: string
  textItems?: DocTextItem[]
  width?: number
  height?: number
  sourceIndex?: number
}

const pages = computed<PageView[]>(() => {
  const d = doc.value
  if (!d) return []
  const blocks = d.blocks ?? []
  if (d.pages?.length) {
    return d.pages.map((pg) => ({
      id: pg.id,
      kind: pg.kind,
      blocks: (pg.blockIds ?? []).map((id) => blocks.find((b) => b.id === id)).filter((b): b is Block => Boolean(b)),
      text: pg.text,
      textItems: pg.textItems,
      width: pg.width,
      height: pg.height,
      sourceIndex: pg.sourceIndex,
    }))
  }
  const result: PageView[] = []
  for (let i = 0; i < blocks.length; i += PAGE_SIZE) {
    const group = blocks.slice(i, i + PAGE_SIZE)
    result.push({ id: `vp${result.length}`, kind: 'text', blocks: group, text: group.map((b) => b.text).join('\n') })
  }
  return result.length ? result : [{ id: 'vp0', kind: 'text', blocks: [], text: '' }]
})

const outline = computed(() => doc.value?.outline ?? [])

/* ---------------- 对比分栏：左右两栏复用正常浏览渲染 ---------------- */

async function toggleCompare() {
  if (compareOn.value) {
    // 退出分栏：还原进入前的侧栏状态，并让主阅读区重新挂接观察器
    compareOn.value = false
    contextCollapsed.value = preComparePanes.context
    toolsCollapsed.value = preComparePanes.tools
    renderedPages.value = {}
    bumpRenderEpoch()
    return
  }
  if (!doc.value) return
  // 记住侧栏状态并收起，把中间区域让给左右两栏
  preComparePanes.context = contextCollapsed.value
  preComparePanes.tools = toolsCollapsed.value
  contextCollapsed.value = true
  toolsCollapsed.value = true
  readerObserver?.disconnect()
  compareOn.value = true
  // 主阅读器宽度减半，按新栏宽重绘可视页
  bumpRenderEpoch()
  compareLoading.value = true
  compareError.value = ''
  try {
    if (!originalDoc.value) {
      const sourcePath = s.session?.sourcePath
      if (!sourcePath) throw new Error('没有可用的原文件路径')
      const r = await openDocument(sourcePath, false)
      if (!r.result.ok || !r.doc) throw new Error(r.result.message || '原文件加载失败')
      originalDoc.value = r.doc
    }
  } catch (e) {
    compareError.value = e instanceof Error ? e.message : String(e)
  } finally {
    compareLoading.value = false
  }
}

watch(() => s.session?.sourcePath, () => {
  originalDoc.value = null
  if (compareOn.value) {
    compareOn.value = false
    contextCollapsed.value = preComparePanes.context
    toolsCollapsed.value = preComparePanes.tools
  }
  compareError.value = ''
})

interface SearchHit {
  pageIndex: number
  key: string
  lineIndex?: number
  start?: number
  end?: number
}

/** 对查询词在全文档做非重叠命中（顶部搜索固定传 true → 完全匹配） */
function hitsForQuery(query: string, caseSensitive = false): SearchHit[] {
  const raw = query.trim()
  const q = caseSensitive ? raw : raw.toLowerCase()
  if (!q || !doc.value) return []
  const hits: SearchHit[] = []
  pages.value.forEach((pg, pageIndex) => {
    if (pg.textItems?.length) {
      const src = caseSensitive ? (pg.text || '') : (pg.text || '').toLowerCase()
      let from = 0
      while (from <= src.length - q.length) {
        const at = src.indexOf(q, from)
        if (at < 0) break
        hits.push({ pageIndex, key: `t-${pageIndex}-${hits.length}`, start: at, end: at + q.length })
        from = at + Math.max(1, q.length)
      }
      return
    }
    const lines = pg.blocks.length
      ? pg.blocks.map((b) => b.text)
      : (pg.text || '').split('\n')
    lines.forEach((line, lineIndex) => {
      const hay = caseSensitive ? line : line.toLowerCase()
      let from = 0
      while (from <= hay.length - q.length) {
        const at = hay.indexOf(q, from)
        if (at < 0) break
        hits.push({ pageIndex, key: `l-${pageIndex}-${lineIndex}-${hits.length}`, lineIndex })
        from = at + Math.max(1, q.length)
      }
    })
  })
  return hits
}

/**
 * 归一化命中：忽略空白（跨 run 排版），英文大小写由 caseSensitive 决定。
 * 「查找屏蔽」不传参 → 保持不区分大小写；搜索/替换传 true → 完全匹配。
 */
function hitsForField(query: string, caseSensitive = false): SearchHit[] {
  const raw = query.trim().replace(/\s+/g, '')
  const q = caseSensitive ? raw : raw.toLowerCase()
  if (!q || !doc.value) return []
  const hits: SearchHit[] = []
  pages.value.forEach((pg, pageIndex) => {
    if (pg.textItems?.length) {
      const src = pg.text || ''
      const chars: string[] = []
      const map: number[] = []
      for (let i = 0; i < src.length; i++) {
        if (/\s/.test(src[i])) continue
        const ch = caseSensitive ? src[i] : src[i].toLowerCase()
        chars.push(ch.length === 1 ? ch : src[i])
        map.push(i)
      }
      const norm = chars.join('')
      let from = 0
      while (from <= norm.length - q.length) {
        const at = norm.indexOf(q, from)
        if (at < 0) break
        hits.push({
          pageIndex, key: `f-${pageIndex}-${hits.length}`,
          start: map[at], end: map[at + q.length - 1] + 1,
        })
        from = at + Math.max(1, q.length)
      }
      return
    }
    const lines = pg.blocks.length ? pg.blocks.map((b) => b.text) : (pg.text || '').split('\n')
    lines.forEach((line, lineIndex) => {
      // 按出现次数计数（一行可能出现多次），与按钮上的「N 处」保持一致
      const norm = line.replace(/\s+/g, '')
      const hay = caseSensitive ? norm : norm.toLowerCase()
      let from = 0
      while (from <= hay.length - q.length) {
        const at = hay.indexOf(q, from)
        if (at < 0) break
        hits.push({ pageIndex, key: `fl-${pageIndex}-${lineIndex}-${hits.length}`, lineIndex })
        from = at + Math.max(1, q.length)
      }
    })
  })
  return hits
}

const searchHits = computed<SearchHit[]>(() => hitsForQuery(searchQuery.value, true))
const currentHitKey = computed(() => searchHits.value[currentHitIndex.value]?.key ?? '')

/* ---------------- 浏览方式：版式 / 阅读 ----------------
 * layout = 原版式（pdfjs canvas + 坐标文本层，需源文件渲染；PDF 框选遮盖在此模式）
 * read   = 按段落重排的阅读视图：用 textItems 几何（首行缩进/行距/短行结尾）
 *          把行归并成段落，行高 2.0 的连续文本流；Word 在此模式做文字屏蔽替换。
 * 浏览方式由文档格式决定、不再提供手动切换：Word = 阅读，PDF = 版式。 */

const readerMode = ref<'layout' | 'read'>('layout')
watch(readerMode, (mode) => {
  // 切换后重置滚动；回版式时 canvas DOM 已随 v-if 重建，须清首帧标记重新渲染
  nextTick(() => {
    if (readerScroll.value) readerScroll.value.scrollTop = 0
    if (mode === 'layout') {
      renderedPages.value = {}
      bumpRenderEpoch()
    } else {
      setupReaderObserver()
    }
  })
})

interface ReadSegSource { text: string; start: number; end: number; page: number; lineKey?: string }
interface ReadStructurePara {
  heading: boolean
  center: boolean
  indent: boolean
  /** 段落起始页（0 基）；跨页拼接后取首段所在页 */
  firstPage: number
  /** 该段是否为某页的第一个段落（页内锚点，供页码联动/跳转） */
  startsPage: boolean
  items: ReadSegSource[]
  /** 表格行：按原顺序列出单元格文本，阅读视图据此渲染成表格 */
  cells?: string[]
}
type ReadStructure = ReadStructurePara[]

function normText(t: string): string {
  return t.replace(/\s+/g, '')
}

/** Word 原文按段落对齐与字号标记出的标题 */
function headingHint(text: string): DocHeadingHint | undefined {
  const key = normText(text)
  if (!key) return undefined
  return doc.value?.headingHints?.find((h) => normText(h.text) === key)
}

/** 段落文本是否为该页的大纲条目（完全一致或互为前缀） */
function matchOutline(pageIndex: number, text: string): boolean {
  const t = normText(text)
  if (!t) return false
  return outline.value.some((o) => {
    if (o.pageIndex !== pageIndex) return false
    // 侧栏标题超过 28 字会截成「…」，比较时去掉省略号才能识别长标题（否则正文不加粗）
    const title = normText(o.title).replace(/…$/, '')
    return !!title && (t === title || t.startsWith(title) || title.startsWith(t))
  })
}

/** 纯文本页（无几何信息）：一块一段，块序号即搜索命中行号 */
function textPageParas(pg: PageView, pageIndex: number): ReadStructurePara[] {
  const blocks = pg.blocks
  if (blocks.length) {
    return blocks.map((b, bi) => {
      const hint = headingHint(b.text)
      return {
        heading: Boolean(hint) || matchOutline(pageIndex, b.text),
        center: hint?.center ?? false,
        indent: false,
        firstPage: pageIndex,
        startsPage: false,
        items: [{ text: b.text, start: 0, end: b.text.length, page: pageIndex, lineKey: `l-${pageIndex}-${bi}` }],
      }
    })
  }
  return (pg.text || '').split('\n').map((t, li) => {
    const hint = headingHint(t)
    return {
      heading: Boolean(hint) || matchOutline(pageIndex, t),
      center: hint?.center ?? false,
      indent: false,
      firstPage: pageIndex,
      startsPage: false,
      items: [{ text: t, start: 0, end: t.length, page: pageIndex, lineKey: `l-${pageIndex}-${li}` }],
    }
  })
}

interface RowBox { x0: number; x1: number; yTop: number; fs: number; items: DocTextItem[] }

/** 有几何信息的页（word/pdf）：textItems → 行 → 段落
 *  断段规则（按优先级）：
 *  1. 首行缩进：行起点比左边界右移 ≥1.15 字宽（中文首行缩进 2 字的容差版）
 *  2. 行距突变：与上一行的行距 > 2.3 倍字高（标题/分节空隙）
 *  3. 短行收尾 + 顶格起行：上一行右侧留白 ≥2 字宽且本行顶格 */
function groupPageParas(pg: PageView, pageIndex: number): ReadStructurePara[] {
  const sorted = [...(pg.textItems ?? [])].sort((a, b) => (a.y - b.y) || (a.x - b.x))
  if (!sorted.length || !pg.width || !pg.height) return []
  const pw = pg.width
  const ph = pg.height
  const heights = sorted.map((it) => it.height).sort((a, b) => a - b)
  const medH = heights[Math.floor(heights.length / 2)] || 0.01
  const rowTol = medH * 0.45
  const rows: RowBox[] = []
  let cur: RowBox | null = null
  for (const it of sorted) {
    const cy = it.y + it.height / 2
    if (cur && Math.abs(cy - (cur.yTop + cur.fs / 2)) <= rowTol) {
      cur.items.push(it)
      cur.x0 = Math.min(cur.x0, it.x)
      cur.x1 = Math.max(cur.x1, it.x + it.width)
      cur.yTop = Math.min(cur.yTop, it.y)
    } else {
      cur = { x0: it.x, x1: it.x + it.width, yTop: it.y, fs: it.height, items: [it] }
      rows.push(cur)
    }
  }
  for (const r of rows) {
    r.items.sort((a, b) => a.x - b.x)
    const hs = r.items.map((i) => i.height).sort((a, b) => a - b)
    r.fs = hs[Math.floor(hs.length / 2)] || medH
  }
  // 过滤原文档的页脚/页眉页码：页底 10%（页顶 7.5%）区域内的纯数字/罗马数字短行
  const isPageNoRow = (r: RowBox) => {
    const t = normText(r.items.map((i) => i.text).join(''))
    if (!t || t.length > 7) return false
    if (!/^[0-9IVXLCivxlc\-–—.\s]+$/.test(t)) return false
    return r.yTop + r.fs > ph * 0.9 || r.yTop < ph * 0.075
  }
  const contentRows = rows.filter((r) => !isPageNoRow(r))
  if (!contentRows.length) return []
  const marginX = Math.min(...contentRows.map((r) => r.x0))
  const maxRight = Math.max(...contentRows.map((r) => r.x1))
  const paras: ReadStructurePara[] = []
  let buf: RowBox[] = []
  const flush = () => {
    if (!buf.length) return
    const first = buf[0]
    const joined = normText(buf.flatMap((r) => r.items).map((i) => i.text).join(''))
    const hint = headingHint(joined)
    const heading = Boolean(hint) || matchOutline(pageIndex, joined)
    const charW = (first.fs * ph) / pw
    const center = hint?.center ?? (buf.length === 1
      && (first.x0 - marginX) > charW * 5 && (maxRight - first.x1) > charW * 5)
    const indent = !heading && !center && (first.x0 - marginX) > charW * 1.15
    paras.push({
      heading, center, indent,
      firstPage: pageIndex,
      startsPage: false,
      items: buf.flatMap((r) => r.items).map((i) => ({ text: i.text, start: i.start, end: i.end, page: pageIndex })),
    })
    buf = []
  }
  contentRows.forEach((r, ri) => {
    // Word 原文标题独占一段，不与相邻行合并，保证居中与加粗按原格式呈现
    const rowIsHeading = Boolean(headingHint(normText(r.items.map((i) => i.text).join(''))))
    if (rowIsHeading && buf.length) flush()
    if (ri) {
      const prev = contentRows[ri - 1]
      const fs = Math.max(prev.fs, r.fs)
      const charW = (fs * ph) / pw
      const pitch = r.yTop - prev.yTop
      const indentStart = (r.x0 - marginX) > charW * 1.15
      const atMargin = (r.x0 - marginX) <= charW * 0.5
      const prevShort = (maxRight - prev.x1) > charW * 2
      if (indentStart || pitch > fs * 2.3 || (prevShort && atMargin)) flush()
    }
    buf.push(r)
    if (rowIsHeading) flush()
  })
  flush()
  return paras
}

/**
 * OOXML 阅读单元 → 阅读段落。表格按行拆成一条段落并保留 cells，
 * 字段名与填写值不再被拉平成一长串；页文本偏移用于复用现有搜索/隐私高亮。
 */
function unitsToParas(units: DocReadingUnit[], pageList: PageView[]): ReadStructurePara[][] {
  const grouped: ReadStructurePara[][] = pageList.map(() => [])
  if (!units.length) return grouped
  if (!pageList.length) {
    const synthetic: PageView = { id: 'vp0', kind: 'text', blocks: [], text: '' }
    return [unitsToParas(units, [synthetic])[0] ?? []]
  }
  let cursor = 0
  const lastPage = pageList.length - 1

  // 用单元开头的一小段文字定位它在哪一页；按文档顺序单调前进，避免跨页重复文本回跳
  const locate = (text: string): number => {
    const key = text.replace(/\s+/g, '').slice(0, 12)
    if (!key) return Math.min(cursor, lastPage)
    for (let step = 0; step < pageList.length; step++) {
      const p = (cursor + step) % pageList.length
      if ((pageList[p]?.text ?? '').replace(/\s+/g, '').includes(key)) {
        cursor = p
        return p
      }
    }
    return Math.min(cursor, lastPage)
  }

  // 把单元里的文字映射到页文本偏移：优先原文精确匹配，退而按去空白后的位置折算
  const offsetOf = (page: number, text: string, from: number): number => {
    const pageText = pageList[page]?.text ?? ''
    const at = pageText.indexOf(text, from)
    if (at >= 0) return at
    const key = text.replace(/\s+/g, '')
    if (!key) return from
    const compact = pageText.replace(/\s+/g, '')
    const ci = compact.indexOf(key)
    if (ci < 0) return from
    let seen = 0
    for (let i = 0; i < pageText.length; i++) {
      if (/\s/.test(pageText[i] ?? '')) continue
      if (seen === ci) return i
      seen++
    }
    return from
  }

  for (const unit of units) {
    const page = locate(unit.text)
    if (unit.kind === 'table' && unit.cells?.length) {
      let from = 0
      const items: ReadSegSource[] = []
      for (const cell of unit.cells) {
        const start = offsetOf(page, cell, from)
        const end = start + cell.length
        items.push({ text: cell, start, end, page })
        from = end
      }
      grouped[page]!.push({
        heading: false, center: false, indent: false,
        firstPage: page, startsPage: false, items, cells: unit.cells,
      })
    } else if (unit.text) {
      const start = offsetOf(page, unit.text, 0)
      const hint = headingHint(unit.text)
      grouped[page]!.push({
        heading: Boolean(hint) || matchOutline(page, unit.text),
        center: hint?.center ?? false,
        indent: false,
        firstPage: page, startsPage: false,
        items: [{ text: unit.text, start, end: start + unit.text.length, page }],
      })
    }
  }
  return grouped
}

/** 结构层（每页）：只依赖文档内容（几何归并或 OOXML 结构单元），搜索词变化不重算 */
const readParasPerPage = computed<ReadStructurePara[][]>(() => {
  const units = doc.value?.readingUnits
  if (units?.length) {
    const grouped = unitsToParas(units, pages.value)
    grouped.forEach((list) => list.forEach((para, i) => { para.startsPage = i === 0 }))
    return grouped
  }
  return pages.value.map((pg, pageIndex) => {
    const paras = pg.textItems?.length && pg.width && pg.height
      ? groupPageParas(pg, pageIndex)
      : textPageParas(pg, pageIndex)
    paras.forEach((para, i) => {
      para.startsPage = i === 0
    })
    return paras
  })
})

/** 页界拼接判断：上一段没写完（不以句末标点收尾）且下一段顶格续写 → 同一段落 */
function paraEndsOpen(para: ReadStructurePara): boolean {
  const t = normText(para.items.map((i) => i.text).join(''))
  return t.length > 0 && !/[。！？…”』」）)]$/.test(t)
}

function canStitch(prev: ReadStructurePara, next: ReadStructurePara): boolean {
  if (prev.heading || prev.center) return false
  if (next.heading || next.center || next.indent) return false
  return paraEndsOpen(prev)
}

/** 跨页拼接：把每页首段与上一页末段按规则合并，形成连续段落文档 */
function stitchParas(lists: ReadStructurePara[][]): ReadStructurePara[] {
  const out: ReadStructurePara[] = []
  for (let p = 0; p < lists.length; p++) {
    for (let i = 0; i < lists[p].length; i++) {
      const para = lists[p][i]
      const prev = out[out.length - 1]
      if (p > 0 && i === 0 && prev && canStitch(prev, para)) {
        prev.items.push(...para.items)
        continue
      }
      out.push(para)
    }
  }
  return out
}

/** 结构层（全文档拍平，跨页拼接） */
const readStructure = computed<ReadStructure>(() => stitchParas(readParasPerPage.value))

/** 展示层：把搜索命中区间切进段落片段（textItems 页按字符区间，文本页按块） */
interface ReadSegment { text: string; hitKey: string | null }
interface ReadParaView {
  heading: boolean
  center: boolean
  indent: boolean
  firstPage: number
  startsPage: boolean
  segments: ReadSegment[]
  /** 表格行：逐单元格的展示片段；segments 为同一批片段的顺序拼接 */
  cells?: ReadSegment[][]
}

/** 把搜索/隐私命中区间切进若干文本片段（表格单元格逐格调用） */
function segmentsForItems(
  items: ReadSegSource[],
  rangesByPage: Map<number, Array<{ key: string; start: number; end: number }>>,
  keySet: Set<string>,
): ReadSegment[] {
  const segments: ReadSegment[] = []
  for (const item of items) {
    const lineKey = item.lineKey && keySet.has(item.lineKey) ? item.lineKey : null
    const ranges = rangesByPage.get(item.page) ?? []
    if (!ranges.length) {
      segments.push({ text: item.text, hitKey: lineKey })
      continue
    }
    let pos = item.start
    for (const h of ranges) {
      if (h.end <= pos) continue
      if (h.start >= item.end) break
      const s = Math.max(pos, h.start)
      const e = Math.min(item.end, h.end)
      if (s > pos) segments.push({ text: item.text.slice(pos - item.start, s - item.start), hitKey: lineKey })
      segments.push({ text: item.text.slice(s - item.start, e - item.start), hitKey: h.key })
      pos = e
    }
    if (pos < item.end) segments.push({ text: item.text.slice(pos - item.start, item.end - item.start), hitKey: lineKey })
  }
  // 相邻同 key（含 null）合并，减少 span 数量
  const merged: ReadSegment[] = []
  for (const seg of segments) {
    const last = merged[merged.length - 1]
    if (last && last.hitKey === seg.hitKey) last.text += seg.text
    else merged.push({ ...seg })
  }
  return merged
}

/** 阅读片段的高亮样式：搜索命中与隐私粉底互斥，当前命中单独强调 */
function readSegClass(key: string | null): Record<string, boolean> {
  return {
    'read-pii': isPiiKey(key),
    'read-hit': Boolean(key) && !isPiiKey(key) && key !== currentHitKey.value,
    'search-current': Boolean(key) && !isPiiKey(key) && key === currentHitKey.value,
  }
}

const readView = computed<ReadParaView[]>(() => {
  const rangesByPage = new Map<number, Array<{ key: string; start: number; end: number }>>()
  const keySet = new Set<string>()
  for (const h of searchHits.value) {
    keySet.add(h.key)
    if (h.start === undefined || h.end === undefined) continue
    const list = rangesByPage.get(h.pageIndex) ?? []
    list.push({ key: h.key, start: h.start, end: h.end })
    rangesByPage.set(h.pageIndex, list)
  }
  // 敏感信息高亮：pii 命中并入同一套区间切分（键前缀 pii- 区分样式）
  if (piiHighlightOn.value) {
    for (const [page, items] of piiHitsByPage.value) {
      const list = rangesByPage.get(page) ?? []
      items.forEach((r, k) => {
        const key = `pii-${page}-${k}`
        keySet.add(key)
        list.push({ key, start: r.start, end: r.end })
      })
      rangesByPage.set(page, list)
    }
  }
  for (const list of rangesByPage.values()) list.sort((a, b) => a.start - b.start)
  return readStructure.value.map((para) => {
    const base = {
      heading: para.heading, center: para.center, indent: para.indent,
      firstPage: para.firstPage, startsPage: para.startsPage,
    }
    if (para.cells?.length) {
      let i = 0
      const cells = para.cells.map(() => segmentsForItems([para.items[i++]!], rangesByPage, keySet))
      return { ...base, segments: cells.flat(), cells }
    }
    return { ...base, segments: segmentsForItems(para.items, rangesByPage, keySet) }
  })
})

/* ---------------- 页面实时渲染（pdfjs） ----------------
 * 新数据层不再落盘预览图：kind 为 pdf/word（经 Word COM 转 PDF 管线）的页面
 * 在滚动到可视区附近时用 pdfjs 渲染到 canvas；文本页仍按块渲染。 */

type PdfDocumentProxy = Awaited<ReturnType<typeof pdfjs.getDocument>['promise']>

const pdfSource = shallowRef<PdfDocumentProxy | null>(null)
const pdfSourceFailed = ref(false)
let pdfSourceToken = 0
/** 已完成首帧渲染的页（index → true）：控制文本层/高亮层与文本回退的显隐 */
const renderedPages = ref<Record<number, boolean>>({})
const renderedThumbs = ref<Record<string, boolean>>({})
/** 缩略图最后渲染的代次：工作副本切换后代次变化，强制用新 PDF 重画（即使旧帧仍在显示） */
const thumbEpochs = ref<Record<string, number>>({})
/** 渲染代次：缩放变化后递增，触发可视页按新比例重渲染 */
const renderEpoch = ref(0)
interface RenderRecord { epoch: number; task: { cancel(): void } | null }
const renderTasks = new Map<number, RenderRecord>()
const thumbPending = new Set<string>()
let readerObserver: IntersectionObserver | null = null
let thumbObserver: IntersectionObserver | null = null
let readerResizeObserver: ResizeObserver | null = null
let readerResizeTimer: number | undefined
/** 最近一次用于渲染的阅读区宽度，宽度变化才重绘，避免观察器自触发死循环 */
let readerRenderWidth = 0
let zoomTimer: number | undefined

/** 页面是否用 canvas 渲染：PDF 页一律渲染（含纯图/扫描页——无文本层也按位图显示）；word 页需有文本层 */
function isCanvasPage(pg: PageView): boolean {
  if (pdfSourceFailed.value) return false
  if (!pg.width || !pg.height) return false
  if (doc.value?.format === 'pdf') return true
  return Boolean(pg.textItems?.length)
}

function resetCanvasState(keepFrames = false): void {
  pdfSourceToken++
  for (const record of renderTasks.values()) record.task?.cancel()
  renderTasks.clear()
  thumbPending.clear()
  // 同一文档切换到工作副本（屏蔽/遮盖后）时保留上一帧画面，
  // 等新 PDF 装载并渲染完成后再替换，避免中间闪一帧「（空行）」白屏。
  if (!keepFrames) {
    renderedPages.value = {}
    renderedThumbs.value = {}
    thumbEpochs.value = {}
  }
  const previous = pdfSource.value
  pdfSource.value = null
  if (previous) void previous.destroy()
}

/** 装载当前文档的渲染源：pdf 直接读原文件；word 实时再转一次 PDF（Word COM） */
async function ensurePdfSource(): Promise<void> {
  const current = doc.value
  const token = ++pdfSourceToken
  pdfSourceFailed.value = false
  if (!current) return
  const target = pages.value
  // PDF 源总是装载（纯图/扫描页也要渲染位图）；word 仍以存在文本层为前提
  if (current.format !== 'pdf' && !target.some((p) => p.textItems?.length)) return
  try {
    let bytes: Uint8Array
    if (current.format === 'pdf') {
      bytes = await readBytes(current.sourcePath ?? '')
    } else {
      // outDir 传空：Rust 侧走默认临时目录
      const pdfPath = await docxToPdf(current.renderPath || current.sourcePath || '', '')
      if (!pdfPath) throw new Error('无法生成 Word 页面渲染源，已按文本显示')
      bytes = await readBytes(pdfPath)
    }
    if (token !== pdfSourceToken) return
    const loaded = await pdfjs.getDocument({ data: bytes, isEvalSupported: false }).promise
    if (token !== pdfSourceToken) {
      void loaded.destroy()
      return
    }
    if (loaded.numPages !== target.length) throw new Error('渲染源页数与解析结果不一致，已按文本显示')
    pdfSource.value = loaded
    bumpRenderEpoch()
  } catch (error) {
    if (token !== pdfSourceToken) return
    pdfSourceFailed.value = true
    studio.setMessage(error instanceof Error ? error.message : String(error))
  }
}

function bumpRenderEpoch(): void {
  renderEpoch.value++
  nextTick(() => {
    setupReaderObserver()
    setupThumbObserver()
    setupReaderResize()
  })
}

/**
 * 阅读区宽度变化（分栏、侧栏收展、窗口缩放）后，canvas 位图仍是旧宽度的，
 * 只靠 CSS 压缩会发虚，这里按新宽度重绘可视页。
 */
function setupReaderResize(): void {
  const container = readerScroll.value
  if (!container) return
  if (readerResizeObserver) {
    readerResizeObserver.disconnect()
    readerResizeObserver = null
  }
  readerRenderWidth = Math.round(container.clientWidth)
  readerResizeObserver = new ResizeObserver((entries) => {
    const width = Math.round(entries[0].contentRect.width)
    if (!width || Math.abs(width - readerRenderWidth) < 2) return
    readerRenderWidth = width
    window.clearTimeout(readerResizeTimer)
    readerResizeTimer = window.setTimeout(() => bumpRenderEpoch(), 160)
  })
  readerResizeObserver.observe(container)
}

function setupReaderObserver(): void {
  readerObserver?.disconnect()
  const container = readerScroll.value
  if (!container) return
  readerObserver = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue
      const index = Number((entry.target as HTMLElement).dataset.page)
      if (Number.isInteger(index)) void renderReaderPage(index)
    }
  }, { root: container, rootMargin: '600px 0px' })
  for (const el of Array.from(container.querySelectorAll<HTMLElement>('[data-page]'))) {
    readerObserver.observe(el)
  }
}

function setupThumbObserver(): void {
  thumbObserver?.disconnect()
  thumbObserver = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue
      const id = (entry.target as HTMLElement).dataset.thumb
      if (id) void renderThumb(id)
    }
  }, { rootMargin: '400px 0px' })
  for (const el of Array.from(document.querySelectorAll<HTMLElement>('.thumb-paper[data-thumb]'))) {
    thumbObserver.observe(el)
  }
}

/** 渲染单页到 canvas：按容器宽度与 DPR 定分辨率，缩放代次用于去重与取消 */
async function renderReaderPage(index: number): Promise<void> {
  if (readerMode.value === 'read') return // 阅读模式纯文本流，无需 canvas
  const pageEl = readerScroll.value?.querySelector<HTMLElement>(`[data-page="${index}"]`)
  const canvas = pageEl?.querySelector<HTMLCanvasElement>('canvas.reader-image')
  const source = pdfSource.value
  const pg = pages.value[index]
  if (!pageEl || !canvas || !source || !pg || !isCanvasPage(pg)) return
  const epoch = renderEpoch.value
  const previous = renderTasks.get(index)
  if (previous && previous.epoch === epoch) return
  if (previous?.task) previous.task.cancel()
  const record: RenderRecord = { epoch, task: null }
  renderTasks.set(index, record)
  try {
    const pageNo = (pg.sourceIndex ?? index) + 1
    const pdfPage = await source.getPage(pageNo)
    if (renderTasks.get(index) !== record) return
    const cssWidth = pageEl.clientWidth || Math.round(920 * readerZoom.value)
    const dpr = Math.min(2, window.devicePixelRatio || 1)
    const pageWidth = Math.max(1, pg.width || 595)
    // 背景缓存上限 2560px，避免高倍缩放下位图内存失控
    const scale = Math.min(Math.max(0.05, (cssWidth / pageWidth) * dpr), 2560 / pageWidth)
    const viewport = pdfPage.getViewport({ scale })
    canvas.width = Math.max(1, Math.floor(viewport.width))
    canvas.height = Math.max(1, Math.floor(viewport.height))
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    const task = pdfPage.render({ canvasContext: ctx, viewport })
    record.task = task
    await task.promise
    if (renderTasks.get(index) !== record) return
    renderedPages.value = { ...renderedPages.value, [index]: true }
  } catch {
    // 渲染取消/失败：保持现状（文本回退或旧帧），不打断阅读
  } finally {
    if (renderTasks.get(index) === record) record.task = null
  }
}

/** 渲染缩略图：低分辨率一页一帧，可视区附近懒渲染 */
async function renderThumb(pageId: string): Promise<void> {
  // 同一文档切到工作副本（屏蔽/遮盖）时 keepFrames 保留旧帧避免闪烁，
  // 但代次已递增：这里按代次重画，保证缩略图与正文一样显示遮盖后的内容。
  if (thumbEpochs.value[pageId] === renderEpoch.value || thumbPending.has(pageId)) return
  const index = pages.value.findIndex((p) => p.id === pageId)
  if (index < 0) return
  const pg = pages.value[index]
  const source = pdfSource.value
  const paper = document.querySelector<HTMLElement>(`.thumb-paper[data-thumb="${pageId}"]`)
  const canvas = paper?.querySelector<HTMLCanvasElement>('canvas.thumb-canvas')
  if (!paper || !canvas || !source || !pg || !isCanvasPage(pg)) return
  const epoch = renderEpoch.value
  thumbPending.add(pageId)
  try {
    const pageNo = (pg.sourceIndex ?? index) + 1
    const pdfPage = await source.getPage(pageNo)
    const cssWidth = paper.clientWidth || 200
    const dpr = Math.min(2, window.devicePixelRatio || 1)
    const scale = Math.max(0.05, (cssWidth / Math.max(1, pg.width || 595)) * dpr)
    const viewport = pdfPage.getViewport({ scale })
    canvas.width = Math.max(1, Math.floor(viewport.width))
    canvas.height = Math.max(1, Math.floor(viewport.height))
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    await pdfPage.render({ canvasContext: ctx, viewport }).promise
    if (thumbPending.has(pageId) && epoch === renderEpoch.value) {
      renderedThumbs.value = { ...renderedThumbs.value, [pageId]: true }
      thumbEpochs.value = { ...thumbEpochs.value, [pageId]: epoch }
    }
  } catch {
    // 缩略图失败保持占位线条
  } finally {
    thumbPending.delete(pageId)
  }
}

/**
 * 预存目录标题的文本矩形：PDF 屏蔽后命中页栅格化、文本层消失，
 * 目录随会话指针保存，rects 一并保留，跳转时仍能只闪标题而非整页。
 */
function attachOutlineRects(): void {
  const items = doc.value?.outline
  if (!items?.length || !pages.value.some((p) => p.textItems?.length)) return
  for (const item of items) {
    if (item.rects?.length) continue
    let title = item.title.replace(/\s+/g, '')
    if (title.endsWith('…')) title = title.slice(0, -1)
    const hits = title ? hitsForField(title).filter((h) => h.pageIndex === item.pageIndex) : []
    const rects = hits.length ? rectsFromHits(hits)[item.pageIndex] : undefined
    if (rects?.length) item.rects = rects
  }
}

watch(doc, (next, prev) => {
  // 同一文档切到工作副本（屏蔽/遮盖/撤销后重载）时保留上一帧 canvas，
  // 避免装载新 PDF 期间闪一帧空白；打开另一份文档则清空，防止旧页残留。
  const sameDocReload = !!prev && !!next
    && prev.name === next.name && prev.format === next.format
  // Word 走阅读视图（文字可屏蔽替换），PDF 走版式视图（可框选黑块遮盖）
  readerMode.value = doc.value?.format === 'docx' ? 'read' : 'layout'
  currentPage.value = 0
  readerZoom.value = 1
  searchQuery.value = ''
  currentHitIndex.value = -1
  downloadOpen.value = false
  lastOutcome.value = null
  convertOutcome.value = null
  // 同一文档切到工作副本时保留框选模式：支持连续拖框遮盖，不必每画一框重开一次
  if (!sameDocReload) redactMode.value = false
  boxDrag.value = null
  piiHighlightOn.value = false
  selectOpen.value = false
  selectedRestoreCodes.value = []
  refreshDetect(true)
  attachOutlineRects()
  resetCanvasState(sameDocReload)
  void ensurePdfSource()
  nextTick(() => {
    if (readerScroll.value) readerScroll.value.scrollTop = 0
    setupReaderObserver()
    setupThumbObserver()
  })
})
watch(() => pages.value.length, (len) => {
  if (currentPage.value >= len) currentPage.value = Math.max(0, len - 1)
})
// 缩放拖动防抖后统一重渲染可视页
watch(readerZoom, () => {
  window.clearTimeout(zoomTimer)
  zoomTimer = window.setTimeout(() => { bumpRenderEpoch() }, 180)
})
/**
 * 工具页会把浏览页整段 DOM 卸载（v-if），阅读区/缩略图的 canvas 随之销毁。
 * 但 renderedPages / renderedThumbs 记的是「已渲染过」，切回来时新 canvas 是空白的，
 * 于是整页发白 —— 回到浏览页必须清掉渲染标记并重新挂观察器，按新容器重画。
 */
watch(() => s.view, (view) => {
  if (view === 'viewer') {
    renderedPages.value = {}
    renderedThumbs.value = {}
    thumbPending.clear()
    bumpRenderEpoch()
  } else {
    // 离开浏览页：取消在途渲染任务，避免写进已销毁的 canvas
    for (const record of renderTasks.values()) record.task?.cancel()
    renderTasks.clear()
    thumbPending.clear()
  }
})
watch(searchQuery, () => {
  currentHitIndex.value = searchHits.value.length ? 0 : -1
  if (currentHitIndex.value >= 0) goHit(0)
})
// Word 编辑增量更新内存文档后刷新检测预览（不触发 doc watch 的整本重开）
watch(() => s.docRev, () => {
  refreshDetect()
  currentHitIndex.value = searchHits.value.length ? Math.min(currentHitIndex.value, searchHits.value.length - 1) : -1
})
watch([searchQuery, replaceWith], () => { replaceError.value = '' })

async function importFiles() {
  const paths = await studio.pickFiles()
  if (!paths.length) return
  if (await studio.openFile(paths)) currentPage.value = 0
}

/* ---------------- 浏览页拖入文档：与工具页一致，整窗内容区都能放 ----------------
 * 主窗口关闭了 Tauri 原生拖放（dragDropEnabled=false），实际走 HTML5 拖放：
 * 拖入的 File 通常没有磁盘路径，先落到系统临时目录再交给单文档会话打开。
 * 监听挂一次并按当前视图过滤，避免与 KeepAlive 里的工具页重复消费同一次 drop。 */
const VIEWER_DROP_EXTS = ['docx', 'doc', 'dot', 'pdf']
const VIEWER_DROP_HINT = '支持 Word（.docx / .doc / .dot）与 PDF，一次打开一份'
const viewerDragging = ref(false)
const viewerNotice = ref<{ text: string; kind: 'ok' | 'error' } | null>(null)
let viewerDragDepth = 0
let viewerNoticeTimer: number | undefined
let viewerDropToken = 0
let unlistenViewerDrop: (() => void) | null = null

function showViewerNotice(text: string, kind: 'ok' | 'error' = 'ok'): void {
  viewerNotice.value = { text, kind }
  if (viewerNoticeTimer) window.clearTimeout(viewerNoticeTimer)
  viewerNoticeTimer = window.setTimeout(() => { viewerNotice.value = null }, 5000)
}

function viewerHasFiles(e: DragEvent): boolean {
  return Array.from(e.dataTransfer?.types ?? []).includes('Files')
}

/** 只有浏览页处于空状态（未打开文档）时才接受拖入；已打开文档时一律忽略，避免覆盖当前文档 */
function viewerCanDrop(): boolean {
  return s.view === 'viewer' && !doc.value
}

/** 已打开文档时截断拖放事件，防止 KeepAlive 中的其他工具页把文档加进自己的列表 */
function onRootDragOver(e: DragEvent): void {
  e.preventDefault()
  if (s.view === 'viewer' && doc.value) e.stopPropagation()
}

function onRootDrop(e: DragEvent): void {
  e.preventDefault()
  if (s.view === 'viewer' && doc.value) {
    e.stopPropagation()
    viewerDragDepth = 0
    viewerDragging.value = false
  }
}

function onViewerDragEnter(e: DragEvent): void {
  if (!viewerCanDrop()) {
    viewerDragDepth = 0
    viewerDragging.value = false
    return
  }
  if (!viewerHasFiles(e)) return
  viewerDragDepth++
  viewerDragging.value = true
}

function onViewerDragOver(e: DragEvent): void {
  if (s.view !== 'viewer') return
  e.preventDefault() // 浏览页始终阻止浏览器默认行为，避免文件被浏览器直接打开
  if (!viewerCanDrop() || !viewerHasFiles(e)) return
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
  if (!viewerDragging.value) viewerDragging.value = true
}

function onViewerDragLeave(e: DragEvent): void {
  if (!viewerHasFiles(e) && !viewerDragging.value) return
  viewerDragDepth = Math.max(0, viewerDragDepth - 1)
  if (!viewerDragDepth) viewerDragging.value = false
}

function onViewerDrop(e: DragEvent): void {
  const canDrop = viewerCanDrop()
  viewerDragDepth = 0
  viewerDragging.value = false
  if (s.view !== 'viewer') return
  e.preventDefault()
  if (!canDrop) return // 已打开文档：忽略本次拖入，不替换当前文档
  const { files, folders } = collectDropped(e.dataTransfer)
  if (folders.length) showViewerNotice(foldersNotice(folders), 'error')
  if (files.length) void openDroppedDocs(files)
  else if (!folders.length) showViewerNotice('没有拖入文件，请把 Word / PDF 文档拖到窗口内容区', 'error')
}

/** 落盘时保留原文件名：标题、下载默认名与会话指针都沿用用户看到的那个名字 */
function safeDropName(name: string): string {
  return name.replace(/[\\/:*?"<>|\u0000-\u001F]/g, '_').trim().slice(0, 80) || 'document'
}

async function openDroppedDocs(files: File[]): Promise<void> {
  if (s.busy) return
  const usable: File[] = []
  const bad: string[] = []
  const empty: string[] = []
  for (const f of files) {
    if (!VIEWER_DROP_EXTS.includes(extOfName(f.name))) { bad.push(f.name); continue }
    if (!f.size) { empty.push(f.name); continue }
    usable.push(f)
  }
  if (bad.length) showViewerNotice(`不支持的文件：${listNames(bad)}（${VIEWER_DROP_HINT}）`, 'error')
  else if (empty.length) showViewerNotice(`文件是空的，无法打开：${listNames(empty)}`, 'error')
  if (!usable.length) return

  const first = usable[0]
  try {
    let path = (first as File & { path?: string }).path
    if (!path) {
      const bytes = new Uint8Array(await first.arrayBuffer())
      const tmp = await writeTemp(bytes, extOfName(first.name))
      const sep = Math.max(tmp.lastIndexOf('\\'), tmp.lastIndexOf('/'))
      const named = `${tmp.slice(0, sep + 1)}drop_${Date.now()}_${safeDropName(first.name)}`
      await writeBytes(named, bytes)
      await removeFile(tmp).catch(() => {}) // 只删刚生成的临时中转文件，不动落盘后的正式副本
      path = named
    }
    const opened = await studio.openFile([path])
    if (opened) {
      currentPage.value = 0
      const extra = usable.length > 1 ? `；另有 ${usable.length - 1} 份未打开（浏览页一次只看一份）` : ''
      showViewerNotice(`已打开 ${first.name}${extra}`)
    }
  } catch (error) {
    showViewerNotice(`打开失败：${first.name}（${error instanceof Error ? error.message : String(error)}）`, 'error')
  }
}

function attachViewerDrop(): void {
  window.addEventListener('dragenter', onViewerDragEnter)
  window.addEventListener('dragover', onViewerDragOver)
  window.addEventListener('dragleave', onViewerDragLeave)
  window.addEventListener('drop', onViewerDrop)
  // 原生拖放当前配置关闭，这里仅作兜底：配置打开后也能像工具页一样接住路径
  try {
    const token = ++viewerDropToken
    void getCurrentWebview().onDragDropEvent((event) => {
      if (!viewerCanDrop()) return
      const payload = event.payload
      if (payload.type === 'enter') viewerDragging.value = true
      else if (payload.type === 'leave') viewerDragging.value = false
      else if (payload.type === 'drop') {
        viewerDragging.value = false
        const paths = (payload as { paths?: string[] }).paths ?? []
        if (paths.length) void studio.openFile([paths[0]]).then((ok) => { if (ok) currentPage.value = 0 })
      }
    }).then((unlisten) => {
      if (token !== viewerDropToken || unlistenViewerDrop) unlisten()
      else unlistenViewerDrop = unlisten
    }).catch(() => { /* 非 Tauri 环境由 HTML5 拖放兜底 */ })
  } catch { /* 浏览器预览由 HTML5 拖放兜底 */ }
}

function detachViewerDrop(): void {
  viewerDropToken++
  unlistenViewerDrop?.()
  unlistenViewerDrop = null
  viewerDragDepth = 0
  viewerDragging.value = false
}

/** 刷新 / 左栏重试 / 横幅重新加载共用：有修改时重载工作副本，否则重载原文件；成功后回到第一页 */
async function reloadDoc() {
  if (await studio.reload()) currentPage.value = 0
}

/** Word 转 PDF：转换后直接以 PDF 打开，可用框选/查找黑块遮盖 */
async function convertCurrentToPdf() {
  const outcome = await studio.convertToPdf()
  convertOutcome.value = outcome
  if (outcome.ok && outcome.outPath) void studio.showWorking(outcome.outPath)
}

/* 关闭文档：源文件被外部修改时先弹「下载后关闭」确认 */
const closePrompt = ref(false)
/** 拦截原因：本地有未下载修改 / 源文件被外部改过（文案不同） */
const closePromptReason = computed<'modified' | 'external'>(() => s.workingPath ? 'modified' : 'external')

async function closeDocument() {
  searchOpen.value = false
  downloadOpen.value = false
  if (await studio.requestClose() === 'changed') closePrompt.value = true
}

async function onClosePrompt(download: boolean) {
  closePrompt.value = false
  await studio.confirmClose(download)
}

function startResize(side: 'ctx' | 'tools', event: PointerEvent) {
  event.preventDefault()
  const startX = event.clientX
  const startWidth = side === 'ctx' ? ctxWidth.value : toolsWidth.value
  const min = side === 'ctx' ? PANE_MIN.ctx : PANE_MIN.tools
  const max = side === 'ctx' ? PANE_MAX.ctx : PANE_MAX.tools
  const previousCursor = document.body.style.cursor
  const previousSelect = document.body.style.userSelect
  resizingPane.value = true
  document.body.style.cursor = 'col-resize'
  document.body.style.userSelect = 'none'

  const onMove = (e: PointerEvent) => {
    // 左侧栏向右拖变宽；右侧栏向左拖变宽
    const delta = side === 'ctx' ? e.clientX - startX : startX - e.clientX
    const clamped = Math.max(min, Math.min(max, startWidth + delta))
    if (side === 'ctx') ctxWidth.value = clamped
    else toolsWidth.value = clamped
  }
  const onUp = () => {
    window.removeEventListener('pointermove', onMove)
    window.removeEventListener('pointerup', onUp)
    document.body.style.cursor = previousCursor
    document.body.style.userSelect = previousSelect
    resizingPane.value = false
    try {
      localStorage.setItem('lingyu-pane-widths', JSON.stringify({ ctx: ctxWidth.value, ins: toolsWidth.value }))
    } catch {
      // 本地存储不可用时忽略，不影响拖动
    }
  }
  window.addEventListener('pointermove', onMove)
  window.addEventListener('pointerup', onUp)
}

function goto(pageIndex: number) {
  currentPage.value = Math.max(0, Math.min(pageIndex, Math.max(0, pages.value.length - 1)))
}

/** 页号 → 阅读视图段落锚点（含跨页拼接段：页界在段内按内容比例估算） */
const pageAnchorParas = computed(() => {
  const map = new Map<number, { pi: number; fraction: number }>()
  readStructure.value.forEach((para, pi) => {
    const pageSet = new Set<number>(para.items.map((it) => it.page))
    pageSet.add(para.firstPage)
    for (const p of pageSet) {
      if (map.has(p)) continue
      const before = para.items.filter((it) => it.page < p).length
      map.set(p, { pi, fraction: para.items.length ? before / para.items.length : 0 })
    }
  })
  return map
})

/** 跳转提示：只淡闪落点所在的一行（与搜索黄底 / 隐私粉底区分，用浅天蓝） */
const flashPara = ref(-1)
const flashTop = ref(0)
const flashHeight = ref(0)
let flashTimer: number | undefined

/** 把段内相对位置吸附到最近的一行，返回该行在段落内的 top / height（px） */
function flashLineAt(pi: number, relY: number): { top: number; height: number } {
  const el = readerScroll.value?.querySelector<HTMLElement>(`[data-para="${pi}"]`)
  if (!el) return { top: 0, height: 0 }
  const cs = getComputedStyle(el)
  const lh = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 2 || 24
  const top = Math.max(0, Math.min(Math.max(0, el.offsetHeight - lh), Math.floor(relY / lh) * lh))
  return { top, height: lh }
}

function flashParaAt(pi: number, relY = 0) {
  const line = flashLineAt(pi, relY)
  flashTop.value = line.top
  flashHeight.value = line.height
  if (flashTimer) window.clearTimeout(flashTimer)
  if (flashPara.value === pi) {
    // 连续跳到同一段落：先摘类再下一帧加回，让动画从头重播而不是停在原状
    flashPara.value = -1
    void nextTick(() => {
      flashPara.value = pi
      flashTimer = window.setTimeout(() => { flashPara.value = -1 }, 1700)
    })
    return
  }
  flashPara.value = pi
  flashTimer = window.setTimeout(() => { flashPara.value = -1 }, 1700)
}

/** 版式模式（PDF）：目标页浅天蓝高亮一次，提示跳转落点 */
/** PDF 版式目录跳转：高亮标题所在的文本矩形（而非整页淡闪） */
const flashRectPage = ref(-1)
const flashTitleRects = ref<NormalizedRect[]>([])
let flashTitleTimer: number | undefined
function flashTitleAt(page: number, rects: NormalizedRect[]) {
  if (flashTitleTimer) window.clearTimeout(flashTitleTimer)
  if (flashPageTimer) window.clearTimeout(flashPageTimer)
  flashPage.value = -1
  flashRectPage.value = page
  flashTitleRects.value = rects
  flashTitleTimer = window.setTimeout(() => {
    flashRectPage.value = -1
    flashTitleRects.value = []
  }, 1700)
}

const flashPage = ref(-1)
let flashPageTimer: number | undefined
function flashPageAt(pi: number) {
  if (flashPageTimer) window.clearTimeout(flashPageTimer)
  if (flashTitleTimer) window.clearTimeout(flashTitleTimer)
  flashRectPage.value = -1
  flashTitleRects.value = []
  if (flashPage.value === pi) {
    flashPage.value = -1
    void nextTick(() => {
      flashPage.value = pi
      flashPageTimer = window.setTimeout(() => { flashPage.value = -1 }, 1700)
    })
    return
  }
  flashPage.value = pi
  flashPageTimer = window.setTimeout(() => { flashPage.value = -1 }, 1700)
}

/** 阅读模式：滚动到指定段落（目录标题跳转用，精确落在段落顶部） */
function scrollToPara(pi: number) {
  const container = readerScroll.value
  if (!container) return
  const el = container.querySelector<HTMLElement>(`[data-para="${pi}"]`)
  if (!el) return
  container.scrollTo({ top: Math.max(0, el.offsetTop - 12), behavior: 'smooth' })
  flashParaAt(pi)
}

/** withFlash=false 供搜索命中定位使用：只滚动，不触发目录/缩略图那种浅蓝慢闪 */
function scrollToPage(pageIndex: number, topRatio = 0, withFlash = true) {
  goto(pageIndex)
  // 分栏时左栏（原文件）同步定位；右栏即主阅读器，下面按原逻辑滚动
  if (compareOn.value) compareLeftPane.value?.scrollToPage(pageIndex, topRatio)
  nextTick(() => {
    const container = readerScroll.value
    if (!container) return
    // 阅读模式：段落锚点定位。跨页拼接会把页界溶进段中（原 data-page 锚点
    // 随之消失，回退逻辑会落到前一页），这里直接映射到包含该页内容的段落，
    // 页界位置按「该页之前的文本条目占比」在段内估算。
    if (readerMode.value === 'read') {
      const anchors = pageAnchorParas.value
      const anchor = anchors.get(pageIndex)
        ?? [...anchors.entries()].filter(([p]) => p < pageIndex).sort((a, b) => b[0] - a[0])[0]?.[1]
      if (anchor) {
        const el = container.querySelector<HTMLElement>(`[data-para="${anchor.pi}"]`)
        if (el) {
          const relY = anchor.fraction * el.offsetHeight
          const top = el.offsetTop + relY
          container.scrollTo({ top: Math.max(0, top - 12), behavior: 'smooth' })
          if (withFlash) flashParaAt(anchor.pi, relY)
          return
        }
      }
    }
    // 版式模式：页界可能因跨页拼接溶解（该页无独立锚点）→ 回退到最近的前一个锚点
    const nodes = Array.from(container.querySelectorAll<HTMLElement>('[data-page]'))
    let target = nodes.find((n) => n.dataset.page === String(currentPage.value)) ?? null
    if (!target) {
      for (const n of nodes) {
        if (Number(n.dataset.page) <= currentPage.value) target = n
      }
    }
    if (!target) return
    if (withFlash) flashPageAt(Number(target.dataset.page ?? currentPage.value))
    const top = target.offsetTop + Math.max(0, Math.min(1, topRatio)) * target.offsetHeight
    container.scrollTo({ top: Math.max(0, top - 12), behavior: 'smooth' })
  })
}

/** 目录条目 → 阅读视图段落下标（按标题文本匹配，标题可能被截断为 27 字+…） */
function outlineParaIndex(item: { title: string; pageIndex: number }): number {
  let title = normText(item.title)
  if (title.endsWith('…')) title = title.slice(0, -1)
  if (!title) return -1
  return readStructure.value.findIndex((para) => {
    if (para.firstPage !== item.pageIndex && !para.items.some((it) => it.page === item.pageIndex)) return false
    const t = normText(para.items.map((it) => it.text).join(''))
    return t === title || t.startsWith(title) || title.startsWith(t)
  })
}

/** 目录跳转：阅读模式定位标题段落；PDF 版式模式按标题文字定位矩形并高亮标题本身 */
function scrollToOutline(item: { title: string; pageIndex: number; top?: number; rects?: NormalizedRect[] }) {
  // 分栏时左栏（原文件）同步定位；右栏即主阅读器，下面按原逻辑滚动
  if (compareOn.value) compareLeftPane.value?.scrollToOutline(item)
  if (readerMode.value === 'read') {
    const pi = outlineParaIndex(item)
    if (pi >= 0) {
      goto(item.pageIndex)
      nextTick(() => scrollToPara(pi))
      return
    }
    scrollToPage(item.pageIndex)
    return
  }
  // 版式模式：优先用屏蔽前预存的标题矩形（PDF 栅格化后文本层已消失）；
  // 没有则从当前文本层按标题文字定位（目录标题可能被截断为 27 字+…）。
  let rects = item.rects?.length ? item.rects : undefined
  if (!rects) {
    let title = item.title.replace(/\s+/g, '')
    if (title.endsWith('…')) title = title.slice(0, -1)
    const hits = title ? hitsForField(title).filter((h) => h.pageIndex === item.pageIndex) : []
    rects = hits.length ? rectsFromHits(hits)[item.pageIndex] : undefined
  }
  // 老会话无预存矩形且文本层定位不到时，用目录自带的页内 top 画一条标题带，
  // 仍然只提示标题所在位置，不再整页高亮。
  if (!rects?.length && typeof item.top === 'number') {
    rects = [{ x: 0.06, y: Math.max(0, Math.min(0.98, item.top)), width: 0.88, height: 0.035 }]
  }
  if (rects?.length) {
    goto(item.pageIndex)
    nextTick(() => {
      const container = readerScroll.value
      const target = container?.querySelector<HTMLElement>(`[data-page="${item.pageIndex}"]`)
      if (container && target) {
        const top = target.offsetTop + Math.max(0, rects[0].y - 0.02) * target.offsetHeight
        container.scrollTo({ top: Math.max(0, top - 12), behavior: 'smooth' })
      }
      flashTitleAt(item.pageIndex, rects)
    })
    return
  }
  // 标题在文本层定位不到（扫描页/无文本层）才回退到整页提示
  scrollToPage(item.pageIndex, item.top ?? 0)
}

function activatePage(pageIndex: number) { scrollToPage(pageIndex) }

/**
 * 阅读模式按「页锚点」反算当前页：跨页拼接会让 [data-page] 变稀疏，
 * 且节点下标 ≠ 页码（第 8 页可能被算成第 5 页）。这里复用跳转用的
 * pageAnchorParas，取落点之前最靠后的那一页。
 */
function readPageAtScroll(container: HTMLElement, threshold: number): number {
  const paras = Array.from(container.querySelectorAll<HTMLElement>('[data-para]'))
  if (!paras.length) return -1
  let active = -1
  let bestTop = -Infinity
  for (const [page, anchor] of pageAnchorParas.value) {
    const el = paras[anchor.pi]
    if (!el) continue
    const top = el.offsetTop + anchor.fraction * el.offsetHeight
    if (top <= threshold && top >= bestTop) {
      bestTop = top
      active = page
    }
  }
  return active
}

function onReaderScroll() {
  const container = readerScroll.value
  if (!container) return
  const threshold = container.scrollTop + 90
  if (readerMode.value === 'read') {
    const active = readPageAtScroll(container, threshold)
    if (active >= 0 && active !== currentPage.value) currentPage.value = active
    return
  }
  // 版式模式：一页一个 [data-page]，用属性值而非节点下标，避免解析错位
  const nodes = Array.from(container.querySelectorAll<HTMLElement>('[data-page]'))
  if (!nodes.length) return
  let active = 0
  nodes.forEach((node) => {
    const page = Number(node.dataset.page)
    if (Number.isInteger(page) && node.offsetTop <= threshold) active = page
  })
  if (active !== currentPage.value) currentPage.value = active
}

/** 页面容器样式：canvas 页在首帧渲染前就按页面纵横比占位，保证目录/搜索跳转的 offsetTop 稳定 */
function pageStyle(pg: PageView): Record<string, string | number> {
  const style: Record<string, string | number> = {
    width: `${Math.round(920 * readerZoom.value)}px`,
    maxWidth: readerZoom.value <= 1 ? '100%' : 'none',
  }
  if (isCanvasPage(pg) && pg.width && pg.height) {
    style.minHeight = '0px'
    style.aspectRatio = `${pg.width} / ${pg.height}`
  }
  return style
}

function textItemStyle(item: DocTextItem, pageWidth?: number, pageHeight?: number) {
  const pw = Math.max(1, pageWidth || 595)
  const ph = Math.max(1, pageHeight || 842)
  // item.height 是相对页高的归一化值，乘页高还原出 PDF 字号(pt)；
  // 100cqw 等于页面显示宽度（对应 PDF 页宽 pw），按同比例换算显示字号。
  const fontSizePt = Math.max(1, item.height * ph)
  return {
    left: `${item.x * 100}%`,
    top: `${item.y * 100}%`,
    width: `${item.width * 100}%`,
    height: `${item.height * 100}%`,
    fontSize: `${((fontSizePt / pw) * 100).toFixed(3)}cqw`,
  }
}

/** 片段内字符宽度（全角≈1em、ASCII 按字体度量），避免等宽内插造成黑块左右偏移 */
let measureCtx: CanvasRenderingContext2D | null | undefined
const charWeightCache = new Map<string, number[]>()
function charWeights(item: DocTextItem, pg: PageView): number[] {
  const pt10 = Math.max(1, Math.round((item.height || 0) * (pg.height || 595) * 10))
  const key = `${item.text}\u0000${pt10}`
  const cached = charWeightCache.get(key)
  if (cached) return cached
  if (measureCtx === undefined) measureCtx = document.createElement('canvas').getContext('2d')
  const weights: number[] = []
  if (measureCtx) measureCtx.font = `${pt10 / 10}px sans-serif`
  for (let i = 0; i < item.text.length; i++) {
    const ch = item.text[i]
    weights.push(measureCtx ? Math.max(0.01, measureCtx.measureText(ch).width) : (/[\u2e80-\uffef]/.test(ch) ? 1 : 0.5))
  }
  if (charWeightCache.size > 3000) charWeightCache.clear()
  charWeightCache.set(key, weights)
  return weights
}

/** 单个命中在页内的矩形（与文本层、搜索高亮、黑块遮盖共用同一套定位） */
function rectsForHit(hit: SearchHit, pg: PageView | undefined): NormalizedRect[] {
  const out: NormalizedRect[] = []
  if (hit.start === undefined || hit.end === undefined || !pg?.textItems?.length) return out
  for (const item of pg.textItems) {
    if (item.end <= hit.start || item.start >= hit.end) continue
    const s = Math.max(0, hit.start - item.start)
    const e = Math.min(item.text.length, hit.end - item.start)
    if (e <= s) continue
    const weights = charWeights(item, pg)
    const total = weights.reduce((a, b) => a + b, 0) || item.text.length || 1
    const ratio = (n: number) => {
      let sum = 0
      for (let i = 0; i < n; i++) sum += weights[i] || 0
      return sum / total
    }
    out.push({
      x: item.x + ratio(s) * item.width,
      y: item.y,
      width: (ratio(e) - ratio(s)) * item.width,
      height: item.height,
    })
  }
  return out
}

/** 命中 → 归一化矩形；pageBase=1 供 PDF 遮盖（1 基页码），默认 0 供高亮层 */
function rectsFromHits(hits: SearchHit[], pageBase = 0): Record<number, NormalizedRect[]> {
  const out: Record<number, NormalizedRect[]> = {}
  for (const hit of hits) {
    const rects = rectsForHit(hit, pages.value[hit.pageIndex])
    if (!rects.length) continue
    const key = hit.pageIndex + pageBase
    ;(out[key] ??= []).push(...rects)
  }
  return out
}

/** 用 PDF 文本坐标直接绘制搜索高亮，避免依赖浏览器字体渲染造成错位 */
const highlightRectsByPage = computed(() => {
  const map = new Map<number, Array<{ key: string; rect: NormalizedRect }>>()
  for (const hit of searchHits.value) {
    const rects = rectsForHit(hit, pages.value[hit.pageIndex])
    if (!rects.length) continue
    const list = map.get(hit.pageIndex) ?? []
    for (const rect of rects) list.push({ key: hit.key, rect })
    map.set(hit.pageIndex, list)
  }
  return map
})

function rectStyle(rect: NormalizedRect, vPad = 0) {
  // vPad 为相对片段高度的上下扩展比例，用于让搜索高亮在视觉上更饱满
  const pad = rect.height * vPad
  return {
    left: `${rect.x * 100}%`,
    top: `${(rect.y - pad) * 100}%`,
    width: `${rect.width * 100}%`,
    height: `${(rect.height + pad * 2) * 100}%`,
  }
}

function goHit(index: number) {
  if (!searchHits.value.length) return
  currentHitIndex.value = (index + searchHits.value.length) % searchHits.value.length
  // 搜索定位不复用跳转提示：命中词已有黄底标记，再加浅蓝段落慢闪会误以为点了目录
  scrollToPage(searchHits.value[currentHitIndex.value].pageIndex, 0, false)
}

function nextSearchHit() { goHit(currentHitIndex.value + 1) }
function prevSearchHit() { goHit(currentHitIndex.value - 1) }

function onReaderPageInput(event: Event) {
  const value = Number((event.target as HTMLInputElement).value)
  scrollToPage(Number.isFinite(value) ? value - 1 : 0)
}

function zoomIn() { readerZoom.value = Math.min(2, +(readerZoom.value + 0.1).toFixed(2)) }
function zoomOut() { readerZoom.value = Math.max(0.6, +(readerZoom.value - 0.1).toFixed(2)) }
function zoomFit() { readerZoom.value = 1 }

function prevPage() { scrollToPage(currentPage.value - 1) }
function nextPage() { scrollToPage(currentPage.value + 1) }

async function openSearch() {
  searchOpen.value = true
  await nextTick()
  searchInput.value?.focus()
  searchInput.value?.select()
}
function closeSearch() {
  searchOpen.value = false
  searchQuery.value = ''
  currentHitIndex.value = -1
  replaceExpanded.value = false
  replaceError.value = ''
}
/** 搜索图标常驻：点一次开弹窗，再点一次关闭 */
function toggleSearch() {
  if (searchOpen.value) closeSearch()
  else void openSearch()
}
/** 切换替换行（Ctrl+H 会直接展开并聚焦查找框） */
async function openReplace() {
  if (!isWord.value) return
  searchOpen.value = true
  replaceExpanded.value = true
  await nextTick()
  searchInput.value?.focus()
  searchInput.value?.select()
}
async function toggleReplace() {
  if (!isWord.value) return
  if (!searchOpen.value) { await openReplace(); return }
  replaceExpanded.value = !replaceExpanded.value
  if (replaceExpanded.value) {
    await nextTick()
    replaceInput.value?.focus()
  }
}
/** 仅保留全部替换：完全匹配搜索词的所有出现 */
async function replaceAll() {
  if (!isWord.value || !searchQuery.value.trim() || s.busy || !replaceCount.value) return
  const needle = searchQuery.value
  const outcome = await studio.replaceTexts(needle, replaceWith.value, { caseSensitive: true })
  replaceError.value = outcome.ok ? '' : (outcome.message || '替换失败')
  if (!outcome.ok || !outcome.outPath) return
  // Word 文本改动已增量同步到内存，不重开文件、不重置查找词
  await nextTick()
  currentHitIndex.value = searchHits.value.length ? 0 : -1
  if (currentHitIndex.value >= 0) goHit(currentHitIndex.value)
  searchInput.value?.focus()
}

function onViewerKeydown(event: KeyboardEvent) {
  const target = event.target as HTMLElement | null
  const typing = Boolean(target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable))
  const mod = event.ctrlKey || event.metaKey

  if (mod && event.key.toLowerCase() === 'f') {
    event.preventDefault()
    void openSearch()
    return
  }
  if (mod && event.key.toLowerCase() === 'h') {
    event.preventDefault()
    void openReplace()
    return
  }
  if (event.key === 'Escape') {
    if (boxDrag.value) { event.preventDefault(); cancelBoxDrag() }
    else if (redactMode.value) { event.preventDefault(); redactMode.value = false }
    else if (searchOpen.value) { event.preventDefault(); closeSearch() }
    else if (downloadOpen.value) { event.preventDefault(); downloadOpen.value = false }
    else if (userExportOpen.value) { event.preventDefault(); userExportOpen.value = false }
    else if (templateExportOpen.value) { event.preventDefault(); templateExportOpen.value = false }
    return
  }
  if (typing) return

  // 处理链撤销/回退：输入框内不劫持（原生文本撤销优先）
  if (mod && event.shiftKey && event.key.toLowerCase() === 'z') { event.preventDefault(); void studio.redo(); return }
  if (mod && event.key.toLowerCase() === 'z') { event.preventDefault(); void studio.undo(); return }
  if (mod && event.key.toLowerCase() === 'y') { event.preventDefault(); void studio.redo(); return }

  if (event.key === 'F3') {
    event.preventDefault()
    if (event.shiftKey) prevSearchHit()
    else nextSearchHit()
    return
  }
  if (mod && (event.key === '=' || event.key === '+')) { event.preventDefault(); zoomIn(); return }
  if (mod && event.key === '-') { event.preventDefault(); zoomOut(); return }
  if (mod && event.key === '0') { event.preventDefault(); zoomFit(); return }
  if (event.key === 'PageUp') { event.preventDefault(); prevPage(); return }
  if (event.key === 'PageDown') { event.preventDefault(); nextPage(); return }
}

function onGlobalPointerDown(event: PointerEvent) {
  const target = event.target as Node | null
  if (!target) return
  if (downloadOpen.value && downloadWrapRef.value && !downloadWrapRef.value.contains(target)) {
    downloadOpen.value = false
  }
  if (userExportOpen.value && userExportWrapRef.value && !userExportWrapRef.value.contains(target)) {
    userExportOpen.value = false
  }
  if (templateExportOpen.value && templateExportWrapRef.value && !templateExportWrapRef.value.contains(target)) {
    templateExportOpen.value = false
  }
}

function toggleDownload() {
  const next = !downloadOpen.value
  downloadOpen.value = next
}

function toggleUserExport() {
  const next = !userExportOpen.value
  userExportOpen.value = next
}

function toggleTemplateExport() {
  templateExportOpen.value = !templateExportOpen.value
}

async function downloadTemplateDocument(kind: 'plain' | 'masked') {
  templateExportOpen.value = false
  if (kind === 'plain') await templateToolRef.value?.downloadPlain()
  else await templateToolRef.value?.downloadMasked()
}

async function exportUserInfo(format: 'csv' | 'txt') {
  userExportOpen.value = false
  await userInfoRef.value?.exportData(format)
}

onMounted(() => {
  window.addEventListener('keydown', onViewerKeydown)
  window.addEventListener('pointerdown', onGlobalPointerDown)
  attachViewerDrop()
})
onUnmounted(() => {
  window.clearTimeout(updateCheckTimer)
  window.clearTimeout(standaloneTimer)
  window.clearTimeout(viewerNoticeTimer)
  detachViewerDrop()
  window.removeEventListener('keydown', onViewerKeydown)
  window.removeEventListener('pointerdown', onGlobalPointerDown)
  window.clearTimeout(zoomTimer)
  window.clearTimeout(readerResizeTimer)
  readerResizeObserver?.disconnect()
  readerResizeObserver = null
  readerObserver?.disconnect()
  thumbObserver?.disconnect()
  resetCanvasState()
  studio.dispose()
})

function canDownload(format: string): boolean {
  if (!doc.value) return false
  if (format === 'source') return true
  return format === 'pdf' && doc.value.format === 'docx'
}

async function download(format: string) {
  downloadOpen.value = false
  await studio.export(format)
}

onMounted(() => {
  // init 内会装载共享的屏蔽设置/映射库；装载完成后按真实设置回填界面并重算预览
  void studio.init().then(() => {
    syncSettingsRefs()
    refreshDetect()
  })
  void loadAppVersion()
  updateCheckTimer = window.setTimeout(() => void checkUpdate(true), 4000)
})
</script>

<template>
  <div class="workbench" @dragover="onRootDragOver" @drop="onRootDrop">
    <!-- 浏览页拖入遮罩：仅在没有打开文档时把 Word / PDF 拖到窗口任意内容区 -->
    <div v-if="viewerCanDrop() && viewerDragging" class="viewer-drop">
      <div class="viewer-drop-glyph"><FilePlus2 :size="30" :stroke-width="1.5" /></div>
      <strong>松开打开文档</strong>
      <span>{{ VIEWER_DROP_HINT }}</span>
    </div>
    <div v-if="s.view === 'viewer' && viewerNotice" class="viewer-drop-notice" :class="viewerNotice.kind">
      {{ viewerNotice.text }}
    </div>
    <header class="titlebar">
      <div class="app-brand">
        <span class="app-logo"><FileStack :size="18" :stroke-width="2.2" /></span>
        <strong>灵屿工作室</strong>
        <span class="app-sub">本地文档工作台</span>
      </div>
      <div class="top-actions">
        <template v-if="s.view === 'viewer'">
          <button class="top-btn" :disabled="s.busy" @click="importFiles"><FilePlus2 :size="15" /> 打开</button>
          <div ref="downloadWrapRef" class="download-wrap">
            <button class="top-btn primary" :disabled="!doc || s.busy" @click="toggleDownload">
              <Download :size="15" /> 下载 <ChevronDown :size="13" />
            </button>
            <div v-if="downloadOpen" class="download-menu" @click.stop>
              <button v-for="f in downloadFormats" :key="f.key" :disabled="!canDownload(f.key) || s.busy" @click="download(f.key)">
                <span>{{ f.label }}</span><small>{{ f.key === 'source' ? '原始文档' : f.key.toUpperCase() }}</small>
              </button>
            </div>
          </div>
          <span class="sep"></span>
          <button class="top-btn icon-only" :class="{ on: !contextCollapsed }"
            @click="contextCollapsed = !contextCollapsed"><PanelLeft :size="15" /></button>
          <button class="top-btn icon-only" :class="{ on: !toolsCollapsed }"
            @click="toolsCollapsed = !toolsCollapsed"><PanelRight :size="15" /></button>
        </template>
        <template v-else-if="s.view === 'pdf-tools'">
          <button class="top-btn" @click="pdfToolRef?.openAddPicker()"><ImagePlus :size="15" /> 添加</button>
          <button class="top-btn" :disabled="!pdfToolRef?.itemCount" @click="pdfToolRef?.clearAll()"><Trash2 :size="15" /> 清空</button>
          <button class="top-btn primary" :disabled="!pdfToolRef?.canExport || !!pdfToolRef?.busy" @click="pdfToolRef?.exportPdf()">
            <Download :size="15" /> 生成并保存 PDF
          </button>
          <button class="top-btn" :disabled="!pdfToolRef?.canExportSelected || !!pdfToolRef?.busy"
            :title="`仅下载勾选的 ${pdfToolRef?.selectedCount || 0} 页`" @click="pdfToolRef?.exportSelectedPdf()">
            <ListChecks :size="15" /> 下载所选页
          </button>
          <span class="sep"></span>
          <div class="pane-switch">
            <button class="pane-switch-btn" disabled title="PDF 工具页没有左侧栏" aria-label="左侧栏不可用"><PanelLeft :size="16" /></button>
            <button class="pane-switch-btn" :class="{ on: !toolsCollapsed }"
              :aria-label="toolsCollapsed ? '展开右侧栏' : '收起右侧栏'"
              @click="toolsCollapsed = !toolsCollapsed"><PanelRight :size="16" /></button>
          </div>
        </template>
        <template v-else-if="s.view === 'island'">
          <span class="view-hint">功能与规则说明，页面及胶囊文案可在此编辑</span>
        </template>
        <template v-else-if="s.view === 'about'">
          <span class="view-hint">版本与更新、功能说明都在下方页面中</span>
        </template>
        <template v-else-if="s.view === 'excel-tool'">
          <button class="top-btn" :disabled="s.busy" @click="excelToolRef?.openAddPicker()"><FilePlus2 :size="15" /> 添加</button>
          <button class="top-btn" :disabled="!excelToolRef?.getItemCount()" @click="excelToolRef?.clearAll()"><Trash2 :size="15" /> 清空</button>
          <button class="top-btn primary" :disabled="!excelToolRef?.getItemCount() || s.busy" @click="excelToolRef?.exportXlsx()"><Download :size="15" /> 下载</button>
          <span class="sep"></span>
          <button class="top-btn icon-only" :class="{ on: !queueCollapsed }"
            @click="queueCollapsed = !queueCollapsed"><PanelLeft :size="15" /></button>
          <button class="top-btn icon-only" :class="{ on: !toolsCollapsed }"
            @click="toolsCollapsed = !toolsCollapsed"><PanelRight :size="15" /></button>
        </template>
        <template v-else-if="s.view === 'user-info'">
          <button class="top-btn" @click="userInfoRef?.openAddPicker()"><FilePlus2 :size="15" /> 添加文档</button>
          <button class="top-btn" :disabled="!userInfoRef?.getItemCount()" @click="userInfoRef?.reextract()"><RefreshCw :size="15" /> 重新提取</button>
          <button class="top-btn" :disabled="!userInfoRef?.getItemCount()" @click="userInfoRef?.clearAll()"><Trash2 :size="15" /> 清空</button>
          <div ref="userExportWrapRef" class="download-wrap">
            <button class="top-btn primary" :disabled="!userInfoRef?.getItemCount()" @click="toggleUserExport">
              <Download :size="15" /> 导出 <ChevronDown :size="13" />
            </button>
            <div v-if="userExportOpen" class="download-menu" @click.stop>
              <button :disabled="!userInfoRef?.getItemCount()" @click="exportUserInfo('csv')">
                <span>导出 CSV</span><small>表格</small>
              </button>
              <button :disabled="!userInfoRef?.getItemCount()" @click="exportUserInfo('txt')">
                <span>导出 TXT</span><small>文本</small>
              </button>
            </div>
          </div>
          <span class="sep"></span>
          <button class="top-btn icon-only" :class="{ on: !queueCollapsed }"
            @click="queueCollapsed = !queueCollapsed"><PanelLeft :size="15" /></button>
          <button class="top-btn icon-only" :class="{ on: !toolsCollapsed }"
            @click="toolsCollapsed = !toolsCollapsed"><PanelRight :size="15" /></button>
        </template>
        <template v-else-if="s.view === 'doc-template'">
          <button class="top-btn" :disabled="!!templateToolRef?.busy" @click="templateToolRef?.openDataPicker()"><FilePlus2 :size="15" /> 上传</button>
          <button class="top-btn" :disabled="!templateToolRef?.getItemCount() || !!templateToolRef?.busy" @click="templateToolRef?.clearFields()"><Trash2 :size="15" /> 清空</button>
          <div ref="templateExportWrapRef" class="download-wrap">
            <button class="top-btn" :disabled="!templateToolRef?.getItemCount() || !!templateToolRef?.busy" @click="toggleTemplateExport">
              <Download :size="15" /> 下载 <ChevronDown :size="13" />
            </button>
            <div v-if="templateExportOpen" class="download-menu" @click.stop>
              <button :disabled="!templateToolRef?.getItemCount() || !!templateToolRef?.busy" @click="downloadTemplateDocument('plain')">
                <span>下载普通版</span><small>替换后 Word 文档</small>
              </button>
              <button :disabled="!templateToolRef?.getItemCount() || !!templateToolRef?.busy" @click="downloadTemplateDocument('masked')">
                <span>下载屏蔽版</span><small>脱敏 Word 文档</small>
              </button>
            </div>
          </div>
        </template>
        <template v-else-if="s.view === 'agent'">
          <span class="view-hint">对话整理文档 · 上传先脱敏 · 产物本地还原</span>
          <span class="sep"></span>
          <button class="top-btn icon-only" :class="{ on: !queueCollapsed }"
            @click="queueCollapsed = !queueCollapsed"><PanelLeft :size="15" /></button>
          <button class="top-btn icon-only" :class="{ on: !toolsCollapsed }"
            @click="toolsCollapsed = !toolsCollapsed"><PanelRight :size="15" /></button>
        </template>
        <template v-else>
          <button class="top-btn" @click="ocrScanRef?.openAddPicker()"><ImagePlus :size="15" /> 添加</button>
          <button class="top-btn" @click="ocrScanRef?.captureScreen()"><ClipboardPaste :size="15" /> 截图</button>
          <button class="top-btn" :disabled="!ocrScanRef?.getItemCount()" @click="ocrScanRef?.clearAll()"><Trash2 :size="15" /> 清空</button>
          <span class="sep"></span>
          <button class="top-btn icon-only" :class="{ on: !queueCollapsed }"
            @click="queueCollapsed = !queueCollapsed"><PanelLeft :size="15" /></button>
          <button class="top-btn icon-only" :class="{ on: !toolsCollapsed }"
            @click="toolsCollapsed = !toolsCollapsed"><PanelRight :size="15" /></button>
        </template>
        <span v-if="s.busy" class="busy-chip"><i></i> {{ s.busyLabel || '处理中' }}</span>
      </div>
    </header>

    <div class="workbench-body"
      :class="{ 'ctx-collapsed': contextCollapsed, 'tools-collapsed': toolsCollapsed, 'viewer-mode': s.view === 'viewer', 'tool-mode': s.view === 'pdf-tools', 'ocr-mode': s.view === 'ocr-scan', 'island-mode': s.view === 'island', 'about-mode': s.view === 'about', 'full-mode': s.view === 'excel-tool' || s.view === 'user-info' || s.view === 'doc-template' || s.view === 'agent', resizing: resizingPane }"
      :style="{ '--ctx-w': contextCollapsed ? '0px' : `${ctxWidth}px`, '--tools-w': toolsCollapsed ? '0px' : `${toolsWidth}px` }">
      <!-- 浏览页左右栏、OCR 页左队列栏共用 ctx 宽度；三页右侧栏共用 tools 宽度 -->
      <div v-if="s.view !== 'about' && s.view !== 'island' && ((s.view === 'viewer' && !contextCollapsed) || ((s.view === 'ocr-scan' || s.view === 'excel-tool' || s.view === 'user-info' || s.view === 'agent') && !queueCollapsed))"
        class="pane-resizer resizer-ctx"
        :style="{ left: `calc(64px + ${ctxWidth}px - 4px)` }"
        @pointerdown="startResize('ctx', $event)"></div>
      <div v-if="s.view !== 'about' && s.view !== 'island' && s.view !== 'doc-template' && !toolsCollapsed" class="pane-resizer resizer-tools"
        :style="{ right: `calc(${toolsWidth}px - 4px)` }"
        @pointerdown="startResize('tools', $event)"></div>
      <aside class="rail">
        <button class="rail-btn" :class="{ active: s.view === 'viewer' }" @click="studio.setView('viewer')">
          <BookOpen :size="18" />
          <small>浏览</small>
        </button>
        <button class="rail-btn" :class="{ active: s.view === 'user-info' }" @click="studio.setView('user-info')">
          <UserRoundSearch :size="18" />
          <small>提取</small>
        </button>
        <button class="rail-btn" :class="{ active: s.view === 'doc-template' }" @click="studio.setView('doc-template')">
          <FileDown :size="18" />
          <small>制作</small>
        </button>
        <button class="rail-btn" :class="{ active: s.view === 'pdf-tools' }" @click="studio.setView('pdf-tools')">
          <Layers :size="18" />
          <small class="multiline">PDF<br />工具</small>
        </button>
        <button class="rail-btn" :class="{ active: s.view === 'ocr-scan' }" @click="studio.setView('ocr-scan')">
          <ScanSearch :size="18" />
          <small class="multiline">OCR<br />扫描</small>
        </button>
        <button class="rail-btn" :class="{ active: s.view === 'excel-tool' }" @click="studio.setView('excel-tool')">
          <FileSpreadsheet :size="18" />
          <small class="multiline">Excel<br />工具</small>
        </button>
        <button class="rail-btn" :class="{ active: s.view === 'agent' }" @click="studio.setView('agent')">
          <Bot :size="18" />
          <small class="multiline">AI<br />Agent</small>
        </button>
        <button class="rail-btn" :class="{ active: s.view === 'island' }" @click="studio.setView('island')">
          <Compass :size="18" />
          <small>灵屿岛</small>
        </button>
        <div class="rail-spacer"></div>
        <button class="rail-btn about-btn" :class="{ active: s.view === 'about' }" @click="openAbout">
          <Info :size="18" />
          <small>关于</small>
          <span v-if="aboutHasUpdate" class="update-badge" aria-label="发现新版本">新</span>
        </button>
      </aside>

      <template v-if="s.view === 'viewer'">
      <aside class="context">
        <div class="tabs">
          <button :class="{ active: leftTab === 'pages' }" :disabled="s.busy" @click="leftTab = 'pages'"><LayoutGrid :size="14" /> 缩略图</button>
          <button :class="{ active: leftTab === 'outline' }" :disabled="s.busy" @click="leftTab = 'outline'"><ListChecks :size="14" /> 目录</button>
        </div>

        <div v-show="leftTab === 'pages'" class="context-section">
          <div class="panel-caption">
            <span>共 {{ pages.length }} 页</span>
            <button class="icon-btn tiny" @click="scrollToPage(0)"><ChevronsLeft :size="13" /></button>
          </div>
          <div class="page-list viewer-thumbs">
            <div v-for="(pg, i) in pages" :key="pg.id" class="page-thumb"
              :class="{ active: i === currentPage }" @click="activatePage(i)">
              <div class="thumb-paper" :data-thumb="pg.id">
                <canvas v-show="renderedThumbs[pg.id]" class="thumb-canvas"></canvas>
                <template v-if="!renderedThumbs[pg.id]">
                  <div class="thumb-line title" v-if="pg.blocks[0]"></div>
                  <div class="thumb-line" v-for="(_, k) in Math.min(5, pg.blocks.length)" :key="k"></div>
                </template>
              </div>
              <div class="thumb-meta">
                <span>第 {{ i + 1 }} 页</span>
                <small>{{ pg.kind === 'pdf' ? 'PDF' : pg.kind === 'word' ? 'Word' : `${pg.blocks.filter((b) => b.text).length} 段` }}</small>
              </div>
            </div>
          </div>
          <div v-if="!doc" class="panel-empty">
            <template v-if="s.session">
              <div class="panel-warn">
                <Info :size="15" />
                <p class="warn-title">{{ s.sourceMissing ? '源文件不存在或已被移动，缩略图无法生成' : '文档加载失败，缩略图暂不可用' }}</p>
                <p class="warn-path">{{ s.session.sourcePath }}</p>
                <p v-if="!s.sourceMissing && s.loadError" class="warn-path">{{ s.loadError }}</p>
                <button class="warn-retry" :disabled="s.busy" @click="reloadDoc"><RefreshCw :size="13" /> 重试</button>
              </div>
            </template>
            <template v-else>先打开或拖入一份文档</template>
          </div>
        </div>

        <div v-show="leftTab === 'outline'" class="context-section">
          <div class="panel-caption"><span>已识别 {{ outline.length }} 项目录</span></div>
          <div class="outline-list">
            <button v-for="item in outline" :key="item.id" class="outline-item"
              @click="scrollToOutline(item)">
              <span class="outline-title" :style="{ paddingLeft: `${((item.level ?? 1) - 1) * 12}px` }">{{ item.title }}</span>
              <small>{{ item.pageIndex + 1 }}</small>
            </button>
            <div v-if="!outline.length" class="panel-empty">未识别到目录</div>
          </div>
        </div>

      </aside>

      <section class="workspace">
        <div v-if="s.externalChanged" class="change-banner">
          <Info :size="14" />
          <span>原文档已被外部修改，当前显示的是打开时的版本</span>
          <button class="banner-btn" :disabled="s.busy" @click="reloadDoc"><RefreshCw :size="13" /> 重新加载</button>
          <button class="banner-btn ghost" @click="studio.dismissExternal()">忽略</button>
        </div>
        <div class="reader-stage">
          <div v-if="doc" class="reader-topbar" :class="{ 'busy-disabled': s.busy }">
            <div class="rt-side rt-left">
              <button class="rt-icon-btn" aria-label="撤销 (Ctrl+Z)" :disabled="s.busy || !canUndo"
                @click="studio.undo()"><Undo2 :size="15" /></button>
              <button class="rt-icon-btn" aria-label="回退 (Ctrl+Y)" :disabled="s.busy || !canRedo"
                @click="studio.redo()"><Redo2 :size="15" /></button>
              <button class="rt-icon-btn" :class="{ on: compareOn }"
                :aria-label="compareOn ? '退出对比分栏' : '原文件与修改后对比'"
                :disabled="s.busy || compareLoading || !s.session?.sourcePath"
                @click="toggleCompare"><Columns2 :size="15" /></button>
              <button class="rt-icon-btn" :class="{ on: piiHighlightOn }"
                :aria-label="piiHighlightOn ? '取消敏感信息高亮' : '高亮显示敏感信息'" :disabled="s.busy"
                @click="piiHighlightOn = !piiHighlightOn"><ScanSearch :size="15" /></button>
              <button v-if="doc.format === 'pdf' && readerMode === 'layout'" class="rt-icon-btn" :class="{ on: redactMode }"
                :aria-label="redactMode ? '退出框选遮盖' : '框选遮盖（仅 PDF）'" :disabled="s.busy"
                @click="redactMode = !redactMode"><SquareDashedMousePointer :size="15" /></button>
            </div>
            <div class="rt-title">{{ doc.name }}</div>
            <div class="rt-side rt-right">
              <div v-if="searchOpen" class="reader-search">
                <div class="find-row">
                  <Search :size="14" class="find-glyph" />
                  <input ref="searchInput" v-model="searchQuery" aria-label="搜索文档" placeholder="搜索文本 (Ctrl+F)"
                    @keyup.enter.exact="nextSearchHit" @keyup.shift.enter="prevSearchHit" />
                  <span class="search-count">{{ searchHits.length ? currentHitIndex + 1 : 0 }}/{{ searchHits.length }}</span>
                  <button aria-label="上一个匹配" :disabled="!searchHits.length" @click="prevSearchHit"><ChevronUp :size="13" /></button>
                  <button aria-label="下一个匹配" :disabled="!searchHits.length" @click="nextSearchHit"><ChevronDown :size="13" /></button>
                  <button v-if="isWord" class="find-toggle" :class="{ on: replaceExpanded }"
                    aria-label="显示或隐藏替换行" @click="toggleReplace"><Replace :size="13" /></button>
                  <button aria-label="关闭搜索" @click="closeSearch"><X :size="13" /></button>
                </div>
                <div v-if="isWord && replaceExpanded" class="replace-line">
                  <input ref="replaceInput" v-model="replaceWith" aria-label="替换为" placeholder="替换为（留空即删除）"
                    :disabled="s.busy" @keyup.enter="replaceAll" />
                  <button class="replace-btn" :disabled="s.busy || !replaceCount"
                    @click="replaceAll">全部替换{{ replaceCount ? ` ${replaceCount}` : '' }}</button>
                </div>
                <p v-if="replaceError" class="find-error">{{ replaceError }}</p>
              </div>
              <button class="rt-icon-btn" :class="{ on: searchOpen }" :aria-label="searchOpen ? '关闭搜索' : '搜索文档'"
                @click="toggleSearch"><Search :size="15" /></button>
              <button class="rt-icon-btn" aria-label="重新加载" :disabled="s.busy" @click="reloadDoc"><RefreshCw :size="15" /></button>
              <button class="rt-icon-btn" aria-label="关闭文档" :disabled="s.busy" @click="closeDocument"><X :size="15" /></button>
            </div>
          </div>
          <!-- 对比分栏：左栏原文件（只读参照），右栏即主阅读器（搜索/高亮/框选对修改后文档有效） -->
          <div class="reader-body" :class="{ 'is-compare': compareOn }">
            <aside v-if="compareOn" class="compare-left">
              <div v-if="compareLoading" class="compare-error">正在加载原文件…</div>
              <div v-else-if="compareError" class="compare-error">对比加载失败：{{ compareError }}</div>
              <ReaderPane v-else ref="compareLeftPane" :doc="originalDoc" :zoom="readerZoom" label="原文件" tone="plain" />
            </aside>
            <div class="reader-main">
          <!-- 分栏时右栏补一条与左栏同款的信息条，避免两侧不对称 -->
          <div v-if="compareOn && doc" class="reader-pane-head">
            <span class="pane-badge is-accent">修改后</span>
            <span class="pane-name">{{ doc.name }}</span>
            <span class="pane-count">{{ pages.length }} 页</span>
          </div>
          <div v-if="doc && readerMode === 'layout'" ref="readerScroll" class="reader-scroll"
            :class="{ 'box-select': redactMode }" @scroll="onReaderScroll" @contextmenu="onRedactContextMenu">
            <div v-for="(pg, i) in pages" :key="pg.id" class="reader-page" :data-page="i"
              :style="pageStyle(pg)"
              @pointerdown="onBoxPointerDown($event, i)"
              @pointermove="onBoxPointerMove"
              @pointerup="onBoxPointerUp"
              @pointercancel="cancelBoxDrag">
              <canvas v-show="renderedPages[i]" class="reader-image"></canvas>
              <div v-if="flashPage === i" class="page-flash-layer"></div>
              <div v-if="flashRectPage === i && flashTitleRects.length" class="reader-highlight-layer reader-title-flash-layer">
                <span v-for="(r, ri) in flashTitleRects" :key="`title-flash-${ri}`"
                  class="reader-title-flash" :style="rectStyle(r, 0.08)"></span>
              </div>
              <div v-if="boxDrag && boxDrag.page === i" class="redact-drag" :style="dragRectStyle"></div>
              <div v-if="renderedPages[i] && pg.textItems?.length" class="reader-text-layer">
                <span v-for="(item, ii) in pg.textItems" :key="ii" class="reader-text-item"
                  :style="textItemStyle(item, pg.width, pg.height)">{{ item.text }}</span>
              </div>
              <div v-if="renderedPages[i] && (highlightRectsByPage.get(i) || []).length" class="reader-highlight-layer">
                <span v-for="(h, hi) in highlightRectsByPage.get(i) || []" :key="`${h.key}-${hi}`"
                  class="reader-highlight" :data-hit="h.key" :class="{ 'search-current': h.key === currentHitKey }"
                  :style="rectStyle(h.rect, 0.05)"></span>
              </div>
              <div v-if="piiHighlightOn && renderedPages[i] && (piiRectsByPage.get(i) || []).length" class="reader-highlight-layer reader-pii-layer">
                <span v-for="(r, ri) in piiRectsByPage.get(i) || []" :key="`pii-${ri}`"
                  class="reader-pii" :style="rectStyle(r, 0.05)"></span>
              </div>
              <div v-if="!renderedPages[i]" class="reader-text" :style="{ fontSize: `${Math.round(14 * readerZoom)}px` }">
                <template v-if="pg.blocks.length">
                  <div v-for="(b, bi) in pg.blocks" :key="b.id" class="reader-line"
                    :data-hit="`l-${i}-${bi}`" :class="{ 'search-current': currentHitKey === `l-${i}-${bi}` }">{{ b.text || '（空行）' }}</div>
                </template>
                <template v-else-if="pg.text">
                  <div v-for="(line, li) in pg.text.split('\n')" :key="li" class="reader-line"
                    :data-hit="`l-${i}-${li}`" :class="{ 'search-current': currentHitKey === `l-${i}-${li}` }">{{ line }}</div>
                </template>
                <div v-if="!pg.blocks.length && !pg.text" class="reader-empty">这一页还没有内容</div>
              </div>
            </div>
          </div>
          <!-- 阅读模式：跨页拼接的连续段落文档（页锚点挂在段落上供页码联动/跳转） -->
          <div v-else-if="doc" ref="readerScroll" class="reader-scroll read-scroll" @scroll="onReaderScroll">
            <div class="read-article" :style="{ fontSize: `${(16 * readerZoom).toFixed(1)}px` }">
              <template v-for="(para, pi) in readView" :key="pi">
                <!-- 表格行：按原单元格边界并排显示，字段名与填写值保持对应 -->
                <div v-if="para.cells?.length" class="read-para read-table-row"
                  :data-para="pi"
                  :data-page="para.startsPage ? para.firstPage : undefined"
                  :class="{ 'jump-flash': flashPara === pi }"
                  :style="[
                    { gridTemplateColumns: `repeat(${para.cells.length}, minmax(0, 1fr))` },
                    flashPara === pi ? { '--flash-top': `${flashTop}px`, '--flash-height': `${flashHeight}px` } : undefined,
                  ]">
                  <span v-for="(cell, ci) in para.cells" :key="ci" class="read-cell">
                    <span v-for="(seg, si) in cell" :key="si" class="read-seg" :class="readSegClass(seg.hitKey)">{{ seg.text }}</span>
                  </span>
                </div>
                <p v-else class="read-para"
                  :data-para="pi"
                  :data-page="para.startsPage ? para.firstPage : undefined"
                  :class="{ 'read-heading': para.heading, 'read-center': para.center, 'read-indent': para.indent, 'jump-flash': flashPara === pi }"
                  :style="flashPara === pi ? { '--flash-top': `${flashTop}px`, '--flash-height': `${flashHeight}px` } : undefined">
                  <span v-for="(seg, si) in para.segments" :key="si" class="read-seg" :class="readSegClass(seg.hitKey)">{{ seg.text }}</span>
                </p>
              </template>
              <div v-if="!readView.length" class="reader-empty">这一页还没有内容</div>
            </div>
          </div>
          <div v-else class="stage-empty">
            <div class="empty-glyph"><FileText :size="34" /></div>
            <h2>打开一份文档</h2>
            <p>Word、PDF 连续浏览，支持搜索、缩放、敏感信息屏蔽与下载</p>
            <p class="empty-drop-hint">也可把 Word / PDF 文档直接拖到窗口打开</p>
            <p v-if="s.session && (s.sourceMissing || s.loadError)" class="stage-warn">{{ s.loadError || '源文件不存在或已被移动' }}</p>
            <div class="empty-actions">
              <button class="primary" :disabled="s.busy" @click="importFiles"><FilePlus2 :size="15" /> 打开文档</button>
              <button v-if="s.session" class="warn-retry" :disabled="s.busy" @click="reloadDoc"><RefreshCw :size="13" /> 重试</button>
            </div>
          </div>
            </div>
          </div>
          <div v-if="doc" class="reader-statusbar" :class="{ 'busy-disabled': s.busy }">
            <div class="status-info">
              <span class="status-name">{{ doc.name }}</span>
              <span class="status-dot"></span>
              <span>{{ doc.format.toUpperCase() }}</span>
              <span class="status-dot"></span>
              <span>{{ pages.length }} 页</span>
              <template v-if="outline.length">
                <span class="status-dot"></span>
                <span>{{ outline.length }} 项目录</span>
              </template>
            </div>
            <div class="status-pager" aria-label="页面切换">
              <button class="rt-icon-btn" :disabled="currentPage === 0" aria-label="上一页" @click="prevPage"><ChevronLeft :size="16" /></button>
              <input class="reader-page-input" type="text" inputmode="numeric" pattern="[0-9]*" :value="currentPage + 1"
                aria-label="跳转到页码" @change="onReaderPageInput" />
              <span class="rt-page">/ {{ pages.length }}</span>
              <button class="rt-icon-btn" :disabled="currentPage >= pages.length - 1" aria-label="下一页" @click="nextPage"><ChevronRight :size="16" /></button>
            </div>
            <div class="status-zoom">
              <button class="rt-icon-btn" aria-label="缩小" @click="zoomOut"><ZoomOut :size="14" /></button>
              <input class="zoom-range" type="range" min="60" max="200" step="10" :value="Math.round(readerZoom * 100)"
                aria-label="页面缩放" @input="readerZoom = Number(($event.target as HTMLInputElement).value) / 100" />
              <button class="rt-icon-btn" aria-label="放大" @click="zoomIn"><ZoomIn :size="14" /></button>
              <span class="zoom-value">{{ Math.round(readerZoom * 100) }}%</span>
              <button class="rt-icon-btn" aria-label="适应宽度" @click="zoomFit"><Maximize2 :size="14" /></button>
            </div>
          </div>
        </div>

      </section>

      <aside class="tools">
        <div class="tools-head"><Wrench :size="14" /> 工具<span>{{ doc ? '当前文档' : '未打开' }}</span></div>
        <div class="tools-tabs" role="tablist" aria-label="工具分区">
          <button type="button" role="tab" :aria-selected="toolsTab === 'text'" :class="{ on: toolsTab === 'text' }"
            @click="toolsTab = 'text'"><FileText :size="13" /> 文本处理</button>
          <button type="button" role="tab" :aria-selected="toolsTab === 'doc'" :class="{ on: toolsTab === 'doc' }"
            @click="toolsTab = 'doc'"><Wrench :size="13" /> 文档工具</button>
        </div>

        <div v-show="toolsTab === 'text'" class="tools-tab-panel">
        <section class="tool-sec standalone-tool">
          <div class="standalone-head">
            <h4>文本屏蔽 / 还原</h4>
            <span class="live-badge"><i></i>实时</span>
          </div>
          <div class="live-switch" role="group" aria-label="处理模式">
            <button type="button" :class="{ on: standaloneMode === 'mask' }" @click="standaloneMode = 'mask'">
              <Shield :size="12" /> 屏蔽
            </button>
            <button type="button" :class="{ on: standaloneMode === 'restore' }" @click="standaloneMode = 'restore'">
              <RotateCcw :size="12" /> 还原
            </button>
          </div>
          <div class="live-editor">
            <div class="live-editor-head">
              <label for="standalone-input">输入文本</label>
              <div class="live-actions">
                <button class="tool-btn small" @click="pasteStandaloneText"><ClipboardPaste :size="12" /> 粘贴</button>
                <button class="tool-btn small" :disabled="!standaloneInput && !standaloneOutput" @click="clearStandaloneText">
                  <Trash2 :size="12" /> 清空
                </button>
              </div>
            </div>
            <textarea id="standalone-input" v-model="standaloneInput" class="live-textarea"
              placeholder="粘贴文本或从文档中复制选中文本后粘贴到这里（自动去掉空行）…"
              @paste="onStandalonePaste"></textarea>
          </div>
          <div class="live-arrow">
            <ChevronDown :size="13" />
            <span>实时{{ standaloneModeLabel }}</span>
          </div>
          <div class="live-editor">
            <div class="live-editor-head">
              <label for="standalone-output">{{ standaloneModeLabel }}结果</label>
              <button class="tool-btn small" :disabled="!standaloneOutput" @click="copyStandaloneOutput">
                <ClipboardPaste :size="12" /> 复制
              </button>
            </div>
            <textarea id="standalone-output" :value="standaloneOutput" class="live-textarea is-result" readonly
              :placeholder="standaloneInput.trim() ? '生成中…' : '输入文本后在这里实时显示结果'"></textarea>
          </div>
          <div class="live-status" :class="standaloneStatusKind">
            <i></i><span>{{ standaloneStatus }}</span>
          </div>
          <p class="tool-note">{{ doc ? '可选中文档文本并复制粘贴到上方输入；' : '' }}文本仅在本机处理，不会上传；屏蔽编码与文档共用映射库，可随时还原。</p>
        </section>

        <template v-if="!doc">
          <section class="tool-sec">
            <h4>屏蔽方式</h4>
            <div class="mask-style">
              <button v-for="m in MASK_STYLES" :key="m.key" :class="{ on: maskStyle === m.key }"
                :disabled="standaloneBusy" @click="setMaskStyle(m.key)">{{ m.label }}</button>
            </div>
            <p class="tool-note">{{ maskStyleDesc }}</p>
            <div class="detect-fold" role="button" tabindex="0"
              @click="detectOpen = !detectOpen" @keydown.enter.prevent="detectOpen = !detectOpen">
              <span>检测项</span>
              <small>{{ detectOnCount }}/{{ DETECT_ITEMS.length }}</small>
              <ChevronDown :size="13" class="fold-arrow" :class="{ flip: detectOpen }" />
            </div>
            <div v-show="detectOpen" class="toggle-grid">
              <label v-for="[key, label] in DETECT_ITEMS" :key="key" class="toggle-item">
                <input type="checkbox" :checked="toggles[key]" :disabled="standaloneBusy" @change="flipToggle(key)" />
                <span>{{ label }}</span>
              </label>
            </div>
          </section>
        </template>
        </div>

        <div v-show="toolsTab === 'doc'" class="tools-tab-panel">
        <template v-if="doc">
          <section class="tool-sec">
            <h4>敏感信息</h4>
            <div v-if="detectInfo.total" class="detect-box">
              <p class="detect-total">检测到 <b>{{ detectEntries.length }}</b> 项共 <b>{{ detectInfo.total }}</b> 处</p>
              <div class="detect-chips">
                <span v-for="it in detectInfo.items" :key="it.type" class="detect-chip">{{ it.label }}×{{ it.count }}</span>
              </div>
            </div>
            <p v-else class="tool-note ok">未检测到敏感信息</p>

            <div class="detect-fold" role="button" tabindex="0"
              @click="selectOpen = !selectOpen" @keydown.enter.prevent="selectOpen = !selectOpen">
              <ListChecks :size="13" />
              <span>选择性屏蔽 / 还原</span>
              <small>{{ detectEntries.length }} 项 · {{ codeEntries.length }} 编码</small>
              <ChevronDown :size="13" class="fold-arrow" :class="{ flip: selectOpen }" />
            </div>
            <div v-show="selectOpen" class="select-panel">
              <div class="select-group">
                <div class="select-head">
                  <label>
                    <input type="checkbox" :checked="allMaskSelected" :disabled="s.busy || !detectEntries.length"
                      @change="toggleAllMask(($event.target as HTMLInputElement).checked)" />
                    <b>屏蔽检测到的条目</b>
                  </label>
                  <small>{{ selectedMaskEntries.length }}/{{ detectEntries.length }}</small>
                </div>
                <div class="select-list">
                  <label v-for="e in detectEntries" :key="maskEntryKey(e)" class="select-item">
                    <input type="checkbox" :checked="selectedMaskKeys.includes(maskEntryKey(e))" :disabled="s.busy"
                      @change="toggleMaskEntry(e, ($event.target as HTMLInputElement).checked)" />
                    <span class="si-type">{{ e.label }}</span>
                    <span class="si-value">{{ e.value }}</span>
                    <span class="si-count">×{{ e.count }}</span>
                  </label>
                  <p v-if="!detectEntries.length" class="tool-note">未检测到可屏蔽条目</p>
                </div>
                <button class="tool-btn small primary" :disabled="s.busy || !selectedMaskEntries.length"
                  @click="runSelectedMask">
                  <Shield :size="13" /> {{ doc.format === 'pdf' ? '遮盖所选' : '屏蔽所选' }} {{ selectedMaskEntries.length }} 项
                </button>
              </div>

              <div v-if="doc.format === 'docx'" class="select-group">
                <div class="select-head">
                  <label>
                    <input type="checkbox" :checked="allRestoreSelected" :disabled="s.busy || !codeEntries.length"
                      @change="toggleAllRestore(($event.target as HTMLInputElement).checked)" />
                    <b>还原已屏蔽的条目</b>
                  </label>
                  <small>{{ selectedRestoreEntries.length }}/{{ codeEntries.length }}</small>
                </div>
                <div class="select-list">
                  <label v-for="e in codeEntries" :key="e.code" class="select-item">
                    <input type="checkbox" :checked="selectedRestoreCodes.includes(e.code)" :disabled="s.busy"
                      @change="toggleRestoreEntry(e.code, ($event.target as HTMLInputElement).checked)" />
                    <span class="si-type">{{ e.label }}</span>
                    <span class="si-value">{{ e.value }}</span>
                    <span class="si-count">×{{ e.count }}</span>
                  </label>
                  <p v-if="!codeEntries.length" class="tool-note">当前文档没有可还原的屏蔽编码</p>
                </div>
                <button class="tool-btn small" :disabled="s.busy || !selectedRestoreEntries.length"
                  @click="runSelectedRestore">
                  <RotateCcw :size="13" /> 还原所选 {{ selectedRestoreEntries.length }} 项
                </button>
              </div>
              <p v-else class="tool-note">PDF 涂黑不可逆，不支持按编码还原。</p>
            </div>

            <button class="tool-btn primary" :disabled="s.busy" @click="runMask">
              <Shield :size="14" /> 屏蔽当前文档
            </button>
            <button class="tool-btn" :disabled="s.busy || !hasCodes || doc.format === 'pdf'" @click="runRestore">
              <RotateCcw :size="14" /> 还原屏蔽副本
            </button>
            <p v-if="doc.format === 'pdf'" class="tool-note">PDF 屏蔽为不可逆涂黑，无法还原；完成后请通过下载保存。</p>
            <p class="tool-note">修改只在临时副本中呈现，不会写入原文件；重启后仍会保留，切换文档或放弃修改时才清理。请通过顶部「下载」另存。</p>
            <div v-if="lastOutcome" class="outcome" :class="{ fail: !lastOutcome.ok }">
              <p class="outcome-msg">{{ lastOutcome.message }}</p>
              <template v-if="lastOutcome.ok && lastOutcome.outPath">
                <p class="outcome-path">请点击顶部「下载」选择格式与保存位置</p>
              </template>
            </div>
          </section>

          <section class="tool-sec">
            <h4>查找屏蔽 / 还原</h4>
            <input v-model="fieldQuery" class="field-input" type="text" :disabled="s.busy"
              :placeholder="doc.format === 'pdf' ? '输入要遮盖的字段…' : '输入要屏蔽或还原的字段…'"
              @keyup.enter="onFieldEnter" />
            <p v-if="fieldPreview" class="field-preview" :class="{ warn: fieldIsRestore && !fieldVaultHit }">{{ fieldPreview }}</p>
            <button class="tool-btn primary field-run" :disabled="!fieldRunReady" @click="onFieldEnter">
              <component :is="fieldIsRestore ? RotateCcw : Shield" :size="14" /> {{ fieldRunLabel }}
            </button>
            <p class="tool-note" :class="{ ok: fieldHintOk }">{{ fieldHint }}</p>
            <p v-if="doc.format === 'pdf'" class="tool-note">PDF 查找遮盖沿用下方「屏蔽方式」的黑/白块与标注设置。</p>
          </section>

          <section v-if="doc.format === 'docx'" class="tool-sec">
            <h4>格式转换</h4>
            <button class="tool-btn" :disabled="s.busy" @click="convertCurrentToPdf">
              <FileDown :size="14" /> Word 转 PDF
            </button>
            <p class="tool-note">转为 PDF 后以版式打开，可像 PDF 一样框选黑块遮盖。</p>
            <div v-if="convertOutcome && !convertOutcome.ok" class="outcome fail">
              <p class="outcome-msg">{{ convertOutcome.message }}</p>
            </div>
          </section>

          <section class="tool-sec">
            <h4>屏蔽方式</h4>
            <template v-if="doc.format === 'pdf'">
              <div class="mask-style">
                <button v-for="c in PDF_BLOCK_COLORS" :key="c.key" :class="{ on: pdfBlockColor === c.key }"
                  :disabled="s.busy" @click="setPdfRedact({ blockColor: c.key })">{{ c.label }}</button>
              </div>
              <label class="toggle-item pdf-style-row">
                <input type="checkbox" :checked="pdfShowLabel" :disabled="s.busy"
                  @change="setPdfRedact({ showLabel: ($event.target as HTMLInputElement).checked })" />
                <span>在遮挡上显示类型（黑块白字 / 白块黑字）</span>
              </label>
              <label class="toggle-item pdf-style-row">
                <input type="checkbox" :checked="pdfStrict" :disabled="s.busy"
                  @change="setPdfRedact({ strict: ($event.target as HTMLInputElement).checked })" />
                <span>严格复核（检出残留则阻断交付）</span>
              </label>
              <p class="tool-note">以上样式同时用于「查找屏蔽」和框选遮盖；严格复核默认关闭。</p>
            </template>
            <template v-else>
              <div class="mask-style">
                <button v-for="m in MASK_STYLES" :key="m.key" :class="{ on: maskStyle === m.key }"
                  :disabled="s.busy" @click="setMaskStyle(m.key)">{{ m.label }}</button>
              </div>
              <p class="tool-note">{{ maskStyleDesc }}</p>
            </template>
            <div class="detect-fold" role="button" tabindex="0"
              @click="detectOpen = !detectOpen" @keydown.enter.prevent="detectOpen = !detectOpen">
              <span>检测项</span>
              <small>{{ detectOnCount }}/{{ DETECT_ITEMS.length }}</small>
              <ChevronDown :size="13" class="fold-arrow" :class="{ flip: detectOpen }" />
            </div>
            <div v-show="detectOpen" class="toggle-grid">
              <label v-for="[key, label] in DETECT_ITEMS" :key="key" class="toggle-item">
                <input type="checkbox" :checked="toggles[key]" :disabled="s.busy" @change="flipToggle(key)" />
                <span>{{ label }}</span>
              </label>
            </div>
          </section>
        </template>

        <template v-else>
          <div class="panel-empty">先打开一份文档<br />这里提供检测、屏蔽与还原工具</div>
        </template>
        </div>
      </aside>
      </template>

      <KeepAlive>
        <PdfToolView v-if="s.view === 'pdf-tools'" ref="pdfToolRef" :tools-collapsed="toolsCollapsed" :tools-width="toolsWidth" />
        <OcrScanView v-else-if="s.view === 'ocr-scan'" ref="ocrScanRef" :tools-collapsed="toolsCollapsed" :queue-collapsed="queueCollapsed" :ctx-width="ctxWidth" :tools-width="toolsWidth" />
        <ExcelToolView v-else-if="s.view === 'excel-tool'" ref="excelToolRef"
          :queue-collapsed="queueCollapsed" :tools-collapsed="toolsCollapsed"
          :ctx-width="ctxWidth" :tools-width="toolsWidth" />
        <UserInfoView v-else-if="s.view === 'user-info'" ref="userInfoRef"
          :queue-collapsed="queueCollapsed" :tools-collapsed="toolsCollapsed"
          :ctx-width="ctxWidth" :tools-width="toolsWidth"
          @go-template="openTemplateFromExtract" />
        <TemplateToolView v-else-if="s.view === 'doc-template'" ref="templateToolRef" :seed="templateSeed" />
        <AgentView v-else-if="s.view === 'agent'"
          :queue-collapsed="queueCollapsed" :tools-collapsed="toolsCollapsed"
          :ctx-width="ctxWidth" :tools-width="toolsWidth" />
      </KeepAlive>

      <IslandGuideView v-if="s.view === 'island'" />

      <section v-if="s.view === 'about'" class="about-page">
        <div class="about-page-inner">
          <header class="about-hero">
            <span class="about-hero-icon"><FileStack :size="32" :stroke-width="2" /></span>
            <div class="about-hero-text">
              <h1>灵屿工作室</h1>
              <p>在本机打开和整理文档，读文件、排页面、认图片文字，也能把不想留在文件里的内容处理掉。</p>
              <div class="about-hero-tags">
                <span>文件不上传</span><span>记录只存本机</span><span>更新会核对</span><span>离线也能用</span>
              </div>
            </div>
            <span class="about-hero-version">v{{ appVersion }}</span>
          </header>

          <div class="about-columns">
            <section class="about-card">
              <div class="about-card-head">
                <h2>版本与更新</h2>
              </div>
              <div class="about-update-box" :class="{ 'about-update-err': updateState === 'error' }">
                <strong>
                  {{ updateState === 'available' ? `发现新版本 v${updateInfo?.version}` :
                     updateState === 'checking' ? '正在检查更新…' :
                     updateState === 'downloading' ? '正在下载更新包…' :
                     updateState === 'done' ? '更新已安装，正在重启…' :
                     updateState === 'error' ? '暂时无法检查更新' : '当前已是最新版本' }}
                </strong>
                <span v-if="updateState === 'error'">可能是网络不可用，或仓库还没有发布新版本</span>
                <span v-else-if="updateInfo?.date && updateState === 'available'">发布于 {{ updateInfo.date }}</span>
                <p v-if="updateInfo?.notes && updateState === 'available'">{{ updateInfo.notes }}</p>
              </div>
              <p v-if="updateMessage" class="about-msg">{{ updateMessage }}</p>
              <div v-if="updateProgress != null && updateState === 'downloading'" class="about-progress">
                <i :style="{ width: `${updateProgress}%` }"></i>
              </div>
              <div class="about-card-actions">
                <button class="top-btn primary" :disabled="updateState === 'checking' || updateState === 'downloading' || updateState === 'done'"
                  @click="updateState === 'available' ? installUpdate() : checkUpdate(false)">
                  <Download v-if="updateState === 'available' || updateState === 'downloading'" :size="14" />
                  <RefreshCw v-else :size="14" />
                  {{ updateButtonLabel }}
                </button>
                <button class="top-btn" @click="openExternal(RELEASES_URL)"><ExternalLink :size="14" /> 发布页</button>
                <button class="top-btn" @click="openExternal(REPO_URL)"><Star :size="14" /> 给仓库点 Star</button>
              </div>
              <div class="about-sec-divider"></div>
              <div class="about-safety">
                <h3>放心使用</h3>
                <ul>
                  <li>更新包会先核对来源，确认没问题才安装</li>
                  <li>用来还原的对应关系只保存在这台电脑，并加密存放</li>
                  <li>文件处理完会再检查一遍，发现没处理干净就提醒你</li>
                </ul>
              </div>
            </section>

            <section class="about-card">
              <div class="about-card-head"><h2>项目功能</h2></div>
              <div class="about-features">
                <article>
                  <h3>工作室</h3>
                  <p>可以打开 Word、PDF 和普通文本，支持翻页、搜索、替换和双栏对照；也能整理 PDF 页面、从图片里认出文字。看到不想留在文件里的内容，可以标出来、盖住，之后再恢复。</p>
                  <div class="about-chips"><span>看文档</span><span>找和改</span><span>排页面</span><span>认图片文字</span></div>
                </article>
                <article>
                  <h3>灵屿岛</h3>
                  <p>屏幕顶部的小助手。把文件拖给它就能处理；复制带记号的内容，它会提醒你还原。点一下可以打开面板，快速找文件、看处理记录、换主题和调整设置，和工作室共用同一份配置。</p>
                  <div class="about-chips"><span>拖进来就处理</span><span>复制即还原</span><span>快速找文件</span><span>主题外观</span></div>
                </article>
              </div>
            </section>

            <section class="about-card about-releases">
              <div class="about-card-head">
                <h2>版本记录</h2>
                <button class="about-link" @click="openExternal(RELEASES_URL)">查看全部 →</button>
              </div>
              <div class="about-releases-body">
                <p v-if="!releasesLoaded" class="about-muted">正在获取版本记录…</p>
                <div v-else-if="releasesError || !releaseHistory.length" class="about-release-empty">
                  <p>{{ releasesError ? '暂时无法获取版本记录（网络受限或尚未发布）' : '还没有已发布的版本记录' }}</p>
                  <span class="about-empty-hint">可点击右上角「查看全部」前往发布页</span>
                </div>
                <div v-else class="about-timeline">
                  <article v-for="(release, idx) in timelineReleases" :key="release.tag_name" class="tl-row" :class="{ 'tl-latest': idx === 0 }">
                    <div class="tl-rail" aria-hidden="true">
                      <span class="tl-dot"></span>
                      <span v-if="idx < timelineReleases.length - 1" class="tl-line"></span>
                    </div>
                    <div class="tl-card">
                      <div class="tl-head">
                        <strong class="tl-version">{{ release.tag_name }}</strong>
                        <span class="tl-date">{{ release.published_at?.slice(0, 10) || '—' }}</span>
                        <span v-if="idx === 0" class="tl-badge">最新</span>
                      </div>
                      <p class="tl-summary">{{ release.parsed.summary || release.name || '版本更新' }}</p>
                      <div v-for="(sec, si) in release.parsed.sections" :key="si" class="tl-group">
                        <h4>{{ sec.title }}</h4>
                        <ul>
                          <li v-for="(it, ii) in sec.items" :key="ii">{{ it }}</li>
                        </ul>
                      </div>
                      <p v-for="(lo, li) in release.parsed.loose" :key="'lo' + li" class="tl-loose">{{ lo }}</p>
                      <button v-if="release.parsed.link" class="tl-link" @click="openExternal(release.parsed.link)">完整记录 →</button>
                    </div>
                  </article>
                </div>
              </div>
            </section>
          </div>
          <footer class="about-footer">仓库：Haitang-Hub/LingyuStudio · 所有文档与映射数据均保留在本机</footer>
        </div>
      </section>
    </div>

    <div v-if="closePrompt" class="busy-overlay" @click.self="closePrompt = false">
      <div class="busy-card confirm-card">
        <strong>{{ closePromptReason === 'modified' ? '当前修改尚未下载' : '文档已被修改' }}</strong>
        <span v-if="closePromptReason === 'modified'" class="confirm-text">
          当前文档有未下载的屏蔽 / 遮盖等修改。关闭会删除临时副本并丢失这些修改，是否先下载当前效果？
        </span>
        <span v-else class="confirm-text">原文档在打开后被外部修改过，当前浏览的是修改前的版本。是否先下载最新文档再关闭？</span>
        <span class="confirm-path">{{ closePromptReason === 'modified' ? s.workingPath : s.session?.sourcePath }}</span>
        <div class="confirm-actions">
          <button class="primary" :disabled="s.busy" @click="onClosePrompt(true)">下载并关闭</button>
          <button :disabled="s.busy" @click="onClosePrompt(false)">直接关闭</button>
          <button class="ghost" :disabled="s.busy" @click="closePrompt = false">取消</button>
        </div>
      </div>
    </div>

    <div v-if="s.busy" class="busy-overlay">
      <div class="busy-card">
        <div class="busy-spinner"></div>
        <strong>{{ s.busyLabel || '正在处理…' }}</strong>
        <span>{{ s.busyDetail || '请稍候' }}</span>
      </div>
    </div>
  </div>
</template>
