use std::{
    collections::HashMap,
    io::{self, Read},
    path::PathBuf,
    process::{Command, Output, Stdio},
    sync::{
        Arc, Mutex,
        mpsc::{Receiver, channel},
    },
    thread::{self, sleep},
    time::Duration,
};

use serde::Serialize;

#[cfg(windows)]
pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Long enough for the phone's root prompt and for reading the names of its apps.
const SHELL_LIMIT: Duration = Duration::from_secs(60);

#[derive(Debug, PartialEq, Serialize)]
pub struct Device {
    pub serial: String,
    /// As reported by adb: "device", "unauthorized", "offline"...
    pub state: String,
    pub model: String,
    pub wifi: bool,
    /// The device's own serial number, the same over USB and Wi-Fi. `None` until it has been read.
    pub id: Option<String>,
}

pub struct Adb {
    pub dir: PathBuf,
    /// Device ids by adb serial, `None` while one is being read.
    pub ids: Arc<Mutex<HashMap<String, Option<String>>>>,
}

impl Adb {
    pub fn command(&self, args: &[&str]) -> Command {
        let mut cmd = Command::new(self.dir.join(format!("adb{}", std::env::consts::EXE_SUFFIX)));
        cmd.args(args).stdin(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        cmd
    }

    pub fn run(&self, args: &[&str]) -> Result<String, String> {
        Self::finish(self.command(args).output())
    }

    fn finish(out: io::Result<Output>) -> Result<String, String> {
        let out = out.map_err(|e| match e.kind() {
            io::ErrorKind::TimedOut => "Điện thoại không trả lời. Kiểm tra cáp hoặc Wi-Fi rồi thử lại.".into(),
            _ => format!("Không chạy được adb: {e}"),
        })?;
        let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if out.status.success() {
            return Ok(stdout);
        }
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        Err(if stderr.is_empty() { stdout } else { stderr })
    }

    /// Runs a short script in the device shell. Callers must validate every value they put in it.
    pub fn shell(&self, serial: &str, script: &str) -> Result<String, String> {
        Self::finish(output_within(self.command(&["-s", serial, "shell", script]), SHELL_LIMIT))
    }

    pub fn devices(&self) -> Result<Vec<Device>, String> {
        let mut devices = parse_devices(&self.run(&["devices", "-l"])?);
        let mut ids = self.ids.lock().unwrap();
        // An address may belong to another device the next time it connects.
        ids.retain(|serial, _| devices.iter().any(|d| d.serial == *serial && d.state == "device"));
        for device in devices.iter_mut().filter(|d| d.state == "device") {
            match ids.get(&device.serial) {
                Some(id) => device.id = id.clone(),
                None => {
                    ids.insert(device.serial.clone(), None);
                    self.read_id(device.serial.clone());
                }
            }
        }
        Ok(devices)
    }

    /// Runs in the background, because a device that does not answer must not hold up the list.
    fn read_id(&self, serial: String) {
        let ids = self.ids.clone();
        let command = self.command(&["-s", &serial, "shell", "getprop ro.serialno"]);
        thread::spawn(move || {
            let out = output_within(command, SHELL_LIMIT).ok().filter(|out| out.status.success());
            let mut ids = ids.lock().unwrap();
            match out {
                Some(out) => {
                    if let Some(id) = ids.get_mut(&serial) {
                        *id = parse_id(&String::from_utf8_lossy(&out.stdout));
                    }
                }
                // Read again on the next poll.
                None => drop(ids.remove(&serial)),
            }
        });
    }

    pub fn connect(&self, address: &str) -> Result<(), String> {
        let address = parse_address(address, Some(5555))?;
        // adb exits with 0 even when it could not connect.
        let out = self.run(&["connect", &address])?;
        if out.starts_with("connected to") || out.starts_with("already connected to") {
            Ok(())
        } else {
            Err(out)
        }
    }

    pub fn pair(&self, address: &str, code: &str) -> Result<(), String> {
        let address = parse_address(address, None)?;
        if code.len() != 6 || !code.bytes().all(|b| b.is_ascii_digit()) {
            return Err("Mã ghép nối phải gồm 6 chữ số".into());
        }
        let out = self.run(&["pair", &address, code])?;
        if out.contains("Successfully paired") {
            Ok(())
        } else {
            Err(out)
        }
    }

    /// Switches a USB device to TCP/IP mode and connects to it.
    pub fn enable_wifi(&self, serial: &str) -> Result<String, String> {
        let route = self.shell(serial, "ip route")?;
        let ip = parse_wifi_ip(&route).ok_or("Thiết bị chưa kết nối Wi-Fi")?;
        self.run(&["-s", serial, "tcpip", "5555"])?;
        // adbd restarts on the device, which takes a moment.
        let mut result = Ok(());
        for _ in 0..5 {
            sleep(Duration::from_secs(1));
            result = self.connect(&ip);
            if result.is_ok() {
                break;
            }
        }
        result.map(|()| ip)
    }

    /// Closes every way to reach adb over the network. The phone then needs its cable.
    pub fn disable_wifi(&self, serial: &str) -> Result<(), String> {
        let tls = serial.contains("._adb-tls-connect.");
        // Android 11+ wireless debugging. Turning it off ends the connection that asked for it.
        if self.shell(serial, "settings get global adb_wifi_enabled")? == "1" {
            let off = self.shell(serial, "settings put global adb_wifi_enabled 0");
            if tls {
                return Ok(());
            }
            off?;
        }
        self.run(&["-s", serial, "usb"])?;
        if serial.contains(':') {
            return Ok(());
        }
        // adbd restarts on the device, which takes a moment.
        let mut port = Err("Không đọc lại được trạng thái sau khi tắt".into());
        for _ in 0..5 {
            sleep(Duration::from_secs(1));
            port = self.shell(serial, "getprop service.adb.tcp.port");
            if port.is_ok() {
                break;
            }
        }
        match port?.parse::<i32>() {
            Ok(port) if port > 0 => Err(format!("Điện thoại vẫn mở adb ở cổng {port}")),
            _ => Ok(()),
        }
    }
}

/// Like `Command::output`, but gives up on a phone that does not answer, such as one that left the Wi-Fi.
fn output_within(mut command: Command, limit: Duration) -> io::Result<Output> {
    let mut child = command.stdout(Stdio::piped()).stderr(Stdio::piped()).spawn()?;
    let stdout = read_all(child.stdout.take().unwrap());
    let stderr = read_all(child.stderr.take().unwrap());
    // Both pipes end when the process does.
    match stdout.recv_timeout(limit).and_then(|out| Ok((out, stderr.recv_timeout(limit)?))) {
        Ok((stdout, stderr)) => Ok(Output { status: child.wait()?, stdout, stderr }),
        Err(_) => {
            child.kill()?;
            child.wait()?;
            Err(io::ErrorKind::TimedOut.into())
        }
    }
}

fn read_all(mut pipe: impl Read + Send + 'static) -> Receiver<Vec<u8>> {
    let (sender, receiver) = channel();
    thread::spawn(move || {
        let mut bytes = Vec::new();
        let _ = pipe.read_to_end(&mut bytes);
        let _ = sender.send(bytes);
    });
    receiver
}

fn parse_devices(out: &str) -> Vec<Device> {
    out.lines()
        .skip_while(|l| !l.starts_with("List of devices"))
        .skip(1)
        .filter_map(|line| {
            let (serial, rest) = line.split_once(char::is_whitespace)?;
            let state = rest.split_whitespace().next()?;
            let model = rest
                .split_whitespace()
                .find_map(|f| f.strip_prefix("model:"))
                .unwrap_or(serial);
            Some(Device {
                serial: serial.into(),
                state: state.into(),
                model: model.replace('_', " "),
                wifi: serial.contains(':') || serial.contains("._adb-tls-connect."),
                id: None,
            })
        })
        .collect()
}

/// Cheap devices ship with placeholders, which would make different devices look the same.
fn parse_id(out: &str) -> Option<String> {
    let id = out.trim();
    (!matches!(id, "" | "unknown" | "0123456789ABCDEF")).then(|| id.into())
}

/// Accepts `host` or `host:port`. Rejects anything adb could read as an option.
pub fn parse_address(input: &str, default_port: Option<u16>) -> Result<String, String> {
    let invalid = || "Địa chỉ phải có dạng 192.168.1.10:5555".to_string();
    let input = input.trim();
    let (host, port) = match input.split_once(':') {
        Some((host, port)) => (host, port.parse().map_err(|_| invalid())?),
        None => (input, default_port.ok_or_else(invalid)?),
    };
    let valid_host = host.starts_with(|c: char| c.is_ascii_alphanumeric())
        && host.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-');
    if !valid_host || port == 0 {
        return Err(invalid());
    }
    Ok(format!("{host}:{port}"))
}

/// Reads the address from a line like "192.168.1.0/24 dev wlan0 ... src 192.168.1.5".
fn parse_wifi_ip(route: &str) -> Option<String> {
    let line = route.lines().find(|l| l.contains("dev wlan"))?;
    let mut words = line.split_whitespace().skip_while(|w| *w != "src");
    words.nth(1).map(String::from)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[cfg(windows)]
    fn gives_up_on_a_command_that_does_not_end() {
        let command = |seconds: &str| {
            let mut command = Command::new("ping");
            command.args(["-n", seconds, "127.0.0.1"]);
            command
        };
        let out = output_within(command("1"), Duration::from_secs(10)).unwrap();
        assert!(out.status.success() && !out.stdout.is_empty());
        let started = std::time::Instant::now();
        let error = output_within(command("20"), Duration::from_millis(300)).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::TimedOut);
        assert!(started.elapsed() < Duration::from_secs(10));
    }

