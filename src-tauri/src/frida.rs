//! Downloads, installs, starts and stops frida-server in /data/local/tmp.

use std::{
    io::{Read, Write},
    process::{Command, Stdio},
    thread::sleep,
    time::Duration,
};

use serde::Serialize;
use sha2::{Digest, Sha256};

use crate::adb::Adb;

const DIR: &str = "/data/local/tmp";
const PREFIX: &str = "frida-server";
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

/// Installs `version`, or the latest release when it is empty. Returns the file name.
pub fn install(adb: &Adb, serial: &str, version: &str) -> Result<String, String> {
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

    let release = if version.is_empty() { "latest".to_string() } else { format!("tags/{version}") };
    let release: serde_json::Value = serde_json::from_slice(
        &download(&format!("https://api.github.com/repos/frida/frida/releases/{release}"))
            .map_err(|e| format!("Không tìm thấy bản Frida này: {e}"))?,
    )
    .map_err(|e| e.to_string())?;
    let version = release["tag_name"].as_str().filter(|v| is_version(v)).ok_or("GitHub trả về dữ liệu lạ")?;
    let file = format!("{PREFIX}-{version}-android-{arch}");
    if status(adb, serial)?.installed.contains(&file) {
        return Ok(file);
    }

    let asset = release["assets"]
        .as_array()
        .and_then(|assets| assets.iter().find(|a| a["name"] == format!("{file}.xz")))
        .ok_or_else(|| format!("Bản {version} không có file cho {arch}"))?;
    let packed = download(&format!("https://github.com/frida/frida/releases/download/{version}/{file}.xz"))?;
    // GitHub has no digest for older releases; those rely on HTTPS alone.
    if let Some(digest) = asset["digest"].as_str()
        && digest != format!("sha256:{}", sha256(&packed))
    {
        return Err("File tải về sai SHA-256, đã huỷ".into());
    }
    let mut binary = Vec::new();
    lzma_rust2::XzReader::new(packed.as_slice(), true)
        .take(MAX_DOWNLOAD)
        .read_to_end(&mut binary)
        .map_err(|e| format!("Không giải nén được: {e}"))?;
    push(adb, serial, &binary, &file)?;
    Ok(file)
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

/// `command` must not contain quotes. On emulators adbd itself may be root, with no `su` around.
fn as_root(adb: &Adb, serial: &str, command: &str) -> Result<String, String> {
    adb.shell(serial, &format!("if [ $(id -u) = 0 ]; then {command}; else su -c '{command}'; fi 2>&1"))
        .map_err(|e| format!("Cần quyền root trên thiết bị\n{e}"))
}

/// Streams over stdin, so nothing is written to the computer's disk.
fn push(adb: &Adb, serial: &str, binary: &[u8], file: &str) -> Result<(), String> {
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

fn download(url: &str) -> Result<Vec<u8>, String> {
    let agent: ureq::Agent =
        ureq::Agent::config_builder().timeout_global(Some(Duration::from_secs(600))).build().into();
    agent
        .get(url)
        .header("User-Agent", "scrcpy-manager")
        .call()
        .and_then(|mut response| response.body_mut().with_config().limit(MAX_DOWNLOAD).read_to_vec())
        .map_err(|e| e.to_string())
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
    fn accepts_only_plain_names() {
        assert!(is_server_file("frida-server-17.4.4-android-arm64"));
        for bad in ["frida-server;id", "frida-server'", "frida-server a", "../frida-server", "x", "frida-server-1.part"] {
            assert!(!is_server_file(bad), "{bad}");
        }
        assert!(is_version("17.32.3"));
        assert!(!is_version("latest") && !is_version("") && !is_version("1/../2"));
    }
}
