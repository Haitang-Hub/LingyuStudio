/**
 * window.island 契约桥（复刻旧 Electron preload 的 API 面）
 *
 * 旧架构里状态（Store/Indexer/ClipboardWatcher）住在主进程、双窗口共享；
 * 新架构里每个窗口是独立 WebView —— 桥在各自窗口内实例化 Store（落盘经 Rust
 * 命令，跨窗口一致），窗口间状态同步靠 Tauri 全局事件（settings:changed /
 * history:changed / vault:changed）。pill/panel/studio 三处均可挂载。
 *
 * 与旧版的差异（轻量首版）：
 *  - 版本更新已移至工作室左侧「关于」入口（Tauri updater 插件）
 *  - 自定义面板背景暂不支持（dialog:pick-bg 返回明确提示）
 *  - 胶囊拖动换位用系统 startDragging（位置不持久化，重启回顶部居中）
 *  - 自动收起默认关闭；收起态无悬停唤回（二期补看门狗）
 */
import { listen, emitTo } from '@tauri-apps/api/event'
import { getCurrentWindow, currentMonitor, cursorPosition } from '@tauri-apps/api/window'
import { getCurrentWebview } from '@tauri-apps/api/webview'
import { invoke } from '@tauri-apps/api/core'
import { LogicalSize, LogicalPosition } from '@tauri-apps/api/dpi'
import { open } from '@tauri-apps/plugin-dialog'
import { getVersion } from '@tauri-apps/api/app'
import { WebviewWindow } from '@tauri-apps/api/webviewWindow'
import { computeIslandLayout, normalizePanelSize } from '@lingyu/mask-core'
import { broadcast } from './bus'
import {
  Store, restoreFile, restoreText, isPdf, isImage,
  indexScan, dirWatchStart, dirWatchStop,
  clipboardWatchSet, clipboardReadText, clipboardWriteText,
  appOpenPath, appRevealPath, appExit, vaultPath,
  COLLAPSE_MIN_SEC, COLLAPSE_MAX_SEC, DEFAULT_COLLAPSE_SEC,
  type Store as StoreT,
} from '@lingyu/mask-core'
import { EVENT } from '@lingyu/shared'
import { importAndMask } from './importer'
import { searchQuery, indexStats } from './search'

const PILL_DESIGN = { w: 372, h: 52 }
const PANEL_DEFAULT = { w: 560, h: 700 }
/** islandbg 自定义协议在 Windows WebView2 下的访问基址（Rust 端 register_uri_scheme_protocol） */
const ISLAND_BG_BASE = 'http://islandbg.localhost/'

type Listener = (data?: any) => void

interface DragState {
  offsetX: number
  width: number
  startCursorX: number
  appliedX: number
  moved: boolean
  startedAt: number
  pillX: number
}

/** 旧 IPC 广播 → Tauri 全局事件的通道对照（clip:found 与 index:updated 除外，见 _init） */
const GLOBAL_CHANNELS = [
  'mask:progress',
  'mask:converting',
  'mask:done',
  'pill:state',
  'pill:hover-sync',
  'panel:state',
  'panel:show-tab',
  'settings:changed',
  'history:changed',
  'vault:changed',
]

class IslandBridge {
  store: StoreT
  private listeners = new Map<string, Set<Listener>>()
  private unlistenFns: Array<() => void> = []
  private pendingClipText: string | null = null
  private readyPromise: Promise<void> | null = null
  /** 胶囊是否处于收起态（线段）——布局与看门狗联动 */
  private pillCollapsed = false
  /** 拖动换位：16ms 光标轮询（移植旧 island.js 主进程轮询到渲染层） */
  private dragTimer: ReturnType<typeof setInterval> | null = null
  private drag: DragState | null = null
  /** 拖动结束后短暂吞掉下一次 pill:expand（松手误触不算点击） */
  private swallowClickUntil = 0

  constructor() {
    this.store = new Store()
  }

  /** 装载设置/映射库/历史 + 订阅 Rust 事件；幂等 */
  init(): Promise<void> {
    if (!this.readyPromise) {
      this.readyPromise = this._init()
    }
    return this.readyPromise
  }

