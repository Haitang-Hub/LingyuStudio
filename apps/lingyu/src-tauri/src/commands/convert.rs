//! 文档转换：docx → pdf（Word COM，经 PowerShell 脚本）；老式 .doc → docx（后续版本）。

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};
use tauri::Manager;

/// 解析 resources 下文件：打包态走 Resource 目录，开发态回退 cwd/resources
fn resolve_resource(app: &tauri::AppHandle, rel: &str) -> Result<PathBuf, String> {
    if let Ok(res) = app.path().resolve(rel, tauri::path::BaseDirectory::Resource) {
        if res.exists() {
            return Ok(res);
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        let p = cwd.join(rel);
        if p.exists() {
            return Ok(p);
        }
    }
    Err(format!("资源不存在: {rel}"))
}

/// docx → pdf：复制源到临时文件（避免占用原文件），调 Word COM 脚本转换，120s 超时。
/// out_dir 可为空：走默认临时输出目录。
#[tauri::command]
pub fn docx_to_pdf(
    app: tauri::AppHandle,
    path: String,
    out_dir: String,
) -> Result<Option<String>, String> {
    let script = resolve_resource(&app, "resources/docx-to-pdf.ps1")?;
    let src = Path::new(&path);
    if !src.exists() {
        return Err(format!("源文件不存在: {path}"));
    }
    let out_dir = if out_dir.trim().is_empty() {
        std::env::temp_dir().join("lingyu-doc-preview")
    } else {
        PathBuf::from(out_dir)
    };
    std::fs::create_dir_all(&out_dir).map_err(|e| e.to_string())?;

    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let tmp = std::env::temp_dir().join(format!("lingyu-source-{stamp}.docx"));
    std::fs::copy(src, &tmp).map_err(|e| format!("复制源文件失败: {e}"))?;

    let file_stem = src
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "document".into());
    let out_path = Path::new(&out_dir).join(&file_stem).with_extension("pdf");

    let mut cmd = Command::new("powershell.exe");
    cmd.args([
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
    ])
    .arg(&script)
    .arg(&tmp)
    .arg(&out_path);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let deadline = Instant::now() + Duration::from_secs(120);
    let (ok, reason) = match run_capture_with_timeout(&mut cmd, deadline.saturating_duration_since(Instant::now())) {
        Ok((success, output)) => (success && out_path.exists(), output),
        Err(e) => (false, e),
    };
    let _ = std::fs::remove_file(&tmp);

    if ok {
        Ok(Some(out_path.to_string_lossy().into_owned()))
    } else {
        Err(format!("Word 转 PDF 失败：{}", short_reason(&reason, "转换器退出码非零")))
    }
}

fn find_soffice() -> Option<PathBuf> {
    const CANDIDATES: [&str; 2] = [
        "C:/Program Files/LibreOffice/program/soffice.exe",
        "C:/Program Files (x86)/LibreOffice/program/soffice.exe",
    ];
    for p in CANDIDATES {
        let path = PathBuf::from(p);
        if path.exists() {
            return Some(path);
        }
    }
    None
}

/// 老式 .doc（OLE2）→ docx：LibreOffice(soffice) → Windows Word COM 降级链。
/// 中文路径先复制为 ASCII 临时名再交给转换器；产物落 out_dir，返回 docx 路径。
#[tauri::command]
pub fn doc_to_docx(
    app: tauri::AppHandle,
    path: String,
    out_dir: String,
) -> Result<Option<String>, String> {
    let src = Path::new(&path);
    if !src.exists() {
        return Err(format!("源文件不存在: {path}"));
    }
    // out_dir 可为空：走默认临时输出目录
    let out_dir = if out_dir.trim().is_empty() {
        std::env::temp_dir().join("lingyu-doc-out")
    } else {
        PathBuf::from(out_dir)
    };
    std::fs::create_dir_all(&out_dir).map_err(|e| e.to_string())?;

    // ASCII 临时工作名：转换器对中文路径的行为不可控，复制后全程用 ASCII
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let tmp_dir = std::env::temp_dir().join("lingyu-doc-convert");
    std::fs::create_dir_all(&tmp_dir).map_err(|e| e.to_string())?;
    let job = tmp_dir.join(format!("job_{stamp}.doc"));
    std::fs::copy(src, &job).map_err(|e| format!("复制源文件失败: {e}"))?;

    let job_out = tmp_dir.join(format!("job_{stamp}.docx"));
    let result = convert_job(&app, &job, &job_out, Path::new(&out_dir).join(src.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_else(|| "document".into())).with_extension("docx"));

    let _ = std::fs::remove_file(&job);
    let _ = std::fs::remove_file(&job_out);
    result
}

