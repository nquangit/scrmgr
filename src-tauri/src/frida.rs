//! Downloads, installs, starts and stops frida-server in /data/local/tmp, and runs Frida projects.

use std::{
    io::{Read, Write},
    path::Path,
    process::{Command, Stdio},
    thread::sleep,
    time::Duration,
};

use serde::Serialize;
use sha2::{Digest, Sha256};
use ureq::ResponseExt;

use crate::{adb::Adb, apps::check_package};

const DIR: &str = "/data/local/tmp";
const PREFIX: &str = "frida-server";
const RELEASES: &str = "https://github.com/frida/frida/releases";
const MAX_DOWNLOAD: u64 = 200 << 20;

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

/// Installs `version`, or the latest release when it is empty. Returns a message for the user.
/// `progress` receives the percentage downloaded.
pub fn install(adb: &Adb, serial: &str, version: &str, progress: impl Fn(u8)) -> Result<String, String> {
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

    let version = if version.is_empty() { latest_version()? } else { version.to_string() };
    let file = format!("{PREFIX}-{version}-android-{arch}");
    if status(adb, serial)?.installed.contains(&file) {
        return Ok(format!("{file} đã có sẵn trên thiết bị."));
    }

    // The release page, because the GitHub API allows only 60 calls per hour and IP address,
    // which people behind a shared VPN use up quickly.
    let page = download(&format!("{RELEASES}/expanded_assets/{version}"), |_| {})
        .map_err(|e| format!("Không tìm thấy bản Frida {version}: {e}"))?;
    let digest = find_digest(&String::from_utf8_lossy(&page), &format!("{file}.xz"))
        .ok_or_else(|| format!("Bản {version} không có file cho {arch}"))?;
    let packed = download(&format!("{RELEASES}/download/{version}/{file}.xz"), progress)?;
    if digest.as_ref().is_some_and(|expected| *expected != sha256(&packed)) {
        return Err("File tải về sai SHA-256, đã huỷ".into());
    }
    let mut binary = Vec::new();
    lzma_rust2::XzReader::new(packed.as_slice(), true)
        .take(MAX_DOWNLOAD)
        .read_to_end(&mut binary)
        .map_err(|e| format!("Không giải nén được: {e}"))?;
    push(adb, serial, &binary, &file)?;
    Ok(match digest {
        Some(_) => format!("Đã cài {file}, khớp SHA-256."),
        None => format!("Đã cài {file}. GitHub không có SHA-256 của bản này để đối chiếu."),
    })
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

/// Opens a terminal with the project's own `npm run dev`, which ends in the Frida prompt.
/// Attaches to the running app, or restarts it when `attach` is false.
pub fn run_project(adb: &Adb, serial: &str, package: &str, attach: bool, project: &str) -> Result<(), String> {
    check_target(serial, package)?;
    let project = Path::new(project);
    // A relative path would depend on where the app was started.
    if !project.is_absolute() || !project.join("package.json").is_file() {
        return Err(format!("Không có package.json trong {}", project.display()));
    }
    let pid = if attach { Some(main_pid(adb, serial, package)?.to_string()) } else { None };
    let target = pid.as_deref().map_or(["-f", package], |pid| ["-p", pid]);
    open_terminal(project, &["npm", "run", "dev", "--", "-D", serial, target[0], target[1]])
}

/// Restarts the app with one of the scripts built from `agents`, in a terminal.
pub fn run_bypass(adb: &Adb, serial: &str, package: &str, script: &str) -> Result<(), String> {
    check_target(serial, package)?;
    if !["bypass-ssl", "bypass-root", "bypass-ssl-root"].contains(&script) {
        return Err(format!("Không có script {script}"));
    }
    open_terminal(&adb.dir, &["frida", "-D", serial, "-f", package, "-l", &format!("frida-{script}.js")])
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

/// `command` must be safe for cmd to interpret.
fn open_terminal(dir: &Path, command: &[&str]) -> Result<(), String> {
    // Tauri's resource folder may have this prefix, which cmd does not accept as its folder.
    let dir = dir.to_str().map_or(dir, |path| Path::new(path.strip_prefix(r"\\?\").unwrap_or(path)));
    let mut cmd = Command::new("cmd");
    // `start` gives the window its own keyboard and screen, whatever this app's output is.
    // /k keeps the window open, so that an error can be read.
    cmd.args(["/c", "start", "cmd", "/k"])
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

fn get(url: &str) -> Result<ureq::http::Response<ureq::Body>, String> {
    let agent: ureq::Agent =
        ureq::Agent::config_builder().timeout_global(Some(Duration::from_secs(600))).build().into();
    agent.get(url).header("User-Agent", "scrcpy-manager").call().map_err(|e| e.to_string())
}

fn download(url: &str, progress: impl Fn(u8)) -> Result<Vec<u8>, String> {
    let mut response = get(url)?;
    let total: Option<u64> = response.headers().get("content-length").and_then(|v| v.to_str().ok()?.parse().ok());
    let mut reader = response.body_mut().with_config().limit(MAX_DOWNLOAD).reader();
    let mut data = Vec::new();
    let mut last = None;
    while reader.by_ref().take(256 << 10).read_to_end(&mut data).map_err(|e| e.to_string())? > 0 {
        let percent = total.filter(|t| *t > 0).map(|t| (data.len() as u64 * 100 / t).min(100) as u8);
        if let Some(percent) = percent.filter(|_| percent != last) {
            progress(percent);
            last = Some(percent);
        }
    }
    Ok(data)
}

/// ".../releases/latest" redirects to ".../releases/tag/VERSION".
fn latest_version() -> Result<String, String> {
    let response = get(&format!("{RELEASES}/latest"))?;
    let version = response.get_uri().path().rsplit('/').next().unwrap_or_default();
    if is_version(version) { Ok(version.into()) } else { Err("Không đọc được bản Frida mới nhất".into()) }
}

/// `None` if the page does not list `asset`, `Some(None)` if it has no digest, as for older releases.
fn find_digest(page: &str, asset: &str) -> Option<Option<String>> {
    let (_, rest) = page.split_once(&format!(">{asset}<"))?;
    let item = rest.split("</li>").next()?;
    let digest = item.split_once("sha256:").and_then(|(_, hex)| hex.get(..64));
    Some(digest.filter(|d| d.bytes().all(|b| b.is_ascii_hexdigit())).map(String::from))
}

fn sha256(data: &[u8]) -> String {
    format!("{:x}", Sha256::digest(data))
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
    fn finds_digest_of_the_right_asset() {
        let hex = "ab".repeat(32);
        let page = format!(
            "<li><span>server-arm64.xz</span><span>sha256:{hex}</span></li>\
             <li><span>server-x86.xz</span></li><li><span>other</span>sha256:{}</li>",
            "cd".repeat(32)
        );
        assert_eq!(find_digest(&page, "server-arm64.xz"), Some(Some(hex)));
        assert_eq!(find_digest(&page, "server-x86.xz"), Some(None));
        assert_eq!(find_digest(&page, "server-arm.xz"), None);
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
        let project = std::env::temp_dir();
        let project = project.to_str().unwrap();
        for (serial, package) in [("a&calc", "com.test"), ("a b", "com.test"), ("a%PATH%", "com.test"), ("a", "com.test&calc")] {
            let error = run_project(&adb, serial, package, false, project).unwrap_err();
            assert!(!error.contains("package.json"), "{error}");
        }
        assert!(run_project(&adb, "192.168.0.2:5555", "com.test", false, "relative").unwrap_err().contains("package.json"));
    }
}
