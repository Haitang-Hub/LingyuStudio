//! 通用 JSON 持久化：settings / history / workspace 三个命名空间。
//! schema 与规范化由渲染层（mask-core）负责，Rust 只做文件读写。

use tauri::Manager;

fn ns_path(app: &tauri::AppHandle, ns: &str) -> Result<std::path::PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join(format!("{ns}.json")))
}

fn load_json(path: &std::path::Path) -> Result<Option<serde_json::Value>, String> {
    if !path.exists() {
        return Ok(None);
    }
    let raw = std::fs::read_to_string(path).map_err(|e| e.to_string())?;
    match serde_json::from_str(&raw) {
        Ok(v) => Ok(Some(v)),
        // 文件损坏：备份后视为不存在，避免阻塞启动
        Err(_) => {
            let _ = std::fs::rename(path, path.with_extension("json.corrupt"));
            Ok(None)
        }
    }
}

fn save_json(path: &std::path::Path, value: serde_json::Value) -> Result<(), String> {
    let text = serde_json::to_string_pretty(&value).map_err(|e| e.to_string())?;
    std::fs::write(path, text).map_err(|e| e.to_string())
}

macro_rules! json_ns_commands {
    ($($name:ident),+) => {
        $(
            #[tauri::command]
            pub fn $name(app: tauri::AppHandle) -> Result<Option<serde_json::Value>, String> {
                let ns = stringify!($name).trim_end_matches("_load");
                load_json(&ns_path(&app, ns)?)
            }
        )+
    };
}

json_ns_commands!(settings_load, history_load, workspace_load);

/// 工作室临时工作副本目录：应用默认数据目录下 work/（不写用户文档目录）
#[tauri::command]
pub fn work_dir(app: tauri::AppHandle) -> Result<String, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?.join("work");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.to_string_lossy().into_owned())
}

/// 清理工作副本目录：keep 只接受文件名，防止越权删除目录外文件；返回删除文件数
#[tauri::command]
pub fn work_dir_clean(app: tauri::AppHandle, keep: Option<String>) -> Result<u32, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?.join("work");
    if !dir.exists() {
        return Ok(0);
    }
    let keep_name = keep
        .as_deref()
        .and_then(|k| std::path::Path::new(k).file_name())
        .map(|n| n.to_string_lossy().into_owned());
    let mut removed = 0u32;
    for entry in std::fs::read_dir(&dir).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        if !entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
            continue;
        }
        if let Some(ref name) = keep_name {
            if entry.file_name().to_string_lossy() == *name {
                continue;
            }
        }
        if std::fs::remove_file(entry.path()).is_ok() {
            removed += 1;
        }
    }
    Ok(removed)
}

macro_rules! json_ns_save_commands {
    ($($name:ident),+) => {
        $(
            #[tauri::command]
            pub fn $name(app: tauri::AppHandle, value: serde_json::Value) -> Result<(), String> {
                let ns = stringify!($name).trim_end_matches("_save");
                save_json(&ns_path(&app, ns)?, value)
            }
        )+
    };
}

json_ns_save_commands!(settings_save, history_save, workspace_save);
