//! Installed packages and their running processes.

use std::collections::{HashMap, HashSet};

use serde::Serialize;

use crate::adb::Adb;

#[derive(Debug, PartialEq, Serialize)]
pub struct App {
    package: String,
    /// Installed by the user, as opposed to shipped with the system.
    user: bool,
    foreground: bool,
    pids: Vec<u32>,
}

pub fn list(adb: &Adb, serial: &str) -> Result<Vec<App>, String> {
    let out = adb.shell(
        serial,
        "pm list packages -3 && echo == && pm list packages && echo == && ps -A -o PID,NAME && echo == && \
         dumpsys activity activities | grep ResumedActivity; true",
    )?;
    parse(&out).ok_or_else(|| format!("Không đọc được danh sách app:\n{out}"))
}

pub fn launch(adb: &Adb, serial: &str, package: &str) -> Result<(), String> {
    check_package(package)?;
    let out = adb.shell(serial, &format!("monkey -p {package} -c android.intent.category.LAUNCHER 1 2>&1"))?;
    if out.contains("No activities found") {
        return Err(format!("{package} không có màn hình để mở"));
    }
    Ok(())
}

pub fn stop(adb: &Adb, serial: &str, package: &str) -> Result<(), String> {
    check_package(package)?;
    adb.shell(serial, &format!("am force-stop {package}")).map(drop)
}

/// Package names reach the device shell, so nothing but their own alphabet may pass.
fn check_package(package: &str) -> Result<(), String> {
    let valid = package.starts_with(|c: char| c.is_ascii_alphabetic())
        && package.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'_');
    valid.then_some(()).ok_or_else(|| format!("Tên package không hợp lệ: {package}"))
}

fn parse(out: &str) -> Option<Vec<App>> {
    let out = out.replace('\r', "");
    let mut sections = out.split("==\n");
    let packages = |section: &str| -> Vec<String> {
        section.lines().filter_map(|l| l.strip_prefix("package:")).map(|p| p.trim().to_string()).collect()
    };
    let user: HashSet<_> = packages(sections.next()?).into_iter().collect();
    let all = packages(sections.next()?);

    let mut pids: HashMap<&str, Vec<u32>> = HashMap::new();
    for line in sections.next()?.lines() {
        if let Some((pid, name)) = line.trim().split_once(' ')
            && let Ok(pid) = pid.parse()
        {
            // Secondary processes are named "package:process".
            let package = name.trim().split(':').next().unwrap_or_default();
            pids.entry(package).or_default().push(pid);
        }
    }
    // ActivityRecord{6c1 u0 com.example/.MainActivity t12}
    let foreground = sections
        .next()
        .and_then(|s| s.split_whitespace().find_map(|word| word.split_once('/')))
        .map(|(package, _)| package);

    let mut apps: Vec<App> = all
        .into_iter()
        .map(|package| App {
            user: user.contains(&package),
            foreground: foreground == Some(package.as_str()),
            pids: pids.remove(package.as_str()).unwrap_or_default(),
            package,
        })
        .collect();
    apps.sort_by(|a, b| {
        (b.foreground, !b.pids.is_empty(), &a.package).cmp(&(a.foreground, !a.pids.is_empty(), &b.package))
    });
    Some(apps)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn combines_packages_and_processes() {
        let out = "package:com.b\n==\npackage:com.b\npackage:com.a\npackage:com.c\n==\n  PID NAME\n    1 init\n\
            \x20 20 com.a\n  21 com.c:push\n  22 com.c\n==\n\
            \x20 mResumedActivity: ActivityRecord{6c1 u0 com.c/.Main t12}\n";
        let app = |package: &str, user, foreground, pids: &[u32]| App {
            package: package.into(),
            user,
            foreground,
            pids: pids.to_vec(),
        };
        assert_eq!(
            parse(out).unwrap(),
            [app("com.c", false, true, &[21, 22]), app("com.a", false, false, &[20]), app("com.b", true, false, &[])]
        );
        assert!(parse("error").is_none());
    }

    #[test]
    fn rejects_shell_syntax_in_package() {
        assert!(check_package("com.example.app_2").is_ok());
        for bad in ["", "-3", "a;reboot", "a b", "$(id)", "a\nb"] {
            assert!(check_package(bad).is_err(), "{bad}");
        }
    }
}
