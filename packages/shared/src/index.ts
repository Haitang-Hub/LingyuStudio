/**
 * 灵屿 · 共享契约
 * 文档中间表示（DocIR）、工作区状态、Tauri 命令与事件定义。
 * 命令名与 apps/lingyu/src-tauri 的 #[tauri::command] 一一对应，本文件是双方的类型真源。
 */

// ---------- 文档中间表示 ----------

export type BlockType = 'heading' | 'paragraph' | 'list' | 'code' | 'quote' | 'table' | 'blank'

export interface DocBlock {
  id: string
  type: BlockType
  text: string
  style?: Record<string, string | number | boolean>
  attrs?: Record<string, unknown>
}

/** 页面来源：text 为虚拟分页，其余为真实文档页 */
export type PageKind = 'text' | 'word' | 'pdf'

/** PDF/Word 页面中一个可定位文本片段；坐标均为相对页面的 0-1 归一化值 */
export interface DocTextItem {
  text: string
  start: number
  end: number
  x: number
  y: number
  width: number
  height: number
}

export interface NormalizedRect {
  x: number
  y: number
  width: number
  height: number
}

export interface DocPage {
  id: string
  kind: PageKind
  /** 页面文本，用于搜索 */
  text: string
  /** 文本类页面关联的块 id */
  blockIds?: string[]
  /** 原始页码（0 基） */
  sourceIndex?: number
  width?: number
  height?: number
  /** 页面文本片段与位置，用于透明文本层与搜索高亮 */
  textItems?: DocTextItem[]
}

/** Word 原文按段落对齐与字号识别出的标题，作为目录与阅读排版的可靠依据 */
export interface DocHeadingHint {
  text: string
  /** 原段落是否居中 */
  center: boolean
  /** 字号（磅） */
  size: number
}

/** 文档目录条目；pageIndex 为 0 基页序号，top 为页面内 0-1 相对位置 */
export interface DocOutlineItem {
  id: string
  title: string
  pageIndex: number
  top?: number
  level?: number
  /** 标题文字在页内的矩形（屏蔽前从文本层提取；PDF 栅格化后仍可高亮标题） */
  rects?: NormalizedRect[]
}

/**
 * Word 阅读视图的结构化单元：从 OOXML 直接解析，按文档顺序给出段落与表格行。
 * 表格行保留单元格边界，避免阅读视图把表单拉成一长串无结构的段落。
 */
export interface DocReadingUnit {
  kind: 'paragraph' | 'table'
  /** 段落全文；表格行是各单元格文本按序拼接（仅用于页码定位） */
  text: string
  /** kind === 'table' 时为该行各单元格文本 */
  cells?: string[]
}

export interface DocIR {
  id: string
  name: string
  format: string
  blocks: DocBlock[]
  /** Word 表格类文档的结构化阅读单元；存在时阅读视图优先按它渲染 */
  readingUnits?: DocReadingUnit[]
  /** 真实页面；文本类格式留空，由 blocks 虚拟分页 */
  pages?: DocPage[]
  /** 识别出的文档目录（PDF 书签或标题推断） */
  outline?: DocOutlineItem[]
  /** Word 原文标题提示：原文居中 / 大字号段落，用于精确目录与阅读排版 */
  headingHints?: DocHeadingHint[]
  createdAt: string
  updatedAt: string
  sourcePath?: string
  /**
   * 可读取的 OOXML 副本路径。仅老式 .doc 需要：源文件是 OLE2，解析与 docx 编辑
   * 都要用 Word COM 转出的临时 .docx；sourcePath 仍指向原始 .doc，保证下载原文件不丢格式。
   */
  renderPath?: string
}

export const emptyDoc = (id: string, name: string, format = 'txt'): DocIR => ({
  id,
  name,
  format,
  blocks: [],
  pages: [],
  outline: [],
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
})

// ---------- 工作区（工作室：单文档会话指针，DocIR 只驻内存不落盘） ----------

/**
 * 工作室会话指针：只记「上次打开的源文件」与解析时的源文件指纹。
 * 文档内容永不持久化——每次启动/刷新都从源文件重新解析；
 * 指纹（mtime+size）用于检测源文件被移动或被外部修改。
 */
export interface StudioSession {
  sourcePath: string
  name: string
  format: string
  /** 解析时的源文件修改时间（ms） */
  sourceMtime: number
  /** 解析时的源文件字节数 */
  sourceSize: number
  /** 当前展示的临时工作副本（未下载修改），重启后优先恢复；无修改时为空 */
  workingPath?: string
  /**
   * 工作副本的原始目录。PDF 遮盖会把命中页转成图片（文本层与书签均丢失），
   * 刷新/重启时重新解析副本无法恢复目录，因此随会话指针一起保存。
   */
  outline?: DocOutlineItem[]
}