  private async _init(): Promise<void> {
    await this.store.init()
    // 旧 IPC 广播通道在新架构里是 Tauri 全局事件（importer/各窗口经 emit 广播）：
    // 桥统一订阅并转派给 window.island.on 注册的回调（payload 语义不变）。
    // 注意：clip:found/clip:cleared/index:updated 由下方专用监听本地派发，不在表中。
    for (const channel of GLOBAL_CHANNELS) {
      this.unlistenFns.push(await listen<any>(channel, (e) => {
        this._dispatch(channel, e.payload)
      }))
    }
    // Rust 剪贴板监听直接用旧通道名广播，渲染层无感
    this.unlistenFns.push(await listen<any>(EVENT.CLIP_FOUND, (e) => {
      this.pendingClipText = e.payload?.preview ? this.pendingClipText : null
      // pending 快照取不到原文（Rust 只给预览）；clip:restore 需要完整文本，
      // 这里读一次剪贴板留底
      clipboardReadText().then((t) => { this.pendingClipText = t }).catch(() => {})
      this._dispatch('clip:found', e.payload)
    }))
    this.unlistenFns.push(await listen<undefined>(EVENT.CLIP_CLEARED, () => {
      this.pendingClipText = null
      this._dispatch('clip:cleared')
    }))
    // Rust 看门狗触发「收起态悬停唤回」→ 恢复胶囊几何（仅 pill 窗口处理，总开关关闭时忽略）
    this.unlistenFns.push(await listen<undefined>('pill:peek', () => {
      if (getCurrentWindow().label === 'pill' && this.islandOn()) void this.expandPill()
    }))
    // 托盘「显示/隐藏灵动岛」：总开关关闭时不再唤出胶囊
    this.unlistenFns.push(await listen<undefined>('pill:tray-restore', () => {
      if (getCurrentWindow().label !== 'pill' || !this.islandOn()) return
      void (async () => {
        const self = getCurrentWindow()
        if (!(await self.isVisible())) await self.show()
        await this.expandPill()
      })()
    }))
    this.unlistenFns.push(await listen<undefined>('pill:tray-hide', () => {
      if (getCurrentWindow().label === 'pill') void this.collapsePill()
    }))
    // 设置页「恢复默认位置」从面板窗口转发而来
    this.unlistenFns.push(await listen<undefined>('pill:reset-position', () => {
      if (getCurrentWindow().label === 'pill') void this.resetPillPosition()
    }))
    // 托盘「开机自启」勾选 → 持久化设置并广播（面板设置页勾选态同步）
    this.unlistenFns.push(await listen<boolean>('tray:autostart-toggled', (e) => {
      void (async () => {
        const next = await this.store.saveSettings({ launchOnBoot: !!e.payload })
        broadcast(EVENT.SETTINGS_CHANGED, next)
      })()
    }))
    // 根目录内容变更（防抖后）→ 重扫并广播
    this.unlistenFns.push(await listen<true>(EVENT.FS_CHANGED, () => {
      this._dispatch('index:updated')
    }))
    // 其他窗口的设置/历史/映射库变更 → 本窗口重载（岛窗口同时重排自身几何）
    // payload 必须是完整 settings；旧广播发 null 会清空岛内缓存，导致开关状态误判。
    this.unlistenFns.push(await listen<any>(EVENT.SETTINGS_CHANGED, async (e) => {
      if (e.payload && typeof e.payload === 'object') {
        this.store.settings = e.payload
      } else {
        await this.store._loadSettings()
      }
      const label = getCurrentWindow().label
      if (label === 'pill' || label === 'panel') await this.applyLayout(this.pillCollapsed)
    }))
    this.unlistenFns.push(await listen<undefined>(EVENT.HISTORY_CHANGED, () => {
      void this.store._loadHistory()
    }))
    this.unlistenFns.push(await listen<any>(EVENT.VAULT_CHANGED, () => {
      void this.store._loadVault()
    }))
    // 胶囊状态由窗口管理广播（tray 切换 show/hide 时）
    const win = getCurrentWindow()
    if (win.label === 'pill') {
      win.onCloseRequested(() => { /* 托盘应用：不随窗口退出 */ })
    }
    // 岛窗口按当前设置自排几何（computeIslandLayout：分辨率/字体档位/收起态/位置比例）
    const label = win.label
    if (label === 'pill' || label === 'panel') {
      await this.applyLayout(this.pillCollapsed)
    }
  }

  private _dispatch(channel: string, data?: any): void {
    const set = this.listeners.get(channel)
    if (set) for (const cb of set) {
      try { cb(data) } catch { /* 单个监听器异常不拖垮其他 */ }
    }
  }

  /** 旧 API：on(channel, cb)，返回解绑函数 */
  on(channel: string, callback: Listener): () => void {
    let set = this.listeners.get(channel)
    if (!set) { set = new Set(); this.listeners.set(channel, set) }
    set.add(callback)
    return () => { set!.delete(callback) }
  }

