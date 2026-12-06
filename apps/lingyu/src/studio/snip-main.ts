/**
 * 区域截图选区层（snip.html 入口，无框架轻量脚本）
 *
 * 由 Rust 创建的透明全屏窗口加载：覆盖整个虚拟屏幕，按住左键拖拽出选区，
 * 松手后把「CSS 像素坐标」（窗口左上 = 虚拟屏左上）交给 Rust，
 * 由 Rust 换算物理像素、隐藏选区层后 GDI 抓屏并广播 snip-captured 事件。
 * Esc / 右键 / 过小选区 → cancel_region_snip。
 */
import { invoke } from '@tauri-apps/api/core'

const root = document.getElementById('snip')!
document.body.style.cssText =
  'margin:0;overflow:hidden;background:transparent;user-select:none;-webkit-user-select:none'
root.style.cssText =
  'position:fixed;inset:0;cursor:crosshair;background:rgba(15,23,42,.14)'

const box = document.createElement('div')
box.style.cssText =
  'position:absolute;display:none;border:1.5px solid #2e9e6b;background:rgba(46,158,107,.10);pointer-events:none'
root.appendChild(box)

const hint = document.createElement('div')
hint.textContent = '按住鼠标拖拽框选要识别的区域，Esc 或右键取消'
hint.style.cssText =
  'position:absolute;left:50%;top:24px;transform:translateX(-50%);padding:6px 14px;border-radius:8px;background:rgba(15,23,42,.72);color:#fff;font:12px/1.4 system-ui,sans-serif;pointer-events:none'
root.appendChild(hint)

let startX = 0
let startY = 0
let dragging = false

function drawBox(x: number, y: number): void {
  const x1 = Math.min(startX, x)
  const y1 = Math.min(startY, y)
  box.style.left = `${x1}px`
  box.style.top = `${y1}px`
  box.style.width = `${Math.abs(x - startX)}px`
  box.style.height = `${Math.abs(y - startY)}px`
}

function reset(): void {
  dragging = false
  box.style.display = 'none'
}

root.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return
  dragging = true
  startX = e.clientX
  startY = e.clientY
  root.setPointerCapture(e.pointerId)
  box.style.display = 'block'
  hint.style.display = 'none'
  drawBox(e.clientX, e.clientY)
})

root.addEventListener('pointermove', (e) => {
  if (dragging) drawBox(e.clientX, e.clientY)
})

root.addEventListener('pointerup', async (e) => {
  if (!dragging) return
  const w = Math.abs(e.clientX - startX)
  const h = Math.abs(e.clientY - startY)
  reset()
  // 选区过小视为误触，直接取消
  if (w < 10 || h < 10) {
    void invoke('cancel_region_snip').catch(() => {})
    return
  }
  try {
    await invoke('finish_region_snip', {
      x: Math.min(startX, e.clientX),
      y: Math.min(startY, e.clientY),
      width: w,
      height: h,
    })
  } catch {
    void invoke('cancel_region_snip').catch(() => {})
  }
})

window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') void invoke('cancel_region_snip').catch(() => {})
})
window.addEventListener('contextmenu', (e) => {
  e.preventDefault()
  void invoke('cancel_region_snip').catch(() => {})
})
