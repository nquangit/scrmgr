//! The device-wide HTTP proxy, pointed at an intercepting proxy such as Burp.

use std::{
    net::{TcpStream, ToSocketAddrs},
    time::Duration,
};

use serde::Serialize;

use crate::adb::{parse_address, Adb};

#[derive(Serialize)]
pub struct Status {
    address: Option<String>,
    /// A loopback address leads nowhere once adb stops carrying the port to this computer,
    /// which happens when the cable is unplugged. The device is then offline.
    broken: bool,
}

pub fn status(adb: &Adb, serial: &str) -> Result<Status, String> {
    let address = read(adb, serial)?;
    let broken = match address.as_deref().and_then(local_port) {
        Some(port) => !has_reverse(&adb.run(&["-s", serial, "reverse", "--list"])?, port),
        None => false,
    };
    Ok(Status { address, broken })
}

/// A proxy on this computer's loopback is reached through adb, so the device needs no shared network.
pub fn enable(adb: &Adb, serial: &str, address: &str) -> Result<(), String> {
    let address = parse_address(address, Some(8080)).map_err(|_| "Địa chỉ proxy phải có dạng 127.0.0.1:8080")?;
    // The device would lose its network if nothing answered there.
    let listening = address.to_socket_addrs().is_ok_and(|mut addresses| {
        addresses.any(|a| TcpStream::connect_timeout(&a, Duration::from_secs(2)).is_ok())
    });
    if !listening {
        return Err(format!("Không có proxy nào đang chạy ở {address}. Hãy mở Burp trước."));
    }

    let Some(port) = local_port(&address) else { return write(adb, serial, &address) };
    let port = format!("tcp:{port}");
    adb.run(&["-s", serial, "reverse", &port, &port])
        .map_err(|e| format!("Không nối được cổng proxy qua adb: {e}"))?;
    write(adb, serial, &port.replace("tcp:", "127.0.0.1:")).inspect_err(|_| remove_reverse(adb, serial, &port))
}

pub fn disable(adb: &Adb, serial: &str) -> Result<(), String> {
    let previous = read(adb, serial)?;
    // Deleting the setting would leave the proxy active until the device restarts.
    write(adb, serial, ":0")?;
    if let Some(port) = previous.as_deref().and_then(local_port) {
        remove_reverse(adb, serial, &format!("tcp:{port}"));
    }
    Ok(())
}

fn remove_reverse(adb: &Adb, serial: &str, port: &str) {
    let _ = adb.run(&["-s", serial, "reverse", "--remove", port]);
}

fn read(adb: &Adb, serial: &str) -> Result<Option<String>, String> {
    adb.shell(serial, "settings get global http_proxy").map(|out| parse(&out))
}

/// `value` must be ":0" or come from `parse_address`, because it reaches the device shell.
fn write(adb: &Adb, serial: &str, value: &str) -> Result<(), String> {
    let out = adb.shell(serial, &format!("settings put global http_proxy {value} 2>&1"))?;
    // Some phones refuse without a failing exit code.
    if read(adb, serial)? == parse(value) {
        return Ok(());
    }
    Err(format!("Điện thoại không cho đổi proxy. Máy Xiaomi cần bật thêm Gỡ lỗi USB (Cài đặt bảo mật).\n{out}"))
}

fn parse(setting: &str) -> Option<String> {
    let setting = setting.trim();
    (!matches!(setting, "" | "null" | ":0")).then(|| setting.into())
}

fn local_port(address: &str) -> Option<u16> {
    let (host, port) = address.split_once(':')?;
    matches!(host, "127.0.0.1" | "localhost").then(|| port.parse().ok())?
}

/// Lines look like "UsbFfs tcp:8080 tcp:8080", with the port on the device first.
fn has_reverse(list: &str, port: u16) -> bool {
    let port = format!("tcp:{port}");
    list.lines().any(|line| line.split_whitespace().nth(1) == Some(&port))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_proxy_setting() {
        assert_eq!(parse("127.0.0.1:8080\r\n").as_deref(), Some("127.0.0.1:8080"));
        assert!(["", "null\n", ":0"].iter().all(|off| parse(off).is_none()));
    }

    #[test]
    fn only_loopback_goes_through_adb() {
        assert_eq!(local_port("127.0.0.1:8080"), Some(8080));
        assert_eq!(local_port("localhost:8081"), Some(8081));
        assert_eq!(local_port("10.0.0.2:8080"), None);
    }

    #[test]
    fn finds_the_port_on_the_device_side() {
        let list = "UsbFfs tcp:8080 tcp:9090\nUsbFfs localabstract:x tcp:8081\n";
        assert!(has_reverse(list, 8080));
        assert!(!has_reverse(list, 9090) && !has_reverse(list, 8081) && !has_reverse(list, 808) && !has_reverse("", 8080));
    }
}