  /** 旧 API：filePath(file) —— Tauri 拖放直接给路径，HTML File 场景取 path 属性 */
  filePath(file: any): string | null {
    return file && typeof file.path === 'string' ? file.path : null
  }

  /** 面板/胶囊窗口句柄（跨窗口控制用；自身直接返回，否则按 label 查找） */
  private async other(label: string): Promise<WebviewWindow | null> {
    const self = getCurrentWindow()
    if (self.label === label) return self as unknown as WebviewWindow
    return WebviewWindow.getByLabel(label)
  }

  /** 灵屿岛总开关：false 时胶囊与面板都不响应唤出，仅工作室可用 */
  private islandOn(): boolean {
    return this.store.settings?.islandEnabled !== false
  }

  /** 旧 API：invoke(channel, ...args) */
  async invoke(channel: string, ...args: any[]): Promise<any> {
    await this.init()
    const [arg0] = args
    switch (channel) {
      /* ---------------- 设置 ---------------- */
      case 'settings:get': {
        const index = await indexStats(this.store.settings.rootDir || '')
        return {
          settings: this.store.settings,
          vaultEncrypted: this.store.vaultEncrypted,
          vaultSize: this.store.vault.size,
          vaultPath: await vaultPath().catch(() => ''),
          platform: 'win32',
          index,
          pillCollapsed: false,
          collapseRange: { min: COLLAPSE_MIN_SEC, max: COLLAPSE_MAX_SEC, default: DEFAULT_COLLAPSE_SEC },
        }
      }
      /* 工作室「启用灵屿岛」：关 = 隐藏胶囊和面板；开 = 显示并展开胶囊 */
      case 'island:set-enabled': {
        const on = !!arg0
        const pill = await this.other('pill')
        if (!pill) return false
        if (!on) {
          const panel = await this.other('panel')
          if (panel && await panel.isVisible()) await panel.hide()
          broadcast(EVENT.PANEL_STATE, false)
          if (await pill.isVisible()) await pill.hide()
          this.pillCollapsed = false
          try { await invoke('pill_watch_state', { collapsed: false }) } catch { /* ignore */ }
          return true
        }
        if (!(await pill.isVisible())) await pill.show()
        if (getCurrentWindow().label === 'pill') await this.expandPill()
        else await emitTo('pill', 'pill:tray-restore')
        return true
      }
      case 'settings:set': {
        const patch = arg0 || {}
        const before = this.store.settings.rootDir
        const next = await this.store.saveSettings(patch)
        if ('rootDir' in patch && patch.rootDir !== before) {
          await dirWatchStart(next.rootDir || '')
          this._dispatch('index:updated')
        }
        if ('launchOnBoot' in patch) {
          try { await invoke('autostart_set', { enabled: !!next.launchOnBoot }) } catch { /* ignore */ }
        }
        // fullscreenAutoHide：二期（Win32 全屏探测）
        broadcast(EVENT.SETTINGS_CHANGED, next)
        return next
      }

      /* ---------------- 外观：自定义背景（Rust 拷入 appearance 目录，islandbg:// 协议供给） ---------------- */
      case 'dialog:pick-bg': {
        const r = await invoke<any>('bg_pick', { kind: String(arg0 || 'image') })
        if (r && r.ok) {
          await this.store.saveSettings({
            appearance: { bg: { type: r.type, file: r.file, name: r.name } },
          })
          broadcast(EVENT.SETTINGS_CHANGED, this.store.settings)
        }
        return r
      }
      case 'appearance:clear-bg': {
        await invoke('bg_clear')
        await this.store.saveSettings({ appearance: { bg: { type: 'none', file: '', name: '' } } })
        broadcast(EVENT.SETTINGS_CHANGED, this.store.settings)
        return { ok: true }
      }

      /* ---------------- 对话框 ---------------- */
      case 'dialog:pick-root': {
        const picked = await open({ directory: true, multiple: false, title: '选择文件根目录' })
        if (typeof picked !== 'string') return null
        await this.store.saveSettings({ rootDir: picked })
        await dirWatchStart(picked)
        broadcast(EVENT.SETTINGS_CHANGED, this.store.settings)
        this._dispatch('index:updated')
        return picked
      }
      case 'dialog:pick-files': {
        const picked = await open({ multiple: true, title: '选择要屏蔽的文件' })
        const paths = Array.isArray(picked) ? picked : picked ? [picked] : []
        if (!paths.length) return []
        return importAndMask(paths, this.store)
      }

      /* ---------------- 屏蔽 / 恢复 ---------------- */
      case 'mask:files': {
        const paths = Array.isArray(arg0) ? arg0 : []
        return importAndMask(paths, this.store)
      }
      case 'mask:restore-file': {
        const maskedPath = String(arg0 || '')
        // PDF / 图片为不可逆遮盖，永不还原
        if (isPdf(maskedPath)) return { ok: false, path: maskedPath, skipped: 'pdf-restore-disabled' }
        if (isImage(maskedPath)) return { ok: false, path: maskedPath, skipped: 'image-restore-disabled' }
        try {
          return await restoreFile(maskedPath, this.store.vault)
        } catch (err: any) {
          return { ok: false, path: maskedPath, skipped: 'error', reason: String((err && err.message) || err) }
        }
      }
      case 'mask:restore-text': {
        if (typeof arg0 !== 'string') return { text: '', resolved: 0, missing: [] }
        return restoreText(arg0, this.store.vault)
      }

      /* ---------------- 查找 ---------------- */
      case 'search:query':
        return searchQuery(this.store.settings.rootDir || '', args[0], args[1], args[2])
      case 'index:stats':
        return indexStats(this.store.settings.rootDir || '')
      case 'index:rescan':
        this._dispatch('index:updated')
        return true

      /* ---------------- 历史 ---------------- */
      case 'history:list':
        return this.store.history
      case 'history:clear':
        await this.store.clearHistory()
        broadcast(EVENT.HISTORY_CHANGED)
        return true
      case 'history:remove':
        await this.store.removeHistory(String(arg0))
        broadcast(EVENT.HISTORY_CHANGED)
        return true

      /* ---------------- 剪贴板恢复 ---------------- */
      case 'clip:restore': {
        // 只针对「检测到屏蔽信息时的那一次复制内容」生效
        const pending = this.pendingClipText
        if (!pending) return { ok: false, resolved: 0, stale: true }
        let current = ''
        try { current = await clipboardReadText() } catch { /* ignore */ }
        if (current !== pending) {
          // 用户又复制了别的内容 → 丢弃旧提示，绝不改写当前剪贴板
          this.pendingClipText = null
          return { ok: false, resolved: 0, stale: true }
        }
        const r = restoreText(pending, this.store.vault)
        if (r.resolved > 0) {
          clipboardWriteText(r.text)
          this.pendingClipText = null
        }
        return { ok: r.resolved > 0, resolved: r.resolved, missing: r.missing, text: r.text }
      }
      case 'clipboard:write-text':
        return clipboardWriteText(String(arg0 || ''))

      /* ---------------- 系统操作 ---------------- */
      case 'app:open-path':
        appOpenPath(String(arg0 || ''))
        return true
      case 'app:reveal-path':
        appRevealPath(String(arg0 || ''))
        return true
      case 'app:open-vault-folder': {
        const p = await vaultPath().catch(() => '')
        if (p) appRevealPath(p)
        return true
      }
      case 'app:version':
        return getVersion()
      case 'app:quit':
        appExit()
        return true

      /* ---------------- 窗口管理 ---------------- */
      case 'panel:hide': {
        const w = await this.other('panel')
        if (w) await w.hide()
        broadcast(EVENT.PANEL_STATE, false)
        return true
      }
      case 'panel:show-tab': {
        if (!this.islandOn()) return true
        const w = await this.other('panel')
        if (w) {
          await emitTo('panel', EVENT.PANEL_SHOW_TAB, arg0 ?? null)
          await w.show()
          await w.setFocus()
        }
        broadcast(EVENT.PANEL_STATE, true)
        return true
      }
      case 'pill:collapse': {
        // 收起为顶边细线：窗口点击穿透；Rust 看门狗负责悬停唤回
        if (getCurrentWindow().label !== 'pill') {
          await emitTo('pill', 'pill:tray-hide')
          return true
        }
        await this.collapsePill()
        return true
      }
      case 'pill:peek': {
        if (getCurrentWindow().label === 'pill') await this.expandPill()
        return true
      }
      case 'pill:hide': {
        // 旧语义：setPillVisible(false) → collapsePill()，收起为顶边线段（不是关窗）
        if (getCurrentWindow().label !== 'pill') {
          await emitTo('pill', 'pill:tray-hide')
          return true
        }
        await this.collapsePill()
        return true
      }
      case 'pill:expand': {
        if (!this.islandOn()) return true
        // 拖动松手后的误触不算点击（400ms 窗口）
        const swallowed = Date.now() < this.swallowClickUntil
        if (swallowed) return true
        // 旧语义 = onPillClick：面板开着就收，收着就开
        const w = await this.other('panel')
        if (w && await w.isVisible()) {
          await w.hide()
          broadcast(EVENT.PANEL_STATE, false)
        } else {
          await emitTo('panel', EVENT.PANEL_SHOW_TAB, arg0 ?? null)
          if (w) { await w.show(); await w.setFocus() }
          broadcast(EVENT.PANEL_STATE, true)
        }
        return true
      }
      case 'pill:drag-start':
        return this.startPillDrag()
      case 'pill:drag-end':
        this.stopPillDrag()
        return true
      case 'pill:reset-position': {
        if (getCurrentWindow().label !== 'pill') {
          await emitTo('pill', 'pill:reset-position')
          return true
        }
        await this.resetPillPosition()
        return true
      }

      default:
        throw new Error('unknown island channel: ' + channel)
    }
  }

