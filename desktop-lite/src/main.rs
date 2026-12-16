#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::collections::VecDeque;
use std::env;
use std::fs::{self, OpenOptions};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitCode, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use tao::dpi::LogicalSize;
use tao::event::{Event, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoopBuilder, EventLoopProxy};
use tao::window::WindowBuilder;
use wry::{WebContext, WebViewBuilder};

const APP_TITLE: &str = "Embedded Vault";
#[cfg(windows)]
const APP_RUNNING_MUTEX_NAME: &str = "Local\\EmbeddedVaultAppRunning";
const UPDATE_SHUTDOWN_SIGNAL_PREFIX: &str = "EMB_PANEL_CONTROL:SHUTDOWN_FOR_UPDATE:";
const MIN_NODE_MAJOR: u32 = 22;
const PREFERRED_PANEL_PORT: u16 = 4173;
const BACKEND_START_TIMEOUT: Duration = Duration::from_secs(15);
const BACKEND_SHUTDOWN_TIMEOUT: Duration = Duration::from_millis(2500);
const SHUTDOWN_POLL_INTERVAL: Duration = Duration::from_millis(25);
const SHUTDOWN_IO_TIMEOUT: Duration = Duration::from_millis(500);
const STDERR_TAIL_LIMIT: usize = 20;

static UNIQUE_COUNTER: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Copy)]
enum UserEvent {
    BackendExited,
    UpdateShutdownRequested,
}

#[derive(Debug, Clone)]
struct AppRoot {
    dir: PathBuf,
    cli_js: PathBuf,
}

#[derive(Debug, Clone)]
struct NodeRuntime {
    path: PathBuf,
    version: String,
    major: u32,
    bundled: bool,
}

enum LaunchMode {
    Gui,
    CheckEnv,
    Help,
}

struct BackendProcess {
    child: Child,
    url: String,
    port: u16,
    shutdown_token: String,
    shutting_down: Arc<AtomicBool>,
    stderr_tail: Arc<Mutex<VecDeque<String>>>,
    #[cfg(windows)]
    _job: Option<win::JobObject>,
}

fn splitmix64(mut x: u64) -> u64 {
    x = x.wrapping_add(0x9e37_79b9_7f4a_7c15);
    let mut z = x;
    z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
    z ^ (z >> 31)
}

fn generate_shutdown_token() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let pid = u64::from(std::process::id());
    let seq = UNIQUE_COUNTER.fetch_add(1, Ordering::Relaxed);
    let a = splitmix64((nanos as u64) ^ pid.rotate_left(17) ^ seq.wrapping_mul(0x9e37_79b9_7f4a_7c15));
    let b = splitmix64(((nanos >> 64) as u64) ^ pid.wrapping_mul(0xbf58_476d_1ce4_e5b9) ^ seq.rotate_left(31) ^ a);
    let c = splitmix64(a.wrapping_add(b) ^ seq ^ pid);
    format!("{a:016x}{b:016x}{c:016x}")
}

fn parse_update_shutdown_signal(line: &str, expected_token: &str) -> bool {
    if expected_token.is_empty() {
        return false;
    }
    line.trim()
        .strip_prefix(UPDATE_SHUTDOWN_SIGNAL_PREFIX)
        .is_some_and(|token| token == expected_token)
}

fn format_shutdown_request(port: u16, token: &str) -> String {
    format!(
        "POST /api/internal/shutdown HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-Shutdown-Token: {token}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
    )
}

fn choose_preferred_port(preferred: u16) -> u16 {
    if preferred == 0 {
        return 0;
    }
    match TcpListener::bind(("127.0.0.1", preferred)) {
        Ok(listener) => {
            drop(listener);
            preferred
        }
        Err(_) => 0,
    }
}

fn is_allowed_webview_url(url: &str, allowed_origin: &str) -> bool {
    let target = url.strip_prefix("blob:").unwrap_or(url);
    match target.strip_prefix(allowed_origin) {
        Some("") => !url.starts_with("blob:"),
        Some(rest) => rest.starts_with('/') || rest.starts_with('?') || rest.starts_with('#'),
        None => false,
    }
}

fn send_graceful_shutdown(port: u16, token: &str) {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    if let Ok(mut stream) = TcpStream::connect_timeout(&addr, SHUTDOWN_IO_TIMEOUT) {
        let _ = stream.set_write_timeout(Some(SHUTDOWN_IO_TIMEOUT));
        let _ = stream.set_read_timeout(Some(SHUTDOWN_IO_TIMEOUT));
        let request = format_shutdown_request(port, token);
        if stream.write_all(request.as_bytes()).is_ok() {
            let _ = stream.flush();
            let mut buf = [0u8; 128];
            let _ = stream.read(&mut buf);
        }
    }
}

