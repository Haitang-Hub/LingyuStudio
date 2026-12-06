//! 面板自定义背景（移植自旧 ipc.js 的 dialog:pick-bg / appearance:clear-bg）：
//! 选择文件 → 校验格式与大小 → 拷入 app data/appearance（同名清旧）→ 返回文件名，
//! 由渲染层桥写入设置。文件经 islandbg:// 自定义协议供给渲染层。

use serde_json::{json, Value};
use std::path::PathBuf;
use tauri::Manager;
use tauri_plugin_dialog::DialogExt;

const BG_IMAGE_MAX: u64 = 10 * 1024 * 1024;
const BG_VIDEO_MAX: u64 = 20 * 1024 * 1024;
const BG_IMAGE_EXTS: [&str; 7] = ["png", "jpg", "jpeg", "webp", "gif", "bmp", "avif"];
const BG_VIDEO_EXTS: [&str; 2] = ["mp4", "webm"];

fn appearance_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?.join("appearance");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

/// 清空外观背景目录里的历史文件（保留指定文件与目录本身）
fn clear_bg_files(dir: &PathBuf, except: Option<&str>) {
    if let Ok(entries) = std::fs::read_dir(dir) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if Some(name.as_str()) != except {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    }
}

#[tauri::command]
pub async fn bg_pick(app: tauri::AppHandle, kind: String) -> Result<Value, String> {
    let is_video = kind == "video";
    let (title, exts, limit, type_name): (&str, Vec<&str>, u64, &str) = if is_video {
        ("选择背景视频", BG_VIDEO_EXTS.to_vec(), BG_VIDEO_MAX, "video")
    } else {
        ("选择背景图片", BG_IMAGE_EXTS.to_vec(), BG_IMAGE_MAX, "image")
    };
    let picked = app
        .dialog()
        .file()
        .set_title(title)
        .add_filter(if is_video { "视频" } else { "图片" }, &exts)
        .add_filter("所有文件", &["*"])
        .blocking_pick_file();
    let Some(picked) = picked else {
        return Ok(json!({ "ok": false, "canceled": true }));
    };
    let src = picked.into_path().map_err(|e| e.to_string())?;
    let ext = src
        .extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    let allowed: &[&str] = if is_video { &BG_VIDEO_EXTS } else { &BG_IMAGE_EXTS };
    if !allowed.contains(&ext.as_str()) {
        return Ok(json!({
            "ok": false,
            "reason": format!("不支持 .{} 格式，请使用 {}", if ext.is_empty() { "未知" } else { ext.as_str() }, allowed.join(" / "))
        }));
    }
    let size = std::fs::metadata(&src).map(|m| m.len()).unwrap_or(0);
    if size > limit {
        return Ok(json!({ "ok": false, "reason": format!("文件超过 {}MB 上限", limit / 1024 / 1024) }));
    }
    let dir = appearance_dir(&app)?;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let file = format!("bg-{stamp:x}.{ext}");
    let dst = dir.join(&file);
    std::fs::copy(&src, &dst).map_err(|e| format!("复制背景文件失败: {e}"))?;
    clear_bg_files(&dir, Some(file.as_str()));
    let name = src
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    Ok(json!({ "ok": true, "file": file, "name": name, "type": type_name }))
}

#[tauri::command]
pub fn bg_clear(app: tauri::AppHandle) -> Result<Value, String> {
    if let Ok(dir) = appearance_dir(&app) {
        clear_bg_files(&dir, None);
    }
    Ok(json!({ "ok": true }))
}
