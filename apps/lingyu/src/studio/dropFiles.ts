/**
 * HTML5 拖放的落地工具：把「文件夹」和「文件」分开。
 *
 * 直接拖文件夹进来时，浏览器给的是一个 0 字节、无 MIME 的 File，
 * 读出来必然失败；以前各页只会报「解码失败 / 读取失败」，看不出真正原因。
 * 这里在 drop 的同一次事件里用 webkitGetAsEntry 判目录，交给调用方给出准确提示。
 */

export interface DroppedFiles {
  files: File[]
  /** 被剔除的文件夹名（拖入文件夹本身没有意义，需要用户进去拖文件） */
  folders: string[]
}

interface FsEntry {
  isFile: boolean
  isDirectory: boolean
  name: string
}

export function collectDropped(dt: DataTransfer | null): DroppedFiles {
  const files: File[] = []
  const folders: string[] = []
  if (!dt) return { files, folders }
  const items = dt.items ? Array.from(dt.items) : []
  if (items.length) {
    for (const item of items) {
      if (item.kind !== 'file') continue
      const entry = (item as DataTransferItem & { webkitGetAsEntry?: () => FsEntry | null })
        .webkitGetAsEntry?.()
      if (entry?.isDirectory) {
        folders.push(entry.name)
        continue
      }
      const file = item.getAsFile()
      if (file) files.push(file)
    }
    if (files.length || folders.length) return { files, folders }
  }
  files.push(...Array.from(dt.files ?? []))
  return { files, folders }
}

/** 文件夹提示：多选时只列前三个，避免提示条过长 */
export function foldersNotice(folders: string[]): string {
  const head = folders.slice(0, 3).map((n) => `「${n}」`).join('、')
  const more = folders.length > 3 ? ` 等 ${folders.length} 个` : ''
  return `${head}${more}是文件夹，请打开后拖入其中的文件`
}

/** 「a.docx、b.txt 等 3 个」这种紧凑列举，用于不支持格式的提示 */
export function listNames(names: string[], limit = 3): string {
  const head = names.slice(0, limit).join('、')
  return names.length > limit ? `${head} 等 ${names.length} 个` : head
}

/** 扩展名（小写，不含点） */
export function extOfName(name: string): string {
  const i = name.lastIndexOf('.')
  return i >= 0 ? name.slice(i + 1).toLowerCase() : ''
}