// ---------- Tauri 命令契约 ----------

export const CMD = {
  /** 文件字节（原始 ArrayBuffer 响应，不经 JSON 序列化） */
  FILE_READ_BYTES: 'file_read_bytes',
  /** 只读文件头（魔数识别 zip/OLE，避免整读） */
  FILE_HEAD: 'file_head',
  /** 按探测编码解码的文本；Rust 侧 encoding_rs 负责识别（utf-8 / gbk） */
  FILE_READ_TEXT: 'file_read_text',
  /** b64 编码写二进制 */
  FILE_WRITE_BYTES: 'file_write_bytes',
  /** 按指定编码写文本 */
  FILE_WRITE_TEXT: 'file_write_text',
  /** 内存字节落到临时目录并返回路径（拖入的 .doc 无路径，转换器只认文件） */
  FILE_WRITE_TEMP: 'file_write_temp',
  FILE_STAT: 'file_stat',
  FILE_EXISTS: 'file_exists',
  FILE_DELETE_TRASH: 'file_delete_trash',
  /** 永久删除（复核门禁删除不合格产物） */
  FILE_REMOVE: 'file_remove',

  /** 映射库（编码↔原文）：JSON 字符串进出，Rust 侧 DPAPI 加解密落盘 */
  VAULT_LOAD: 'vault_load',
  VAULT_SAVE: 'vault_save',

  /** settings.json / history.json / workspace.json：schema 由渲染层（mask-core）定义 */
  SETTINGS_LOAD: 'settings_load',
  SETTINGS_SAVE: 'settings_save',
  HISTORY_LOAD: 'history_load',
  HISTORY_SAVE: 'history_save',
  WORKSPACE_LOAD: 'workspace_load',
  WORKSPACE_SAVE: 'workspace_save',
  /** 工作室临时工作副本目录（应用默认数据目录下 work/） */
  WORK_DIR: 'work_dir',
  /** 清空工作副本目录（可选只保留一个文件名），用于启动/放弃修改时避免产物堆积 */
  WORK_DIR_CLEAN: 'work_dir_clean',

  OCR_AVAILABLE: 'ocr_available',
  /** 切换方向检测（大角度倾斜页），返回实际生效值 */
  OCR_CONFIGURE: 'ocr_configure',
  /** 传入图片 base64，返回识别行（四点框） */
  OCR_RECOGNIZE: 'ocr_recognize',

  /** Word COM（PowerShell 脚本）docx → pdf；返回 pdf 路径，失败返回 null */
  DOCX_TO_PDF: 'docx_to_pdf',
  /** 老式 .doc（OLE2）→ docx（LibreOffice/Word 降级） */
  DOC_TO_DOCX: 'doc_to_docx',

  /** 根目录递归扫描（跳过 node_modules/.git 等杂物） */
  INDEX_SCAN: 'index_scan',
  DIR_WATCH_START: 'dir_watch_start',
  DIR_WATCH_STOP: 'dir_watch_stop',

  /** 剪贴板监听开关与「已处理」标记 */
  CLIPBOARD_WATCH_SET: 'clipboard_watch_set',
  CLIPBOARD_MARK_HANDLED: 'clipboard_mark_handled',
  CLIPBOARD_READ_TEXT: 'clipboard_read_text',
  CLIPBOARD_WRITE_TEXT: 'clipboard_write_text',
  /** 剪贴板位图（RGBA8 base64 + 尺寸），由渲染层 putImageData 转 PNG */
  CLIPBOARD_READ_IMAGE: 'clipboard_read_image',
  /** 隐藏本应用窗口后截取屏幕，返回 PNG 字节 base64 */
  SCREEN_CAPTURE: 'screen_capture',
  /** 内置区域截图：显示全屏选区层，用户拖拽框选 */
  SCREEN_REGION_START: 'start_region_snip',

  /** OpenAI-compatible 模型调用（Rust 侧经系统 curl 发起，WebView 不改 CSP） */
  AI_CHAT: 'ai_chat',
  /** 拉取模型列表（同时作为连通性测试） */
  AI_MODELS: 'ai_models',

  /** 系统操作 */
  APP_OPEN_PATH: 'app_open_path',
  APP_REVEAL_PATH: 'app_reveal_path',
  APP_VAULT_PATH: 'vault_path',
  APP_EXIT: 'app_exit',
  APP_RESTART: 'app_restart',
} as const

// ---------- Tauri 事件契约 ----------

