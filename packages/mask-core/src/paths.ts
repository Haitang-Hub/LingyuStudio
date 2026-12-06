/**
 * 路径工具（等价旧代码对 Node path 的使用面）
 * 面向 Windows 优先：接受 \ 与 / 混用输入，输出统一 \ 分隔。
 */

const WIN = typeof navigator === 'undefined' || /win/i.test(navigator.platform || navigator.userAgent)

export function extOf(p: string): string {
  const s = String(p || '')
  const base = basename(s)
  const i = base.lastIndexOf('.')
  return i > 0 ? base.slice(i + 1).toLowerCase() : ''
}

export function basename(p: string): string {
  const s = String(p || '').replace(/[\\/]+$/, '')
  const i = Math.max(s.lastIndexOf('\\'), s.lastIndexOf('/'))
  return i >= 0 ? s.slice(i + 1) : s
}

export function dirname(p: string): string {
  const s = String(p || '')
  const i = Math.max(s.lastIndexOf('\\'), s.lastIndexOf('/'))
  if (i < 0) return ''
  let out = s.slice(0, i)
  // 保留盘符根 "C:\"
  if (/^[A-Za-z]:$/.test(out)) out += '\\'
  return out
}

export function join(dir: string, name: string): string {
  const d = String(dir || '').replace(/[\\/]+$/, '')
  if (!d) return String(name || '')
  const sep = WIN ? '\\' : '/'
  return d + sep + String(name || '')
}
