//! 系统操作：打开/定位文件、映射库位置、退出。

use tauri::Manager;

#[tauri::command]
pub fn app_open_path(path: String) -> bool {
    #[cfg(windows)]
    {
        std::process::Command::new("explorer.exe")
            .arg(&path)
            .spawn()
            .is_ok()
    }
    #[cfg(not(windows))]
    {
        let _ = path;
        false
    }
}

/// 在资源管理器中定位文件（选中）
#[tauri::command]
pub fn app_reveal_path(path: String) -> bool {
    #[cfg(windows)]
    {
        std::process::Command::new("explorer.exe")
            .arg(format!("/select,{path}"))
            .spawn()
            .is_ok()
    }
    #[cfg(not(windows))]
    {
        let _ = path;
        false
    }
}

/// 映射库文件路径（app data 目录下 vault.bin）
#[tauri::command]
pub fn vault_path(app: tauri::AppHandle) -> Result<String, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    Ok(dir.join("vault.bin").to_string_lossy().into_owned())
}

#[tauri::command]
pub fn app_exit(app: tauri::AppHandle) {
    app.exit(0);
}

/// 安装更新后重启应用（Windows 更新器可能已自动退出，这里只负责拉起）
#[tauri::command]
pub fn app_restart(app: tauri::AppHandle) {
    app.restart();
}

/// 开机自启（tauri-plugin-autostart）；切换后重建托盘菜单同步勾选态
#[tauri::command]
pub fn autostart_set(app: tauri::AppHandle, enabled: bool) -> Result<(), String> {
    use tauri_plugin_autostart::ManagerExt;
    let autostart = app.autolaunch();
    let result = if enabled {
        autostart.enable().map_err(|e| e.to_string())
    } else {
        autostart.disable().map_err(|e| e.to_string())
    };
    if result.is_ok() {
        crate::rebuild_tray_menu(&app);
    }
    result
}

