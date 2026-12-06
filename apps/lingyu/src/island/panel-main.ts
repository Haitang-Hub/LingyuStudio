/**
 * 灵屿面板入口（Tauri 版）
 *
 * 与旧 Electron 版（apps/island）的差异都收敛在本文件内，panel.js / panel.css /
 * PanelApp.vue 的逻辑与视觉原样保留：
 *  - window.island 桥：由 api.ts 的 mountIslandGlobal() 挂载，classic 脚本 panel.js
 *    里的 invoke / on 调用原样可用
 *  - 主题注册表：旧版经 themes-bridge.ts 把 UMD themes.js 挂到 window.IslandThemes；
 *    新版 themes 已 ESM 化（@lingyu/mask-core），这里挂同一全局，panel.js 消费方式不变
 *  - 失焦收起：旧版主进程监听 BrowserWindow blur；新版在渲染层监听 Tauri
 *    onFocusChanged，180ms 防抖语义照抄旧 island.js
 *  - 面板开合动画：旧版「窗口透明度淡入淡出」由主进程完成，新版不可用；保留 CSS
 *    内容动画——show 后经桥分发旧通道 'panel:enter'，hide 前分发 'panel:exit'
 *    （延迟 150ms 再真正隐藏，给 130ms 收起动画留出播放时间）
 *  - 文件拖放：Tauri v2 默认接管原生拖放（HTML5 drop 事件拿不到文件路径），
 *    监听 Webview 拖放事件走与 panel.js 相同的 mask:files 通道
 */
import { createApp } from 'vue'
import { listen } from '@tauri-apps/api/event'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { getCurrentWebview } from '@tauri-apps/api/webview'
import { EVENT } from '@lingyu/shared'
import { THEMES, ACCENT_PRESETS, normalizeTheme } from '@lingyu/mask-core'
import { island, mountIslandGlobal } from './api'
import PanelApp from './PanelApp.vue'

// window.island 必须先于 panel.js 存在（classic 脚本顶层即订阅事件）
mountIslandGlobal()

// 旧版 themes-bridge.ts 的等价接线：panel.js 仍读 window.IslandThemes
;(globalThis as unknown as Record<string, unknown>).IslandThemes = {
  THEMES,
  ACCENT_PRESETS,
  normalizeTheme,
}

createApp(PanelApp).mount('#app')

void (async () => {
  // @ts-expect-error 原页面脚本是经典脚本，仅用副作用，不导出 ESM 成员
  await import('./panel.js')
})()

/* ================= 运行时接线（旧 Electron 主进程职责移入渲染层） ================= */

type IslandApi = {
  invoke: (channel: string, ...args: unknown[]) => Promise<unknown>
  on: (channel: string, cb: (data?: unknown) => void) => () => void
  filePath: (file: unknown) => string | null
}

const islandApi = (window as unknown as { island: IslandApi }).island
const win = getCurrentWindow()

/** 经桥的监听注册表分发旧通道事件（panel.js 一律经 window.island.on 订阅） */
function dispatchToBridge(channel: string, data?: unknown): void {
  ;(island as unknown as { _dispatch: (channel: string, data?: unknown) => void })._dispatch(channel, data)
}

/* ---------------- invoke 薄封装：对话框置位 + 收起前动画 ---------------- */

/** 文件对话框打开期间禁止失焦收起（旧版主进程 dialogOpen 标志的渲染层等价物） */
let dialogOpen = false
const DIALOG_CHANNELS = new Set(['dialog:pick-root', 'dialog:pick-files', 'dialog:pick-bg'])

const rawInvoke = islandApi.invoke.bind(islandApi)

/** 收起前先播 panel:exit（旧版主进程在 hide 前发 panel:exit 并做窗口淡出）；
 *  延迟 150ms 真正隐藏，给 CSS 收起动画（130ms）留出播放时间 */
let hideTimer: number | null = null
function hidePanelWithExit(): Promise<unknown> {
  dispatchToBridge('panel:exit')
  if (hideTimer == null) {
    hideTimer = window.setTimeout(() => {
      hideTimer = null
      void rawInvoke('panel:hide')
    }, 150)
  }
  return Promise.resolve(true)
}

