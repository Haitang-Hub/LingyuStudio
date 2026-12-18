//! RapidOCR-json 常驻子进程管理（移植自旧 core/pdfredact.js OcrEngine）：
//! 协议为 stdin 写 `{"image_base64": ...}\n`，stdout 按行回 JSON（`{code:100,data:[...]}`）。
//! 复用策略：常驻进程串行复用；累计 8 次或单次超过 900ms（大图退化）回收重启；
//! 空闲 5 分钟退出释放模型内存；初始化与单次识别均有超时。

use serde_json::{json, Value};
use tauri::Manager;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{channel, Receiver};
use std::sync::Mutex;
use std::time::{Duration, Instant};

const READY_MARK: &str = "OCR init completed.";
/// 引擎固定参数；doAngle 由 OcrInner.do_angle 运行时决定（扫描页「自动旋转」开关）
/// boxScoreThresh 默认 0.5 会漏掉拍照件里对比度偏低的文字行（实测「测试图2.jpg」
/// 顶部 5 行与中部 1 行整行消失），降到 0.4 可完整检出且不引入噪声。
const OCR_ARGS: [&str; 10] = [
    "--models=models",
    "--det=ch_PP-OCRv4_det_infer.onnx",
    "--cls=ch_ppocr_mobile_v2.0_cls_infer.onnx",
    "--rec=rec_ch_PP-OCRv4_infer.onnx",
    "--keys=dict_chinese.txt",
    "--numThread=2",
    "--maxSideLen=2880",
    "--ensureAscii=0",
    "--boxScoreThresh=0.4",
    "--boxThresh=0.3",
];
const OCR_IDLE_MS: u64 = 5 * 60 * 1000;
const OCR_MAX_CALLS: u32 = 8;
const OCR_SLOW_CALL_MS: u64 = 900;
const OCR_INIT_TIMEOUT: Duration = Duration::from_secs(30);
const OCR_CALL_TIMEOUT: Duration = Duration::from_secs(120);

pub struct OcrState {
    inner: Mutex<OcrInner>,
}

impl Default for OcrState {
    fn default() -> Self {
        Self { inner: Mutex::new(OcrInner::default()) }
    }
}

#[derive(Default)]
struct OcrInner {
    child: Option<Child>,
    rx: Option<Receiver<String>>,
    ready: bool,
    calls: u32,
    last_used: Option<Instant>,
    /// 大角度倾斜页的方向检测开关；默认关闭（与旧行为一致），扫描页可按需开启
    do_angle: bool,
}

