#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod commands;

use commands::clipboard::ClipboardState;
use commands::index::IndexState;
use commands::ocr::OcrState;
use tauri::{
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    Emitter, Manager, WebviewUrl, WebviewWindowBuilder,
};

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(
            // 固定自启注册表键名（跟随仓库改名后不再漂移），并附加启动参数：
            // 开机自启只唤起灵屿岛，不显示工作室
            tauri_plugin_autostart::Builder::new()
                .app_name("LingyuStudio")
                .args(["--autostart"])
                .build(),
        )
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            // 二次启动：唤起已有实例的工作室主窗
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.show();
                let _ = win.unminimize();
                let _ = win.set_focus();
            }
        }))
        // 面板自定义背景：islandbg://bg/<file> → app data/appearance/<file>
        // （Windows 下 WebView2 经 http://islandbg.localhost/bg/<file> 访问）
        .register_uri_scheme_protocol("islandbg", |ctx, request| {
            let uri = request.uri();
            let path = uri.path().trim_start_matches('/');
            let name = path.strip_prefix("bg/").unwrap_or(path);
            // 只取文件名部分，防路径穿越
            let safe = std::path::Path::new(name)
                .file_name()
                .map(|s| s.to_string_lossy().into_owned())
                .unwrap_or_default();
            let dir = ctx
                .app_handle()
                .path()
                .app_data_dir()
                .map(|d| d.join("appearance"))
                .unwrap_or_default();
            let file = dir.join(&safe);
            let mime = match safe.rsplit('.').next().unwrap_or("").to_lowercase().as_str() {
                "png" => "image/png",
                "jpg" | "jpeg" => "image/jpeg",
                "webp" => "image/webp",
                "gif" => "image/gif",
                "bmp" => "image/bmp",
                "avif" => "image/avif",
                "mp4" => "video/mp4",
                "webm" => "video/webm",
                _ => "application/octet-stream",
            };
            match std::fs::read(&file) {
                Ok(bytes) => tauri::http::Response::builder()
                    .header("Content-Type", mime)
                    .header("Access-Control-Allow-Origin", "*")
                    .body(bytes)
                    .unwrap_or_else(|_| tauri::http::Response::new(Vec::new())),
                Err(_) => tauri::http::Response::builder()
                    .status(404)
                    .body(Vec::new())
                    .unwrap_or_else(|_| tauri::http::Response::new(Vec::new())),
            }
        })
        .manage(ClipboardState::default())
        .manage(OcrState::default())
        .manage(IndexState::default())
        .manage(commands::window::PillWatchState::default())
        .invoke_handler(tauri::generate_handler![
            commands::ai::ai_chat,
            commands::ai::ai_models,
            commands::files::file_read_bytes,
            commands::files::file_head,
            commands::files::file_read_text,
            commands::files::file_write_bytes,
            commands::files::file_write_text,
            commands::files::file_write_temp,
            commands::files::file_stat,
            commands::files::file_exists,
            commands::files::file_delete_trash,
            commands::files::file_remove,
            commands::vault::vault_load,
            commands::vault::vault_save,
            commands::storage::settings_load,
            commands::storage::settings_save,
            commands::storage::history_load,
            commands::storage::history_save,
            commands::storage::workspace_load,
            commands::storage::workspace_save,
            commands::storage::work_dir,
            commands::storage::work_dir_clean,
            commands::ocr::ocr_available,
            commands::ocr::ocr_configure,
            commands::ocr::ocr_recognize,
            commands::screen::screen_capture,
            commands::screen::start_region_snip,
            commands::screen::finish_region_snip,
            commands::screen::cancel_region_snip,
            commands::convert::docx_to_pdf,
            commands::convert::doc_to_docx,
            commands::index::index_scan,
            commands::index::dir_watch_start,
            commands::index::dir_watch_stop,
            commands::clipboard::clipboard_watch_set,
            commands::clipboard::clipboard_mark_handled,
            commands::clipboard::clipboard_read_text,
            commands::clipboard::clipboard_write_text,
            commands::clipboard::clipboard_read_image,
            commands::system::app_open_path,
            commands::system::app_reveal_path,
            commands::system::vault_path,
            commands::system::app_exit,
            commands::system::app_restart,
            commands::system::autostart_set,
            commands::templates::builtin_templates,
            commands::window::pill_watch_state,
            commands::window::pill_watch_hold_if_cursor_in_zone,
            commands::bg::bg_pick,
            commands::bg::bg_clear,
        ])
        .setup(|app| {
            // 开机自启（--autostart）只保持灵屿岛：工作室主窗创建但隐藏，
            // 等用户点托盘 / 再次双击程序（single_instance）时再唤起
            let autostart_launch = std::env::args().any(|arg| arg == "--autostart");
            // 主窗在配置中 visible:false，这里就绪后再显示，避免白屏闪动
            if let Some(win) = app.get_webview_window("main") {
                if !autostart_launch {
                    let _ = win.show();
                }
                // 工作室 X 关闭 = 隐藏而非销毁（托盘常驻应用：销毁后托盘无法再唤起）
                let w = win.clone();
                win.on_window_event(move |event| {
                    if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                        api.prevent_close();
                        let _ = w.hide();
                    }
                });
            }
            // 老版本注册的自启条目没有 --autostart 参数，且键名随历史产品名漂移过
            // （灵屿 / lingyu）：自启已启用时重写新键 LingyuStudio，并清理旧键残留
            {
                use tauri_plugin_autostart::ManagerExt as _;
                let autolaunch = app.autolaunch();
                if autolaunch.is_enabled().unwrap_or(false) {
                    let _ = autolaunch.enable();
                }
                #[cfg(target_os = "windows")]
                {
                    use std::os::windows::process::CommandExt as _;
                    for legacy in ["灵屿", "lingyu"] {
                        let _ = std::process::Command::new("reg")
                            .args(["delete", r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run", "/v", legacy, "/f"])
                            .creation_flags(0x0800_0000)
                            .status();
                    }
                }
            }
            create_island_windows(app)?;
            create_tray(app)?;
            commands::clipboard::spawn_watcher(app.handle().clone());
            commands::ocr::spawn_idle_reaper(app.handle().clone());
            commands::window::spawn_watchdog(app.handle().clone());
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("灵屿启动失败");
}

/// 灵屿岛双窗：胶囊（顶边悬浮、不抢焦点、可拖放）+ 面板（胶囊下方，blur 收起）
fn create_island_windows(app: &tauri::App) -> tauri::Result<()> {
    let monitor = app.primary_monitor()?;
    let (wa_x, wa_y, wa_w, wa_h, scale) = match &monitor {
        Some(m) => {
            let wa = m.work_area();
            (wa.position.x as f64, wa.position.y as f64, wa.size.width as f64, wa.size.height as f64, m.scale_factor())
        }
        None => (0.0, 0.0, 1920.0, 1040.0, 1.0),
    };
    let wa_l = wa_x / scale; // 工作区左缘（逻辑坐标）
    let wa_w_l = wa_w / scale; // 工作区宽度（逻辑坐标）
    let wa_h_l = wa_h / scale; // 工作区高度（逻辑坐标）

    // 胶囊创建即用真实位置/尺寸（appearance.pillX + fontScale，缺省居中/标准档），
    // 公式与 mask-core computeIslandLayout 逐项一致：否则「默认居中 → 前端加载
    // 设置后跳位」就是用户看到的假胶囊。
    let (pill_x_saved, font_scale_saved) =
        std::fs::read_to_string(app.path().app_data_dir()?.join("settings.json"))
            .ok()
            .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
            .and_then(|v| {
                let a = v.get("appearance")?;
                Some((
                    a.get("pillX").and_then(|x| x.as_f64()),
                    a.get("fontScale").and_then(|x| x.as_f64()),
                ))
            })
            .unwrap_or((None, None));
    let pill_ratio = pill_x_saved.filter(|r| (0.0..=1.0).contains(r)).unwrap_or(0.5);
    let font_scale = font_scale_saved.unwrap_or(1.0).clamp(0.85, 1.3);
    // autoUiScale + BASE 常量（layout.ts：edge 8 / topInset 6 / pill 372×52）
    let sys = (((wa_w_l / 1920.0).min(wa_h_l / 1040.0)).clamp(0.85, 1.3) * 100.0).round() / 100.0;
    let edge = (8.0 * sys).round();
    let top_inset = (6.0 * sys).round();
    let pill_font_factor = if font_scale < 1.0 { font_scale * font_scale } else { font_scale };
    let pill_target_w = 372.0 * pill_font_factor;
    let avail_w = (wa_w_l - edge * 2.0).max(1.0);
    let pill_scale = sys.min(avail_w / pill_target_w);
    let pill_w = (pill_target_w * pill_scale).round();
    let pill_h = (52.0 * pill_scale).round();
    let center_x = wa_l + wa_w_l * pill_ratio;
    let min_x = wa_l + edge;
    let max_x = (wa_l + wa_w_l - edge - pill_w).max(min_x);
    let pill_x = (center_x - pill_w / 2.0).clamp(min_x, max_x).round();
    // visible:true 创建——tauri#14643：动态创建 visible:false 的窗口即使之后
    // show()，拖放事件也永远不到达；透明窗初始无内容不可见，不会闪窗。
    let pill_y = wa_y / scale + top_inset;
    let pill = WebviewWindowBuilder::new(app, "pill", WebviewUrl::App("pill.html".into()))
        .title("灵屿岛")
        .inner_size(pill_w, pill_h)
        .position(pill_x, pill_y)
        .decorations(false)
        .transparent(true)
        .always_on_top(true)
        .skip_taskbar(true)
        .focusable(false)
        .focused(false)
        .shadow(false)
        .resizable(false)
        .visible(true)
        .build()?;
    // 胶囊是辅助浮层，不该以「灵屿岛」出现在 Alt+Tab / 任务视图里
    commands::window::exclude_from_task_switcher(&pill);

    // 面板：设计尺寸 560×700，胶囊下方（gap 4）。visible:true 创建后立即隐藏
    // （保证拖放事件绑定生效），初始页面为空透明，不会闪窗。
    let panel_x = pill_x + (pill_w - 560.0) / 2.0;
    let panel_y = pill_y + pill_h + 4.0;
    let panel = WebviewWindowBuilder::new(app, "panel", WebviewUrl::App("panel.html".into()))
        .title("灵屿面板")
        .inner_size(560.0, 700.0)
        .position(panel_x, panel_y)
        .decorations(false)
        .transparent(true)
        .always_on_top(true)
        .skip_taskbar(true)
        .shadow(false)
        .resizable(false)
        .visible(true)
        .accept_first_mouse(true)
        .build()?;
    commands::window::exclude_from_task_switcher(&panel);
    let _ = panel.hide();

    Ok(())
}

/// 按旧版 tray.js 重建托盘菜单：「显示/隐藏灵屿岛」文案随胶囊状态、
/// 「启用灵屿岛」勾选随共享设置，「开机自启」勾选随 autostart 实际状态。
/// 状态变化与设置变更时调用。
pub fn rebuild_tray_menu(app: &tauri::AppHandle) {
    let tray = match app.tray_by_id("lingyu-tray") { Some(t) => t, None => return };
    let Ok(menu) = build_tray_menu(app) else { return };
    let _ = tray.set_menu(Some(menu));
}

/// 读取共享设置里的灵屿岛总开关；缺文件或非法值按开启处理。
fn island_enabled(app: &tauri::AppHandle) -> bool {
    app.path()
        .app_data_dir()
        .ok()
        .and_then(|dir| std::fs::read_to_string(dir.join("settings.json")).ok())
        .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
        .and_then(|value| value.get("islandEnabled").and_then(|v| v.as_bool()))
        .unwrap_or(true)
}

fn build_tray_menu(app: &tauri::AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    use tauri_plugin_autostart::ManagerExt as _;
    let autostart_on = app.autolaunch().is_enabled().unwrap_or(false);
    let island_on = island_enabled(app);
    let collapsed = app
        .state::<commands::window::PillWatchState>()
        .collapsed
        .load(std::sync::atomic::Ordering::Relaxed);
    let mi_studio = MenuItem::with_id(app, "studio_toggle", "显示/隐藏工作室", true, None::<&str>)?;
    let mi_island = CheckMenuItem::with_id(app, "island_enabled", "启用灵屿岛", true, island_on, None::<&str>)?;
    let sep0 = PredefinedMenuItem::separator(app)?;
    let mi_pill = MenuItem::with_id(
        app,
        "pill_toggle",
        if collapsed { "显示灵屿岛" } else { "隐藏灵屿岛" },
        island_on,
        None::<&str>,
    )?;
    let mi_reset = MenuItem::with_id(app, "pill_reset", "灵屿岛恢复默认位置", island_on, None::<&str>)?;
    let sep1 = PredefinedMenuItem::separator(app)?;
    let mi_search = MenuItem::with_id(app, "search", "文件根目录快速查找", island_on, None::<&str>)?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let mi_boot = CheckMenuItem::with_id(app, "autostart", "开机自启", true, autostart_on, None::<&str>)?;
    let mi_quit = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
    Menu::with_items(
        app,
        &[&mi_studio, &mi_island, &sep0, &mi_pill, &mi_reset, &sep1, &mi_search, &sep2, &mi_boot, &mi_quit],
    )
}

fn create_tray(app: &tauri::App) -> tauri::Result<()> {
    let menu = build_tray_menu(app.handle())?;

    let icon = tauri::image::Image::from_bytes(include_bytes!("../icons/tray.png"))?;
    TrayIconBuilder::with_id("lingyu-tray")
        .icon(icon)
        .tooltip("灵屿工作室")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "studio_toggle" => toggle_studio(app),
            "island_enabled" => toggle_island(app),
            "pill_toggle" => toggle_pill(app),
            "pill_reset" => {
                let _ = app.emit("pill:reset-position", ());
            }
            "search" => open_panel_tab(app, "search"),
            "autostart" => toggle_autostart(app),
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            // 点托盘 = 打开工作室主窗（用户要求，替代旧版「唤岛+开面板」）
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_studio(tray.app_handle());
            }
        })
        .build(app)?;
    Ok(())
}

