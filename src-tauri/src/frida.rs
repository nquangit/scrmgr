//! Downloads, installs, starts and stops frida-server in /data/local/tmp, and runs Frida projects.

use std::{
    collections::HashMap,
    fs,
    io::{Read, Write},
    path::Path,
    process::{Command, Stdio},
    sync::{Arc, LazyLock, Mutex, Weak},
    thread::sleep,
    time::Duration,
};

use serde::{Deserialize, Serialize};

use crate::{
    adb::Adb,
    apps::check_package,
    github::{self, MAX_DOWNLOAD, sha256},
};

const DIR: &str = "/data/local/tmp";
const PREFIX: &str = "frida-server";
const RELEASES: &str = "https://github.com/frida/frida/releases";

type ServerAsset = (Vec<u8>, bool);
type Downloads = Mutex<HashMap<String, Weak<ServerAsset>>>;
static DOWNLOADS: LazyLock<Downloads> = LazyLock::new(Mutex::default);

fn shared_download(
    downloads: &Downloads,
    file: &str,
    load: impl FnOnce() -> Result<ServerAsset, String>,
) -> Result<Arc<ServerAsset>, String> {
    // Hold the lock through loading so concurrent installs only download once.
    let mut assets = downloads.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(asset) = assets.get(file).and_then(Weak::upgrade) {
        return Ok(asset);
    }
    assets.retain(|_, asset| asset.strong_count() > 0);
    let asset = Arc::new(load()?);
    assets.insert(file.into(), Arc::downgrade(&asset));
    Ok(asset)
}

#[derive(Debug, PartialEq, Serialize)]
pub struct Process {
    pid: u32,
    name: String,
}

#[derive(Serialize)]
pub struct Status {
    installed: Vec<String>,
    running: Vec<Process>,
}

/// Version of the Frida tools on this computer. The server should be the same version.
pub fn host_version() -> Option<String> {
    let mut cmd = Command::new("frida");
    cmd.arg("--version").stdin(Stdio::null());
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut cmd, crate::adb::CREATE_NO_WINDOW);
    let out = cmd.output().ok()?;
    let version = String::from_utf8_lossy(&out.stdout).trim().to_string();
    is_version(&version).then_some(version)
}

pub fn status(adb: &Adb, serial: &str) -> Result<Status, String> {
    let out = adb.shell(serial, &format!("ls {DIR}; echo ==; ps -A -o PID,ARGS"))?;
    let (files, processes) = out.split_once("==").ok_or_else(|| out.clone())?;
    Ok(Status {
        installed: files.lines().map(str::trim).filter(|f| is_server_file(f)).map(String::from).collect(),
        running: parse_processes(processes),
    })
}

#[derive(Serialize)]
pub struct Installed {
    file: String,
    message: String,
}

/// Installs `version`, or the latest release when it is empty.
/// `progress` receives the percentage downloaded.
pub fn install(adb: &Adb, serial: &str, version: &str, progress: impl Fn(u8)) -> Result<Installed, String> {
    let version = version.trim();
    if !version.is_empty() && !is_version(version) {
        return Err("Phiên bản phải có dạng 17.4.4".into());
    }
    let arch = match adb.shell(serial, "getprop ro.product.cpu.abi")?.as_str() {
        "arm64-v8a" => "arm64",
        "armeabi-v7a" | "armeabi" => "arm",
        "x86_64" => "x86_64",
        "x86" => "x86",
        other => return Err(format!("Frida không hỗ trợ kiến trúc {other}")),
    };

    let version = if version.is_empty() { github::latest_tag(RELEASES)? } else { version.to_string() };
    if !is_version(&version) {
        return Err("Không đọc được bản Frida mới nhất".into());
    }
    let file = format!("{PREFIX}-{version}-android-{arch}");
    if status(adb, serial)?.installed.contains(&file) {
        return Ok(Installed { message: format!("{file} đã có sẵn trên thiết bị."), file });
    }

    let asset = shared_download(&DOWNLOADS, &file, || {
        let (packed, verified) = github::download_asset(RELEASES, &version, &format!("{file}.xz"), |percent| {
            if percent < 100 {
                progress(percent);
            }
        })?;
        let mut binary = Vec::new();
        lzma_rust2::XzReader::new(packed.as_slice(), true)
            .take(MAX_DOWNLOAD)
            .read_to_end(&mut binary)
            .map_err(|e| format!("Không giải nén được: {e}"))?;
        Ok((binary, verified))
    })?;
    let (binary, verified) = asset.as_ref();
    progress(100);
    push(adb, serial, binary, &file)?;
    let message = if *verified {
        format!("Đã cài {file}, khớp SHA-256.")
    } else {
        format!("Đã cài {file}. GitHub không có SHA-256 của bản này để đối chiếu.")
    };
    Ok(Installed { file, message })
}

