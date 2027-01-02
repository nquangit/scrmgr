//! Runs adb commands and Frida projects, and streams their output.

use std::{
    collections::HashMap,
    io::{self, Read, Write, pipe},
    process::{Child, ChildStdin, Command, Stdio},
    sync::{Arc, Mutex},
    thread::sleep,
    time::Duration,
};

use tauri::{
    AppHandle, Manager, State,
    ipc::{Channel, InvokeResponseBody},
};

use crate::adb::Adb;

struct Running {
    child: Child,
    stdin: Option<Arc<Mutex<ChildStdin>>>,
    /// Also stop the processes that the child started.
    tree: bool,
    stopped: bool,
}

impl Running {
    fn kill(&mut self) -> io::Result<()> {
        // npm starts the real program several processes down, and Windows would leave those running.
        if cfg!(windows) && self.tree {
            let mut taskkill = Command::new("taskkill");
            taskkill
                .args(["/T", "/F", "/PID", &self.child.id().to_string()])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            #[cfg(windows)]
            std::os::windows::process::CommandExt::creation_flags(
                &mut taskkill,
                crate::adb::CREATE_NO_WINDOW,
            );
            if taskkill.status().is_ok_and(|status| status.success()) {
                return Ok(());
            }
        }
        self.child.kill()
    }
}

/// Running commands by the id of their output channel.
#[derive(Default)]
pub struct Console(Mutex<HashMap<u32, Running>>);

fn split_args(line: &str) -> Result<Vec<String>, String> {
    let mut chars = line.chars().peekable();
    let mut args = Vec::new();
    while let Some(first) = chars.next() {
        if first.is_whitespace() {
            continue;
        }
        let mut arg = String::new();
        let mut quote = None;
        let mut next = Some(first);
        while let Some(c) = next {
            match quote {
                Some(q) if c == q => quote = None,
                Some('"') if c == '\\' && chars.peek() == Some(&'"') => {
                    arg.push(chars.next().unwrap());
                }
                None if c == '\'' || c == '"' => quote = Some(c),
                None if c.is_whitespace() => break,
                _ => arg.push(c),
            }
            next = chars.next();
        }
        if quote.is_some() {
            return Err("Dấu ngoặc chưa đóng trong lệnh adb".into());
        }
        args.push(arg);
    }
    if args
        .first()
        .is_some_and(|arg| arg.eq_ignore_ascii_case("adb") || arg.eq_ignore_ascii_case("adb.exe"))
    {
        args.remove(0);
    }
    if args.is_empty() {
        return Err("Hãy nhập lệnh adb".into());
    }
    Ok(args)
}

fn adb_args(line: &str, serial: Option<String>) -> Result<Vec<String>, String> {
    let mut args = split_args(line)?;
    if args[0].is_empty() {
        return Err("Hãy nhập lệnh adb".into());
    }
    let mut command = args.iter().map(String::as_str);
    while let Some(option) = command.next() {
        match option {
            "-s" | "-t" | "-H" | "-P" | "-L" | "--one-device" => {
                command.next();
            }
            "shell" => {
                let has_command = loop {
                    match command.next() {
                        Some("-e") => {
                            command.next();
                        }
                        Some("-n" | "-T" | "-t" | "-tt" | "-x") => {}
                        Some("--") => break command.any(|arg| !arg.trim().is_empty()),
                        Some(arg) if !arg.trim().is_empty() => break true,
                        Some(_) => {}
                        None => break false,
                    }
                };
                if !has_command {
                    return Err(
                        "Hãy kèm lệnh sau adb shell, ví dụ shell getprop. Tab này không có stdin."
                            .into(),
                    );
                }
                break;
            }
            option if !option.starts_with('-') => break,
            _ => {}
        }
    }
    if let Some(serial) = serial
        && !matches!(args[0].as_str(), "-s" | "-t" | "-d" | "-e")
    {
        args.splice(..0, ["-s".into(), serial]);
    }
    Ok(args)
}

/// A log runs until it is stopped, so it must not hold one of the threads that commands share.
#[tauri::command]
pub async fn run_adb(
    app: AppHandle,
    serial: Option<String>,
    line: String,
    output: Channel<InvokeResponseBody>,
) -> Result<Option<i32>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let command = (|| {
            let args = adb_args(&line, serial)?;
            let downloads = app
                .path()
                .download_dir()
                .map_err(|e| format!("Không tìm thấy thư mục Tải xuống: {e}"))?;
            let args: Vec<_> = args.iter().map(String::as_str).collect();
            // The user supplies the whole adb command, including any device shell arguments.
            let mut command = app.state::<Adb>().command(&args);
            command.current_dir(downloads);
            Ok(command)
        })();
        app.state::<Console>().stream(command, false, &output)
    })
    .await
    .map_err(|e| e.to_string())?
}

