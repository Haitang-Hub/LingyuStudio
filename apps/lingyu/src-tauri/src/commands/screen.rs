//! 屏幕截图（Windows）：
//! - `start_region_snip` / `finish_region_snip` / `cancel_region_snip`：内置区域截图。
//!   隐藏本应用窗口 → 显示全屏透明选区层（snip.html 第 4 入口）→ 用户按住拖拽框选 →
//!   松手后把 CSS 像素坐标交给 finish 命令，Rust 乘窗口 scale 换算成物理像素、
//!   隐藏选区层等待画面重绘，再用 GDI 从虚拟屏抓取该矩形 → 关闭选区层、恢复窗口 →
//!   向所有窗口广播 `snip-captured` 事件（PNG base64）；Esc / 右键 / 过小选区 →
//!   `cancel_region_snip` 恢复窗口并广播 `snip-cancelled`。
//! - `screen_capture`：整屏兜底截图（保留）。
//!
//! 只支持 Windows；其它平台返回明确错误。

use base64::Engine as _;
use serde::Serialize;
use std::sync::Mutex;
use std::time::Duration;
use tauri::{Emitter, Manager, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindowBuilder};
use windows::Win32::Graphics::Gdi::{
    BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, GetDIBits, GetDC,
    ReleaseDC, SelectObject, BI_RGB, BITMAPINFO, BITMAPINFOHEADER, DIB_RGB_COLORS, SRCCOPY,
};
use windows::Win32::UI::WindowsAndMessaging::{
    GetSystemMetrics, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN,
};

/// 选区会话期间被隐藏的本应用窗口标签；finish / cancel 时按此恢复
static SNIP_HIDDEN: Mutex<Vec<String>> = Mutex::new(Vec::new());

#[derive(Clone, Serialize)]
pub struct ScreenShot {
    pub width: u32,
    pub height: u32,
    /// PNG 文件字节的 base64
    pub b64: String,
}

/// 开始区域截图：隐藏可见窗口，显示/复用全屏选区层
#[tauri::command]
pub async fn start_region_snip(app: tauri::AppHandle) -> Result<(), String> {
    {
        let mut hidden = SNIP_HIDDEN.lock().map_err(|_| "状态锁错误".to_string())?;
        hidden.clear();
        for label in ["main", "pill", "panel"] {
            if let Some(win) = app.get_webview_window(label) {
                if win.is_visible().unwrap_or(false) {
                    let _ = win.hide();
                    hidden.push(label.to_string());
                }
            }
        }
    }

    let (vx, vy, vw, vh) = virtual_screen_rect();
    if vw <= 0 || vh <= 0 {
        cancel_region_snip(app).await?;
        return Err("无法获取屏幕尺寸".to_string());
    }

    // 已存在则复用；否则创建（hidden 创建后用物理像素定位再显示，避免逻辑像素错位与闪窗）
    let win = match app.get_webview_window("snip") {
        Some(win) => win,
        None => {
            let win = WebviewWindowBuilder::new(&app, "snip", WebviewUrl::App("snip.html".into()))
                .title("区域截图")
                .decorations(false)
                .transparent(true)
                .always_on_top(true)
                .skip_taskbar(true)
                .shadow(false)
                .resizable(false)
                .visible(false)
                .build()
                .map_err(|e| e.to_string())?;
            let _ = win.set_position(PhysicalPosition::new(vx, vy));
            let _ = win.set_size(PhysicalSize::new(vw as u32, vh as u32));
            win
        }
    };
    let _ = win.set_position(PhysicalPosition::new(vx, vy));
    let _ = win.set_size(PhysicalSize::new(vw as u32, vh as u32));
    // 全屏选区层同样是辅助浮层，不进 Alt+Tab / 任务视图
    super::window::exclude_from_task_switcher(&win);
    let _ = win.show();
    let _ = win.set_focus();
    Ok(())
}

/// 完成区域截图：x/y/width/height 为选区层内的 CSS 像素坐标
#[tauri::command]
pub async fn finish_region_snip(
    app: tauri::AppHandle,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> Result<(), String> {
    let win = app.get_webview_window("snip").ok_or("选区窗口不存在")?;
    let scale = win.scale_factor().unwrap_or(1.0);
    let _ = win.hide();

    // CSS 像素 → 物理像素，并夹取到虚拟屏范围内
    let (vx, vy, vw, vh) = virtual_screen_rect();
    let sx = (vx as f64 + x * scale).round().clamp(vx as f64, vx as f64 + vw as f64) as i32;
    let sy = (vy as f64 + y * scale).round().clamp(vy as f64, vy as f64 + vh as f64) as i32;
    let sw = ((width * scale).round() as i32).clamp(1, vx + vw - sx);
    let sh = ((height * scale).round() as i32).clamp(1, vy + vh - sy);

    // 阻塞线程里等选区层从画面消失，再抓取该矩形
    let result = tauri::async_runtime::spawn_blocking(move || {
        std::thread::sleep(Duration::from_millis(250));
        capture_screen_rect(sx, sy, sw, sh)
    })
    .await
    .map_err(|e| e.to_string())?;

    close_snip_and_restore(&app);
    let payload = result?;
    let _ = app.emit("snip-captured", payload);
    Ok(())
}

/// 取消区域截图：关闭选区层并恢复窗口
#[tauri::command]
pub async fn cancel_region_snip(app: tauri::AppHandle) -> Result<(), String> {
    close_snip_and_restore(&app);
    let _ = app.emit("snip-cancelled", ());
    Ok(())
}

fn close_snip_and_restore(app: &tauri::AppHandle) {
    if let Some(win) = app.get_webview_window("snip") {
        let _ = win.close();
    }
    let labels = SNIP_HIDDEN
        .lock()
        .map(|mut h| std::mem::take(&mut *h))
        .unwrap_or_default();
    for label in labels {
        if let Some(win) = app.get_webview_window(&label) {
            let _ = win.show();
        }
    }
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.set_focus();
    }
}

