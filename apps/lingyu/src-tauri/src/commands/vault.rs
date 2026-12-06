//! 映射库（编码↔原文）持久化：JSON 字符串进出，DPAPI 加密落盘。
//! 旧灵屿岛用 Electron safeStorage（Windows 下同为 DPAPI），本实现直接调 CryptProtectData。

use tauri::Manager;
use windows::Win32::Foundation::{HLOCAL, LocalFree};
use windows::Win32::Security::Cryptography::{CryptProtectData, CryptUnprotectData, CRYPT_INTEGER_BLOB};

fn dpapi_protect(data: &[u8]) -> Result<Vec<u8>, String> {
    unsafe {
        let input = CRYPT_INTEGER_BLOB {
            cbData: data.len() as u32,
            pbData: data.as_ptr() as *mut u8,
        };
        let mut out = CRYPT_INTEGER_BLOB { cbData: 0, pbData: std::ptr::null_mut() };
        CryptProtectData(&input, None, None, None, None, 0, &mut out)
            .map_err(|e| format!("DPAPI 加密失败: {e}"))?;
        let slice = std::slice::from_raw_parts(out.pbData, out.cbData as usize);
        let vec = slice.to_vec();
        let _ = LocalFree(Some(HLOCAL(out.pbData.cast())));
        Ok(vec)
    }
}

fn dpapi_unprotect(data: &[u8]) -> Result<Vec<u8>, String> {
    unsafe {
        let input = CRYPT_INTEGER_BLOB {
            cbData: data.len() as u32,
            pbData: data.as_ptr() as *mut u8,
        };
        let mut out = CRYPT_INTEGER_BLOB { cbData: 0, pbData: std::ptr::null_mut() };
        CryptUnprotectData(&input, None, None, None, None, 0, &mut out)
            .map_err(|e| format!("DPAPI 解密失败: {e}"))?;
        let slice = std::slice::from_raw_parts(out.pbData, out.cbData as usize);
        let vec = slice.to_vec();
        let _ = LocalFree(Some(HLOCAL(out.pbData.cast())));
        Ok(vec)
    }
}

/// 读取映射库；不存在返回 None；解密失败（如更换系统账户）备份后重建，不阻塞启动
#[tauri::command]
pub fn vault_load(app: tauri::AppHandle) -> Result<Option<String>, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let bin = dir.join("vault.bin");
    if !bin.exists() {
        return Ok(None);
    }
    let raw = std::fs::read(&bin).map_err(|e| e.to_string())?;
    match dpapi_unprotect(&raw) {
        Ok(json) => Ok(Some(String::from_utf8_lossy(&json).into_owned())),
        Err(_) => {
            let _ = std::fs::rename(&bin, dir.join("vault.bin.corrupt"));
            Ok(None)
        }
    }
}

#[tauri::command]
pub fn vault_save(app: tauri::AppHandle, json: String) -> Result<(), String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let data = dpapi_protect(json.as_bytes())?;
    std::fs::write(dir.join("vault.bin"), data).map_err(|e| e.to_string())
}

