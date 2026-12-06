//! 根目录索引：递归扫描 + 变更监听（移植自旧 main/indexer.js 的扫描与跳过规则；
//! 打分搜索留在渲染层）。变更经 notify 监听，1.5s 防抖后广播 fs:changed。

use notify::{RecommendedWatcher, Watcher};
use serde::Serialize;
use std::path::{Path, PathBuf};
use tauri::Manager;
use std::sync::mpsc::channel;
use std::sync::Mutex;
use std::time::{Duration, Instant, UNIX_EPOCH};

const SKIP_DIRS: [&str; 25] = [
    "node_modules",
    ".git",
    ".svn",
    ".hg",
    "dist",
    "build",
    "out",
    "target",
    ".idea",
    ".vscode",
    "__pycache__",
    ".gradle",
    "coverage",
    ".next",
    "$RECYCLE.BIN",
    "System Volume Information",
    ".Trash-1000",
    "__MACOSX",
    ".Trashes",
    ".Spotlight-V100",
    ".fseventsd",
    ".DocumentRevisions-V100",
    ".TemporaryItems",
    ".PKInstallSandboxManagerSystemSoftware",
    "release",
];
const MAX_FILES: usize = 20000;
const MAX_DEPTH: usize = 12;
const DEBOUNCE_MS: u64 = 1500;

pub struct IndexState {
    watcher: Mutex<Option<RecommendedWatcher>>,
    dirty: Mutex<Option<Instant>>,
}

impl Default for IndexState {
    fn default() -> Self {
        Self { watcher: Mutex::new(None), dirty: Mutex::new(None) }
    }
}

#[derive(Serialize)]
pub struct IndexEntry {
    pub n: String,
    pub p: String,
    pub e: String,
    pub s: u64,
    pub m: f64,
}

#[derive(Serialize)]
pub struct IndexScanResult {
    pub entries: Vec<IndexEntry>,
    pub truncated: bool,
}

fn is_junk_file(name: &str) -> bool {
    name.starts_with("~$")
        || name.starts_with(".~lock.")
        || name == "Thumbs.db"
        || name == "desktop.ini"
        || name == ".DS_Store"
}

fn skip_dir_name(name: &str) -> bool {
    name.starts_with('.') || name.starts_with('$') || SKIP_DIRS.contains(&name)
}

#[tauri::command]
pub fn index_scan(root: String) -> Result<IndexScanResult, String> {
    let base = PathBuf::from(&root);
    if !base.is_dir() {
        return Ok(IndexScanResult { entries: vec![], truncated: false });
    }
    let mut entries = Vec::new();
    let mut truncated = false;
    for entry in walkdir::WalkDir::new(&base)
        .max_depth(MAX_DEPTH)
        .follow_links(false)
        .into_iter()
        .filter_entry(|e| {
            // 目录剪枝：跳过隐藏/系统/构建杂物目录
            if e.file_type().is_dir() {
                match e.file_name().to_str() {
                    Some(n) => !skip_dir_name(n),
                    None => false,
                }
            } else {
                true
            }
        })
        .filter_map(Result::ok)
    {
        if entries.len() >= MAX_FILES {
            truncated = true;
            break;
        }
        if !entry.file_type().is_file() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if is_junk_file(&name) {
            continue;
        }
        let rel = entry
            .path()
            .strip_prefix(&base)
            .map_err(|e| e.to_string())?
            .components()
            .map(|c| c.as_os_str().to_string_lossy().into_owned())
            .collect::<Vec<_>>()
            .join("/");
        let meta = match entry.metadata() {
            Ok(m) => m,
            Err(_) => continue,
        };
        let ext = if name.contains('.') {
            name.rsplit('.').next().unwrap_or("").to_lowercase()
        } else {
            String::new()
        };
        let mtime = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as f64)
            .unwrap_or(0.0);
        entries.push(IndexEntry { n: name, p: rel, e: ext, s: meta.len(), m: mtime });
    }
    Ok(IndexScanResult { entries, truncated })
}

/// 开始监听根目录变更；最后一次变更静默 1.5s 后广播 fs:changed
#[tauri::command]
pub fn dir_watch_start(
    app: tauri::AppHandle,
    state: tauri::State<'_, IndexState>,
    root: String,
) -> Result<(), String> {
    {
        let mut guard = state.watcher.lock().map_err(|_| "watcher 锁不可用".to_string())?;
        *guard = None; // 先停掉旧监听
    }
    if root.is_empty() {
        return Ok(());
    }
    let (tx, rx) = channel();
    let mut watcher = notify::recommended_watcher(tx).map_err(|e| e.to_string())?;
    watcher
        .watch(Path::new(&root), notify::RecursiveMode::Recursive)
        .map_err(|e| e.to_string())?;
    *state.watcher.lock().map_err(|_| "watcher 锁不可用".to_string())? = Some(watcher);

    let handle = app.clone();
    std::thread::spawn(move || {
        // watcher 被 drop（切换根目录/停止）后 channel 断开，recv 出错即退出
        loop {
            match rx.recv_timeout(Duration::from_millis(300)) {
                Ok(_event) => {
                    with_dirty(&handle, |d| *d = Some(Instant::now()));
                }
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                Err(_) => break,
            }
            // 防抖：最后一次变更静默 1.5s 后广播一次
            let last = with_dirty(&handle, |d| d.take());
            if let Some(t) = last {
                if t.elapsed() >= Duration::from_millis(DEBOUNCE_MS) {
                    let _ = tauri::Emitter::emit(&handle, "fs:changed", true);
                } else {
                    with_dirty(&handle, |d| *d = Some(t));
                }
            }
        }
    });
    Ok(())
}

/// 在锁保护内访问 dirty 标记（guard 不得跨出本函数）
fn with_dirty<R>(app: &tauri::AppHandle, f: impl FnOnce(&mut Option<Instant>) -> R) -> R {
    let state = app.state::<IndexState>();
    let mut guard = state.dirty.lock().expect("dirty 锁不可用");
    f(&mut guard)
}

#[tauri::command]
pub fn dir_watch_stop(state: tauri::State<'_, IndexState>) -> Result<(), String> {
    let mut guard = state.watcher.lock().map_err(|_| "watcher 锁不可用".to_string())?;
    *guard = None; // drop 即停止监听
    Ok(())
}
