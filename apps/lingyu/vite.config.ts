import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'

// 三入口：工作室主窗 / 灵动岛胶囊 / 面板（多页应用）
export default defineConfig({
  plugins: [vue()],
  clearScreen: false,
  // 监听 IPv4：WebView2 把 devUrl 里的 localhost 解析为 127.0.0.1，
  // 仅监听 ::1 会导致 Tauri dev 窗口连不上 dev server 而白屏。
  server: { host: '127.0.0.1', port: 1420, strictPort: true },
  build: {
    target: 'chrome110',
    outDir: 'dist',
    rollupOptions: {
      input: {
        studio: 'studio.html',
        pill: 'pill.html',
        panel: 'panel.html',
        snip: 'snip.html',
      },
    },
  },
})
