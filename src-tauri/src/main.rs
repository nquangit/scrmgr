#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod adb;
mod apps;
mod cert;
mod console;
mod errors;
mod frida;
mod github;
mod processes;
mod proxy;
mod recording;
mod session;
mod update;

use std::{
    collections::HashMap,
    hash::{BuildHasher, RandomState},
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
};

use adb::{Adb, Device};
use apps::App;
use serde::Serialize;
use session::{Options, Session};
use tauri::{
    ipc::{Channel, InvokeBody, InvokeResponseBody, Request},
    AppHandle, Manager, State, WebviewWindow,
};

#[derive(Default)]
struct Sessions(Mutex<HashMap<u32, Session>>);

#[derive(Serialize)]
struct Started {
    id: u32,
    name: String,
}

// `(async)` runs these blocking commands off the UI thread, on the threads that `main` sets up.

#[tauri::command(async)]
fn list_devices(adb: State<Adb>) -> Result<Vec<Device>, String> {
    adb.devices()
}

#[tauri::command(async)]
fn connect_device(adb: State<Adb>, address: String) -> Result<(), String> {
    adb.connect(&address)
}

#[tauri::command(async)]
fn pair_device(adb: State<Adb>, address: String, code: String) -> Result<(), String> {
    adb.pair(&address, &code)
}

#[tauri::command(async)]
fn disconnect_device(adb: State<Adb>, serial: String) -> Result<(), String> {
    adb.run(&["disconnect", &serial]).map(drop)
}

#[tauri::command(async)]
fn enable_wifi(adb: State<Adb>, serial: String) -> Result<String, String> {
    adb.enable_wifi(&serial)
}

#[tauri::command(async)]
fn disable_wifi(adb: State<Adb>, serial: String) -> Result<(), String> {
    adb.disable_wifi(&serial)
}

#[tauri::command(async)]
fn proxy_status(adb: State<Adb>, serial: String) -> Result<proxy::Status, String> {
    proxy::status(&adb, &serial)
}

#[tauri::command(async)]
fn enable_proxy(adb: State<Adb>, serial: String, address: String) -> Result<(), String> {
    proxy::enable(&adb, &serial, &address)
}

#[tauri::command(async)]
fn disable_proxy(adb: State<Adb>, serial: String) -> Result<(), String> {
    proxy::disable(&adb, &serial)
}

/// Installs the CA in `file`, or the one Burp serves at `address`.
#[tauri::command(async)]
fn install_ca(adb: State<Adb>, serial: String, address: String, file: Option<Vec<u8>>) -> Result<bool, String> {
    let data = match file {
        Some(data) => data,
        None => cert::download(&address)?,
    };
    cert::install(&adb, &serial, &data)
}

#[tauri::command(async)]
fn reboot_device(adb: State<Adb>, serial: String) -> Result<(), String> {
    adb.run(&["-s", &serial, "reboot"]).map(drop)
}

#[tauri::command(async)]
fn list_apps(adb: State<Adb>, serial: String) -> Result<Vec<App>, String> {
    apps::list(&adb, &serial)
}

#[tauri::command(async)]
fn list_app_names(adb: State<Adb>, serial: String) -> Result<HashMap<String, String>, String> {
    apps::names(&adb, &serial)
}

#[tauri::command(async)]
fn launch_app(adb: State<Adb>, serial: String, package: String) -> Result<(), String> {
    apps::launch(&adb, &serial, &package)
}

#[tauri::command(async)]
fn stop_app(adb: State<Adb>, serial: String, package: String) -> Result<(), String> {
    apps::stop(&adb, &serial, &package)
}

fn downloads(app: &AppHandle) -> Result<PathBuf, String> {
    app.path().download_dir().map_err(|e| format!("Không tìm thấy thư mục Tải xuống: {e}"))
}

#[tauri::command(async)]
fn screenshot(app: AppHandle, adb: State<Adb>, serial: String) -> Result<String, String> {
    let path = apps::screenshot(&adb, &serial, &downloads(&app)?)?;
    Ok(format!("Đã lưu ảnh vào {}", path.display()))
}

#[tauri::command(async)]
fn pull_data(app: AppHandle, adb: State<Adb>, serial: String, package: String) -> Result<String, String> {
    let (path, complete) = apps::pull_data(&adb, &serial, &package, &downloads(&app)?)?;
    let missing = if complete { "" } else { "\nMột số file không đọc được, có thể vì app đang chạy." };
    Ok(reveal(format!("Đã lưu dữ liệu app vào {}{missing}", path.display()), &path))
}