  /**
   * 应用灵动岛窗口布局（移植 computeIslandLayout 调用面）：
   * 按 workArea 逻辑尺寸算出胶囊/面板的几何与 UI 缩放，窗口 DIP 尺寸 = 设计尺寸 × uiScale，
   * webview zoom 同步为 uiScale → CSS 视口恒等于设计尺寸（与旧 zoomFactor 方案一致）。
   * pill/panel 各窗口对自身应用；pillX/字体档位/面板尺寸来自设置，settings:changed 时自动重排。
   */
  async applyLayout(collapsed: boolean = this.pillCollapsed): Promise<void> {
    const self = getCurrentWindow()
    const label = self.label
    if (label !== 'pill' && label !== 'panel') return
    const monitor = await currentMonitor()
    const scale = monitor ? monitor.scaleFactor : 1
    const waPhys: any = (monitor as any)?.workArea
      ?? (monitor ? { position: monitor.position, size: monitor.size } : null)
      ?? { position: { x: 0, y: 0 }, size: { width: 1920, height: 1040 } }
    const workArea = {
      x: waPhys.position.x / scale,
      y: waPhys.position.y / scale,
      width: waPhys.size.width / scale,
      height: waPhys.size.height / scale,
    }
    const ap = this.store.settings.appearance || {}
    const panel = normalizePanelSize(ap.panel || PANEL_DEFAULT, PANEL_DEFAULT)
    const plan = computeIslandLayout(workArea, {
      panelW: panel.w, panelH: panel.h,
      collapsed,
      pillX: Number.isFinite(ap.pillX) ? ap.pillX : 0.5,
      fontScale: ap.fontScale || 1,
    })
    const geo = label === 'pill' ? plan.pill : plan.panel
    const zoom = label === 'pill' ? plan.pillScale : plan.panelScale
    // Windows 上非 resizable 窗口的 setSize 可能只能变大：临时解锁再恢复（旧 _apply 同款技巧）
    let unlocked = false
    try {
      if (!(await self.isResizable())) { await self.setResizable(true); unlocked = true }
    } catch { /* ignore */ }
    await self.setSize(new LogicalSize(geo.width, geo.height))
    if (unlocked) { try { await self.setResizable(false) } catch { /* ignore */ } }
    await self.setPosition(new LogicalPosition(geo.x, geo.y))
    try { await getCurrentWebview().setZoom(zoom) } catch { /* ignore */ }
  }