pub fn start(adb: &Adb, serial: &str, file: &str) -> Result<(), String> {
    if !is_server_file(file) {
        return Err(format!("Tên file không hợp lệ: {file}"));
    }
    if !status(adb, serial)?.running.is_empty() {
        return Err("Đã có frida-server đang chạy, hãy dừng nó trước".into());
    }
    adb.shell(serial, &format!("chmod 755 {DIR}/{file} 2>/dev/null; true"))?;
    // The daemon would otherwise hold the shell's output open, and adb would never return.
    as_root(adb, serial, &format!("{DIR}/{file} -D </dev/null >/dev/null 2>&1"))?;
    sleep(Duration::from_secs(1));
    if status(adb, serial)?.running.is_empty() {
        return Err(format!("{file} không chạy được trên thiết bị này"));
    }
    Ok(())
}

pub fn kill(adb: &Adb, serial: &str, pid: u32) -> Result<(), String> {
    let is_running = || Ok::<_, String>(status(adb, serial)?.running.iter().any(|p| p.pid == pid));
    // The pid may have been reused since the list was shown.
    if !is_running()? {
        return Ok(());
    }
    as_root(adb, serial, &format!("kill {pid}"))?;
    for _ in 0..10 {
        sleep(Duration::from_millis(200));
        if !is_running()? {
            return Ok(());
        }
    }
    Err(format!("Tiến trình {pid} vẫn đang chạy"))
}

#[derive(Debug, PartialEq, Serialize)]
pub struct Script {
    name: String,
    command: String,
}

pub fn project_scripts(folder: &str) -> Result<Vec<Script>, String> {
    let file = project_dir(folder)?.join("package.json");
    let content = fs::read_to_string(&file).map_err(|e| format!("Không đọc được {}: {e}", file.display()))?;
    parse_scripts(&content)
}

fn parse_scripts(content: &str) -> Result<Vec<Script>, String> {
    let manifest: serde_json::Value = serde_json::from_str(content.strip_prefix('\u{feff}').unwrap_or(content))
        .map_err(|e| format!("package.json không phải JSON hợp lệ: {e}"))?;
    let scripts: Vec<_> = manifest["scripts"].as_object().into_iter().flatten().filter_map(|(name, value)| {
        let command = value.as_str()?;
        is_script(name).then(|| Script { name: name.clone(), command: command.into() })
    }).collect();
    if scripts.is_empty() {
        return Err("package.json không có script hợp lệ để chạy".into());
    }
    Ok(scripts)
}

fn project_dir(project: &str) -> Result<&Path, String> {
    let path = Path::new(project);
    if !path.is_absolute() {
        return Err("Thư mục chứa package.json phải là đường dẫn tuyệt đối".into());
    }
    if !path.join("package.json").is_file() {
        return Err(format!("Không có package.json trong {}", path.display()));
    }
    Ok(path)
}

fn is_script(name: &str) -> bool {
    name.starts_with(|c: char| c.is_ascii_alphanumeric())
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || b":_-./+@".contains(&b))
}

fn check_script(script: &str) -> Result<(), String> {
    is_script(script).then_some(()).ok_or_else(|| format!("Tên script không hợp lệ: {script}"))
}

#[derive(Deserialize)]
pub struct Target {
    serial: String,
    package: String,
    /// Attaches to the running app instead of restarting it.
    attach: bool,
}

/// An npm script of a project, with the Frida target as arguments if it has one.
#[derive(Deserialize)]
pub struct Run {
    project: String,
    script: String,
    target: Option<Target>,
}

