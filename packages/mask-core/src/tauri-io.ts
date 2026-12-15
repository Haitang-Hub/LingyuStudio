/**
 * Tauri 命令绑定（mask-core 的环境层）
 * 脱敏核心与宿主能力的唯一交界：文件字节/文本、映射库、OCR、存储、索引。
 * 命令名与参数以 packages/shared 的 CMD 契约为准，Rust 侧见 src-tauri/src/commands。
 */
import { invoke } from '@tauri-apps/api/core'
import {
  CMD,
  type ClipboardCodePayload,
  type ClipboardImage,
  type FileStat,
  type IndexScanResult,
  type OcrResult,
  type ScreenShot,
  type ReadTextResult,
  type TextEncoding,
  type AiChatResult,
  type AiModelsResult,
} from '@lingyu/shared'

/** 二进制 → base64（标准字母表，与 Rust 侧 base64 crate 对应；分块避免栈溢出） */
export function bytesToBase64(bytes: Uint8Array): string {
  let bin = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    const sub = bytes.subarray(i, i + chunk)
    for (let j = 0; j < sub.length; j++) bin += String.fromCharCode(sub[j])
  }
  return btoa(bin)
}

// ---------- 文件 ----------

/** 原始字节：invoke 返回 ArrayBuffer（Rust 侧 Response 直传，无 JSON 开销） */
export async function readBytes(path: string): Promise<Uint8Array> {
  const buf = await invoke<ArrayBuffer>(CMD.FILE_READ_BYTES, { path })
  return new Uint8Array(buf)
}

/** 只读文件头 n 字节（魔数识别） */
export async function readHead(path: string, len: number): Promise<Uint8Array> {
  const buf = await invoke<ArrayBuffer>(CMD.FILE_HEAD, { path, len })
  return new Uint8Array(buf)
}

/** 内存字节写入系统临时目录，返回路径（ext 不带点；供拖入的 .doc 等无路径文件落盘） */
export async function writeTemp(bytes: Uint8Array, ext: string): Promise<string> {
  return invoke<string>(CMD.FILE_WRITE_TEMP, { b64: bytesToBase64(bytes), ext })
}

export async function readText(path: string): Promise<ReadTextResult> {
  return invoke<ReadTextResult>(CMD.FILE_READ_TEXT, { path })
}

export async function writeText(
  path: string,
  text: string,
  encoding: TextEncoding,
  bom: boolean,
): Promise<void> {
  await invoke(CMD.FILE_WRITE_TEXT, { path, text, encoding, bom })
}

export async function writeBytes(path: string, bytes: Uint8Array): Promise<void> {
  await invoke(CMD.FILE_WRITE_BYTES, { path, b64: bytesToBase64(bytes) })
}

export async function fileStat(path: string): Promise<FileStat> {
  return invoke<FileStat>(CMD.FILE_STAT, { path })
}

export async function fileExists(path: string): Promise<boolean> {
  return invoke<boolean>(CMD.FILE_EXISTS, { path })
}

export async function deleteToTrash(path: string): Promise<void> {
  await invoke(CMD.FILE_DELETE_TRASH, { path })
}

/** 永久删除（复核门禁删除不合格产物，等价旧 rmSync） */
export async function removeFile(path: string): Promise<void> {
  await invoke(CMD.FILE_REMOVE, { path })
}

// ---------- 映射库（DPAPI） ----------

export function vaultLoad(): Promise<string | null> {
  return invoke<string | null>(CMD.VAULT_LOAD)
}

export function vaultSave(json: string): Promise<void> {
  return invoke(CMD.VAULT_SAVE, { json })
}

// ---------- 存储（settings / history / workspace） ----------

export function settingsLoad(): Promise<unknown> {
  return invoke<unknown>(CMD.SETTINGS_LOAD)
}

export function settingsSave(value: unknown): Promise<void> {
  return invoke(CMD.SETTINGS_SAVE, { value })
}

export function historyLoad(): Promise<unknown> {
  return invoke<unknown>(CMD.HISTORY_LOAD)
}

export function historySave(value: unknown): Promise<void> {
  return invoke(CMD.HISTORY_SAVE, { value })
}

export function workspaceLoad(): Promise<unknown> {
  return invoke<unknown>(CMD.WORKSPACE_LOAD)
}

export function workspaceSave(value: unknown): Promise<void> {
  return invoke(CMD.WORKSPACE_SAVE, { value })
}

/** 工作室临时工作副本目录（应用默认数据目录下 work/） */
export function workDir(): Promise<string> {
  return invoke<string>(CMD.WORK_DIR)
}