impl Console {
    /// Sends the id to stop the command with, then its output, then one empty message.
    /// Returns the exit code once it has ended, or `None` if it was stopped.
    pub fn stream(
        &self,
        command: Result<Command, String>,
        tree: bool,
        output: &Channel<InvokeResponseBody>,
    ) -> Result<Option<i32>, String> {
        let result = command.and_then(|command| self.run(command, tree, output));
        let _ = output.send(InvokeResponseBody::Raw(Vec::new()));
        result
    }

    fn run(
        &self,
        mut command: Command,
        tree: bool,
        output: &Channel<InvokeResponseBody>,
    ) -> Result<Option<i32>, String> {
        let (mut reader, writer) = pipe().map_err(|e| format!("Không mở được đầu ra của lệnh: {e}"))?;
        let stderr = writer
            .try_clone()
            .map_err(|e| format!("Không mở được đầu ra của lệnh: {e}"))?;
        {
            let mut running = self.0.lock().unwrap();
            // Tauri sends a waiting call again when the page reloads, with the same channel.
            if running.contains_key(&output.id()) {
                return Err("Lệnh này đang chạy".into());
            }
            command.stdout(writer).stderr(stderr);
            let mut child = command
                .spawn()
                .map_err(|e| format!("Không chạy được lệnh: {e}"))?;
            drop(command);
            running.insert(
                output.id(),
                Running {
                    stdin: child.stdin.take().map(|stdin| Arc::new(Mutex::new(stdin))),
                    child,
                    tree,
                    stopped: false,
                },
            );
        }

        let streamed = (|| {
            // The UI can send a queued stop as soon as the child has been registered.
            output
                .send(InvokeResponseBody::Json(output.id().to_string()))
                .map_err(|e| e.to_string())?;
            let mut bytes = [0; 8192];
            loop {
                let count = match reader.read(&mut bytes) {
                    Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                    result => result.map_err(|e| format!("Không đọc được đầu ra của lệnh: {e}"))?,
                };
                if count == 0 {
                    return Ok(());
                }
                output
                    .send(InvokeResponseBody::Raw(bytes[..count].to_vec()))
                    .map_err(|e| e.to_string())?;
            }
        })();
        if let Err(error) = streamed {
            let mut running = self.0.lock().unwrap();
            let mut process = running.remove(&output.id()).unwrap();
            let killed = process.stopped || process.kill().is_ok();
            drop(running);
            if killed {
                let _ = process.child.wait();
            }
            return Err(error);
        }
        loop {
            {
                let mut running = self.0.lock().unwrap();
                let process = running.get_mut(&output.id()).unwrap();
                match process.child.try_wait() {
                    Ok(None) => {}
                    Ok(Some(status)) => {
                        let stopped = running.remove(&output.id()).unwrap().stopped;
                        return Ok((!stopped).then(|| status.code().unwrap_or(1)));
                    }
                    Err(e) => {
                        running.remove(&output.id());
                        return Err(format!("Không đọc được mã thoát của lệnh: {e}"));
                    }
                }
            }
            // The pipe can close early, so wait without blocking stop_command on Child::wait.
            sleep(Duration::from_millis(20));
        }
    }

    /// Windows keeps child processes alive after the app exits, and logcat never ends by itself.
    pub fn stop_all(&self) {
        for process in self.0.lock().unwrap().values_mut() {
            process.stopped = process.kill().is_ok();
        }
    }

    fn stop(&self, id: u32) -> Result<(), String> {
        if let Some(process) = self.0.lock().unwrap().get_mut(&id)
            && !process.stopped
            && process
                .child
                .try_wait()
                .map_err(|e| format!("Không đọc được mã thoát của lệnh: {e}"))?
                .is_none()
        {
            process
                .kill()
                .map_err(|e| format!("Không dừng được lệnh: {e}"))?;
            process.stopped = true;
        }
        Ok(())
    }

    fn input(&self, id: u32, text: &str) -> Result<(), String> {
        let stdin = self.0.lock().unwrap().get(&id).and_then(|process| process.stdin.clone());
        let stdin = stdin.ok_or("Lệnh đã kết thúc")?;
        // Not under the lock above: this waits while the program does not read its input.
        let written = stdin.lock().unwrap().write_all(text.as_bytes());
        written.map_err(|e| format!("Không gửi được vào lệnh: {e}"))
    }
}

#[tauri::command(async)]
pub fn stop_command(console: State<Console>, id: u32) -> Result<(), String> {
    console.stop(id)
}

