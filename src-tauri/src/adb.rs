use std::{
    path::PathBuf,
    process::{Command, Stdio},
    thread::sleep,
    time::Duration,
};

use serde::Serialize;

#[cfg(windows)]
pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Debug, PartialEq, Serialize)]
pub struct Device {
    pub serial: String,
    /// As reported by adb: "device", "unauthorized", "offline"...
    pub state: String,
    pub model: String,
    pub wifi: bool,
}

pub struct Adb {
    pub dir: PathBuf,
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
        let out = self
            .command(args)
            .output()
            .map_err(|e| format!("Không chạy được adb: {e}"))?;
        let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if out.status.success() {
            return Ok(stdout);
        }
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        Err(if stderr.is_empty() { stdout } else { stderr })
    }

    /// Runs a script in the device shell. Callers must validate every value they put in it.
    pub fn shell(&self, serial: &str, script: &str) -> Result<String, String> {
        self.run(&["-s", serial, "shell", script])
    }

    pub fn devices(&self) -> Result<Vec<Device>, String> {
        Ok(parse_devices(&self.run(&["devices", "-l"])?))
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
        let route = self.run(&["-s", serial, "shell", "ip", "route"])?;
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
            })
        })
        .collect()
}

/// Accepts `host` or `host:port`. Rejects anything adb could read as an option.
fn parse_address(input: &str, default_port: Option<u16>) -> Result<String, String> {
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
