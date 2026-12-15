//! 内置表单模板：随安装包分发 xlsx（resources/templates/*.xlsx），
//! 前端启动时取回 base64 登记到表单库，避免依赖用户桌面上的模板文件。
use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde::Serialize;
use std::path::PathBuf;
use tauri::Manager;

#[derive(Serialize)]
pub struct BuiltinTemplate {
    /// 稳定标识（内置表判断用，形如 builtin:case-import）
    key: String,
    /// 表单库里显示的名字
    name: String,
    /// xlsx 字节的 base64（模板很小，直接走 IPC）
    b64: String,
}

/// 内置模板清单：(文件名, 表单名)。协议登记表在前，作为首选默认表。
const TEMPLATES: [(&str, &str); 2] = [
    ("agreement-register.xlsx", "调解协议登记表"),
    ("case-import.xlsx", "调解组织案管批量导入表"),
];

/// 模板目录：打包态 resources/templates → 开发态 cwd/resources/templates
fn resolve_template_dir(app: &tauri::AppHandle) -> Option<PathBuf> {
    if let Ok(res) = app
        .path()
        .resolve("resources/templates", tauri::path::BaseDirectory::Resource)
    {
        if res.is_dir() {
            return Some(res);
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        let p = cwd.join("resources").join("templates");
        if p.is_dir() {
            return Some(p);
        }
        // cargo 直接运行时 cwd 在 src-tauri
        let p2 = cwd.join("..").join("resources").join("templates");
        if p2.is_dir() {
            return Some(p2);
        }
    }
    None
}

/// 读取内置表单模板；某个文件缺失时跳过，不影响其它表。
#[tauri::command]
pub fn builtin_templates(app: tauri::AppHandle) -> Result<Vec<BuiltinTemplate>, String> {
    let dir = resolve_template_dir(&app).ok_or("未找到内置模板目录")?;
    let mut out = Vec::new();
    for (file, name) in TEMPLATES {
        let path = dir.join(file);
        if !path.exists() {
            continue;
        }
        let bytes = std::fs::read(&path).map_err(|e| format!("读取 {} 失败：{e}", file))?;
        out.push(BuiltinTemplate {
            key: file.trim_end_matches(".xlsx").to_string(),
            name: name.to_string(),
            b64: STANDARD.encode(bytes),
        });
    }
    if out.is_empty() {
        return Err("内置模板目录为空".into());
    }
    Ok(out)
}