impl Run {
    /// The project's folder, and arguments for npm that are safe for cmd and PowerShell to interpret.
    fn npm_args(&self, adb: &Adb) -> Result<(&Path, Vec<String>), String> {
        if let Some(target) = &self.target {
            check_target(&target.serial, &target.package)?;
        }
        check_script(&self.script)?;
        let project = project_dir(&self.project)?;
        let mut args = vec!["run".into(), self.script.clone()];
        if let Some(Target { serial, package, attach }) = &self.target {
            args.extend(["--".into(), "-D".into(), serial.clone()]);
            args.extend(if *attach {
                ["-p".into(), main_pid(adb, serial, package)?.to_string()]
            } else {
                ["-f".into(), package.clone()]
            });
        }
        Ok((project, args))
    }
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Terminal {
    Cmd,
    Powershell,
    Pwsh,
}

// PowerShell would pick npm.ps1 for `npm`, which scripts may not be allowed to run and which can drop `--`.
const NPM: &str = "npm.cmd";

pub fn open_project(adb: &Adb, run: &Run, terminal: Terminal) -> Result<(), String> {
    let (project, args) = run.npm_args(adb)?;
    let command: Vec<_> = [NPM].into_iter().chain(args.iter().map(String::as_str)).collect();
    open_terminal(terminal, project, &command)
}

/// One line that works in cmd, PowerShell and Git Bash, from any folder.
pub fn project_command(adb: &Adb, run: &Run) -> Result<String, String> {
    let (project, args) = run.npm_args(adb)?;
    let project = project.to_string_lossy().replace('\\', "/");
    // Some shell would interpret these between quotes. PowerShell also ends the text at curly quotes.
    if project.contains(['%', '$', '`', '"', '“', '”', '„']) {
        return Err(format!("Không tạo được lệnh an toàn vì đường dẫn có ký tự đặc biệt: {project}"));
    }
    Ok(format!("{NPM} --prefix \"{project}\" {}", args.join(" ")))
}

/// Runs without a window. The caller reads its output and may write to its input.
pub fn project_process(adb: &Adb, run: &Run) -> Result<Command, String> {
    let (project, args) = run.npm_args(adb)?;
    let mut cmd = Command::new("cmd");
    cmd.args(["/c", NPM])
        .args(args)
        // Not on the command line, where cmd would interpret characters such as &.
        .current_dir(project)
        // Frida reads commands from a pipe when it has no terminal, and stops at its end.
        .stdin(Stdio::piped())
        // Python would hold its output back and use the Windows code page.
        .envs([("PYTHONUNBUFFERED", "1"), ("PYTHONIOENCODING", "utf-8")])
        // Colours are dropped for a pipe. Only the second makes colorama, which Frida prints through, keep them.
        .envs([("FORCE_COLOR", "1"), ("PYCHARM_HOSTED", "1")])
        .env_remove("NO_COLOR");
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut cmd, crate::adb::CREATE_NO_WINDOW);
    Ok(cmd)
}

/// Restarts the app with one of the scripts built from `agents`, in a terminal.
pub fn run_bypass(adb: &Adb, serial: &str, package: &str, script: &str) -> Result<(), String> {
    check_target(serial, package)?;
    if !["bypass-ssl", "bypass-root", "bypass-ssl-root"].contains(&script) {
        return Err(format!("Không có script {script}"));
    }
    open_terminal(Terminal::Cmd, &adb.dir, &["frida", "-D", serial, "-f", package, "-l", &format!("frida-{script}.js")])
}

/// Makes the phone receive a fake SMS. It reports no delivery, only that the phone app took the message.
pub fn send_sms(adb: &Adb, serial: &str, from: &str, text: &str) -> Result<(), String> {
    let pid = main_pid(adb, serial, "com.android.phone")?.to_string();
    let mut cmd = Command::new("frida");
    cmd.args(["-D", serial, "-p", &pid, "-q", "-l", "frida-sms.js", "-P"])
        .arg(serde_json::json!({ "from": from, "text": text }).to_string())
        .current_dir(&adb.dir)
        .stdin(Stdio::null());
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut cmd, crate::adb::CREATE_NO_WINDOW);
    let out = cmd.output().map_err(|e| format!("Không chạy được lệnh frida trên máy tính: {e}"))?;
    let log = [out.stdout, out.stderr].concat();
    let log = String::from_utf8_lossy(&log);
    log.contains("SMS_SENT").then_some(()).ok_or_else(|| format!("Chưa gửi được SMS. frida-server đã chạy chưa?\n{}", log.trim()))
}

/// Frida's own lookup by package only finds apps that have a launcher icon.
fn main_pid(adb: &Adb, serial: &str, package: &str) -> Result<u32, String> {
    check_package(package)?;
    let pids = adb.shell(serial, &format!("pidof {package}; true"))?;
    pids.split_whitespace().next().and_then(|pid| pid.parse().ok()).ok_or_else(|| format!("{package} không chạy"))
}

/// Both end up on a command line that cmd reads.
fn check_target(serial: &str, package: &str) -> Result<(), String> {
    check_package(package)?;
    let safe = serial.bytes().all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b));
    safe.then_some(()).ok_or_else(|| format!("Không chạy được với thiết bị có serial {serial}"))
}

