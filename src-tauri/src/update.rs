//! Updates the app from its GitHub releases.

use std::{env, fs, process::Command};

use serde::Serialize;
use tauri::{AppHandle, ipc::Channel};

use crate::github;

const RELEASES: &str = "https://github.com/nquangit/scrmgr/releases";
const SETUP: &str = "Scrcpy-Manager-Setup.exe";

#[derive(Serialize)]
pub struct Update {
    version: String,
    /// False for the portable version, which has no installer to run.
    installed: bool,
}

/// The latest release, if it is newer than this app.
#[tauri::command(async)]
pub fn check_update(app: AppHandle) -> Result<Option<Update>, String> {
    // Development builds do not carry the version of a release.
    if cfg!(debug_assertions) {
        return Ok(None);
    }
    let tag = github::latest_tag(RELEASES)?;
    let latest = tag.trim_start_matches('v').parse().map_err(|_| format!("Không đọc được phiên bản {tag}"))?;
    if app.package_info().version >= latest {
        return Ok(None);
    }
    let exe = env::current_exe().map_err(|e| e.to_string())?;
    Ok(Some(Update { version: latest.to_string(), installed: exe.with_file_name("uninstall.exe").exists() }))
}

/// Runs the installer and closes the app, which the installer then opens again.
/// The portable version only opens the download page.
#[tauri::command(async)]
pub fn install_update(app: AppHandle, progress: Channel<u8>) -> Result<(), String> {
    let Some(update) = check_update(app.clone())? else { return Ok(()) };
    if !update.installed {
        return Command::new("explorer.exe")
            .arg(format!("{RELEASES}/latest"))
            .spawn()
            .map(drop)
            .map_err(|e| format!("Không mở được trang tải: {e}"));
    }
    let (data, verified) = github::download_asset(RELEASES, &format!("v{}", update.version), SETUP, |percent| {
        let _ = progress.send(percent);
    })?;
    if !verified {
        return Err("GitHub không có SHA-256 của bộ cài, đã huỷ".into());
    }
    let setup = env::temp_dir().join(SETUP);
    fs::write(&setup, data).map_err(|e| format!("Không lưu được bộ cài: {e}"))?;
    // Progress bar only, update in place, then run the app.
    Command::new(&setup).args(["/P", "/UPDATE", "/R"]).spawn().map_err(|e| format!("Không chạy được bộ cài: {e}"))?;
    app.exit(0);
    Ok(())
}