/// 整屏兜底截图（保留）：隐藏窗口 → 截虚拟屏 → 恢复
#[tauri::command]
pub async fn screen_capture(app: tauri::AppHandle) -> Result<ScreenShot, String> {
    let mut visible = Vec::new();
    for label in ["main", "pill", "panel"] {
        if let Some(win) = app.get_webview_window(label) {
            if win.is_visible().unwrap_or(false) {
                visible.push(win);
            }
        }
    }
    for win in &visible {
        let _ = win.hide();
    }

    let result = tauri::async_runtime::spawn_blocking(|| {
        std::thread::sleep(Duration::from_millis(500));
        let (x, y, w, h) = virtual_screen_rect();
        capture_screen_rect(x, y, w, h)
    })
    .await
    .map_err(|e| e.to_string())?;

    for win in &visible {
        let _ = win.show();
    }
    if let Some(main) = app.get_webview_window("main") {
        if visible.iter().any(|w| w.label() == "main") {
            let _ = main.set_focus();
        }
    }
    result
}

fn virtual_screen_rect() -> (i32, i32, i32, i32) {
    unsafe {
        (
            GetSystemMetrics(SM_XVIRTUALSCREEN),
            GetSystemMetrics(SM_YVIRTUALSCREEN),
            GetSystemMetrics(SM_CXVIRTUALSCREEN),
            GetSystemMetrics(SM_CYVIRTUALSCREEN),
        )
    }
}

/// GDI 抓取虚拟屏上 (x, y) 起的 w×h 物理像素矩形，编码为 PNG（base64）
fn capture_screen_rect(x: i32, y: i32, w: i32, h: i32) -> Result<ScreenShot, String> {
    unsafe {
        if w <= 0 || h <= 0 {
            return Err("无法获取屏幕尺寸".into());
        }
        let (width, height) = (w as u32, h as u32);

        let screen_dc = GetDC(None);
        if screen_dc.0.is_null() {
            return Err("无法打开屏幕设备上下文".into());
        }
        let mem_dc = CreateCompatibleDC(Some(screen_dc));
        let bitmap = CreateCompatibleBitmap(screen_dc, w, h);
        if mem_dc.0.is_null() || bitmap.0.is_null() {
            if !mem_dc.0.is_null() {
                let _ = DeleteDC(mem_dc);
            }
            if !bitmap.0.is_null() {
                let _ = DeleteObject(bitmap.into());
            }
            let _ = ReleaseDC(None, screen_dc);
            return Err("无法创建截图位图".into());
        }

        let old = SelectObject(mem_dc, bitmap.into());
        let copied = BitBlt(mem_dc, 0, 0, w, h, Some(screen_dc), x, y, SRCCOPY);
        let _ = SelectObject(mem_dc, old);

        let mut bgra = vec![0u8; width as usize * height as usize * 4];
        let mut info = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: w,
                // 负高度 = 自顶向下，避免行序颠倒
                biHeight: -h,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                biSizeImage: (width * height * 4) as u32,
                ..Default::default()
            },
            ..Default::default()
        };
        let lines = GetDIBits(
            mem_dc,
            bitmap,
            0,
            height,
            Some(bgra.as_mut_ptr() as *mut core::ffi::c_void),
            &mut info,
            DIB_RGB_COLORS,
        );

        let _ = DeleteObject(bitmap.into());
        let _ = DeleteDC(mem_dc);
        let _ = ReleaseDC(None, screen_dc);

        copied.map_err(|e| format!("屏幕拷贝失败：{e}"))?;
        if lines <= 0 {
            return Err("读取屏幕像素失败".into());
        }

        // DIB 是 BGRA，转 PNG 需要的 RGBA；32bpp BI_RGB 的 alpha 常常为 0，统一置 255
        let mut rgba = vec![0u8; bgra.len()];
        for (dst, src) in rgba.chunks_exact_mut(4).zip(bgra.chunks_exact(4)) {
            dst[0] = src[2];
            dst[1] = src[1];
            dst[2] = src[0];
            dst[3] = 255;
        }

        let mut png_bytes = Vec::new();
        {
            let mut encoder = png::Encoder::new(&mut png_bytes, width, height);
            encoder.set_color(png::ColorType::Rgba);
            encoder.set_depth(png::BitDepth::Eight);
            let mut writer = encoder.write_header().map_err(|e| e.to_string())?;
            writer.write_image_data(&rgba).map_err(|e| e.to_string())?;
            writer.finish().map_err(|e| e.to_string())?;
        }

        Ok(ScreenShot {
            width,
            height,
            b64: base64::engine::general_purpose::STANDARD.encode(png_bytes),
        })
    }
}