/// 引擎目录解析：打包态 resources/engine → 开发态 cwd/resources/engine
pub fn resolve_engine_dir(app: &tauri::AppHandle) -> Option<PathBuf> {
    if let Ok(res) = app.path().resolve("resources/engine", tauri::path::BaseDirectory::Resource) {
        if res.join("RapidOCR-json.exe").exists() {
            return Some(res);
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        let p = cwd.join("resources").join("engine");
        if p.join("RapidOCR-json.exe").exists() {
            return Some(p);
        }
    }
    None
}

#[tauri::command]
pub fn ocr_available(app: tauri::AppHandle) -> bool {
    resolve_engine_dir(&app).is_some()
}

/// 运行时切换方向检测（大角度倾斜页）：改参数必须回收常驻进程，下次识别冷启动生效。
/// 返回实际生效值；状态锁不可用时原样返回旧值的反面也无意义，直接返回入参让界面继续。
#[tauri::command]
pub fn ocr_configure(state: tauri::State<'_, OcrState>, do_angle: bool) -> bool {
    if let Ok(mut inner) = state.inner.lock() {
        if inner.do_angle != do_angle {
            inner.do_angle = do_angle;
            inner.recycle();
        }
    }
    do_angle
}

fn spawn_engine(dir: &Path, do_angle: bool) -> Result<(Child, Receiver<String>), String> {
    let exe = dir.join("RapidOCR-json.exe");
    let mut cmd = Command::new(&exe);
    cmd.args(OCR_ARGS)
        .arg(format!("--doAngle={}", if do_angle { 1 } else { 0 }))
        .arg("--mostAngle=0")
        .current_dir(dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // CREATE_NO_WINDOW：隐藏引擎控制台窗口
        cmd.creation_flags(0x0800_0000);
    }
    let mut child = cmd.spawn().map_err(|e| format!("OCR 引擎启动失败: {e}"))?;
    let stdout = child.stdout.take().ok_or("OCR 引擎 stdout 不可用")?;
    let (tx, rx) = channel::<String>();
    // stderr 必须持续排空，否则管道填满会阻塞子进程（诊断输出不参与协议，直接丢弃）
    if let Some(stderr) = child.stderr.take() {
        std::thread::spawn(move || {
            for line in BufReader::new(stderr).lines() {
                if line.is_err() {
                    break;
                }
            }
        });
    }
    std::thread::spawn(move || {
        let reader = BufReader::new(stdout);
        for line in reader.lines().map_while(Result::ok) {
            if tx.send(line).is_err() {
                break;
            }
        }
    });
    Ok((child, rx))
}

/// 从行流中收一条 JSON 对象（跳过诊断日志行）
fn recv_json(rx: &Receiver<String>, timeout: Duration) -> Result<Value, String> {
    let deadline = Instant::now() + timeout;
    loop {
        let remain = deadline
            .checked_duration_since(Instant::now())
            .ok_or_else(|| "OCR 识别超时".to_string())?;
        let line = rx
            .recv_timeout(remain)
            .map_err(|_| "OCR 引擎无响应".to_string())?;
        let line = line.trim();
        if !line.starts_with('{') {
            continue;
        }
        if let Ok(v) = serde_json::from_str::<Value>(line) {
            return Ok(v);
        }
    }
}

fn stop_child(child: &mut Child) {
    let _ = child.kill();
    let _ = child.wait();
}

impl OcrInner {
    fn recycle(&mut self) {
        if let Some(child) = self.child.as_mut() {
            stop_child(child);
        }
        self.child = None;
        self.rx = None;
        self.ready = false;
        self.calls = 0;
        self.last_used = None;
    }

    /// 确保引擎就绪：未启动则拉起并等待初始化完成标记
    fn ensure_ready(&mut self, dir: &Path) -> Result<(), String> {
        if self.ready && self.child.is_some() {
            return Ok(());
        }
        self.recycle();
        let (child, rx) = spawn_engine(dir, self.do_angle)?;
        self.child = Some(child);
        self.rx = Some(rx);
        // 等待 init 完成标记（跳过其它启动输出与提前出现的 JSON 行）
        let rx_ref = self.rx.as_ref().unwrap();
        let deadline = Instant::now() + OCR_INIT_TIMEOUT;
        loop {
            let remain = deadline
                .checked_duration_since(Instant::now())
                .ok_or_else(|| "OCR 引擎初始化超时".to_string())?;
            let line = rx_ref
                .recv_timeout(remain)
                .map_err(|_| "OCR 引擎初始化无响应".to_string())?;
            if line.contains(READY_MARK) {
                self.ready = true;
                self.calls = 0;
                return Ok(());
            }
        }
    }
}

/// 识别一张位图（base64 编码任意常见格式），返回 { code, lines: [{text,score,box,pts}] }
#[tauri::command]
pub fn ocr_recognize(
    app: tauri::AppHandle,
    state: tauri::State<'_, OcrState>,
    b64: String,
) -> Result<Value, String> {
    let dir = resolve_engine_dir(&app).ok_or("未找到 RapidOCR-json 引擎，无法识别图片")?;
    let mut inner = state.inner.lock().map_err(|_| "OCR 状态锁不可用".to_string())?;

    if let Err(err) = inner.ensure_ready(&dir) {
        inner.recycle();
        return Err(err);
    }

    // 有界复用：连续识别大图会累积退化，超限先回收重启
    if inner.calls >= OCR_MAX_CALLS {
        inner.recycle();
        if let Err(err) = inner.ensure_ready(&dir) {
            return Err(err);
        }
    }

    let started = Instant::now();
    let write_result = {
        let child = inner.child.as_mut().unwrap();
        let stdin = child.stdin.as_mut().ok_or("OCR 引擎 stdin 不可用")?;
        // b64 参数已是 base64 字符串，直接构造请求行
        stdin
            .write_all(format!("{{\"image_base64\": \"{b64}\"}}\n").as_bytes())
            .and_then(|_| stdin.flush())
    };
    if let Err(e) = write_result {
        inner.recycle();
        return Err(format!("OCR 请求写入失败: {e}"));
    }

    let rx = inner.rx.as_ref().unwrap();
    let result = match recv_json(rx, OCR_CALL_TIMEOUT) {
        Ok(res) => Ok(map_engine_result(&res)),
        Err(err) => {
            // 单次超时/失联：引擎可能已卡死，回收重启
            inner.recycle();
            Err(err)
        }
    };
    let elapsed_ms = started.elapsed().as_millis() as u64;
    inner.calls += 1;
    inner.last_used = Some(Instant::now());
    if elapsed_ms > OCR_SLOW_CALL_MS {
        // 大图导致进程退化：直接回收，下次冷启动更划算
        inner.recycle();
    }
    result
}

/// PP-OCRv4 对形近字「颍 / 颖」存在系统性误判：阜阳四区县
/// 「颍泉 / 颍东 / 颍州 / 颍上」常被稳定识别成「颖X」（both yǐng，右半同为「顷」，
/// 且「颖」在训练语料里是高频常用字，「颍」几乎只出现在这些地名里）。
/// 「颖泉 / 颖东 / 颖州 / 颖上」均非合法词，按已知地名定向纠偏，误伤极低。
fn correct_yings(text: &str) -> String {
    text.replace("颖泉", "颍泉")
        .replace("颖东", "颍东")
        .replace("颖州", "颍州")
        .replace("颖上", "颍上")
}

/// 引擎响应 → 契约结构：code 100 出行、101 无文字、其它为协议错误
fn map_engine_result(res: &Value) -> Value {
    let code = res.get("code").and_then(Value::as_i64).unwrap_or(-1);
    if code == 101 {
        return json!({ "code": 101, "lines": [] });
    }
    if code != 100 {
        return json!({ "code": -1, "lines": [], "error": format!("OCR 引擎返回错误码 {code}") });
    }
    let empty = Vec::new();
    let data = res.get("data").and_then(Value::as_array).unwrap_or(&empty);
    let lines: Vec<Value> = data
        .iter()
        .filter_map(|d| {
            let text = correct_yings(d.get("text").and_then(Value::as_str).unwrap_or(""));
            let score = d.get("score").and_then(Value::as_f64).unwrap_or(0.0);
            let pts: Vec<[f64; 2]> = d
                .get("box")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|p| {
                            let pa = p.as_array()?;
                            Some([pa.first()?.as_f64().unwrap_or(0.0), pa.get(1)?.as_f64().unwrap_or(0.0)])
                        })
                        .collect()
                })
                .unwrap_or_default();
            if text.is_empty() || pts.len() != 4 {
                return None;
            }
            let xs: Vec<f64> = pts.iter().map(|p| p[0]).collect();
            let ys: Vec<f64> = pts.iter().map(|p| p[1]).collect();
            let (x1, x2) = min_max(&xs);
            let (y1, y2) = min_max(&ys);
            if x2 <= x1 || y2 <= y1 {
                return None;
            }
            Some(json!({
                "text": text,
                "score": score,
                "box": { "x1": x1, "y1": y1, "x2": x2, "y2": y2 },
                "pts": pts,
            }))
        })
        .collect();
    json!({ "code": 100, "lines": lines })
}