#[tauri::command(async)]
fn pull_apk(app: AppHandle, adb: State<Adb>, serial: String, package: String) -> Result<String, String> {
    let downloads = downloads(&app)?;
    let base = apps::pull_apk(&adb, &serial, &package, &downloads)?;
    let directory = base.parent().unwrap();
    let count = std::fs::read_dir(directory).map_err(|e| format!("Không đọc được thư mục {}: {e}", directory.display()))?.count();
    Ok(reveal(format!("Đã lưu {count} file APK vào {}", directory.display()), &base))
}

/// Shows the file in Explorer. Returns the message, with the reason if that fails.
fn reveal(message: String, file: &std::path::Path) -> String {
    #[cfg(windows)]
    let message = {
        use std::{ffi::OsString, os::windows::process::CommandExt, process::Command};

        // Explorer parses /select and its quoted path as a single raw argument.
        let mut argument = OsString::from("/select,\"");
        argument.push(file);
        argument.push("\"");
        match Command::new("explorer.exe").raw_arg(argument).spawn() {
            Ok(_) => message,
            Err(e) => format!("{message}\nKhông mở được Explorer: {e}"),
        }
    };
    message
}

#[tauri::command(async)]
fn install_apks(adb: State<Adb>, serial: String, paths: Vec<PathBuf>) -> Result<String, String> {
    apps::install(&adb, &serial, paths)
}

#[tauri::command(async)]
fn list_processes(adb: State<Adb>, serial: String) -> Result<Vec<processes::Process>, String> {
    processes::list(&adb, &serial)
}

#[tauri::command(async)]
fn kill_process(adb: State<Adb>, serial: String, pid: u32, name: String) -> Result<(), String> {
    processes::kill(&adb, &serial, pid, &name)
}

#[tauri::command(async)]
fn frida_host_version() -> Option<String> {
    frida::host_version()
}

#[tauri::command(async)]
fn frida_status(adb: State<Adb>, serial: String) -> Result<frida::Status, String> {
    frida::status(&adb, &serial)
}

#[tauri::command(async)]
fn frida_install(adb: State<Adb>, serial: String, version: String, progress: Channel<u8>) -> Result<frida::Installed, String> {
    frida::install(&adb, &serial, &version, |percent| {
        let _ = progress.send(percent);
    })
}

#[tauri::command(async)]
fn frida_start(adb: State<Adb>, serial: String, file: String) -> Result<(), String> {
    frida::start(&adb, &serial, &file)
}

#[tauri::command(async)]
fn pick_folder(window: WebviewWindow, start: String) -> Option<String> {
    let mut dialog = rfd::FileDialog::new().set_parent(&window);
    if std::path::Path::new(&start).is_dir() {
        dialog = dialog.set_directory(start);
    }
    dialog.pick_folder().map(|path| path.to_string_lossy().into_owned())
}

#[tauri::command(async)]
fn pick_apks(window: WebviewWindow) -> Vec<PathBuf> {
    rfd::FileDialog::new().set_parent(&window).add_filter("APK", &["apk"]).pick_files().unwrap_or_default()
}

#[tauri::command(async)]
fn frida_project(folder: String) -> Result<Vec<frida::Script>, String> {
    frida::project_scripts(&folder)
}

/// Lasts as long as the project runs, so it must not hold one of the few threads that commands share.
#[tauri::command]
async fn frida_run_project(app: AppHandle, run: frida::Run, output: Channel<InvokeResponseBody>) -> Result<Option<i32>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let command = frida::project_process(&app.state::<Adb>(), &run);
        app.state::<console::Console>().stream(command, true, &output)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command(async)]
fn frida_open_project(adb: State<Adb>, run: frida::Run, terminal: frida::Terminal) -> Result<(), String> {
    frida::open_project(&adb, &run, terminal)
}

#[tauri::command(async)]
fn frida_project_command(adb: State<Adb>, run: frida::Run) -> Result<String, String> {
    frida::project_command(&adb, &run)
}

#[tauri::command(async)]
fn frida_run_bypass(adb: State<Adb>, serial: String, package: String, script: String) -> Result<(), String> {
    frida::run_bypass(&adb, &serial, &package, &script)
}

#[tauri::command(async)]
fn send_sms(adb: State<Adb>, serial: String, from: String, text: String) -> Result<(), String> {
    frida::send_sms(&adb, &serial, &from, &text)
}

