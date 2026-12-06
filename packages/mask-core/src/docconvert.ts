/**
 * 老式 Word 二进制文档（.doc / .dot，OLE2 复合文档）转换适配层
 * 转换器实现（LibreOffice → Word COM）已下沉到 Rust（doc_to_docx 命令），
 * 这里只负责格式判定与调用；转换不可用时返回明确提示。
 */
import { extOf } from './paths'
import { readHead, docToDocx } from './tauri-io'

export const LEGACY_EXTS = new Set(['doc', 'dot'])
const OLE_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]

/** 文件头判断：真·Word 97-2003 二进制（区分「.doc 后缀但实际是 docx/txt」的情况） */
async function isOle2(p: string): Promise<boolean> {
  try {
    const head = await readHead(p, 8)
    return head.length === 8 && OLE_MAGIC.every((b, i) => head[i] === b)
  } catch {
    return false
  }
}

/** 以文件头为准；兼容把老 Word 二进制错命名为 .docx 的案卷文件。 */
export async function isLegacyDoc(p: string): Promise<boolean> {
  const ext = extOf(p)
  if (!(LEGACY_EXTS.has(ext) || ext === 'docx')) return false
  return isOle2(p)
}

/** 转换 .doc → 临时 .docx（Rust 侧 LibreOffice → Word COM → WPS COM 降级链）。
 * 成功返回产物路径；失败返回真实原因（脚本 stderr / 启动失败 / 超时）。 */
export async function getConverted(src: string): Promise<{ path: string } | { error: string }> {
  try {
    const tmpDir = '' // out_dir 由 Rust 侧自行选择临时目录；传空串走默认
    const out = await docToDocx(src, tmpDir)
    if (out) return { path: out }
    return { error: converterHint() }
  } catch (err: any) {
    const msg = String((err && err.message) || err)
    return { error: msg.length > 200 ? msg.slice(0, 200) + '…' : msg }
  }
}

export function converterHint(): string {
  return '.doc 转换失败：未找到可用的转换器（LibreOffice / Word / WPS），请将文件另存为 .docx 后重试'
}
