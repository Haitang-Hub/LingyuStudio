/**
 * 工作室数据层（Tauri 版，单文档会话）
 *  - 无重持久化：workspace.json 只存 StudioSession 指针（源文件路径 + 解析时指纹 + 工作副本路径），
 *    DocIR 只驻内存；启动时优先恢复上次未下载的工作副本，否则从源文件解析
 *  - 打开：对话框选文件（单选）→ @lingyu/engine 解析出 DocIR（页面由阅读器实时渲染）
 *  - 下载：原文件复制字节；PDF 导出 docx 走 Word COM（docx_to_pdf）后复制字节
 *  - 指纹检测：fileStat 的 mtime+size 与会话记录比对 → 源文件被移动/被外部修改
 * 命令绑定见 @lingyu/mask-core（tauri-io.ts），契约见 @lingyu/shared。
 */
import { open, save } from '@tauri-apps/plugin-dialog'
import {
  formatOf, parseDocxWithPreview, parsePdf,
} from '@lingyu/engine'
import {
  fileStat, readBytes, writeBytes, workspaceLoad, workspaceSave,
  docxToPdf, basename,
} from '@lingyu/mask-core'
import { emptyDoc, type DocIR, type DocOutlineItem, type FileStat, type StudioSession } from '@lingyu/shared'

export interface Result { ok: boolean; message: string }

function ok(message: string): Result {
  return { ok: true, message }
}

function fail(message: string): Result {
  return { ok: false, message }
}