  /** 由线段展开为完整胶囊（悬停看门狗触发或 pill:peek 调用） */
  private async expandPill(): Promise<void> {
    const self = getCurrentWindow()
    if (self.label !== 'pill') return
    this.pillCollapsed = false
    await this.applyLayout(false)
    await self.setIgnoreCursorEvents(false)
    if (!(await self.isVisible())) await self.show()
    await invoke('pill_watch_state', { collapsed: false })
    broadcast(EVENT.PILL_STATE, 'expanded')
  }

  /** 收起为顶边细线：窗口点击穿透；Rust 看门狗负责悬停唤回 */
  private async collapsePill(): Promise<void> {
    const self = getCurrentWindow()
    if (self.label !== 'pill') return
    this.pillCollapsed = true
    await this.applyLayout(true)
    await self.setIgnoreCursorEvents(true)
    await invoke('pill_watch_hold_if_cursor_in_zone')
    await invoke('pill_watch_state', { collapsed: true })
    broadcast(EVENT.PILL_STATE, 'collapsed')
  }

  /** 恢复默认位置（顶部居中）：托盘菜单与外观页按钮共用入口 */
  private async resetPillPosition(): Promise<void> {
    const self = getCurrentWindow()
    if (self.label !== 'pill') return
    const next = await this.store.saveSettings({ appearance: { pillX: 0.5 } })
    broadcast(EVENT.SETTINGS_CHANGED, next)
    this.pillCollapsed = false
    await this.applyLayout(false)
    await self.setIgnoreCursorEvents(false)
    await invoke('pill_watch_state', { collapsed: false })
  }