fn convert_job(app: &tauri::AppHandle, job: &Path, job_out: &Path, final_out: PathBuf) -> Result<Option<String>, String> {
    // 1) LibreOffice：单条命令即可完成
    if let Some(soffice) = find_soffice() {
        let mut cmd = Command::new(&soffice);
        cmd.args(["--headless", "--norestore", "--convert-to", "docx", "--outdir"])
            .arg(job.parent().unwrap_or(job))
            .arg(job)
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000);
        }
        if run_with_timeout(&mut cmd, Duration::from_secs(120)).is_ok() && job_out.exists() {
            std::fs::copy(job_out, &final_out).map_err(|e| e.to_string())?;
            return Ok(Some(final_out.to_string_lossy().into_owned()));
        }
    }

    // 2) Word COM / WPS COM（PowerShell 脚本内部按 Word → WPS 降级）
    if let Ok(script) = resolve_resource(app, "resources/docx-to-docx.ps1") {
        let mut cmd = Command::new("powershell.exe");
        cmd.args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File"])
            .arg(&script)
            .arg(job)
            .arg(job_out);
        // 不隐藏窗口会在转换时弹出黑色控制台（用户会误以为程序出错）
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        }
        // 失败时把脚本 stderr 透传出去，界面才能提示真实原因而不是笼统的「转换失败」
        match run_capture_with_timeout(&mut cmd, Duration::from_secs(120)) {
            Ok((true, _)) if job_out.exists() => {
                std::fs::copy(job_out, &final_out).map_err(|e| e.to_string())?;
                return Ok(Some(final_out.to_string_lossy().into_owned()));
            }
            Ok((_, output)) => {
                let detail = short_reason(&output, "转换器退出码非零");
                return Err(format!(".doc 转换失败：{detail}"));
            }
            Err(e) => return Err(format!(".doc 转换失败：{e}")),
        }
    }

    Err(".doc 转换失败：未找到转换脚本资源（docx-to-docx.ps1）".into())
}

/// 带超时的进程执行（超时强杀，避免 COM 卡死阻塞管道）
fn run_with_timeout(cmd: &mut Command, timeout: Duration) -> Result<(), String> {
    cmd.stdin(Stdio::null());
    let mut child = cmd.spawn().map_err(|e| format!("转换器启动失败: {e}"))?;
    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                if status.success() {
                    return Ok(());
                }
                return Err("转换器退出码非零".into());
            }
            Ok(None) => {
                if Instant::now() > deadline {
                    let _ = child.kill();
                    return Err("转换超时（120s）".into());
                }
                std::thread::sleep(Duration::from_millis(200));
            }
            Err(e) => return Err(e.to_string()),
        }
    }
}

/// 带超时并捕获输出：后台线程读管道防止缓冲塞满死锁；返回 (是否成功, 错误输出)
fn run_capture_with_timeout(cmd: &mut Command, timeout: Duration) -> Result<(bool, String), String> {
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|e| format!("转换器启动失败: {e}"))?;
    let deadline = Instant::now() + timeout;
    let mut out_pipe = child.stdout.take();
    let mut err_pipe = child.stderr.take();
    let out_handle = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(p) = out_pipe.as_mut() {
            let _ = std::io::Read::read_to_end(p, &mut buf);
        }
        buf
    });
    let err_handle = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(p) = err_pipe.as_mut() {
            let _ = std::io::Read::read_to_end(p, &mut buf);
        }
        buf
    });
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let out = out_handle.join().unwrap_or_default();
                let err = err_handle.join().unwrap_or_default();
                // powershell 的错误输出按控制台代码页（GBK）写盘，统一按字节丢损解码
                let mut text = String::from_utf8_lossy(&err).trim().to_string();
                if text.is_empty() {
                    text = String::from_utf8_lossy(&out).trim().to_string();
                }
                if status.success() {
                    return Ok((true, text));
                }
                return Ok((false, text));
            }
            Ok(None) => {
                if Instant::now() > deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err("转换超时（120s）".into());
                }
                std::thread::sleep(Duration::from_millis(200));
            }
            Err(e) => return Err(e.to_string()),
        }
    }
}

/// 截取一段可展示的失败原因（去多行、限长）
fn short_reason(raw: &str, fallback: &str) -> String {
    let one_line = raw.replace('\r', " ").replace('\n', " ");
    let collapsed = one_line.split_whitespace().collect::<Vec<_>>().join(" ");
    let t = collapsed.trim();
    if t.is_empty() {
        return fallback.into();
    }
    if t.chars().count() > 200 {
        t.chars().take(200).collect::<String>() + "…"
    } else {
        t.into()
    }
}
