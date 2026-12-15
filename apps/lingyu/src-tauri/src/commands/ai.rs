//! AI 模型调用（OpenAI-compatible chat completions）。
//!
//! 设计约束：
//!  - 不放宽 WebView 的 CSP connect-src：由 Rust 进程调用系统 curl，避免 CORS 与 CSP。
//!  - curl 以 argv 数组启动，不经 shell，杜绝命令注入。
//!  - 只接受调用方传入的**已脱敏** body；本层不做脱敏，也不得记录 body / key。
//!  - 超时与响应体大小均设上限，避免模型端点异常拖死应用。

use serde::Serialize;
#[cfg(windows)]
use std::os::windows::process::CommandExt;

/// 拉取模型列表的超时（秒）；不用用户配置，避免端点较慢时误判为连接失败
const MODEL_LIST_TIMEOUT_SEC: u64 = 60;

#[derive(Serialize)]
pub struct AiChatResult {
    pub ok: bool,
    pub body: String,
    pub error: String,
    pub status: i32,
}

#[derive(Serialize)]
pub struct AiModelsResult {
    pub ok: bool,
    pub models: Vec<String>,
    pub error: String,
    pub status: i32,
}

fn curl_exe() -> &'static str {
    #[cfg(windows)]
    {
        "curl.exe"
    }
    #[cfg(not(windows))]
    {
        "curl"
    }
}

/// 统一创建 curl 进程：Windows 下隐藏控制台窗口，避免拉取时弹出 cmd 黑框
fn curl_command() -> std::process::Command {
    let mut cmd = std::process::Command::new(curl_exe());
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    cmd
}

/// 读取 Windows 系统代理（WinINET 设置）。curl 默认只认 HTTP(S)_PROXY 环境变量，
/// 不读注册表里的系统代理，开着 Clash 等系统代理时浏览器能连而应用连不上。
#[cfg(windows)]
fn windows_system_proxy() -> Option<String> {
    let out = std::process::Command::new("reg")
        .args([
            "query",
            r"HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings",
        ])
        .creation_flags(0x0800_0000)
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let mut enabled = false;
    let mut server: Option<String> = None;
    for line in text.lines() {
        let t = line.trim();
        if t.starts_with("ProxyEnable") && t.contains("REG_DWORD") {
            enabled = t.to_ascii_lowercase().ends_with("0x1");
        } else if t.starts_with("ProxyServer") && t.contains("REG_SZ") {
            server = t.split("REG_SZ").nth(1).map(|s| s.trim().to_string());
        }
    }
    if !enabled {
        return None;
    }
    let raw = server?;
    if raw.is_empty() {
        return None;
    }
    // 形如 http=host:port;https=host:port 的按协议分项写法，优先取 https / http
    let addr = if raw.contains('=') {
        raw.split(';').find_map(|kv| {
            let (k, v) = kv.split_once('=')?;
            let k = k.trim();
            if k.eq_ignore_ascii_case("https") || k.eq_ignore_ascii_case("http") {
                Some(v.trim().to_string())
            } else {
                None
            }
        })?
    } else {
        raw
    };
    if addr.is_empty() {
        return None;
    }
    Some(if addr.contains("://") { addr } else { format!("http://{addr}") })
}

/// curl 额外的代理参数：环境变量已配置时交给 curl 自己处理，缺失时回退系统代理
fn curl_proxy_args() -> Vec<String> {
    #[cfg(windows)]
    {
        let env_set = ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "HTTP_PROXY", "http_proxy"]
            .iter()
            .any(|k| std::env::var_os(k).is_some());
        if !env_set {
            if let Some(proxy) = windows_system_proxy() {
                return vec!["--proxy".to_string(), proxy];
            }
        }
    }
    Vec::new()
}

/// 截断长文本并加省略号，保证错误信息能完整显示在弹窗底部
fn brief(text: &str, limit: usize) -> String {
    let trimmed = text.trim();
    let mut out: String = trimmed.chars().take(limit).collect();
    if trimmed.chars().count() > limit {
        out.push('…');
    }
    out
}