    #[test]
    fn ignores_placeholder_ids() {
        assert_eq!(parse_id("serial1\r\n").as_deref(), Some("serial1"));
        assert!(["", "unknown\n", "0123456789ABCDEF"].iter().all(|out| parse_id(out).is_none()));
    }

    #[test]
    fn parses_device_list() {
        let out = "* daemon started successfully\nList of devices attached\n\
            serial1 device product:phone model:Test_Phone device:phone transport_id:1\n\
            192.168.1.5:5555       offline\n\
            adb-X-y._adb-tls-connect._tcp device model:Test_Tablet\n\
            abc\tunauthorized usb:1-1\n\n";
        let devices = parse_devices(out);
        let summary: Vec<_> = devices
            .iter()
            .map(|d| (d.serial.as_str(), d.state.as_str(), d.model.as_str(), d.wifi))
            .collect();
        assert_eq!(
            summary,
            [
                ("serial1", "device", "Test Phone", false),
                ("192.168.1.5:5555", "offline", "192.168.1.5:5555", true),
                ("adb-X-y._adb-tls-connect._tcp", "device", "Test Tablet", true),
                ("abc", "unauthorized", "abc", false),
            ]
        );
    }

    #[test]
    fn validates_addresses() {
        assert_eq!(parse_address(" 10.0.0.2 ", Some(5555)).unwrap(), "10.0.0.2:5555");
        assert_eq!(parse_address("10.0.0.2:37099", None).unwrap(), "10.0.0.2:37099");
        for bad in ["", "-s", "-a:5555", "10.0.0.2:", "10.0.0.2:0", "10.0.0.2:99999", "a b", "10.0.0.2;ls"] {
            assert!(parse_address(bad, Some(5555)).is_err(), "{bad}");
        }
        assert!(parse_address("10.0.0.2", None).is_err());
    }

    #[test]
    fn finds_wifi_ip() {
        let route = "10.1.0.0/16 dev rmnet0 proto kernel src 10.1.2.3\n\
            192.168.1.0/24 dev wlan0 proto kernel scope link src 192.168.1.5\n";
        assert_eq!(parse_wifi_ip(route).as_deref(), Some("192.168.1.5"));
        assert_eq!(parse_wifi_ip("10.1.0.0/16 dev rmnet0 src 10.1.2.3"), None);
    }
}
