//! Installed packages and their running processes.

use std::{
    collections::{HashMap, HashSet},
    fs::{self, File},
    io::{self, ErrorKind, Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
};

use serde::Serialize;

use crate::{adb::Adb, frida::as_root, session::SERVER_VERSION};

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

pub fn names(adb: &Adb, serial: &str) -> Result<HashMap<String, String>, String> {
    static NEXT_JAR: AtomicU64 = AtomicU64::new(0);
    // The server removes its jar before listing apps.
    let jar = format!("/data/local/tmp/scrcpy-manager-apps-{}-{}.jar", std::process::id(), NEXT_JAR.fetch_add(1, Ordering::Relaxed));
    let local = adb.dir.join("scrcpy-server");
    let result = adb.run(&["-s", serial, "push", &local.to_string_lossy(), &jar]).and_then(|_| {
        adb.shell(serial, &format!("CLASSPATH={jar} app_process / com.genymobile.scrcpy.Server {SERVER_VERSION} list_apps=true 2>&1"))
    });
    let cleanup = adb.shell(serial, &format!("rm -f {jar}"));
    let names = parse_names(&result?)?;
    cleanup?;
    Ok(names)
}

fn parse_names(out: &str) -> Result<HashMap<String, String>, String> {
    const COLUMN: usize = 30;
    let mut lines = out.lines();
    if !lines.any(|line| matches!(line, "[server] List of apps:" | "List of apps:")) {
        return Err(format!("Không đọc được tên app:\n{out}"));
    }
    let indent = " ".repeat(COLUMN + 4);
    let mut lines = lines.filter(|line| !line.starts_with("[server]")).peekable();
    let mut names = HashMap::new();
    while let Some(line) = lines.next() {
        let Some(label) = line.strip_prefix(" * ").or_else(|| line.strip_prefix(" - ")) else { continue };
        // Java measures the label column in UTF-16 code units.
        let (label, package) = if label.encode_utf16().count() >= COLUMN
            && let Some(package) = lines.peek().and_then(|line| line.strip_prefix(&indent))
        {
            lines.next();
            (label, package)
        } else if let Some((label, package)) = label.rsplit_once(' ')
            && label.encode_utf16().count() == COLUMN
        {
            (label, package)
        } else {
            continue;
        };
        if check_package(package).is_ok() {
            names.insert(package.to_owned(), label.trim_end_matches(' ').to_owned());
        }
    }
    Ok(names)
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

/// Saves the private folder of an app as a tar file. Returns whether every file could be read.
pub fn pull_data(adb: &Adb, serial: &str, package: &str, downloads: &Path) -> Result<(PathBuf, bool), String> {
    check_package(package)?;
    as_root(adb, serial, &format!("ls -d /data/data/{package}"))?;
    let (path, mut file) = create_file(downloads, &format!("{package}-data"), "tar")?;
    let result = (|| {
        // `adb shell` on Windows changes line endings. `exec-out` does not, but hides the exit code
        // and would also end quietly when the cable is pulled, so the script reports the code itself.
        let script = format!("tar -C /data/data -cf - {package} 2>/dev/null; echo {END_MARK}$?");
        let script = format!("if [ $(id -u) = 0 ]; then {script}; else su -c '{script}'; fi");
        let output = file.try_clone().map_err(|e| e.to_string())?;
        let status = adb.command(&["-s", serial, "exec-out", &script]).stdout(output).status();
        status.map_err(|e| format!("Không chạy được adb: {e}"))?;
        cut_end_mark(&mut file).map_err(|e| format!("Không lấy được đủ dữ liệu của {package}: {e}"))
    })();
    match result {
        Ok(code) => Ok((path, code == 0)),
        Err(error) => {
            drop(file);
            let _ = fs::remove_file(&path);
            Err(error)
        }
    }
}

const END_MARK: &str = "scrcpy-manager-end:";

/// Removes the mark from the end of the file and returns the exit code in it.
fn cut_end_mark(file: &mut File) -> io::Result<i32> {
    let length = file.seek(SeekFrom::End(0))?;
    let start = length.saturating_sub(64);
    file.seek(SeekFrom::Start(start))?;
    let mut tail = Vec::new();
    file.read_to_end(&mut tail)?;
    let missing = || io::Error::other("kết nối bị ngắt giữa chừng");
    let at = tail.windows(END_MARK.len()).rposition(|bytes| bytes == END_MARK.as_bytes()).ok_or_else(missing)?;
    let code = str::from_utf8(&tail[at + END_MARK.len()..]).ok().and_then(|code| code.trim().parse().ok()).ok_or_else(missing)?;
    file.set_len(start + at as u64)?;
    Ok(code)
}

/// Saves what the phone shows as a PNG file, in the phone's own resolution.
pub fn screenshot(adb: &Adb, serial: &str, downloads: &Path) -> Result<PathBuf, String> {
    let time = adb.shell(serial, "date +%Y%m%d-%H%M%S")?;
    if !time.bytes().all(|b| b.is_ascii_digit() || b == b'-') {
        return Err(format!("Không đọc được giờ của điện thoại: {time}"));
    }
    let out = adb.command(&["-s", serial, "exec-out", "screencap -p"]).output();
    let out = out.map_err(|e| format!("Không chạy được adb: {e}"))?;
    // Phones with two displays print a warning first.
    let png = out.stdout.windows(8).position(|bytes| bytes == b"\x89PNG\r\n\x1a\n").map(|at| &out.stdout[at..]);
    let png = png.ok_or_else(|| {
        format!("Điện thoại không chụp được màn hình: {}", String::from_utf8_lossy(&[out.stdout.clone(), out.stderr].concat()).trim())
    })?;
    let (path, mut file) = create_file(downloads, &format!("Screenshot-{time}"), "png")?;
    file.write_all(png).map_err(|e| format!("Không ghi được {}: {e}", path.display()))?;
    Ok(path)
}

/// Adds a number to the name rather than overwrite a file.
pub fn create_file(directory: &Path, name: &str, extension: &str) -> Result<(PathBuf, File), String> {
    let mut path = directory.join(format!("{name}.{extension}"));
    for number in 2.. {
        match File::options().read(true).write(true).create_new(true).open(&path) {
            Ok(file) => return Ok((path, file)),
            Err(e) if e.kind() == ErrorKind::AlreadyExists => path = directory.join(format!("{name} ({number}).{extension}")),
            Err(e) => return Err(format!("Không tạo được {}: {e}", path.display())),
        }
    }
    unreachable!()
}

pub fn pull_apk(adb: &Adb, serial: &str, package: &str, downloads: &Path) -> Result<PathBuf, String> {
    check_package(package)?;
    let out = adb.shell(serial, &format!("pm path {package}"))?;
    let apks = package_apks(&out)?;
    let mut destination = downloads.join(package);
    for number in 2.. {
        match fs::create_dir(&destination) {
            Ok(()) => break,
            Err(e) if e.kind() == ErrorKind::AlreadyExists => {
                destination = downloads.join(format!("{package} ({number})"));
            }
            Err(e) => return Err(format!("Không tạo được thư mục {}: {e}", destination.display())),
        }
    }

    let result = (|| {
        for &(remote, name) in &apks {
            let local = destination.join(name);
            // Reserve names on disk so case-insensitive collisions cannot overwrite a split.
            File::create_new(&local).map_err(|e| format!("Không tạo được file {name}: {e}"))?;
            let local = local.to_str().ok_or("Đường dẫn lưu APK không hợp lệ")?;
            adb.run(&["-s", serial, "pull", remote, local]).map_err(|e| format!("Không lấy được {name}: {e}"))?;
        }
        let base = apks.iter().find(|(_, name)| *name == "base.apk").unwrap_or(&apks[0]);
        Ok(destination.join(base.1))
    })();
    if let Err(error) = result {
        return match fs::remove_dir_all(&destination) {
            Ok(()) => Err(error),
            Err(e) => Err(format!("{error}\nKhông xoá được thư mục {}: {e}", destination.display())),
        };
    }
    result
}

fn package_apks(out: &str) -> Result<Vec<(&str, &str)>, String> {
    let mut apks = Vec::new();
    for remote in out.lines().filter_map(|line| line.strip_prefix("package:")) {
        let name = remote.rsplit('/').next().unwrap();
        // Windows also reserves device names when they have an extension.
        let stem = name.split('.').next().unwrap().trim_end().to_ascii_uppercase();
        let reserved = matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
            || stem.strip_prefix("COM").or_else(|| stem.strip_prefix("LPT")).is_some_and(|n| {
                matches!(n, "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³")
            });
        if !remote.starts_with('/') || !name.ends_with(".apk") || reserved
            || name.contains(['\\', '/', ':', '<', '>', '"', '|', '?', '*']) || name.chars().any(char::is_control)
        {
            return Err(format!("Tên file APK không hợp lệ: {name:?}"));
        }
        apks.push((remote, name));
    }
    if apks.is_empty() {
        return Err("Không tìm thấy đường dẫn APK từ pm path".into());
    }
    Ok(apks)
}

fn is_split_install(paths: &[PathBuf]) -> bool {
    paths.len() > 1 && paths.iter().any(|path| path.file_name().is_some_and(|name| name.eq_ignore_ascii_case("base.apk")))
}

pub fn install(adb: &Adb, serial: &str, paths: Vec<PathBuf>) -> Result<String, String> {
    if paths.is_empty() {
        return Err("Hãy chọn file .apk để cài".into());
    }
    for path in &paths {
        if !path.file_name().is_some_and(|name| name.to_string_lossy().to_ascii_lowercase().ends_with(".apk")) {
            return Err(format!("Chỉ nhận file .apk: {}", path.display()));
        }
    }
    let paths: Vec<_> = paths.into_iter().map(|path| {
        std::path::absolute(&path).map_err(|e| format!("Đường dẫn {} không hợp lệ: {e}", path.display()))
    }).collect::<Result<_, _>>()?;
    let install = |verb, paths: &[PathBuf]| {
        let out = adb.command(&["-s", serial, verb, "-r"]).args(paths).output()
            .map_err(|e| format!("Không chạy được adb: {e}"))?;
        let stdout = String::from_utf8_lossy(&out.stdout);
        let stderr = String::from_utf8_lossy(&out.stderr);
        if !out.status.success() || stdout.contains("Failure [") || stderr.contains("Failure [") {
            let details = [stdout.trim(), stderr.trim()].into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join("\n");
            return Err(if details.is_empty() { format!("adb thoát với mã {}", out.status.code().unwrap_or(1)) } else { details });
        }
        Ok(())
    };

    let names: Vec<_> = paths.iter().map(|p| p.file_name().unwrap().to_string_lossy()).collect();
    if is_split_install(&paths) {
        install("install-multiple", &paths).map_err(|e| format!("Không cài được {}: {e}", names.join(", ")))?;
    } else {
        for (i, path) in paths.iter().enumerate() {
            if let Err(e) = install("install", std::slice::from_ref(path)) {
                let mut error = format!("Không cài được {}: {e}", names[i]);
                if i > 0 {
                    error.push_str(&format!("\nĐã cài trước đó: {}.", names[..i].join(", ")));
                }
                return Err(error);
            }
        }
    }
    Ok(if paths.len() == 1 { format!("Đã cài {}.", names[0]) } else { format!("Đã cài {} file APK.", paths.len()) })
}

/// Package names reach the device shell, so nothing but their own alphabet may pass.
pub fn check_package(package: &str) -> Result<(), String> {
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
    fn reads_scrcpy_app_names() {
        let short = |marker, label: &str, package| {
            format!(" {marker} {label}{}{package}\r\n", " ".repeat(31 - label.encode_utf16().count()))
        };
        let long = "Tên ứng dụng có nhãn rất dài ở đây";
        let exact = "😀".repeat(15);
        let out = format!(
            "[server] INFO: Device: Example\r\n[server] INFO: Processing Android apps...\r\n\
             [server] List of apps:\r\n{}{}{} - {long}\r\n{indent}com.example.long\r\n\
             \x20* {exact}\r\n{indent}com.example.exact\r\n{}[server] INFO: Ignored\r\n",
            short('*', "App", "com.example.short"), short('-', "Two words", "com.example.spaces"),
            short('-', "Tiếng Việt", "com.example.vi"), short('-', "Invalid", "com.example.bad;"),
            indent = " ".repeat(34),
        );
        assert_eq!(parse_names(&out).unwrap(), HashMap::from([
            ("com.example.short".into(), "App".into()),
            ("com.example.spaces".into(), "Two words".into()),
            ("com.example.vi".into(), "Tiếng Việt".into()),
            ("com.example.long".into(), long.into()),
            ("com.example.exact".into(), exact),
        ]));
        assert!(parse_names("[server] ERROR: example failure").unwrap_err().contains("example failure"));
    }

    #[test]
    fn cuts_the_end_mark_and_notices_a_broken_copy() {
        let directory = std::env::temp_dir();
        let name = format!("scrcpy-manager-test-{}", std::process::id());
        let (path, mut file) = create_file(&directory, &name, "tar").unwrap();
        let (second, _) = create_file(&directory, &name, "tar").unwrap();
        assert_ne!(path, second);

        file.write_all(&[0xff; 100]).unwrap();
        assert!(cut_end_mark(&mut file).is_err());
        file.write_all(format!("{END_MARK}1\n").as_bytes()).unwrap();
        assert_eq!(cut_end_mark(&mut file).unwrap(), 1);
        assert_eq!(fs::read(&path).unwrap(), [0xff; 100]);

        file.set_len(0).unwrap();
        assert!(cut_end_mark(&mut file).is_err());
        drop(file);
        fs::remove_file(path).unwrap();
        fs::remove_file(second).unwrap();
    }

    #[test]
    fn reads_all_package_apks_and_rejects_bad_names() {
        let out = "package:/data/app/com.example.app/base.apk\r\npackage:/data/app/com.example.app/split_config.apk\n";
        assert_eq!(package_apks(out).unwrap(), [
            ("/data/app/com.example.app/base.apk", "base.apk"),
            ("/data/app/com.example.app/split_config.apk", "split_config.apk"),
        ]);
        for out in ["", "package:/a/", "package:/a/o.exe", "package:/a/b:c.apk", "package:/a/b\\c.apk", "package:/a/b\tc.apk", "package:/a/NUL.apk"] {
            assert!(package_apks(out).is_err(), "{out}");
        }
    }

    #[test]
    fn installs_splits_together_only_when_there_is_a_base_and_another_apk() {
        let paths = |names: &[&str]| names.iter().map(PathBuf::from).collect::<Vec<_>>();
        assert!(is_split_install(&paths(&["split_config.apk", "BASE.APK"])));
        assert!(!is_split_install(&paths(&["base.apk"])));
        assert!(!is_split_install(&paths(&["one.apk", "two.apk"])));
    }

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