// 拦截 dialog 通道自动置位 dialogOpen（对话框期间失焦不收起）；panel:hide 先播
// 动画再隐藏——panel.js 内的调用原样可用，无需感知本封装
islandApi.invoke = (channel: string, ...args: unknown[]) => {
  if (channel === 'panel:hide') return hidePanelWithExit()
  if (DIALOG_CHANNELS.has(channel)) {
    dialogOpen = true
    return rawInvoke(channel, ...args).finally(() => { dialogOpen = false })
  }
  return rawInvoke(channel, ...args)
}

/* ---------------- 面板失焦收起（旧 island.js blur → 180ms 防抖 → hidePanel） ---------------- */

let focusedNow = true
void win.onFocusChanged(({ payload: focused }) => {
  focusedNow = focused
  // 注：Tauri 的 isVisible() 返回 Promise（旧 Electron 是同步布尔），不能放进这里的
  // 同步条件；可见性统一在 180ms 后的延迟回调里复查（语义与旧 island.js 一致）
  if (!focused && !dialogOpen) {
    setTimeout(() => {
      getCurrentWindow().isVisible().then((v) => {
        if (v && !focusedNow && !dialogOpen) void islandApi.invoke('panel:hide')
      })
    }, 180)
  }
})

/* ---------------- 面板开合动画：show 后发 panel:enter，hide 前发 panel:exit ----------------
   panel:enter / panel:exit 是旧版「主进程 → 渲染层」的本地通道（不属于 Tauri 全局
   广播），桥的 GLOBAL_CHANNELS 不含它们，由本文件经桥的监听注册表直接分发；
   panel:show-tab / panel:state 等全局广播由桥端(api.ts GLOBAL_CHANNELS)统一转发。 */

// 去重：一次打开动作会先后到达 panel:show-tab（emitTo，先于 show）与 panel:state=true
// （广播，show 之后）两个事件，旧语义每次打开只播一次 enter。500ms 窗口内只发一次，
// 既覆盖同一次打开的两个事件，又不影响相隔较久的再次打开（旧版重开也会重播动画）。
let lastEnterAt = 0
function firePanelEnter(): void {
  const now = Date.now()
  if (now - lastEnterAt < 500) return
  lastEnterAt = now
  dispatchToBridge('panel:enter')
}

// 胶囊请求展开：桥在 show 前先 emitTo 本窗口
void listen<unknown>(EVENT.PANEL_SHOW_TAB, () => firePanelEnter())

// 托盘/其他入口直接 show（无 show-tab 事件）的路径：由 state=true 广播补发
void listen<boolean>(EVENT.PANEL_STATE, (e) => {
  if (e.payload === true) firePanelEnter()
})

/* ---------------- 外观页「面板宽高」→ 窗口尺寸（旧版主进程按外观设置改窗口大小） ---------------- */

void listen<{ appearance?: { panel?: { w?: number; h?: number } } }>(EVENT.SETTINGS_CHANGED, (e) => {
  const panel = e.payload?.appearance?.panel
  if (panel) void island.setPanelSize(panel)
})

/* ---------------- 文件拖放：Tauri 默认接管原生拖放，HTML5 drop 拿不到文件路径 ----------------
   监听 Webview 拖放事件，走与 panel.js drop 处理一致的 mask:files 通道。
   若日后配置改为 dragDropEnabled(false)（HTML5 拖放生效），本监听收不到事件，
   panel.js 里的 drop 处理自然接管，两路互斥不叠加。 */

/** 宿主层轻量提示（panel.js 的 toast 不在本模块作用域内；样式复用 panel.css 的 .toast） */
function showHostToast(text: string, ms = 3200): void {
  const wrap = document.querySelector('#toasts')
  if (!wrap) return
  const el = document.createElement('div')
  el.className = 'toast'
  el.textContent = text
  wrap.appendChild(el)
  // 与 panel.js 的 toast 相同：最多同时显示 3 条
  while (wrap.children.length > 3) wrap.firstElementChild?.remove()
  setTimeout(() => el.remove(), ms)
}

void getCurrentWebview().onDragDropEvent((event) => {
  const p = event.payload
  const zone = document.querySelector('#dropzone')
  if (p.type === 'enter') {
    zone?.classList.add('drag')
  } else if (p.type === 'leave') {
    zone?.classList.remove('drag')
  } else if (p.type === 'drop') {
    zone?.classList.remove('drag')
    const paths = p.paths || []
    if (!paths.length) return
    showHostToast(`正在识别并处理 ${paths.length} 个文件…`)
    void islandApi.invoke('mask:files', paths)
  }
})