fn show_studio(app: &tauri::AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.show();
        let _ = win.unminimize();
        let _ = win.set_focus();
    }
}

/// 托盘「显示/隐藏工作室」：主窗关闭按钮本身就是隐藏，这里复用同一语义
fn toggle_studio(app: &tauri::AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        if win.is_visible().unwrap_or(false) {
            let _ = win.hide();
        } else {
            show_studio(app);
        }
    }
}

/// 托盘「启用灵屿岛」：翻转共享设置并广播，胶囊窗口据此隐藏 / 显示；
/// 广播带完整 settings，渲染层桥不会再因空 payload 误判开关状态。
fn toggle_island(app: &tauri::AppHandle) {
    let path = match app.path().app_data_dir() {
        Ok(dir) => dir.join("settings.json"),
        Err(_) => return,
    };
    let mut settings: serde_json::Value = std::fs::read_to_string(&path)
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_else(|| serde_json::json!({}));
    let next = !settings
        .get("islandEnabled")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    settings["islandEnabled"] = serde_json::json!(next);
    if commands::storage::settings_save(app.clone(), settings.clone()).is_ok() {
        let _ = app.emit("settings:changed", settings);
        rebuild_tray_menu(app);
    }
}

/// 打开面板并切到指定页签（托盘「文件根目录快速查找」→ search）
fn open_panel_tab(app: &tauri::AppHandle, tab: &str) {
    if let Some(panel) = app.get_webview_window("panel") {
        let _ = panel.show();
        let _ = panel.set_focus();
        let _ = app.emit_to("panel", "panel:show-tab", tab);
        let _ = app.emit("panel:state", true);
    }
}

/// 托盘「显示/隐藏灵屿岛」：隐藏 = 收起为顶边线段（旧 setPillVisible 语义），
/// 通过事件交给胶囊渲染层桥处理（几何与状态都在那边）。
fn toggle_pill(app: &tauri::AppHandle) {
    use std::sync::atomic::Ordering;
    let collapsed = app
        .state::<commands::window::PillWatchState>()
        .collapsed
        .load(Ordering::Relaxed);
    let _ = app.emit(
        if collapsed { "pill:tray-restore" } else { "pill:tray-hide" },
        (),
    );
}

/// 托盘「开机自启」勾选：切换 autostart 实际状态 → 重建菜单刷新勾选 →
/// 广播给渲染层桥持久化设置（面板设置页同步）。
fn toggle_autostart(app: &tauri::AppHandle) {
    use tauri_plugin_autostart::ManagerExt as _;
    let autostart = app.autolaunch();
    let enabled = autostart.is_enabled().unwrap_or(false);
    let result = if enabled { autostart.disable() } else { autostart.enable() };
    if result.is_ok() {
        rebuild_tray_menu(app);
        let _ = app.emit("tray:autostart-toggled", !enabled);
    }
}
