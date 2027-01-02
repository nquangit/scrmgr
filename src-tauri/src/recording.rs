//! Saves recordings of screens. The page encodes them, and sends them piece by piece.

use std::{
    collections::HashMap,
    fs::File,
    io::Write,
    path::PathBuf,
    sync::{
        Mutex,
        atomic::{AtomicU32, Ordering},
    },
};

use tauri::{
    AppHandle, State,
    ipc::{InvokeBody, Request},
};

#[derive(Default)]
pub struct Recordings {
    next: AtomicU32,
    open: Mutex<HashMap<u32, (PathBuf, File)>>,
}

#[tauri::command(async)]
pub fn start_recording(app: AppHandle, recordings: State<Recordings>, time: String) -> Result<u32, String> {
    if time.is_empty() || !time.bytes().all(|b| b.is_ascii_digit() || b == b'-') {
        return Err("invalid time".into());
    }
    let file = crate::apps::create_file(&crate::downloads(&app)?, &format!("Recording-{time}"), "mp4")?;
    let id = recordings.next.fetch_add(1, Ordering::Relaxed);
    recordings.open.lock().unwrap().insert(id, file);
    Ok(id)
}

/// Raw body: recording id (u32, big-endian) followed by the next part of the file.
#[tauri::command(async)]
pub fn write_recording(recordings: State<Recordings>, request: Request) -> Result<(), String> {
    let InvokeBody::Raw(body) = request.body() else {
        return Err("expected a raw body".into());
    };
    let (id, data) = body.split_first_chunk::<4>().ok_or("missing recording id")?;
    let mut open = recordings.open.lock().unwrap();
    let (path, file) = open.get_mut(&u32::from_be_bytes(*id)).ok_or("unknown recording")?;
    file.write_all(data).map_err(|e| format!("Không ghi được {}: {e}", path.display()))
}

/// Returns where the recording is.
#[tauri::command(async)]
pub fn finish_recording(recordings: State<Recordings>, id: u32) -> Result<String, String> {
    let (path, _) = recordings.open.lock().unwrap().remove(&id).ok_or("unknown recording")?;
    Ok(path.display().to_string())
}