fn min_max(v: &[f64]) -> (f64, f64) {
    let min = v.iter().cloned().fold(f64::INFINITY, f64::min);
    let max = v.iter().cloned().fold(f64::NEG_INFINITY, f64::max);
    (min, max)
}

/// 空闲回收心跳：模型常驻占内存，5 分钟无任务时退出进程，下次识别懒启动
pub fn spawn_idle_reaper(app: tauri::AppHandle) {
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_secs(60));
        let state = app.state::<OcrState>();
        let Ok(mut inner) = state.inner.lock() else { continue };
        let idle_too_long = inner
            .last_used
            .map(|t| t.elapsed() > Duration::from_millis(OCR_IDLE_MS))
            .unwrap_or(false);
        if idle_too_long {
            inner.recycle();
        }
    });
}

#[cfg(test)]
mod tests {
    use super::correct_yings;

    #[test]
    fn corrects_fuyang_districts() {
        assert_eq!(correct_yings("颖泉区"), "颍泉区");
        assert_eq!(correct_yings("颍东区"), "颍东区");
        assert_eq!(correct_yings("颖州区"), "颍州区");
        assert_eq!(correct_yings("安徽省颖上县"), "安徽省颍上县");
    }

    #[test]
    fn leaves_other_text_untouched() {
        // 单字「颖」（人名/聪颖）及其它词不应被改动
        assert_eq!(correct_yings("聪颖"), "聪颖");
        assert_eq!(correct_yings("李颖"), "李颖");
        assert_eq!(correct_yings("新颖"), "新颖");
        // 「颍」本来正确时不重复叠加
        assert_eq!(correct_yings("颍州区"), "颍州区");
        // 一句里同时出现错字地名与人名，只改地名
        assert_eq!(correct_yings("原告李颖住颖泉区"), "原告李颖住颍泉区");
    }
}