export const EVENT = {
  // Rust → 渲染层
  /** 剪贴板检测到〔类型·编码〕：{ count, preview } */
  CLIP_FOUND: 'clip:found',
  /** 剪贴板换成无编码内容 → 旧提示失效 */
  CLIP_CLEARED: 'clip:cleared',
  /** 根目录内容变更（防抖后）：true */
  FS_CHANGED: 'fs:changed',

  // 渲染层 ↔ 渲染层（岛内广播，沿用旧 IPC 通道名）
  MASK_PROGRESS: 'mask:progress',
  MASK_CONVERTING: 'mask:converting',
  MASK_DONE: 'mask:done',
  INDEX_UPDATED: 'index:updated',
  SETTINGS_CHANGED: 'settings:changed',
  HISTORY_CHANGED: 'history:changed',
  VAULT_CHANGED: 'vault:changed',
  /** 请求面板打开并切到指定页签 */
  PANEL_SHOW_TAB: 'panel:show-tab',
  /** 面板开关：true=打开 false=关闭 */
  PANEL_STATE: 'panel:state',
  /** 面板开合动画阶段：'enter' | 'exit' */
  PANEL_PHASE: 'panel:phase',
  /** 胶囊状态：'expanded' | 'collapsed' | 'shown' | 'hidden' */
  PILL_STATE: 'pill:state',
  /** 胶囊悬停纠偏 */
  PILL_HOVER_SYNC: 'pill:hover-sync',
} as const

// ---------- 命令参数/返回类型 ----------

export type TextEncoding = 'utf-8' | 'gbk' | 'utf-16le'

export interface ReadTextResult {
  text: string
  encoding: TextEncoding
  /** 是否带 BOM（utf-8 写回时保留） */
  bom: boolean
}

export interface FileStat {
  exists: boolean
  size: number
  isDir: boolean
  mtimeMs: number
}

/** RapidOCR-json 单行识别结果；pts 为左上/右上/右下/左下四点（图片有倾斜时 bbox 会膨胀） */
export interface OcrLineBox {
  x1: number
  y1: number
  x2: number
  y2: number
}

export interface OcrLine {
  text: string
  score: number
  box: OcrLineBox
  pts: [number, number][] | null
}

export interface OcrResult {
  /** 100=有结果 101=无文字 */
  code: number
  lines: OcrLine[]
}

/** 剪贴板位图：bytes 为 RGBA8 像素的 base64 */
export interface ClipboardImage {
  width: number
  height: number
  b64: string
}

/** 屏幕截图：b64 为 PNG 文件字节的 base64（不是裸像素） */
export interface ScreenShot {
  width: number
  height: number
  b64: string
}

/** 根目录索引条目（与旧索引器字段一致：名称/相对路径/扩展名/大小/修改时间） */
export interface IndexEntry {
  n: string
  p: string
  e: string
  s: number
  m: number
}

export interface IndexScanResult {
  entries: IndexEntry[]
  truncated: boolean
}

export interface ClipboardCodePayload {
  count: number
  preview: string
}

/** AI 命令返回：body 为模型原始 JSON 文本（HTTP 2xx 时） */
export interface AiChatResult {
  ok: boolean
  body: string
  error: string
  status: number
}

/** 模型列表返回（Rust 侧解析 /models 响应，只回传 id 字符串） */
export interface AiModelsResult {
  ok: boolean
  models: string[]
  error: string
  status: number
}

/** 模型配置（存 settings.ai；apiKey 由调用方仅传 Rust，不进日志） */
export interface AiModelConfig {
  baseUrl: string
  apiKey: string
  model: string
  temperature: number
  /** 用户手动新增的模型名，叠加在拉取列表之后 */
  customModels?: string[]
  /** 用户从列表中移除的模型名，重新拉取或重开弹窗时保持隐藏 */
  hiddenModels?: string[]
}

export const DEFAULT_AI_MODEL: AiModelConfig = {
  baseUrl: 'https://api.deepseek.com',
  apiKey: '',
  model: 'deepseek-chat',
  temperature: 0.2,
}

/** 服务商预设：一键填 API 地址；models 为 /models 拉取失败时的常见模型兜底 */
export interface AiProviderPreset {
  id: string
  name: string
  baseUrl: string
  models: string[]
}

export const AI_PROVIDER_PRESETS: AiProviderPreset[] = [
  {
    id: 'deepseek',
    name: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com',
    models: ['deepseek-chat', 'deepseek-reasoner'],
  },
  {
    id: 'openai',
    name: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    models: ['gpt-4o-mini', 'gpt-4o'],
  },
  {
    id: 'custom',
    name: '自定义（OpenAI 兼容）',
    baseUrl: '',
    models: [],
  },
]

/** 按 API 地址匹配预设；未匹配到视为自定义 */
export function matchAiProvider(baseUrl: string): string {
  const url = String(baseUrl || '').trim().replace(/\/+$/, '')
  return AI_PROVIDER_PRESETS.find(p => p.baseUrl && p.baseUrl === url)?.id || 'custom'
}

// ---------- 灵屿岛说明页 / 胶囊文案 ----------

export * from './island-copy'
