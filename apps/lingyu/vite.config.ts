import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'

// 三入口：工作室主窗 / 灵动岛胶囊 / 面板（多页应用）
export default defineConfig({
  plugins: [vue()],
  clearScreen: false,
  server: { port: 1420, strictPort: true },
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