/** 清理工作副本目录；keep 为要保留的文件名（可选） */
export function workDirClean(keep?: string): Promise<number> {
  return invoke<number>(CMD.WORK_DIR_CLEAN, keep ? { keep } : {})
}

// ---------- OCR ----------

export function ocrAvailable(): Promise<boolean> {
  return invoke<boolean>(CMD.OCR_AVAILABLE)
}

/** 方向检测开关：大角度倾斜页开启；切换会回收引擎，下次识别冷启动 */
export function ocrConfigure(doAngle: boolean): Promise<boolean> {
  return invoke<boolean>(CMD.OCR_CONFIGURE, { doAngle })
}

/** 识别一张位图（base64 编码的 PNG/JPEG），返回带四点框的文字行 */
export function ocrRecognize(imageB64: string): Promise<OcrResult> {
  return invoke<OcrResult>(CMD.OCR_RECOGNIZE, { b64: imageB64 })
}

// ---------- 转换 ----------

/** docx → pdf；返回 pdf 路径，失败返回 null */
export function docxToPdf(path: string, outDir: string): Promise<string | null> {
  return invoke<string | null>(CMD.DOCX_TO_PDF, { path, outDir })
}

/** 老式 .doc → docx（后续版本提供） */
export function docToDocx(path: string, outDir: string): Promise<string | null> {
  return invoke<string | null>(CMD.DOC_TO_DOCX, { path, outDir })
}

// ---------- 索引 ----------

export function indexScan(root: string): Promise<IndexScanResult> {
  return invoke<IndexScanResult>(CMD.INDEX_SCAN, { root })
}

export function dirWatchStart(root: string): Promise<void> {
  return invoke(CMD.DIR_WATCH_START, { root })
}

export function dirWatchStop(): Promise<void> {
  return invoke(CMD.DIR_WATCH_STOP)
}

// ---------- 剪贴板 ----------

export function clipboardWatchSet(enabled: boolean): Promise<void> {
  return invoke(CMD.CLIPBOARD_WATCH_SET, { enabled })
}

export function clipboardMarkHandled(text: string): Promise<void> {
  return invoke(CMD.CLIPBOARD_MARK_HANDLED, { text })
}

export function clipboardReadText(): Promise<string> {
  return invoke<string>(CMD.CLIPBOARD_READ_TEXT)
}

export function clipboardWriteText(text: string): Promise<boolean> {
  return invoke<boolean>(CMD.CLIPBOARD_WRITE_TEXT, { text })
}

/** 剪贴板位图（RGBA8），渲染层转 PNG 后识别 */
export function clipboardReadImage(): Promise<ClipboardImage> {
  return invoke<ClipboardImage>(CMD.CLIPBOARD_READ_IMAGE)
}

/** 隐藏本应用窗口后截取屏幕，返回 PNG 字节的 base64 */
export function screenCapture(): Promise<ScreenShot> {
  return invoke<ScreenShot>(CMD.SCREEN_CAPTURE)
}

/** 显示全屏选区层，用户拖拽框选；结果通过 snip-captured / snip-cancelled 事件返回 */
export function startRegionSnip(): Promise<void> {
  return invoke<void>(CMD.SCREEN_REGION_START)
}

// ---------- AI 模型（Rust 经系统 curl 发起，绕开 WebView CSP） ----------

/** body 为完整 OpenAI-compatible 请求体；本函数只传参，不落日志 */
export function aiChat(
  baseUrl: string,
  apiKey: string,
  body: string,
  timeoutSec: number,
): Promise<AiChatResult> {
  return invoke<AiChatResult>(CMD.AI_CHAT, { baseUrl, apiKey, body, timeoutSec })
}

/** 拉取 /models 列表，同时验证连通性；不传业务数据 */
export function aiModels(baseUrl: string, apiKey: string): Promise<AiModelsResult> {
  return invoke<AiModelsResult>(CMD.AI_MODELS, { baseUrl, apiKey })
}

// ---------- 系统操作 ----------

export function appOpenPath(path: string): Promise<boolean> {
  return invoke<boolean>(CMD.APP_OPEN_PATH, { path })
}

export function appRevealPath(path: string): Promise<boolean> {
  return invoke<boolean>(CMD.APP_REVEAL_PATH, { path })
}

export function vaultPath(): Promise<string> {
  return invoke<string>(CMD.APP_VAULT_PATH)
}

export function appExit(): Promise<void> {
  return invoke(CMD.APP_EXIT)
}

export type { ClipboardCodePayload, ClipboardImage, ScreenShot }
