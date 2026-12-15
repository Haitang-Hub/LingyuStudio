//! 文件字节/文本读写：字节走原始 ArrayBuffer 响应，文本编码由 encoding_rs 承担（utf-8 / gbk）。

use base64::Engine as _;
use serde::Serialize;

#[derive(Serialize)]
pub struct ReadTextResult {
    pub text: String,
    /// "utf-8" | "gbk"
    pub encoding: String,
    /// 是否带 UTF-8 BOM（写回时保留）
    pub bom: bool,
}

/// 字段名与 packages/shared 的 FileStat 契约一致（camelCase），
/// 否则 JS 侧拿到 mtime_ms/is_dir 而类型声明是 mtimeMs/isDir，静默 undefined
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileStat {
    pub exists: bool,
    pub size: u64,
    pub is_dir: bool,
    pub mtime_ms: f64,
}

/// 文件字节：原始 IPC 响应，前端 invoke 直接拿到 ArrayBuffer（不经 JSON 序列化）
#[tauri::command]
pub fn file_read_bytes(path: String) -> Result<tauri::ipc::Response, String> {
    let bytes = std::fs::read(&path).map_err(|e| e.to_string())?;
    Ok(tauri::ipc::Response::new(bytes))
}

/// 只读文件头（魔数识别：zip/OLE），避免为 8 字节判断整读文件
#[tauri::command]
pub fn file_head(path: String, len: u32) -> Result<tauri::ipc::Response, String> {
    use std::io::{Read as _, Seek, SeekFrom};
    let mut f = std::fs::File::open(&path).map_err(|e| e.to_string())?;
    let mut buf = vec![0u8; len as usize];
    let mut read = 0;
    while read < buf.len() {
        match f.read(&mut buf[read..]) {
            Ok(0) => break,
            Ok(n) => read += n,
            Err(_) => break,
        }
    }
    let _ = f.seek(SeekFrom::Start(0));
    buf.truncate(read);
    Ok(tauri::ipc::Response::new(buf))
}

/// 探测编码并解码：BOM → UTF-8 严格校验 → GBK（非法序列替换，与旧 iconv-lite 行为一致）
#[tauri::command]
pub fn file_read_text(path: String) -> Result<ReadTextResult, String> {
    let bytes = std::fs::read(&path).map_err(|e| e.to_string())?;
    let (text, encoding, bom) = decode_text(&bytes);
    Ok(ReadTextResult { text, encoding, bom })
}

/// 解码共享逻辑（供本模块与测试使用）
pub fn decode_text(bytes: &[u8]) -> (String, String, bool) {
    if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        return (String::from_utf8_lossy(&bytes[3..]).into_owned(), "utf-8".into(), true);
    }
    if std::str::from_utf8(bytes).is_ok() {
        return (String::from_utf8_lossy(bytes).into_owned(), "utf-8".into(), false);
    }
    let (text, _, _) = encoding_rs::GBK.decode(bytes);
    (text.into_owned(), "gbk".into(), false)
}

#[tauri::command]
pub fn file_write_text(path: String, text: String, encoding: String, bom: bool) -> Result<(), String> {
    let mut bytes = match encoding.as_str() {
        "gbk" => {
            let (enc, _, _) = encoding_rs::GBK.encode(&text);
            enc.into_owned()
        }
        "utf-16le" => {
            let (enc, _, _) = encoding_rs::UTF_16LE.encode(&text);
            enc.into_owned()
        }
        _ => text.into_bytes(),
    };
    let bom_bytes: &[u8] = match encoding.as_str() {
        "utf-8" if bom => &[0xEF, 0xBB, 0xBF],
        "utf-16le" if bom => &[0xFF, 0xFE],
        _ => &[],
    };
    if !bom_bytes.is_empty() {
        let mut with_bom = bom_bytes.to_vec();
        with_bom.extend_from_slice(&bytes);
        bytes = with_bom;
    }
    write_all(&path, bytes)
}

/// 二进制写入：前端传 base64（标准字母表，与 btoa 一致）
#[tauri::command]
pub fn file_write_bytes(path: String, b64: String) -> Result<(), String> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(b64.as_bytes())
        .map_err(|e| format!("base64 解码失败: {e}"))?;
    write_all(&path, bytes)
}

/// 内存字节落到系统临时目录并返回路径。
/// 拖入的旧版 .doc 没有磁盘路径，而 LibreOffice/Word 转换器只认文件，需先落盘。
#[tauri::command]
pub fn file_write_temp(b64: String, ext: String) -> Result<String, String> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(b64.as_bytes())
        .map_err(|e| format!("base64 解码失败: {e}"))?;
    let dir = std::env::temp_dir().join("lingyu-drop");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let ext = ext.trim_start_matches('.').to_lowercase();
    let ext = if ext.is_empty() { "bin".to_string() } else { ext };
    let path = dir.join(format!("drop_{stamp}.{ext}"));
    std::fs::write(&path, bytes).map_err(|e| e.to_string())?;
    Ok(path.to_string_lossy().into_owned())
}

fn write_all(path: &str, bytes: Vec<u8>) -> Result<(), String> {
    if let Some(parent) = std::path::Path::new(path).parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    std::fs::write(path, bytes).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn file_stat(path: String) -> FileStat {
    match std::fs::metadata(&path) {
        Ok(md) => FileStat {
            exists: true,
            size: md.len(),
            is_dir: md.is_dir(),
            mtime_ms: md
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as f64)
                .unwrap_or(0.0),
        },
        Err(_) => FileStat { exists: false, size: 0, is_dir: false, mtime_ms: 0.0 },
    }
}

#[tauri::command]
pub fn file_exists(path: String) -> bool {
    std::path::Path::new(&path).exists()
}

/// 移入系统回收站（导入方式 discard 时清理原文件）
#[tauri::command]
pub fn file_delete_trash(path: String) -> Result<(), String> {
    trash::delete(&path).map_err(|e| e.to_string())
}

/// 永久删除（复核门禁对不合格产物的处理与旧 rmSync 行为一致）
#[tauri::command]
pub fn file_remove(path: String) -> Result<(), String> {
    std::fs::remove_file(&path).map_err(|e| e.to_string())
}