#[tauri::command(async)]
pub fn send_input(console: State<Console>, id: u32, text: String) -> Result<(), String> {
    console.input(id, &text)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    #[test]
    fn streams_both_outputs_and_can_stop_at_startup() {
        const CHILD_MODE: &str = "SCRCPY_MANAGER_TEST_CONSOLE_CHILD";
        if let Ok(mode) = std::env::var(CHILD_MODE) {
            println!("console stdout sample");
            eprintln!("console stderr sample");
            if mode == "wait" {
                sleep(Duration::from_secs(5));
            }
            std::process::exit(7);
        }

        let launch = |mode| {
            let mut child = Command::new(std::env::current_exe().unwrap());
            child.args([
                "--exact",
                "console::tests::streams_both_outputs_and_can_stop_at_startup",
                "--nocapture",
            ]);
            child.env(CHILD_MODE, mode);
            child
        };
        let console = Arc::new(Console::default());
        let running = console.clone();
        let replay = Arc::new(Mutex::new(None::<Channel<InvokeResponseBody>>));
        let repeated = replay.clone();
        let stop = Channel::new(move |message| {
            if let InvokeResponseBody::Json(id) = message {
                let id: u32 = id.parse().unwrap();
                let replay = repeated.lock().unwrap().take().unwrap();
                assert!(running.run(launch("exit"), false, &replay).is_err());
                running.stop(id.wrapping_add(1)).unwrap();
                assert!(!running.0.lock().unwrap()[&id].stopped);
                running.stop(id).unwrap();
            }
            Ok(())
        });
        *replay.lock().unwrap() = Some(stop.clone());
        assert_eq!(console.run(launch("wait"), false, &stop).unwrap(), None);

        let bytes = Arc::new(Mutex::new(Vec::new()));
        let received = bytes.clone();
        let collect = Channel::new(move |message| {
            if let InvokeResponseBody::Raw(chunk) = message {
                received.lock().unwrap().extend_from_slice(&chunk);
            }
            Ok(())
        });
        assert_eq!(console.run(launch("exit"), false, &collect).unwrap(), Some(7));
        let output = String::from_utf8(bytes.lock().unwrap().clone()).unwrap();
        assert!(output.contains("console stdout sample"));
        assert!(output.contains("console stderr sample"));
    }

    #[cfg(windows)]
    #[test]
    fn passes_input_on_and_stops_the_whole_tree() {
        let console = Arc::new(Console::default());
        let running = console.clone();
        let id = Mutex::new(0);
        let output = Mutex::new(String::new());
        let channel = Channel::new(move |message| {
            match message {
                InvokeResponseBody::Json(json) => {
                    *id.lock().unwrap() = json.parse().unwrap();
                    running.input(*id.lock().unwrap(), "example\r\n").unwrap();
                }
                InvokeResponseBody::Raw(chunk) => {
                    let mut output = output.lock().unwrap();
                    output.push_str(&String::from_utf8_lossy(&chunk));
                    if output.contains("got example") {
                        running.stop(*id.lock().unwrap()).unwrap();
                    }
                }
            }
            Ok(())
        });
        // The inner cmd answers, then keeps the output open until it is stopped too.
        let mut command = Command::new("cmd");
        command
            .args(["/v:on", "/c", "cmd", "/v:on", "/c", "set /p x=& echo got !x!& ping -n 30 127.0.0.1 >nul"])
            .stdin(Stdio::piped());
        let started = std::time::Instant::now();
        assert_eq!(console.run(command, true, &channel).unwrap(), None);
        assert!(started.elapsed() < Duration::from_secs(15));
    }

    #[test]
    fn splits_quotes_and_preserves_windows_paths() {
        let line = r#"adb.exe push "F:\APK files\base.apk" 'two words' "" "say \"hi\"""#;
        assert_eq!(
            split_args(line).unwrap(),
            [
                "push",
                r"F:\APK files\base.apk",
                "two words",
                "",
                "say \"hi\""
            ]
        );
        assert_eq!(
            split_args(r"adb push F:\apk\base.apk").unwrap(),
            ["push", r"F:\apk\base.apk"]
        );
        for line in [" ", "adb", "push 'abc", "push \"abc"] {
            assert!(split_args(line).is_err(), "{line}");
        }
    }

    #[test]
    fn adds_target_only_without_an_explicit_selector() {
        let selected = Some("serial1".to_owned());
        assert_eq!(
            adb_args("shell getprop", selected.clone()).unwrap(),
            ["-s", "serial1", "shell", "getprop"]
        );
        assert_eq!(adb_args("devices", None).unwrap(), ["devices"]);
        for line in [
            "-s serial1 devices",
            "-t 1 devices",
            "-d devices",
            "-e devices",
        ] {
            assert_eq!(
                adb_args(line, selected.clone()).unwrap(),
                split_args(line).unwrap()
            );
        }
        for line in ["adb shell", "-s serial1 shell", "-d shell -T", "shell \"\""] {
            assert!(adb_args(line, selected.clone()).is_err(), "{line}");
        }
    }
}