#[tauri::command(async)]
fn frida_kill(adb: State<Adb>, serial: String, pid: u32) -> Result<(), String> {
    frida::kill(&adb, &serial, pid)
}

/// Sends each video packet through `packets`, then one empty message when the session ends.
#[tauri::command(async)]
fn start_session(
    app: AppHandle,
    adb: State<Adb>,
    sessions: State<Sessions>,
    serial: String,
    options: Options,
    packets: Channel<InvokeResponseBody>,
) -> Result<Started, String> {
    // scrcpy requires a 31-bit id.
    let id = RandomState::new().hash_one(&serial) as u32 >> 1;
    let end = packets.clone();
    // The session may end before it is stored below. Both sides check this flag under the lock.
    let ended = Arc::new(AtomicBool::new(false));
    let ended_flag = ended.clone();
    let (session, name) = Session::start(
        &adb,
        &serial,
        id,
        &options,
        move |packet| packets.send(InvokeResponseBody::Raw(packet)).is_ok(),
        |text| {
            // Written here because the webview may only do this while it has focus.
            let _ = arboard::Clipboard::new().and_then(|mut clipboard| clipboard.set_text(text));
        },
        move || {
            {
                let sessions = app.state::<Sessions>();
                let mut map = sessions.0.lock().unwrap();
                ended_flag.store(true, Ordering::Relaxed);
                map.remove(&id);
            }
            let _ = end.send(InvokeResponseBody::Raw(Vec::new()));
        },
    )?;
    let mut map = sessions.0.lock().unwrap();
    if !ended.load(Ordering::Relaxed) {
        map.insert(id, session);
    }
    Ok(Started { id, name })
}

#[tauri::command]
fn stop_session(sessions: State<Sessions>, id: u32) {
    if let Some(session) = sessions.0.lock().unwrap().get(&id) {
        session.stop();
    }
}

/// Raw body: session id (u32, big-endian) followed by serialized control messages.
#[tauri::command]
fn send_control(sessions: State<Sessions>, request: Request) -> Result<(), String> {
    let InvokeBody::Raw(body) = request.body() else {
        return Err("expected a raw body".into());
    };
    let (id, message) = body.split_first_chunk::<4>().ok_or("missing session id")?;
    match sessions.0.lock().unwrap().get(&u32::from_be_bytes(*id)) {
        Some(session) => session.send(message.to_vec()),
        None => Err("Phiên đã đóng".into()),
    }
}

fn main() {
    // By default there are as many threads as the CPU has. A few phones that are slow to answer would
    // take them all on a small computer, and then even the device list would wait.
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(64)
        .enable_all()
        .build()
        .expect("failed to start the command threads");
    tauri::async_runtime::set(runtime.handle().clone());

    let mut builder = tauri::Builder::default();
    // Development builds may run next to the installed app.
    if !cfg!(debug_assertions) {
        // Must be the first plugin, so that a second copy exits before it does anything.
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _, _| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }));
    }
    builder
        .manage(Sessions::default())
        .manage(console::Console::default())
        .manage(recording::Recordings::default())
        .setup(|app| {
            errors::init(&app.path().app_log_dir()?, app.package_info().version.to_string());
            // A running adb daemon locks adb.exe. Using the source copy in development keeps
            // `cargo build` from failing when it refreshes the copy in target/.
            let dir = if cfg!(debug_assertions) {
                PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("resources")
            } else {
                app.path().resource_dir()?
            };
            app.manage(Adb { dir, ids: Default::default() });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            list_devices,
            connect_device,
            pair_device,
            disconnect_device,
            enable_wifi,
            disable_wifi,
            screenshot,
            pull_data,
            proxy_status,
            enable_proxy,
            disable_proxy,
            install_ca,
            reboot_device,
            list_apps,
            list_app_names,
            launch_app,
            stop_app,
            pull_apk,
            install_apks,
            list_processes,
            kill_process,
            console::run_adb,
            console::stop_command,
            console::send_input,
            frida_host_version,
            frida_status,
            frida_install,
            frida_start,
            frida_kill,
            pick_folder,
            pick_apks,
            frida_project,
            frida_run_project,
            frida_open_project,
            frida_project_command,
            frida_run_bypass,
            send_sms,
            start_session,
            stop_session,
            send_control,
            recording::start_recording,
            recording::write_recording,
            recording::finish_recording,
            errors::record_error,
            update::check_update,
            update::install_update
        ])
        .build(tauri::generate_context!())
        .expect("failed to start Scrcpy Manager")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                app.state::<console::Console>().stop_all();
            }
        });
}
