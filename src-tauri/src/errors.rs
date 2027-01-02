//! Keeps the app's own errors in a small file, because a release build has no console.
//! People attach this file to public issues: never write a serial, an address or an app name to it.

use std::{
    fs::{self, File},
    io::Write,
    panic,
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
    time::SystemTime,
};

const MAX_SIZE: u64 = 256 << 10;

static TARGET: OnceLock<Mutex<(PathBuf, String)>> = OnceLock::new();

pub fn init(directory: &Path, version: String) {
    let _ = fs::create_dir_all(directory);
    let _ = TARGET.set(Mutex::new((directory.join("errors.txt"), version)));
    let default = panic::take_hook();
    panic::set_hook(Box::new(move |info| {
        record(&info.to_string());
        default(info);
    }));
}

pub fn record(message: &str) {
    if let Some(target) = TARGET.get()
        && let Ok(target) = target.lock()
    {
        // Nothing can be done about an error here.
        let _ = append(&target.0, &format!("v{}: {message}", target.1));
    }
}

fn append(path: &Path, message: &str) -> std::io::Result<()> {
    if fs::metadata(path).is_ok_and(|file| file.len() > MAX_SIZE) {
        fs::rename(path, path.with_extension("old.txt"))?;
    }
    let seconds = SystemTime::UNIX_EPOCH.elapsed().unwrap_or_default().as_secs();
    let mut file = File::options().create(true).append(true).open(path)?;
    writeln!(file, "[{seconds}] {message}")
}

/// An error in the page that nothing handled.
#[tauri::command]
pub fn record_error(message: String) {
    record(&message);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn starts_a_new_file_when_the_old_one_is_full() {
        let directory = std::env::temp_dir().join(format!("scrcpy-manager-errors-{}", std::process::id()));
        fs::create_dir_all(&directory).unwrap();
        let path = directory.join("errors.txt");
        append(&path, "first").unwrap();
        append(&path, "second").unwrap();
        let text = fs::read_to_string(&path).unwrap();
        assert!(text.lines().count() == 2 && text.ends_with("] second\n"));

        append(&path, &"x".repeat(MAX_SIZE as usize)).unwrap();
        append(&path, "third").unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap().lines().count(), 1);
        assert!(path.with_extension("old.txt").exists());
        fs::remove_dir_all(directory).unwrap();
    }
}
