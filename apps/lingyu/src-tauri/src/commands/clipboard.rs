//! 剪贴板监听（移植自旧 main/clipboard.js + core/masker CODE_RE）：
//! 800ms 轮询，检测到〔类型·编码〕即广播 clipboard:code。
//! 快照语义由渲染层维护：只有剪贴板变化才重新判定，还原流程写回剪贴板后自然失效。

use arboard::Clipboard;
use base64::Engine as _;
use serde::Serialize;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;
use tauri::Manager;

/// 编码格式：〔类型·6~12 位十六进制〕，类型标签只取汉字，避免吞进正文
pub const CODE_PATTERN: &str = "〔[\\x{4E00}-\\x{9FA5}]{1,6}·[0-9a-f]{6,12}〕";

pub struct ClipboardState {
    pub enabled: AtomicBool,
    pub handled: Mutex<String>,
}

impl Default for ClipboardState {
    fn default() -> Self {
        Self { enabled: AtomicBool::new(true), handled: Mutex::new(String::new()) }
    }
}

#[tauri::command]
pub fn clipboard_watch_set(state: tauri::State<'_, ClipboardState>, enabled: bool) {
    state.enabled.store(enabled, Ordering::Relaxed);
}

/// 还原流程标记当前剪贴板内容已处理（配合渲染层快照语义）
#[tauri::command]
pub fn clipboard_mark_handled(state: tauri::State<'_, ClipboardState>, text: String) {
    if let Ok(mut h) = state.handled.lock() {
        *h = text;
    }
}

pub fn spawn_watcher(app: tauri::AppHandle) {
    std::thread::spawn(move || {
        let code_re = match regex::Regex::new(CODE_PATTERN) {
            Ok(re) => re,
            Err(_) => return,
        };
        let mut board = match Clipboard::new() {
            Ok(b) => b,
            Err(_) => return,
        };
        let mut last = String::new();
        let mut last_had_codes = false;
        loop {
            std::thread::sleep(Duration::from_millis(800));
            let state = app.state::<ClipboardState>();
            // 功能关闭时不读剪贴板（读系统剪贴板是每 tick 的主要开销）
            if !state.enabled.load(Ordering::Relaxed) {
                continue;
            }
            let text = match board.get_text() {
                Ok(t) => t,
                Err(_) => continue,
            };
            if text == last {
                continue;
            }
            last = text.clone();
            let count = if text.is_empty() {
                0
            } else {
                code_re.find_iter(&text).count()
            };
            let had_codes = count > 0;
            if !had_codes && last_had_codes {
                // 剪贴板换成无编码内容 → 旧提示立即失效
                let _ = tauri::Emitter::emit(&app, "clip:cleared", ());
            }
            last_had_codes = had_codes;
            if count == 0 {
                continue;
            }
            // 与已处理的文本相同则跳过（还原流程刚写回的场景）
            if state.handled.lock().map(|h| *h == text).unwrap_or(false) {
                continue;
            }
            let preview: String = text.chars().take(120).collect();
            let _ = tauri::Emitter::emit(
                &app,
                "clip:found",
                serde_json::json!({ "count": count, "preview": preview }),
            );
        }
    });
}

/// 读取剪贴板文本（clip:restore 的当前内容比对用）
#[tauri::command]
pub fn clipboard_read_text() -> Result<String, String> {
    let mut board = Clipboard::new().map_err(|e| e.to_string())?;
    board.get_text().map_err(|e| e.to_string())
}

/// 写入剪贴板文本（面板常不抢焦点，渲染层写剪贴板不可靠，统一走 Rust）
#[tauri::command]
pub fn clipboard_write_text(text: String) -> bool {
    match Clipboard::new() {
        Ok(mut board) => board.set_text(text).is_ok(),
        Err(_) => false,
    }
}

/// 剪贴板位图：arboard 统一输出 RGBA8，前端 putImageData → canvas 生成 PNG 再送 OCR。
/// 不在 Rust 侧编码 PNG，避免引入 image crate；四个通道 × 宽 × 高 的数据量可控。
#[derive(Serialize)]
pub struct ClipboardImage {
    pub width: usize,
    pub height: usize,
    pub b64: String,
}

#[tauri::command]
pub fn clipboard_read_image() -> Result<ClipboardImage, String> {
    let mut board = Clipboard::new().map_err(|e| e.to_string())?;
    let img = board.get_image().map_err(|e| e.to_string())?;
    if img.width == 0 || img.height == 0 {
        return Err("剪贴板中没有位图".to_string());
    }
    Ok(ClipboardImage {
        width: img.width,
        height: img.height,
        b64: base64::engine::general_purpose::STANDARD.encode(img.bytes.as_ref()),
    })
}