  /** 拖动换位开始：16ms 光标轮询，窗口水平跟随（Y 恒贴屏幕顶边） */
  private async startPillDrag(): Promise<boolean> {
    const self = getCurrentWindow()
    if (self.label !== 'pill' || this.pillCollapsed || this.dragTimer) return false
    try {
      const cursor = await cursorPosition()
      const bounds = await self.outerPosition()
      const size = await self.outerSize()
      this.drag = {
        offsetX: cursor.x - bounds.x,
        width: size.width,
        startCursorX: cursor.x,
        appliedX: bounds.x,
        moved: false,
        startedAt: Date.now(),
        pillX: Number(this.store.settings.appearance?.pillX) || 0.5,
      }
      this.dragTimer = setInterval(() => { void this.dragStep() }, 16)
      return true
    } catch {
      return false
    }
  }

  private async dragStep(): Promise<void> {
    const d = this.drag
    if (!d) { this.stopPillDrag(); return }
    // 渲染端 mouseup 丢失兜底：15s 自动结束
    if (Date.now() - d.startedAt > 15000) { this.stopPillDrag(); return }
    try {
      const self = getCurrentWindow()
      const cursor = await cursorPosition()
      const monitor = await currentMonitor()
      const scale = monitor ? monitor.scaleFactor : 1
      const waPhys: any = (monitor as any)?.workArea
        ?? (monitor ? { position: monitor.position, size: monitor.size } : null)
        ?? { position: { x: 0, y: 0 }, size: { width: 1920, height: 0 } }
      if (Math.abs(cursor.x - d.startCursorX) > 4) {
        d.moved = true
      }
      const waX = waPhys.position.x
      const waW = waPhys.size.width
      const bounds = await self.outerPosition()
      const nx = Math.min(waX + waW - d.width, Math.max(waX, cursor.x - d.offsetX))
      // 静止时不重复 setPosition（Windows 高频 SetWindowPos 的老毛病）
      if (nx !== d.appliedX || bounds.x !== nx) {
        await self.setPosition(new LogicalPosition(nx / scale, bounds.y / scale))
      }
      d.appliedX = nx
      d.pillX = Math.round(((nx + d.width / 2 - waX) / waW) * 1000) / 1000
    } catch { this.stopPillDrag() }
  }

  /** 拖动结束：停轮询、持久化 pillX 并广播 settings:changed（面板自动跟随） */
  private stopPillDrag(): void {
    if (this.dragTimer) { clearInterval(this.dragTimer); this.dragTimer = null }
    const d = this.drag
    this.drag = null
    if (!d) return
    if (d.moved) {
      this.swallowClickUntil = Date.now() + 400
      const self = getCurrentWindow()
      if (self.label === 'pill') {
        void (async () => {
          const next = await this.store.saveSettings({ appearance: { pillX: d.pillX } })
          broadcast(EVENT.SETTINGS_CHANGED, next)
        })()
      }
    }
  }

  /** 面板尺寸设置（外观页调整面板视口；面板自身经 settings:changed 重排，这里保留兼容入口） */
  async setPanelSize(size: any): Promise<void> {
    void normalizePanelSize(size, PANEL_DEFAULT)
    const self = getCurrentWindow()
    if (self.label === 'panel') await this.applyLayout(this.pillCollapsed)
  }
}

export const island = new IslandBridge()

/** 挂载 window.island（classic 脚本 pill.js/panel.js 的依赖面） */
export function mountIslandGlobal(): void {
  ;(window as any).island = {
    invoke: (channel: string, ...args: any[]) => island.invoke(channel, ...args),
    on: (channel: string, cb: Listener) => island.on(channel, cb),
    filePath: (file: any) => island.filePath(file),
  }
  ;(window as any).ISLAND_BG_BASE = ISLAND_BG_BASE
}
