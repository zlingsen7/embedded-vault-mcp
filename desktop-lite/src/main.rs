#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::collections::VecDeque;
use std::env;
use std::fs;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitCode, Stdio};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use tao::dpi::LogicalSize;
use tao::event::{Event, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoop};
use tao::window::WindowBuilder;
use wry::{WebContext, WebViewBuilder};

const APP_TITLE: &str = "Embedded Vault";
const MIN_NODE_MAJOR: u32 = 22;
const BACKEND_START_TIMEOUT: Duration = Duration::from_secs(15);
const STDERR_TAIL_LIMIT: usize = 20;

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
    #[cfg(windows)]
    _job: Option<win::JobObject>,
}

impl BackendProcess {
    fn spawn(node: &NodeRuntime, app_root: &AppRoot) -> Result<Self, String> {
        let mut cmd = Command::new(&node.path);
        cmd.arg(&app_root.cli_js)
            .args(["panel", "--host", "127.0.0.1", "--port", "0"])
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

        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "无法接管后端标准输出流。".to_string())?;
        let stderr = child
            .stderr
            .take()
            .ok_or_else(|| "无法接管后端标准错误流。".to_string())?;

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

        let (tx, rx) = mpsc::channel::<String>();
        thread::spawn(move || {
            let reader = BufReader::new(stdout);
            let mut sent = false;
            for line in reader.lines().map_while(Result::ok) {
                if !sent {
                    if let Some(url) = extract_local_panel_url(&line) {
                        let _ = tx.send(url);
                        sent = true;
                    }
                }
            }
        });

        match rx.recv_timeout(BACKEND_START_TIMEOUT) {
            Ok(url) => Ok(Self {
                child,
                url,
                #[cfg(windows)]
                _job: job,
            }),
            Err(err) => {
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

    fn shutdown(&mut self) {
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

fn resolve_inbox_dir(app_root: &AppRoot) -> Option<PathBuf> {
    if let Some(env_inbox) = env::var_os("EMB_INBOX_DIR").filter(|s| !s.is_empty()) {
        return Some(PathBuf::from(env_inbox));
    }
    if env::var_os("EMB_VAULT_DIR").filter(|s| !s.is_empty()).is_some() {
        return None;
    }
    if app_root.dir.join("Embedded Vault.exe").is_file() {
        let candidate = app_root.dir.join("inbox");
        if fs::create_dir_all(&candidate).is_ok() {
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
    skill_matches(claude_skill) || skill_matches(codex_skill)
}

fn ensure_first_run_setup(node: &NodeRuntime, app_root: &AppRoot) {
    let inbox_override = resolve_inbox_dir(app_root);
    if let Some(home) = user_home_dir() {
        let effective_inbox = inbox_override
            .clone()
            .unwrap_or_else(|| home.join(".embedded-vault").join("inbox"));
        if is_first_run_setup_complete(&home, app_root, &effective_inbox) {
            return;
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

fn extract_local_panel_url(line: &str) -> Option<String> {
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
    Some(format!("{PREFIX}{port}"))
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
    let inbox_dir = resolve_inbox_dir(&app_root).or_else(|| {
        user_home_dir().map(|home| home.join(".embedded-vault").join("inbox"))
    });
    let setup_ready = user_home_dir()
        .zip(inbox_dir.as_ref())
        .map(|(home, inbox)| is_first_run_setup_complete(&home, &app_root, inbox))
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
    ensure_first_run_setup(&node, &app_root);
    let backend = BackendProcess::spawn(&node, &app_root)?;

    let event_loop = EventLoop::new();
    let window = WindowBuilder::new()
        .with_title(APP_TITLE)
        .with_inner_size(LogicalSize::new(1340.0, 860.0))
        .with_min_inner_size(LogicalSize::new(960.0, 640.0))
        .with_resizable(true)
        .build(&event_loop)
        .map_err(|e| format!("无法创建桌面窗口：{e}"))?;

    #[cfg(windows)]
    win::apply_embedded_window_icon(&window);

    let mut web_context = WebContext::new(webview_data_dir());
    let _webview = WebViewBuilder::with_web_context(&mut web_context)
        .with_url(&backend.url)
        .build(&window)
        .map_err(|e| {
            format!(
                "无法初始化 WebView2 组件：{e}\n\n请确认系统已安装 Microsoft Edge WebView2 Runtime。"
            )
        })?;

    let mut backend = Some(backend);
    let mut webview = Some(_webview);
    event_loop.run(move |event, _, control_flow| {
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
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        LoadImageW, MessageBoxW, SendMessageW, ICON_BIG, ICON_SMALL, IMAGE_ICON, LR_DEFAULTSIZE,
        LR_SHARED, MB_ICONERROR, MB_OK, WM_SETICON,
    };

    pub struct JobObject(HANDLE);

    impl JobObject {
        pub fn attach(child: &Child) -> Option<Self> {
            unsafe {
                let job = CreateJobObjectW(null(), null());
                if job.is_null() {
                    return None;
                }
                let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = zeroed();
                info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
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

        let skill = base
            .join(".claude")
            .join("skills")
            .join("embedded-vault-clean")
            .join("SKILL.md");
        fs::create_dir_all(skill.parent().unwrap()).unwrap();
        fs::write(&skill, "# stale skill pointing elsewhere").unwrap();
        assert!(!is_first_run_setup_complete(&base, &app_root, &inbox));

        fs::write(
            &skill,
            format!(
                "cli: {}\ninbox: {}",
                app_root.cli_js.display(),
                inbox.display()
            ),
        )
        .unwrap();
        assert!(is_first_run_setup_complete(&base, &app_root, &inbox));

        let _ = fs::remove_dir_all(&base);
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
}