/// 把 curl 的超时错误转成可读文案，原始 stderr 只保留简短片段
fn curl_error(err: String, timeout_sec: u64) -> String {
    let lower = err.to_lowercase();
    let detail = brief(&err, 60);
    if err.is_empty() {
        format!("curl 请求失败（超时 {timeout_sec} 秒）")
    } else if err.contains("(6)") || lower.contains("could not resolve host") {
        format!("无法解析域名，请检查 DNS 或 API 地址：{detail}")
    } else if lower.contains("failed to connect") || lower.contains("could not connect") {
        format!("无法连接服务器（{timeout_sec} 秒内未连上），请检查网络或代理：{detail}")
    } else if err.contains("(28)") || lower.contains("timed out") {
        format!("连接超时（{timeout_sec} 秒），请检查网络或 API 地址：{detail}")
    } else {
        detail
    }
}

/// 从错误响应里提取简短信息，避免整段 JSON 撑破窄弹窗
fn short_http_error(payload: &str, status: i32) -> String {
    let trimmed = payload.trim();
    if let Ok(v) = serde_json::from_str::<serde_json::Value>(trimmed) {
        let msg = v.get("error")
            .and_then(|e| e.get("message").or_else(|| e.get("msg")))
            .or_else(|| v.get("message"))
            .and_then(|m| m.as_str());
        if let Some(m) = msg {
            let short = brief(m, 80);
            if !short.is_empty() {
                return format!("HTTP {status}：{short}");
            }
        }
    }
    let detail = brief(trimmed, 80);
    if detail.is_empty() {
        format!("HTTP {status}")
    } else {
        format!("HTTP {status}：{detail}")
    }
}

/// 调用 OpenAI-compatible /chat/completions。
/// `body` 必须是完整 JSON 请求体（messages / tools / model 等由渲染层组装）。
fn ai_chat_blocking(
    base_url: String,
    api_key: String,
    body: String,
    timeout_sec: u64,
) -> Result<AiChatResult, String> {
    let base = base_url.trim().trim_end_matches('/');
    if base.is_empty() {
        return Ok(AiChatResult {
            ok: false,
            body: String::new(),
            error: "未配置模型地址".into(),
            status: 0,
        });
    }
    let url = format!("{}/chat/completions", base);
    let timeout_sec = timeout_sec.clamp(5, 300);
    let timeout = timeout_sec.to_string();
    let auth = format!("Authorization: Bearer {}", api_key);

    let mut cmd = curl_command();
    cmd.args([
        "-sS",
        "--max-time", &timeout,
        "-X", "POST",
        "-H", "Content-Type: application/json",
        "-H", &auth,
        "--data-binary", &body,
        "-w", "\n%{http_code}",
    ]);
    for a in curl_proxy_args() {
        cmd.arg(a);
    }
    let output = cmd.arg(&url).output().map_err(|e| format!("无法启动 curl：{e}"))?;

    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    let status = if output.status.success() {
        stdout.rsplit_once('\n').and_then(|(_, code)| code.trim().parse::<i32>().ok()).unwrap_or(0)
    } else {
        0
    };
    let payload = stdout.rsplit_once('\n').map(|(b, _)| b.to_string()).unwrap_or(stdout.clone());
    // 响应体上限 8MB：超出视为异常端点，避免大响应撑爆 WebView IPC
    if payload.len() > 8 * 1024 * 1024 {
        return Ok(AiChatResult {
            ok: false,
            body: String::new(),
            error: "模型响应超过 8MB 上限".into(),
            status,
        });
    }
    let err = String::from_utf8_lossy(&output.stderr).trim().to_string();
    if !output.status.success() {
        return Ok(AiChatResult {
            ok: false,
            body: String::new(),
            error: if err.is_empty() {
                format!("curl 退出码 {:?}（超时 {} 秒）", output.status.code(), timeout_sec)
            } else {
                curl_error(err, timeout_sec)
            },
            status,
        });
    }
    if status < 200 || status >= 300 {
        let error = short_http_error(&payload, status);
        return Ok(AiChatResult { ok: false, body: payload, error, status });
    }
    Ok(AiChatResult { ok: true, body: payload, error: String::new(), status })
}

/// Tauri 命令入口：curl 是阻塞调用，放到线程池执行，避免卡住 WebView 主线程
#[tauri::command]
pub async fn ai_chat(
    base_url: String,
    api_key: String,
    body: String,
    timeout_sec: u64,
) -> Result<AiChatResult, String> {
    tauri::async_runtime::spawn_blocking(move || ai_chat_blocking(base_url, api_key, body, timeout_sec))
        .await
        .map_err(|e| format!("AI 请求线程异常：{e}"))?
}