impl BackendProcess {
    fn spawn(
        node: &NodeRuntime,
        app_root: &AppRoot,
        exit_proxy: Option<EventLoopProxy<UserEvent>>,
    ) -> Result<Self, String> {
        let requested_port = choose_preferred_port(PREFERRED_PANEL_PORT);
        let requested_port_arg = requested_port.to_string();
        let shutdown_token = generate_shutdown_token();

        let mut cmd = Command::new(&node.path);
        cmd.arg(&app_root.cli_js)
            .args(["panel", "--host", "127.0.0.1", "--port", &requested_port_arg])
            .env("EMB_PANEL_SHUTDOWN_TOKEN", &shutdown_token)
            .current_dir(&app_root.dir)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if let Some(inbox_dir) = resolve_inbox_dir(app_root) {
            cmd.env("EMB_INBOX_DIR", inbox_dir);
        }
        configure_hidden_command(&mut cmd);

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("无法启动后端面板进程 ({})：{e}", node.path.display()))?;

        #[cfg(windows)]
        let job = win::JobObject::attach(&child);

        let stdout = match child.stdout.take() {
            Some(s) => s,
            None => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("无法接管后端标准输出流。".to_string());
            }
        };
        let stderr = match child.stderr.take() {
            Some(s) => s,
            None => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("无法接管后端标准错误流。".to_string());
            }
        };

        let shutting_down = Arc::new(AtomicBool::new(false));
        let stderr_tail = Arc::new(Mutex::new(VecDeque::<String>::with_capacity(
            STDERR_TAIL_LIMIT,
        )));
        let stderr_tail_writer = Arc::clone(&stderr_tail);
        thread::spawn(move || {
            let reader = BufReader::new(stderr);
            for line in reader.lines().map_while(Result::ok) {
                if let Ok(mut buf) = stderr_tail_writer.lock() {
                    if buf.len() == STDERR_TAIL_LIMIT {
                        buf.pop_front();
                    }
                    buf.push_back(line);
                }
            }
        });

        let (tx, rx) = mpsc::channel::<(String, u16)>();
        let shutting_down_watcher = Arc::clone(&shutting_down);
        let shutdown_token_watcher = shutdown_token.clone();
        thread::spawn(move || {
            let reader = BufReader::new(stdout);
            let mut sent = false;
            let mut update_shutdown_sent = false;
            for line in reader.lines().map_while(Result::ok) {
                if !update_shutdown_sent
                    && parse_update_shutdown_signal(&line, &shutdown_token_watcher)
                {
                    update_shutdown_sent = true;
                    shutting_down_watcher.store(true, Ordering::SeqCst);
                    if let Some(proxy) = exit_proxy.as_ref() {
                        let _ = proxy.send_event(UserEvent::UpdateShutdownRequested);
                    }
                    continue;
                }
                if !sent {
                    if let Some(endpoint) = extract_local_panel_endpoint(&line) {
                        let _ = tx.send(endpoint);
                        sent = true;
                    }
                }
            }
            if sent && !shutting_down_watcher.load(Ordering::SeqCst) {
                if let Some(proxy) = exit_proxy {
                    let _ = proxy.send_event(UserEvent::BackendExited);
                }
            }
        });

        match rx.recv_timeout(BACKEND_START_TIMEOUT) {
            Ok((url, port)) => Ok(Self {
                child,
                url,
                port,
                shutdown_token,
                shutting_down,
                stderr_tail,
                #[cfg(windows)]
                _job: job,
            }),
            Err(err) => {
                shutting_down.store(true, Ordering::SeqCst);
                let _ = child.kill();
                let _ = child.wait();
                let detail = match err {
                    mpsc::RecvTimeoutError::Timeout => {
                        format!(
                            "等待后端面板就绪超时（{} 秒）。",
                            BACKEND_START_TIMEOUT.as_secs()
                        )
                    }
                    mpsc::RecvTimeoutError::Disconnected => {
                        "后端面板进程在就绪前意外退出。".to_string()
                    }
                };
                let tail = stderr_tail
                    .lock()
                    .ok()
                    .map(|buf| buf.iter().cloned().collect::<Vec<_>>().join("\n"))
                    .unwrap_or_default();
                if tail.trim().is_empty() {
                    Err(detail)
                } else {
                    Err(format!("{detail}\n\n错误输出：\n{tail}"))
                }
            }
        }
    }

    fn stderr_tail_text(&self) -> String {
        self.stderr_tail
            .lock()
            .ok()
            .map(|buf| buf.iter().cloned().collect::<Vec<_>>().join("\n"))
            .unwrap_or_default()
    }

    fn shutdown(&mut self) {
        self.shutting_down.store(true, Ordering::SeqCst);
        if matches!(self.child.try_wait(), Ok(Some(_))) {
            return;
        }
        send_graceful_shutdown(self.port, &self.shutdown_token);
        let deadline = Instant::now() + BACKEND_SHUTDOWN_TIMEOUT;
        while Instant::now() < deadline {
            match self.child.try_wait() {
                Ok(Some(_)) => return,
                Ok(None) => thread::sleep(SHUTDOWN_POLL_INTERVAL),
                Err(_) => break,
            }
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Drop for BackendProcess {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn parse_launch_mode() -> LaunchMode {
    for arg in env::args().skip(1) {
        match arg.as_str() {
            "--check-env" => return LaunchMode::CheckEnv,
            "--help" | "-h" => return LaunchMode::Help,
            _ => {}
        }
    }
    LaunchMode::Gui
}

fn resolve_app_root_from(exe_path: &Path) -> Result<AppRoot, String> {
    let start_dir = exe_path
        .parent()
        .ok_or_else(|| "无法确定程序所在目录。".to_string())?;

    for candidate in start_dir.ancestors() {
        let cli_js = candidate.join("dist").join("cli.js");
        if cli_js.is_file() {
            return Ok(AppRoot {
                dir: candidate.to_path_buf(),
                cli_js,
            });
        }
    }

    Err(format!(
        "未找到应用核心文件 dist/cli.js。\n已从以下目录向上查找：\n{}",
        start_dir.display()
    ))
}

fn resolve_app_root() -> Result<AppRoot, String> {
    let exe_path = env::current_exe().map_err(|e| format!("无法获取当前可执行文件路径：{e}"))?;
    resolve_app_root_from(&exe_path)
}

fn parse_node_major(raw: &str) -> Option<u32> {
    let trimmed = raw.trim();
    let version = trimmed.strip_prefix('v').unwrap_or(trimmed);
    let major_part = version.split('.').next()?;
    major_part.parse::<u32>().ok()
}

fn probe_node_version(bin: &Path) -> Result<(String, u32), String> {
    let mut cmd = Command::new(bin);
    cmd.arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    configure_hidden_command(&mut cmd);

    let output = cmd.output().map_err(|e| e.to_string())?;
    if !output.status.success() {
        return Err(format!("退出码 {:?}", output.status.code()));
    }
    let version = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let major =
        parse_node_major(&version).ok_or_else(|| format!("无法解析 Node.js 版本号：{version}"))?;
    Ok((version, major))
}

fn resolve_node_bin(app_root: &AppRoot) -> Result<NodeRuntime, String> {
    let bundled_node = app_root.dir.join("runtime").join("node.exe");
    if bundled_node.is_file() {
        let (version, major) = probe_node_version(&bundled_node).map_err(|e| {
            format!(
                "内置 Node.js 运行时无法执行 ({})：{e}",
                bundled_node.display()
            )
        })?;
        if major >= MIN_NODE_MAJOR {
            return Ok(NodeRuntime {
                path: bundled_node,
                version,
                major,
                bundled: true,
            });
        }
        return Err(format!(
            "内置 Node.js 版本过低（当前 {version}），需要 Node.js {MIN_NODE_MAJOR}+。\n请重新下载独立版或安装最新版 Node.js 22+。"
        ));
    }

    let system_node = PathBuf::from("node");
    match probe_node_version(&system_node) {
        Ok((version, major)) if major >= MIN_NODE_MAJOR => Ok(NodeRuntime {
            path: system_node,
            version,
            major,
            bundled: false,
        }),
        Ok((version, _)) => Err(format!(
            "检测到系统 Node.js 版本过低（当前 {version}），Embedded Vault 需要 Node.js {MIN_NODE_MAJOR}+。\n\n请前往 https://nodejs.org/ 安装 Node.js 22 或更高版本，或改用包含运行时的独立版（Standalone）。"
        )),
        Err(_) => Err(format!(
            "未检测到 Node.js {MIN_NODE_MAJOR}+ 运行环境。\n\n请前往 https://nodejs.org/ 安装 Node.js 22 或更高版本并重启应用，或改用内置运行时的独立版（Standalone）。"
        )),
    }
}

fn user_home_dir() -> Option<PathBuf> {
    env::var_os("USERPROFILE")
        .or_else(|| env::var_os("HOME"))
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
}

fn is_dir_writable(dir: &Path) -> bool {
    if fs::create_dir_all(dir).is_err() {
        return false;
    }
    let seq = UNIQUE_COUNTER.fetch_add(1, Ordering::Relaxed);
    let probe = dir.join(format!(".emb-write-probe-{}-{seq}", std::process::id()));
    match OpenOptions::new().write(true).create_new(true).open(&probe) {
        Ok(file) => {
            drop(file);
            let _ = fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

fn non_empty_env_path(key: &str) -> Option<PathBuf> {
    let raw = env::var(key).ok()?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(PathBuf::from(trimmed))
    }
}

fn resolve_effective_inbox_dir(
    home: Option<&Path>,
    app_root: &AppRoot,
    env_inbox: Option<&Path>,
    env_vault: Option<&Path>,
) -> Option<PathBuf> {
    if let Some(inbox) = env_inbox {
        return Some(inbox.to_path_buf());
    }
    if let Some(vault) = env_vault {
        return Some(vault.join("inbox"));
    }
    if app_root.dir.join("Embedded Vault.exe").is_file() {
        let candidate = app_root.dir.join("inbox");
        if is_dir_writable(&candidate) {
            return Some(candidate);
        }
    }
    home.map(|h| h.join(".embedded-vault").join("inbox"))
}

fn resolve_inbox_dir(app_root: &AppRoot) -> Option<PathBuf> {
    if let Some(env_inbox) = non_empty_env_path("EMB_INBOX_DIR") {
        return Some(env_inbox);
    }
    if non_empty_env_path("EMB_VAULT_DIR").is_some() {
        return None;
    }
    if app_root.dir.join("Embedded Vault.exe").is_file() {
        let candidate = app_root.dir.join("inbox");
        if is_dir_writable(&candidate) {
            return Some(candidate);
        }
    }
    None
}

fn is_first_run_setup_complete(home: &Path, app_root: &AppRoot, inbox_dir: &Path) -> bool {
    if !inbox_dir.is_dir() {
        return false;
    }
    let cli_marker = app_root.cli_js.to_string_lossy();
    let inbox_marker = inbox_dir.to_string_lossy();
    let skill_matches = |skill_path: PathBuf| -> bool {
        fs::read_to_string(skill_path)
            .map(|text| text.contains(cli_marker.as_ref()) && text.contains(inbox_marker.as_ref()))
            .unwrap_or(false)
    };
    let claude_skill = home
        .join(".claude")
        .join("skills")
        .join("embedded-vault-clean")
        .join("SKILL.md");
    let codex_skill = home
        .join(".codex")
        .join("skills")
        .join("embedded-vault-clean")
        .join("SKILL.md");
    skill_matches(claude_skill) && skill_matches(codex_skill)
}

fn ensure_first_run_setup(node: &NodeRuntime, app_root: &AppRoot) {
    let env_inbox = non_empty_env_path("EMB_INBOX_DIR");
    let env_vault = non_empty_env_path("EMB_VAULT_DIR");
    let inbox_override = resolve_inbox_dir(app_root);
    if let Some(home) = user_home_dir() {
        if let Some(effective_inbox) = resolve_effective_inbox_dir(
            Some(&home),
            app_root,
            env_inbox.as_deref(),
            env_vault.as_deref(),
        ) {
            if is_first_run_setup_complete(&home, app_root, &effective_inbox) {
                return;
            }
        }
    }

    let mut cmd = Command::new(&node.path);
    cmd.arg(&app_root.cli_js)
        .arg("setup")
        .current_dir(&app_root.dir)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if let Some(inbox_dir) = inbox_override {
        cmd.env("EMB_INBOX_DIR", inbox_dir);
    }
    configure_hidden_command(&mut cmd);

    let _ = cmd.status();
}

fn extract_local_panel_endpoint(line: &str) -> Option<(String, u16)> {
    const PREFIX: &str = "http://127.0.0.1:";
    let start = line.find(PREFIX)?;
    let rest = &line[start..];
    let token = rest
        .split_whitespace()
        .next()?
        .trim_end_matches(['.', ',', ';', ')', ']', '"', '\'']);
    let port_str = token.strip_prefix(PREFIX)?.split('/').next()?;
    let port: u16 = port_str.parse().ok()?;
    if port == 0 {
        return None;
    }
    Some((format!("{PREFIX}{port}"), port))
}

#[cfg(test)]
fn extract_local_panel_url(line: &str) -> Option<String> {
    extract_local_panel_endpoint(line).map(|(url, _)| url)
}

fn webview_data_dir() -> Option<PathBuf> {
    let base = env::var_os("LOCALAPPDATA")
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)?;
    let dir = base.join("EmbeddedVault").join("webview2");
    fs::create_dir_all(&dir).ok()?;
    Some(dir)
}

fn configure_hidden_command(cmd: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(windows))]
    {
        let _ = cmd;
    }
}

fn run_check_env() -> ExitCode {
    #[cfg(windows)]
    win::attach_parent_console();

    let app_root = match resolve_app_root() {
        Ok(root) => root,
        Err(err) => {
            eprintln!("FAIL app_root: {err}");
            return ExitCode::FAILURE;
        }
    };
    let node = match resolve_node_bin(&app_root) {
        Ok(n) => n,
        Err(err) => {
            eprintln!("FAIL node: {err}");
            return ExitCode::FAILURE;
        }
    };
    let env_inbox = non_empty_env_path("EMB_INBOX_DIR");
    let env_vault = non_empty_env_path("EMB_VAULT_DIR");
    let home_dir = user_home_dir();
    let inbox_dir = resolve_effective_inbox_dir(
        home_dir.as_deref(),
        &app_root,
        env_inbox.as_deref(),
        env_vault.as_deref(),
    );
    let setup_ready = home_dir
        .as_ref()
        .zip(inbox_dir.as_ref())
        .map(|(home, inbox)| is_first_run_setup_complete(home, &app_root, inbox))
        .unwrap_or(false);
    let data_dir = webview_data_dir()
        .map(|p| p.display().to_string())
        .unwrap_or_else(|| "<default>".to_string());

    println!("app_root={}", app_root.dir.display());
    println!("cli_js={}", app_root.cli_js.display());
    if let Some(inbox) = &inbox_dir {
        println!("inbox_dir={}", inbox.display());
    }
    println!(
        "node={} version={} major={} bundled={}",
        node.path.display(),
        node.version,
        node.major,
        node.bundled
    );
    println!("setup_ready={setup_ready}");
    println!("webview_data_dir={data_dir}");
    ExitCode::SUCCESS
}

fn run_help() -> ExitCode {
    #[cfg(windows)]
    win::attach_parent_console();

    println!("{APP_TITLE} Desktop Shell");
    println!("Usage: embedded-vault-desktop [--check-env | --help]");
    ExitCode::SUCCESS
}

fn run_gui() -> Result<(), String> {
    let app_root = resolve_app_root()?;
    let node = resolve_node_bin(&app_root)?;

    let event_loop = EventLoopBuilder::<UserEvent>::with_user_event().build();
    let backend = BackendProcess::spawn(&node, &app_root, Some(event_loop.create_proxy()))?;

    let setup_node = node.clone();
    let setup_root = app_root.clone();
    thread::spawn(move || {
        ensure_first_run_setup(&setup_node, &setup_root);
    });

    let window = WindowBuilder::new()
        .with_title(APP_TITLE)
        .with_inner_size(LogicalSize::new(1340.0, 860.0))
        .with_min_inner_size(LogicalSize::new(960.0, 640.0))
        .with_resizable(true)
        .build(&event_loop)
        .map_err(|e| format!("无法创建桌面窗口：{e}"))?;

    #[cfg(windows)]
    win::apply_embedded_window_icon(&window);

    let allowed_origin = backend.url.clone();
    let mut web_context = WebContext::new(webview_data_dir());
    let _webview = WebViewBuilder::with_web_context(&mut web_context)
        .with_url(&backend.url)
        .with_navigation_handler(move |url| is_allowed_webview_url(&url, &allowed_origin))
        .with_new_window_req_handler(|_| false)
        .build(&window)
        .map_err(|e| {
            format!(
                "无法初始化 WebView2 组件：{e}\n\n请确认系统已安装 Microsoft Edge WebView2 Runtime。"
            )
        })?;

    #[cfg(windows)]
    let app_mutex = win::AppRunningMutex::create(APP_RUNNING_MUTEX_NAME);

    let mut backend = Some(backend);
    let mut webview = Some(_webview);
    event_loop.run(move |event, _, control_flow| {
        #[cfg(windows)]
        let _ = &app_mutex;
        *control_flow = ControlFlow::Wait;
        match event {
            Event::WindowEvent {
                event: WindowEvent::CloseRequested,
                ..
            } => {
                webview.take();
                if let Some(mut b) = backend.take() {
                    b.shutdown();
                }
                *control_flow = ControlFlow::Exit;
            }
            Event::UserEvent(UserEvent::UpdateShutdownRequested) => {
                webview.take();
                if let Some(mut b) = backend.take() {
                    b.shutdown();
                }
                *control_flow = ControlFlow::Exit;
            }
            Event::UserEvent(UserEvent::BackendExited) => {
                if let Some(mut b) = backend.take() {
                    let tail = b.stderr_tail_text();
                    webview.take();
                    b.shutdown();
                    let msg = if tail.trim().is_empty() {
                        "后端面板服务意外退出，请重新启动应用。".to_string()
                    } else {
                        format!("后端面板服务意外退出。\n\n错误输出：\n{tail}")
                    };
                    show_error_dialog("Embedded Vault 异常退出", &msg);
                }
                *control_flow = ControlFlow::Exit;
            }
            Event::LoopDestroyed => {
                webview.take();
                if let Some(mut b) = backend.take() {
                    b.shutdown();
                }
            }
            _ => {}
        }
    });
}

fn main() -> ExitCode {
    match parse_launch_mode() {
        LaunchMode::Help => run_help(),
        LaunchMode::CheckEnv => run_check_env(),
        LaunchMode::Gui => {
            if let Err(err) = run_gui() {
                show_error_dialog("Embedded Vault 启动失败", &err);
                return ExitCode::FAILURE;
            }
            ExitCode::SUCCESS
        }
    }
}

fn show_error_dialog(title: &str, message: &str) {
    #[cfg(windows)]
    win::message_box_error(title, message);

    #[cfg(not(windows))]
    eprintln!("{title}: {message}");
}

#[cfg(windows)]
mod win {
    use std::ffi::OsStr;
    use std::mem::{size_of, zeroed};
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::io::AsRawHandle;
    use std::process::Child;
    use std::ptr::{null, null_mut};

    use tao::platform::windows::WindowExtWindows;
    use tao::window::Window;
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, HWND};
    use windows_sys::Win32::System::Console::{AttachConsole, ATTACH_PARENT_PROCESS};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK,
    };
    use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows_sys::Win32::System::Threading::CreateMutexW;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        LoadImageW, MessageBoxW, SendMessageW, ICON_BIG, ICON_SMALL, IMAGE_ICON, LR_DEFAULTSIZE,
        LR_SHARED, MB_ICONERROR, MB_OK, WM_SETICON,
    };

    pub struct AppRunningMutex(HANDLE);

    impl AppRunningMutex {
        pub fn create(name: &str) -> Option<Self> {
            let name_w = to_wide_null(name);
            unsafe {
                let handle = CreateMutexW(null(), 0, name_w.as_ptr());
                if handle.is_null() {
                    None
                } else {
                    Some(Self(handle))
                }
            }
        }
    }

    impl Drop for AppRunningMutex {
        fn drop(&mut self) {
            unsafe {
                CloseHandle(self.0);
            }
        }
    }

    pub struct JobObject(HANDLE);

    impl JobObject {
        pub fn attach(child: &Child) -> Option<Self> {
            unsafe {
                let job = CreateJobObjectW(null(), null());
                if job.is_null() {
                    return None;
                }
                let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = zeroed();
                info.BasicLimitInformation.LimitFlags =
                    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK;
                let configured = SetInformationJobObject(
                    job,
                    JobObjectExtendedLimitInformation,
                    &info as *const _ as *const _,
                    size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                );
                if configured == 0 {
                    CloseHandle(job);
                    return None;
                }
                let assigned = AssignProcessToJobObject(job, child.as_raw_handle() as HANDLE);
                if assigned == 0 {
                    CloseHandle(job);
                    return None;
                }
                Some(Self(job))
            }
        }
    }

    impl Drop for JobObject {
        fn drop(&mut self) {
            unsafe {
                CloseHandle(self.0);
            }
        }
    }

    fn to_wide_null(s: &str) -> Vec<u16> {
        OsStr::new(s).encode_wide().chain(Some(0)).collect()
    }

    pub fn message_box_error(title: &str, message: &str) {
        let title_w = to_wide_null(title);
        let message_w = to_wide_null(message);
        unsafe {
            MessageBoxW(
                null_mut(),
                message_w.as_ptr(),
                title_w.as_ptr(),
                MB_OK | MB_ICONERROR,
            );
        }
    }

    pub fn attach_parent_console() {
        unsafe {
            let _ = AttachConsole(ATTACH_PARENT_PROCESS);
        }
    }

    pub fn apply_embedded_window_icon(window: &Window) {
        unsafe {
            let hinstance = GetModuleHandleW(null());
            if hinstance.is_null() {
                return;
            }
            // Win32 MAKEINTRESOURCEW(1): matches winresource::set_icon_with_id(..., "1").
            let icon_id = std::ptr::without_provenance::<u16>(1);
            let big = LoadImageW(
                hinstance,
                icon_id,
                IMAGE_ICON,
                0,
                0,
                LR_DEFAULTSIZE | LR_SHARED,
            );
            let small = LoadImageW(hinstance, icon_id, IMAGE_ICON, 16, 16, LR_SHARED);
            let hwnd = window.hwnd() as HWND;
            if !big.is_null() {
                SendMessageW(hwnd, WM_SETICON, ICON_BIG as usize, big as isize);
            }
            if !small.is_null() {
                SendMessageW(hwnd, WM_SETICON, ICON_SMALL as usize, small as isize);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_node_major_versions() {
        assert_eq!(parse_node_major("v22.14.0\n"), Some(22));
        assert_eq!(parse_node_major("v24.12.0"), Some(24));
        assert_eq!(parse_node_major("20.11.1"), Some(20));
        assert_eq!(parse_node_major("invalid"), None);
    }

    #[test]
    fn extracts_local_panel_url_from_cli_output() {
        assert_eq!(
            extract_local_panel_url("Embedded Vault Panel listening at http://127.0.0.1:54321"),
            Some("http://127.0.0.1:54321".to_string())
        );
        assert_eq!(
            extract_local_panel_url("listening http://127.0.0.1:4173/"),
            Some("http://127.0.0.1:4173".to_string())
        );
        assert_eq!(extract_local_panel_url("http://127.0.0.1:0"), None);
        assert_eq!(extract_local_panel_url("Vault: C:\\Users\\foo"), None);
    }

    #[test]
    fn checks_first_run_setup_marker_idempotently() {
        let base = env::temp_dir().join(format!("emb-vault-lite-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let app_root = AppRoot {
            dir: base.join("app"),
            cli_js: base.join("app").join("dist").join("cli.js"),
        };
        let inbox = app_root.dir.join("inbox");
        assert!(!is_first_run_setup_complete(&base, &app_root, &inbox));

        fs::create_dir_all(&inbox).unwrap();
        assert!(!is_first_run_setup_complete(&base, &app_root, &inbox));

        let claude_skill = base
            .join(".claude")
            .join("skills")
            .join("embedded-vault-clean")
            .join("SKILL.md");
        let codex_skill = base
            .join(".codex")
            .join("skills")
            .join("embedded-vault-clean")
            .join("SKILL.md");
        fs::create_dir_all(claude_skill.parent().unwrap()).unwrap();
        fs::create_dir_all(codex_skill.parent().unwrap()).unwrap();

        let valid_content = format!(
            "cli: {}\ninbox: {}",
            app_root.cli_js.display(),
            inbox.display()
        );
        fs::write(&claude_skill, "# stale skill pointing elsewhere").unwrap();
        assert!(!is_first_run_setup_complete(&base, &app_root, &inbox));

        fs::write(&claude_skill, &valid_content).unwrap();
        assert!(!is_first_run_setup_complete(&base, &app_root, &inbox));

        fs::write(&codex_skill, "# stale codex skill").unwrap();
        assert!(!is_first_run_setup_complete(&base, &app_root, &inbox));

        fs::write(&codex_skill, &valid_content).unwrap();
        assert!(is_first_run_setup_complete(&base, &app_root, &inbox));

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn validates_allowed_webview_urls_strictly() {
        let origin = "http://127.0.0.1:4173";
        assert!(is_allowed_webview_url("http://127.0.0.1:4173", origin));
        assert!(is_allowed_webview_url("http://127.0.0.1:4173/", origin));
        assert!(is_allowed_webview_url("http://127.0.0.1:4173/index.html?v=1", origin));
        assert!(is_allowed_webview_url("http://127.0.0.1:4173#section", origin));
        assert!(is_allowed_webview_url(
            "blob:http://127.0.0.1:4173/550e8400-e29b-41d4-a716-446655440000",
            origin
        ));

        assert!(!is_allowed_webview_url("blob:http://127.0.0.1:4173", origin));
        assert!(!is_allowed_webview_url("blob:https://evil.example.com/abc", origin));
        assert!(!is_allowed_webview_url("http://127.0.0.1:41730/", origin));
        assert!(!is_allowed_webview_url("http://127.0.0.1:4173.evil.com/", origin));
        assert!(!is_allowed_webview_url("http://127.0.0.1:4173@evil.com/", origin));
        assert!(!is_allowed_webview_url("https://example.com/", origin));
        assert!(!is_allowed_webview_url("file:///C:/Windows/win.ini", origin));
        assert!(!is_allowed_webview_url("javascript:alert(1)", origin));

        let fake_root = AppRoot {
            dir: PathBuf::from("C:\\fake-app"),
            cli_js: PathBuf::from("C:\\fake-app\\dist\\cli.js"),
        };
        assert_eq!(
            resolve_effective_inbox_dir(
                Some(Path::new("C:\\Users\\demo")),
                &fake_root,
                None,
                Some(Path::new("D:\\custom-vault")),
            ),
            Some(PathBuf::from("D:\\custom-vault\\inbox"))
        );
    }

    #[test]
    fn checks_directory_writability_with_probe_cleanup() {
        let base = env::temp_dir().join(format!(
            "emb-vault-write-probe-test-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&base);
        let writable = base.join("inbox");

        assert!(is_dir_writable(&writable));
        assert!(writable.is_dir());
        assert_eq!(fs::read_dir(&writable).unwrap().count(), 0);

        let blocking_file = base.join("not-a-dir");
        fs::write(&blocking_file, "file").unwrap();
        assert!(!is_dir_writable(&blocking_file));

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn chooses_preferred_port_and_formats_shutdown_request() {
        let occupied = TcpListener::bind("127.0.0.1:0").unwrap();
        let occupied_port = occupied.local_addr().unwrap().port();
        assert_eq!(choose_preferred_port(occupied_port), 0);
        drop(occupied);
        assert_eq!(choose_preferred_port(occupied_port), occupied_port);
        assert_eq!(choose_preferred_port(0), 0);

        let token_a = generate_shutdown_token();
        let token_b = generate_shutdown_token();
        assert_eq!(token_a.len(), 48);
        assert!(token_a.chars().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(token_a, token_b);

        let req = format_shutdown_request(4173, &token_a);
        assert!(req.starts_with("POST /api/internal/shutdown HTTP/1.1\r\n"));
        assert!(req.contains("Host: 127.0.0.1:4173\r\n"));
        assert!(req.contains(&format!("X-Shutdown-Token: {token_a}\r\n")));
        assert!(req.contains("Content-Length: 0\r\n"));
        assert!(req.ends_with("\r\n\r\n"));
    }

    #[test]
    fn resolves_app_root_from_adjacent_and_ancestor_dirs() {
        let base = env::temp_dir().join(format!("emb-vault-root-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);

        let cli = base.join("dist").join("cli.js");
        fs::create_dir_all(cli.parent().unwrap()).unwrap();
        fs::write(&cli, "// cli").unwrap();

        let adjacent_exe = base.join("Embedded Vault.exe");
        let root_adjacent = resolve_app_root_from(&adjacent_exe).unwrap();
        assert_eq!(root_adjacent.dir, base);

        let dev_exe = base
            .join("desktop-lite")
            .join("target")
            .join("release")
            .join("embedded-vault-desktop.exe");
        let root_dev = resolve_app_root_from(&dev_exe).unwrap();
        assert_eq!(root_dev.dir, base);

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn parses_update_shutdown_control_signal() {
        let token = "abc123def456";
        assert!(parse_update_shutdown_signal(
            "EMB_PANEL_CONTROL:SHUTDOWN_FOR_UPDATE:abc123def456",
            token
        ));
        assert!(parse_update_shutdown_signal(
            "EMB_PANEL_CONTROL:SHUTDOWN_FOR_UPDATE:abc123def456\r\n",
            token
        ));
        assert!(parse_update_shutdown_signal(
            "  EMB_PANEL_CONTROL:SHUTDOWN_FOR_UPDATE:abc123def456  \n",
            token
        ));

        assert!(!parse_update_shutdown_signal(
            "EMB_PANEL_CONTROL:SHUTDOWN_FOR_UPDATE:wrong-token",
            token
        ));
        assert!(!parse_update_shutdown_signal(
            "EMB_PANEL_CONTROL:SHUTDOWN_FOR_UPDATE:",
            ""
        ));
        assert!(!parse_update_shutdown_signal(
            "EMB_PANEL_CONTROL:SHUTDOWN_FOR_UPDATE:abc123def456 extra",
            token
        ));
        assert!(!parse_update_shutdown_signal(
            "log: EMB_PANEL_CONTROL:SHUTDOWN_FOR_UPDATE:abc123def456",
            token
        ));
        assert!(!parse_update_shutdown_signal(
            "Embedded Vault Panel listening at http://127.0.0.1:4173",
            token
        ));
    }

    #[cfg(windows)]
    #[test]
    fn creates_and_releases_app_running_mutex() {
        use std::ffi::OsStr;
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Foundation::CloseHandle;
        use windows_sys::Win32::System::Threading::{OpenMutexW, SYNCHRONIZATION_SYNCHRONIZE};

        let name = format!(
            "Local\\EmbeddedVaultTestMutex-{}-{}",
            std::process::id(),
            UNIQUE_COUNTER.fetch_add(1, Ordering::Relaxed)
        );
        let name_w: Vec<u16> = OsStr::new(&name).encode_wide().chain(Some(0)).collect();

        let probe_exists = || unsafe {
            let handle = OpenMutexW(SYNCHRONIZATION_SYNCHRONIZE, 0, name_w.as_ptr());
            if handle.is_null() {
                false
            } else {
                CloseHandle(handle);
                true
            }
        };

        assert!(!probe_exists());
        let mutex = win::AppRunningMutex::create(&name).expect("mutex should be created");
        assert!(probe_exists());
        drop(mutex);
        assert!(!probe_exists());
    }
}