function makeDocId(): string {
  return `d-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

/** 会话指针容错校验：字段齐全才认，否则视为无会话 */
function normalizeSession(raw: unknown): StudioSession | null {
  if (!raw || typeof raw !== 'object') return null
  const s = raw as Partial<StudioSession>
  if (typeof s.sourcePath !== 'string' || !s.sourcePath) return null
  if (typeof s.name !== 'string' || !s.name) return null
  if (typeof s.format !== 'string' || !s.format) return null
  if (typeof s.sourceMtime !== 'number' || !(s.sourceMtime >= 0)) return null
  if (typeof s.sourceSize !== 'number' || !(s.sourceSize >= 0)) return null
  const workingPath = typeof s.workingPath === 'string' && s.workingPath ? s.workingPath : undefined
  // PDF 工作副本的书签/文本层可能因遮盖丢失，原目录随会话一起还原
  const outline = Array.isArray(s.outline)
    ? s.outline.filter((o): o is DocOutlineItem =>
      !!o && typeof (o as DocOutlineItem).title === 'string'
      && Number.isInteger((o as DocOutlineItem).pageIndex)
      && (o as DocOutlineItem).pageIndex >= 0)
      .map((o) => ({ ...o }))
    : []
  return {
    sourcePath: s.sourcePath, name: s.name, format: s.format,
    sourceMtime: s.sourceMtime, sourceSize: s.sourceSize,
    ...(workingPath ? { workingPath } : {}),
    ...(outline.length ? { outline } : {}),
  }
}

/** 启动装载：读取上次会话指针（没有或损坏返回 null，不阻塞启动） */
export async function loadSession(): Promise<StudioSession | null> {
  try {
    return normalizeSession(await workspaceLoad())
  } catch {
    return null
  }
}

function persistSession(session: StudioSession | null): Promise<void> {
  // 关闭文档时存空对象（清指针）；关闭应用不清，指针随最后一次打开/刷新留存
  return workspaceSave(session ?? {})
}

/** 记录 / 清除当前工作副本指针（源文件指针始终保持不变） */
export function persistWorking(session: StudioSession, workingPath: string): Promise<void> {
  return persistSession({ ...session, workingPath: workingPath || undefined })
}

/** 源文件指纹（不存在时 exists=false） */
async function fingerprint(path: string): Promise<FileStat | null> {
  const st = await fileStat(path).catch(() => null)
  return st && st.exists && !st.isDir ? st : null
}

/** 解析单个文件为 DocIR（docx 走 Word COM 转 PDF 管线，失败回退纯文本分页） */
async function parseFile(srcPath: string, name: string, format: string): Promise<DocIR> {
  const doc = emptyDoc(makeDocId(), name, format)
  const parsed = format === 'docx'
    ? await parseDocxWithPreview(srcPath, (i) => `b${i}`)
    : await parsePdf(await readBytes(srcPath), (i) => `b${i}`)
  doc.blocks = parsed.blocks
  doc.pages = parsed.pages
  doc.outline = parsed.outline ?? []
  doc.sourcePath = srcPath
  return doc
}

/** 系统对话框选文件：单文档，一次只选一份（仅 Word .docx 与 PDF） */
export async function pickFiles(): Promise<string[]> {
  const picked = await open({
    multiple: false,
    title: '打开文档',
    filters: [{ name: 'Word 与 PDF 文档', extensions: ['docx', 'pdf'] }],
  })
  if (!picked || typeof picked !== 'string') return []
  return [picked]
}

/** 源文件缺失的统一文案（左栏说明 / 关闭提示 / 检查器共用） */
export function missingSourceMessage(path: string): string {
  return `源文件不存在或已被移动：${path}`
}

/**
 * 打开文档（单文档：替换当前会话）。
 * 解析成功后记录源文件指纹并落盘指针；失败返回原因（含源文件不存在）。
 */
export async function openDocument(path: string, persist = true): Promise<{ result: Result; session: StudioSession | null; doc: DocIR | null }> {
  const name = basename(path)
  try {
    const format = formatOf(name)
    if (format !== 'docx' && format !== 'pdf') {
      return { result: fail(`${name}：仅支持 Word（.docx）与 PDF 文档`), session: null, doc: null }
    }
    const st = await fingerprint(path)
    if (!st) return { result: fail(missingSourceMessage(path)), session: null, doc: null }
    const doc = await parseFile(path, name, format)
    const session: StudioSession = {
      sourcePath: path, name, format,
      sourceMtime: st.mtimeMs, sourceSize: st.size,
    }
    // 打开源文件时清掉旧的工作副本指针；工作副本由 persistWorking 单独记录
    if (persist) await persistSession(session)
    return { result: ok(`已打开 ${name}`), session, doc }
  } catch (error) {
    return { result: fail(`${name}：${error instanceof Error ? error.message : String(error)}`), session: null, doc: null }
  }
}

/**
 * 关闭前的源文件状态：clean=未变可直接关；changed=被外部修改（可提示下载）；missing=源文件没了。
 * 由 stores 层调用，决定是否弹「下载后关闭」确认。
 */
export async function closeGate(session: StudioSession): Promise<'clean' | 'changed' | 'missing'> {
  const st = await fingerprint(session.sourcePath)
  if (!st) return 'missing'
  return st.mtimeMs === session.sourceMtime && st.size === session.sourceSize ? 'clean' : 'changed'
}

/** 关闭文档：清空内存与指针（关闭应用不走这里，指针留存供下次启动重开） */
export async function closeSession(): Promise<void> {
  await persistSession(null)
}

/** 下载：format = 'source'（原文件复制）| 'pdf'（docx 经 Word COM 转换；pdf 原样复制） */
export async function exportDoc(doc: DocIR, format: string): Promise<Result> {
  if (format !== 'source' && format !== 'pdf') return fail('仅支持下载原文件与 PDF')
  if (format === 'pdf' && doc.format === 'pdf') return fail('PDF 无需转换，也不能转换为 Word；请选择下载原文件')
  const source = doc.sourcePath
  if (!source) return fail('原文件不存在，无法下载')
  const ext = format === 'pdf' || doc.format === 'pdf' ? 'pdf' : 'docx'
  // 工作副本沿用原文件名，但扩展名必须与实际下载内容一致（Word 转出的 PDF 尤其要注意）
  const defaultName = doc.name.replace(/\.[^.\\/]+$/, '') + '.' + ext
  let bytes: Uint8Array
  try {
    if (format === 'source' || doc.format === 'pdf') {
      bytes = await readBytes(source)
    } else if (doc.format === 'docx') {
      const pdfPath = await docxToPdf(source, '')
      if (!pdfPath) throw new Error('当前环境无法生成 PDF，请确认已安装 Microsoft Word')
      bytes = await readBytes(pdfPath)
    } else {
      throw new Error('当前文档不支持下载为 PDF')
    }
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error))
  }
  const targetPath = await save({
    title: '保存文档',
    defaultPath: defaultName,
    filters: [{ name: ext.toUpperCase(), extensions: [ext] }],
  })
  if (!targetPath) return ok('') // 用户取消：不算失败
  try {
    await writeBytes(targetPath, bytes)
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error))
  }
  return ok(`已下载到 ${targetPath}`)
}