/// 拉取模型列表，同时作为连通性测试。
///
/// 过去用 chat/completions 发 model="probe" 探测，很多端点会按未知模型返回 400，
/// 导致连接本来可用却显示失败；改用标准 GET /models，不传任何业务数据。
fn ai_models_blocking(base_url: String, api_key: String) -> Result<AiModelsResult, String> {
    let base = base_url.trim().trim_end_matches('/');
    if base.is_empty() {
        return Ok(AiModelsResult {
            ok: false,
            models: Vec::new(),
            error: "未配置模型地址".into(),
            status: 0,
        });
    }
    let url = format!("{}/models", base);
    let timeout = MODEL_LIST_TIMEOUT_SEC.to_string();
    let auth = format!("Authorization: Bearer {}", api_key);

    let mut cmd = curl_command();
    cmd.args(["-sS", "--max-time", &timeout, "-H", &auth, "-w", "\n%{http_code}"]);
    for a in curl_proxy_args() {
        cmd.arg(a);
    }
    let output = cmd.arg(&url).output().map_err(|e| format!("无法启动 curl：{e}"))?;

    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    let status = if output.status.success() {
        stdout.rsplit_once('\n').and_then(|(_, code)| code.trim().parse::<i32>().ok()).unwrap_or(0)
    } else {
        0
    };
    let payload = stdout.rsplit_once('\n').map(|(b, _)| b.to_string()).unwrap_or(stdout.clone());
    if payload.len() > 2 * 1024 * 1024 {
        return Ok(AiModelsResult {
            ok: false,
            models: Vec::new(),
            error: "模型列表响应超过 2MB 上限".into(),
            status,
        });
    }
    let err = String::from_utf8_lossy(&output.stderr).trim().to_string();
    if !output.status.success() {
        return Ok(AiModelsResult {
            ok: false,
            models: Vec::new(),
            error: if err.is_empty() {
                format!("curl 退出码 {:?}（超时 {} 秒）", output.status.code(), MODEL_LIST_TIMEOUT_SEC)
            } else {
                curl_error(err, MODEL_LIST_TIMEOUT_SEC)
            },
            status,
        });
    }
    if status < 200 || status >= 300 {
        let hint = if status == 404 {
            "；请检查 API 地址，OpenAI 兼容地址通常以 /v1 结尾（如 https://host/v1）"
        } else {
            ""
        };
        return Ok(AiModelsResult {
            ok: false,
            models: Vec::new(),
            error: format!("{}{}", short_http_error(&payload, status), hint),
            status,
        });
    }

    let json: serde_json::Value = match serde_json::from_str(&payload) {
        Ok(v) => v,
        Err(e) => {
            return Ok(AiModelsResult {
                ok: false,
                models: Vec::new(),
                error: format!("模型列表响应不是合法 JSON：{e}"),
                status,
            })
        }
    };
    // OpenAI 标准为 {"data":[{"id":"..."}]}；兼容 {"models":[...]} 与裸数组/字符串数组
    let list = json.get("data").or_else(|| json.get("models")).unwrap_or(&json);
    let mut models: Vec<String> = Vec::new();
    if let Some(arr) = list.as_array() {
        for item in arr {
            let id = item.as_str()
                .or_else(|| item.get("id").and_then(|v| v.as_str()))
                .or_else(|| item.get("name").and_then(|v| v.as_str()));
            if let Some(id) = id {
                let id = id.trim();
                if !id.is_empty() && !models.iter().any(|m| m == id) {
                    models.push(id.to_string());
                }
            }
        }
    }
    if models.is_empty() {
        return Ok(AiModelsResult {
            ok: false,
            models: Vec::new(),
            error: "模型端点未返回可用模型列表".into(),
            status,
        });
    }
    Ok(AiModelsResult { ok: true, models, error: String::new(), status })
}

/// Tauri 命令入口：拉取列表是阻塞调用，放到线程池执行，避免点击后界面无响应
#[tauri::command]
pub async fn ai_models(base_url: String, api_key: String) -> Result<AiModelsResult, String> {
    tauri::async_runtime::spawn_blocking(move || ai_models_blocking(base_url, api_key))
        .await
        .map_err(|e| format!("拉取模型线程异常：{e}"))?
}
