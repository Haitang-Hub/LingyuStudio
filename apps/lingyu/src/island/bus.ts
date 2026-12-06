/**
 * 窗口间（或对自身）的批量进度广播：mask:progress / mask:converting / mask:done
 * 旧实现由主进程 broadcast 到两个窗口；现在由发起窗口经 Tauri 全局事件广播。
 */
import { emit } from '@tauri-apps/api/event'
import { EVENT } from '@lingyu/shared'

export function broadcast(channel: string, data?: unknown): void {
  void emit(channel, data)
}

export { EVENT }
