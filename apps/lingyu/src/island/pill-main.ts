/**
 * 灵屿岛胶囊窗口入口（移植自旧 Electron 版 pill-main.ts）
 *
 * 与旧版的差异（仅运行时接口）：
 *  - 先挂载 window.island 桥（mountIslandGlobal），classic 脚本 pill.js/batch-summary.js
 *    里的 window.island.invoke/on/filePath 通道语义与旧 IPC 一致；旧 IPC 广播通道
 *    （mask:* / settings:changed 等）由桥统一订阅 Tauri 全局事件并转派；
 *  - mock.js 是浏览器无后端演示 shim：Tauri 下真实桥已就绪，不再加载。
 */
import { createApp } from 'vue'
import { mountIslandGlobal } from './api'
import './vue-host.css'
import PillApp from './PillApp.vue'

// classic 脚本（pill.js / batch-summary.js）依赖 window.island，必须最先挂载
mountIslandGlobal()

/* 首帧前静默恢复上次主题（不揭幕）：窗口创建即 visible（拖放依赖），
   但页面保持全透明；主题先铺好，等 pill.js 把文案/位置都定稿后再揭幕——
   胶囊要么不出现，出现即真身。缓存由 pill.js 变更时写入。 */
try {
  const boot = JSON.parse(localStorage.getItem('lingyu-pill-boot') || 'null') as
    { theme?: string; vars?: Record<string, string>; zoom?: string | null; glass?: string } | null
  if (boot && boot.theme) {
    const root = document.documentElement
    root.dataset.theme = boot.theme
    for (const [k, v] of Object.entries(boot.vars ?? {})) root.style.setProperty(k, v)
    if (boot.zoom) root.style.zoom = boot.zoom
    root.classList.toggle('glass-weak', boot.glass === 'auto')
    root.classList.toggle('glass-on', boot.glass === 'on')
  }
} catch { /* 缓存坏了就走正常就绪流程 */ }

createApp(PillApp).mount('#app')

// 揭幕只由 pill.js 负责（主题+文案就绪、或设置读取失败回退默认态时）；
// 这里绝不提前定时揭幕。唯一兜底：脚本本身加载失败（极端异常），
// 宁可显示默认态也不永久隐形。
void (async () => {
  // mock.js（浏览器演示 shim）不再加载，Tauri 下使用真实桥
  // @ts-expect-error 原页面脚本是经典脚本，仅用副作用，不导出 ESM 成员
  await import('./batch-summary.js')
  // @ts-expect-error 原页面脚本是经典脚本，仅用副作用，不导出 ESM 成员
  await import('./pill.js')
})().catch(() => { document.body.style.visibility = '' })