/// `command` must be safe for cmd, and for the chosen terminal, to interpret.
fn open_terminal(terminal: Terminal, dir: &Path, command: &[&str]) -> Result<(), String> {
    // These keep the window open, so that an error can be read.
    let shell: &[&str] = match terminal {
        Terminal::Cmd => &["cmd", "/k"],
        Terminal::Powershell => &["powershell", "-NoExit", "-Command"],
        Terminal::Pwsh => &["pwsh", "-NoExit", "-Command"],
    };
    // `start` would show its own error window.
    let mut find = Command::new("where");
    find.arg(shell[0]).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut find, crate::adb::CREATE_NO_WINDOW);
    if !find.status().is_ok_and(|status| status.success()) {
        return Err(format!("Không tìm thấy {} trên máy tính", shell[0]));
    }
    // Tauri's resource folder may have this prefix, which cmd does not accept as its folder.
    let dir = dir.to_str().map_or(dir, |path| Path::new(path.strip_prefix(r"\\?\").unwrap_or(path)));
    let mut cmd = Command::new("cmd");
    // `start` gives the window its own keyboard and screen, whatever this app's output is.
    cmd.args(["/c", "start"])
        .args(shell)
        .args(command)
        // Not on the command line, where cmd would interpret characters such as &.
        .current_dir(dir)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut cmd, crate::adb::CREATE_NO_WINDOW);
    let status = cmd.status().map_err(|e| format!("Không mở được cửa sổ terminal: {e}"))?;
    status.success().then_some(()).ok_or_else(|| "Không mở được cửa sổ terminal".into())
}

/// `command` must not contain quotes. On emulators adbd itself may be root, with no `su` around.
pub fn as_root(adb: &Adb, serial: &str, command: &str) -> Result<String, String> {
    adb.shell(serial, &format!("if [ $(id -u) = 0 ]; then {command}; else su -c '{command}'; fi 2>&1"))
        .map_err(|e| format!("Cần quyền root trên thiết bị\n{e}"))
}

/// Streams over stdin, so nothing is written to the computer's disk.
pub fn push(adb: &Adb, serial: &str, binary: &[u8], file: &str) -> Result<(), String> {
    let part = format!("{DIR}/{file}.part");
    let mut cat = adb
        .command(&["-s", serial, "exec-in", &format!("cat > {part}")])
        .stdin(Stdio::piped())
        .spawn()
        .map_err(|e| e.to_string())?;
    let written = cat.stdin.take().expect("stdin is piped").write_all(binary);
    cat.wait().and(written).map_err(|e| format!("Không chép được lên thiết bị: {e}"))?;
    // exec-in reports neither errors nor completion, so the digest decides.
    let expected = sha256(binary);
    let mut actual = String::new();
    for _ in 0..10 {
        actual = adb.shell(serial, &format!("sha256sum {part}"))?;
        if actual.starts_with(&expected) {
            return adb.shell(serial, &format!("chmod 755 {part} && mv {part} {DIR}/{file}")).map(drop);
        }
        sleep(Duration::from_millis(300));
    }
    let _ = adb.shell(serial, &format!("rm -f {part}"));
    Err(format!("File trên thiết bị bị lỗi sau khi chép: {actual}"))
}

fn is_version(value: &str) -> bool {
    value.starts_with(|c: char| c.is_ascii_digit()) && value.bytes().all(|b| b.is_ascii_digit() || b == b'.')
}

/// These names reach a root shell, so only a strict alphabet may pass.
fn is_server_file(name: &str) -> bool {
    name.starts_with(PREFIX)
        && !name.ends_with(".part")
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
}

fn parse_processes(ps: &str) -> Vec<Process> {
    ps.lines()
        .filter_map(|line| {
            let mut words = line.split_whitespace();
            let pid = words.next()?.parse().ok()?;
            let name = words.next()?.rsplit('/').next()?;
            name.starts_with(PREFIX).then(|| Process { pid, name: name.into() })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::*;

    #[test]
    fn shares_live_downloads_and_retries_after_drop_or_error() {
        use std::{
            sync::{Barrier, atomic::{AtomicUsize, Ordering}},
            thread,
        };

        let downloads = Mutex::default();
        let start = Barrier::new(2);
        let loads = AtomicUsize::new(0);
        let load = || {
            loads.fetch_add(1, Ordering::Relaxed);
            Ok((vec![42], true))
        };
        let (first, second) = thread::scope(|scope| {
            let install = || {
                start.wait();
                shared_download(&downloads, "example", load).unwrap()
            };
            let first = scope.spawn(install);
            let second = scope.spawn(install);
            (first.join().unwrap(), second.join().unwrap())
        });
        assert!(Arc::ptr_eq(&first, &second));
        assert_eq!(loads.load(Ordering::Relaxed), 1);
        drop((first, second));

        assert_eq!(
            shared_download(&downloads, "example", || Err("example failure".into())).unwrap_err(),
            "example failure",
        );
        assert_eq!(*shared_download(&downloads, "example", load).unwrap(), (vec![42], true));
        assert_eq!(loads.load(Ordering::Relaxed), 2);
    }

    #[test]
    fn finds_running_servers() {
        let ps = "  PID ARGS\n  10 /data/local/tmp/frida-server-17.4.4-android-arm64 -D\n\
            \x20 11 su -c /data/local/tmp/frida-server -D\n  12 9 unix:abstract=/frida-18e2\n  13 frida-server\n";
        let process = |pid, name: &str| Process { pid, name: name.into() };
        assert_eq!(
            parse_processes(ps),
            [process(10, "frida-server-17.4.4-android-arm64"), process(13, "frida-server")]
        );
    }

    #[test]
    fn accepts_only_plain_names() {
        assert!(is_server_file("frida-server-17.4.4-android-arm64"));
        for bad in ["frida-server;id", "frida-server'", "frida-server a", "../frida-server", "x", "frida-server-1.part"] {
            assert!(!is_server_file(bad), "{bad}");
        }
        assert!(is_version("17.32.3"));
        assert!(!is_version("latest") && !is_version("") && !is_version("1/../2"));
    }

    #[test]
    fn refuses_what_cmd_would_interpret() {
        let adb = Adb { dir: PathBuf::new(), ids: Default::default() };
        let run = |serial: &str, package: &str, script: &str| {
            let target = Target { serial: serial.into(), package: package.into(), attach: false };
            Run { project: "relative".into(), script: script.into(), target: Some(target) }.npm_args(&adb).unwrap_err()
        };
        for (serial, package) in [("a&calc", "com.example.app"), ("a b", "com.example.app"), ("a%PATH%", "com.example.app"), ("a", "com.example.app&calc")] {
            let error = run(serial, package, "dev");
            assert!(!error.contains("package.json"), "{error}");
        }
        for bad in ["a&calc", "a b", "%PATH%", "-x", "", "a\"b", "a|b", "a^b"] {
            assert!(!is_script(bad), "{bad}");
            assert!(run("example", "com.example.app", bad).contains("Tên script"));
        }
        assert!(is_script("a:1_2-3.4/5+6@7"));
        assert!(run("example", "com.example.app", "dev").contains("đường dẫn tuyệt đối"));
    }

    #[test]
    fn copies_a_command_only_for_folders_that_shells_leave_alone() {
        let adb = Adb { dir: PathBuf::new(), ids: Default::default() };
        let root = std::env::temp_dir().join(format!("scrcpy-manager-test-{}", std::process::id()));
        let copy = |name: &str, target| {
            let project = root.join(name);
            fs::create_dir_all(&project).unwrap();
            fs::write(project.join("package.json"), "{}").unwrap();
            project_command(&adb, &Run { project: project.to_string_lossy().into(), script: "dev".into(), target })
        };
        let target = Target { serial: "192.0.2.1:5555".into(), package: "com.example.app".into(), attach: false };
        let (device, host) = (copy("a & b", Some(target)), copy("a & b", None));
        let refused = ["a%PATH%", "$(calc)", "a`b", "a”b"].map(|name| copy(name, None).is_err());
        fs::remove_dir_all(&root).unwrap();
        let device = device.unwrap();
        assert!(device.starts_with("npm.cmd --prefix \"") && !device.contains('\\'), "{device}");
        assert!(device.ends_with("/a & b\" run dev -- -D 192.0.2.1:5555 -f com.example.app"), "{device}");
        assert!(host.unwrap().ends_with("/a & b\" run dev"));
        assert_eq!(refused, [true; 4]);
    }

    #[test]
    fn reads_only_safe_string_scripts_from_the_manifest() {
        let json = r#"{"scripts":{"dev":"frida","a&calc":"no","build":true}}"#;
        let scripts = parse_scripts(&format!("\u{feff}{json}")).unwrap();
        assert_eq!(scripts, [Script { name: "dev".into(), command: "frida".into() }]);
        assert!(parse_scripts("{bad").unwrap_err().contains("JSON hợp lệ"));
        assert!(parse_scripts(r#"{"scripts":{"build":false}}"#).unwrap_err().contains("không có script"));
    }
}
