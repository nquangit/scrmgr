//! Every process on the device, native ones included.

use std::{thread::sleep, time::Duration};

use serde::Serialize;

use crate::{adb::Adb, frida::as_root};

#[derive(Debug, PartialEq, Serialize)]
pub struct Process {
    pid: u32,
    user: String,
    name: String,
}

pub fn list(adb: &Adb, serial: &str) -> Result<Vec<Process>, String> {
    Ok(parse(&adb.shell(serial, "ps -A -o PID,USER,NAME")?))
}

/// `name` guards against the pid having been reused since the list was shown.
pub fn kill(adb: &Adb, serial: &str, pid: u32, name: &str) -> Result<(), String> {
    let is_running = || Ok::<_, String>(list(adb, serial)?.iter().any(|p| p.pid == pid && p.name == name));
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

fn parse(ps: &str) -> Vec<Process> {
    ps.lines()
        .filter_map(|line| {
            let (pid, rest) = line.trim().split_once(char::is_whitespace)?;
            let (user, name) = rest.trim_start().split_once(char::is_whitespace)?;
            let name = name.trim();
            // Kernel threads cannot be killed and would bury everything else.
            (!name.starts_with('[')).then_some(Process { pid: pid.parse().ok()?, user: user.into(), name: name.into() })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_processes_without_kernel_threads() {
        let ps = "  PID USER         NAME\n    1 root         init\n    2 root         [kthreadd]\n\
            \x20 77 u0_a12       com.example.app:push  \r\n  88 shell        a b\n";
        let process = |pid, user: &str, name: &str| Process { pid, user: user.into(), name: name.into() };
        assert_eq!(
            parse(ps),
            [process(1, "root", "init"), process(77, "u0_a12", "com.example.app:push"), process(88, "shell", "a b")]
        );
    }
}
