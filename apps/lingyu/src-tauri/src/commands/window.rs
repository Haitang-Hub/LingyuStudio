//! 灵动岛窗口看门狗（移植自旧 main/island.js 的三套轮询）：
//!  - 悬停纠偏：展开态 200ms 轮询光标，从胶囊内→外跳变瞬间广播 pill:hover-sync
//!  - 收起唤回：收起态 60ms 轮询命中区（中心 ±60 CSS px、顶边 6 CSS px），
//!    停留 ≥28ms 触发 pill:peek（由渲染层桥恢复几何）；「收起时指针就在区内」
//!    需先离开再回来才允许展开，避免原地开合循环
//!  - 置顶兜底：约 600ms 检查 pill/panel 的置顶样式位，丢失即补回
//! 收起/展开的窗口几何由渲染层桥（computeIslandLayout）负责，这里只做探测与事件。

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{Emitter, Manager};

/// 胶囊设计宽（CSS px）：物理宽 / (设计宽 × scale) = uiScale
const PILL_DESIGN_W: f64 = 372.0;
/// 命中区：中心 ±60 CSS px、顶边 6 CSS px（与渲染端 peek 区一致）
const PEEK_HALF_W_CSS: f64 = 60.0;
const PEEK_H_CSS: f64 = 6.0;
/// 停留判定阈值（与旧实现一致）
const PEEK_DWELL_MS: u128 = 28;

pub struct PillWatchState {
    pub collapsed: AtomicBool,
    pub peek_enter_at: Mutex<Option<Instant>>,
    pub peek_hold: AtomicBool,
}

impl Default for PillWatchState {
    fn default() -> Self {
        Self {
            collapsed: AtomicBool::new(false),
            peek_enter_at: Mutex::new(None),
            peek_hold: AtomicBool::new(false),
        }
    }
}

/// 渲染层同步收起/展开状态（几何由渲染层自己处理）；状态变化后重建托盘菜单文案
#[tauri::command]
pub fn pill_watch_state(app: tauri::AppHandle, state: tauri::State<'_, PillWatchState>, collapsed: bool) {
    state.collapsed.store(collapsed, Ordering::Relaxed);
    if !collapsed {
        if let Ok(mut v) = state.peek_enter_at.lock() {
            *v = None;
        }
        state.peek_hold.store(false, Ordering::Relaxed);
    }
    crate::rebuild_tray_menu(&app);
}

/// 收起瞬间光标是否已在命中区（渲染层收起时调用，决定 peek_hold 初值）
#[tauri::command]
pub fn pill_watch_hold_if_cursor_in_zone(
    app: tauri::AppHandle,
    state: tauri::State<'_, PillWatchState>,
) -> bool {
    let in_zone = app
        .get_webview_window("pill")
        .map(|pill| cursor_in_peek_zone(&pill))
        .unwrap_or(false);
    state.peek_hold.store(in_zone, Ordering::Relaxed);
    in_zone
}

fn cursor_in_peek_zone(pill: &tauri::WebviewWindow) -> bool {
    let Ok(pos) = pill.outer_position() else { return false };
    let Ok(size) = pill.outer_size() else { return false };
    let scale = pill.scale_factor().unwrap_or(1.0);
    if size.width == 0 {
        return false;
    }
    let ui = (size.width as f64) / (PILL_DESIGN_W * scale);
    let Ok(c) = pill.app_handle().cursor_position() else { return false };
    let cx = c.x as f64;
    let cy = c.y as f64;
    let center = pos.x as f64 + size.width as f64 / 2.0;
    let half = PEEK_HALF_W_CSS * ui * scale;
    let bottom = pos.y as f64 + PEEK_H_CSS * ui * scale;
    (cx - center).abs() <= half && cy >= pos.y as f64 && cy <= bottom
}

fn cursor_in_window(win: &tauri::WebviewWindow) -> bool {
    let Ok(pos) = win.outer_position() else { return false };
    let Ok(size) = win.outer_size() else { return false };
    let Ok(c) = win.app_handle().cursor_position() else { return false };
    (c.x as f64) >= pos.x as f64 && (c.x as f64) < pos.x as f64 + size.width as f64 && (c.y as f64) >= pos.y as f64 && (c.y as f64) < pos.y as f64 + size.height as f64
}

fn ensure_topmost(app: &tauri::AppHandle) {
    for label in ["pill", "panel"] {
        if let Some(w) = app.get_webview_window(label) {
            // 只在样式位被系统踢掉时补回（z 序沉底无 moveTop 等价物，暂不处理）
            if w.is_visible().unwrap_or(false) && !w.is_always_on_top().unwrap_or(true) {
                let _ = w.set_always_on_top(true);
            }
        }
    }
}

pub fn spawn_watchdog(app: tauri::AppHandle) {
    std::thread::spawn(move || {
        let mut last_topmost = Instant::now();
        let mut cursor_in_pill = false;
        loop {
            let Some(pill) = app.get_webview_window("pill") else {
                std::thread::sleep(Duration::from_secs(1));
                continue;
            };
            if !pill.is_visible().unwrap_or(false) {
                // 启动加载期/托盘隐藏：1Hz 心跳
                std::thread::sleep(Duration::from_secs(1));
                continue;
            }
            let state = app.state::<PillWatchState>();
            let collapsed = state.collapsed.load(Ordering::Relaxed);
            if collapsed {
                // 收起态：60ms 轮询命中区（唤回判定需要）
                let in_zone = cursor_in_peek_zone(&pill);
                let mut expand = false;
                if let Ok(mut enter_at) = state.peek_enter_at.lock() {
                    if !in_zone {
                        *enter_at = None;
                        state.peek_hold.store(false, Ordering::Relaxed);
                    } else if state.peek_hold.load(Ordering::Relaxed) {
                        // 收起瞬间指针就停在区内：必须先离开再回来
                    } else if enter_at.is_none() {
                        *enter_at = Some(Instant::now());
                    } else if let Some(t) = enter_at.as_ref() {
                        if t.elapsed().as_millis() >= PEEK_DWELL_MS {
                            expand = true;
                            *enter_at = None;
                        }
                    }
                }
                if expand {
                    let _ = app.emit("pill:peek", ());
                }
                std::thread::sleep(Duration::from_millis(60));
            } else {
                // 展开态：200ms 轮询，仅兜底丢 mouseleave
                let inside = cursor_in_window(&pill);
                if cursor_in_pill && !inside {
                    let _ = app.emit("pill:hover-sync", false);
                }
                cursor_in_pill = inside;
                std::thread::sleep(Duration::from_millis(200));
            }
            // 置顶兜底：固定 600ms 节拍
            if last_topmost.elapsed() >= Duration::from_millis(600) {
                ensure_topmost(&app);
                last_topmost = Instant::now();
            }
        }
    });
}
