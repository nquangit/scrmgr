//! One session mirrors one device: it starts scrcpy-server, owns its sockets and relays packets.

use std::{
    io::{self, BufRead, BufReader, Read, Write},
    net::{Ipv4Addr, Shutdown, TcpStream},
    process::{Child, Stdio},
    sync::{
        mpsc::{channel, Sender},
        Arc, Mutex,
    },
    thread::{sleep, spawn},
    time::{Duration, Instant},
};

use crate::adb::Adb;

/// Must match the vendor/scrcpy submodule: the server refuses any other client version.
pub const SERVER_VERSION: &str = "5.2";

const H264: u32 = 0x6832_3634;
const MAX_PACKET: usize = 32 << 20;
const DEVICE_NAME_LEN: usize = 64;

// shortcut: one fixed quality for every screen, make it a setting when someone needs sharper or lighter video.
const VIDEO_OPTIONS: [&str; 2] = ["max_size=1280", "video_bit_rate=4000000"];

pub struct Session {
    control: Sender<Vec<u8>>,
    video: TcpStream,
}

impl Session {
    /// `on_packet` gets whole packets (12-byte header + payload). `on_end` runs once, after cleanup.
    pub fn start(
        adb: &Adb,
        serial: &str,
        scid: u32,
        mut on_packet: impl FnMut(Vec<u8>) -> bool + Send + 'static,
        on_end: impl FnOnce() + Send + 'static,
    ) -> Result<(Self, String), String> {
        // The server deletes its own jar on exit, so each session pushes its own copy.
        let jar = format!("/data/local/tmp/scrcpy-manager-{scid:08x}.jar");
        let local = adb.dir.join("scrcpy-server");
        adb.run(&["-s", serial, "push", &local.to_string_lossy(), &jar])?;

        let socket = format!("localabstract:scrcpy_{scid:08x}");
        // A forward tunnel also works over Wi-Fi on Android versions where `adb reverse` does not.
        let port = adb.run(&["-s", serial, "forward", "tcp:0", &socket])?;
        let connected = connect(adb, serial, scid, &jar, &port);
        // Established connections survive the removal.
        let _ = adb.run(&["-s", serial, "forward", "--remove", &format!("tcp:{port}")]);
        let Connection { mut server, mut video, control, name } = connected?;

        let (tx, rx) = channel::<Vec<u8>>();
        let relay = || -> io::Result<_> { Ok((video.try_clone()?, control.try_clone()?, control.try_clone()?)) };
        let (video_handle, mut control_in, mut control_out) = match relay() {
            Ok(handles) => handles,
            Err(e) => {
                let _ = server.kill();
                return Err(e.to_string());
            }
        };

        spawn(move || {
            for message in rx {
                if control_out.write_all(&message).is_err() {
                    break;
                }
            }
        });
        // Device messages are unused, but an unread socket would eventually block the server.
        spawn(move || io::copy(&mut control_in, &mut io::sink()));
        spawn(move || {
            while let Ok(packet) = read_packet(&mut video) {
                if !on_packet(packet) {
                    break;
                }
            }
            let _ = video.shutdown(Shutdown::Both);
            let _ = control.shutdown(Shutdown::Both);
            stop_server(&mut server);
            on_end();
        });

        Ok((Session { control: tx, video: video_handle }, name))
    }

    pub fn send(&self, message: Vec<u8>) -> Result<(), String> {
        self.control.send(message).map_err(|_| "Phiên đã đóng".into())
    }

    /// Unblocks the video thread, which then cleans everything up.
    pub fn stop(&self) {
        let _ = self.video.shutdown(Shutdown::Both);
    }
}

struct Connection {
    server: Child,
    video: TcpStream,
    control: TcpStream,
    name: String,
}

fn connect(adb: &Adb, serial: &str, scid: u32, jar: &str, port: &str) -> Result<Connection, String> {
    let port: u16 = port.parse().map_err(|_| format!("adb forward trả về: {port}"))?;
    let (classpath, scid) = (format!("CLASSPATH={jar}"), format!("scid={scid:08x}"));
    let mut args = vec![
        "-s", serial, "shell", &classpath, "app_process", "/", "com.genymobile.scrcpy.Server", SERVER_VERSION,
        &scid, "log_level=info", "tunnel_forward=true", "audio=false", "clipboard_autosync=false",
    ];
    args.extend(VIDEO_OPTIONS);
    let mut server = adb
        .command(&args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Không chạy được adb: {e}"))?;

    let log = Arc::new(Mutex::new(Vec::new()));
    collect_log(server.stdout.take(), &log);
    collect_log(server.stderr.take(), &log);

    match handshake(&mut server, port) {
        Ok((video, control, name)) => Ok(Connection { server, video, control, name }),
        Err(e) => {
            let _ = server.kill();
            let _ = server.wait();
            sleep(Duration::from_millis(100)); // let the log threads drain
            let log = log.lock().unwrap().join("\n");
            Err(if log.is_empty() { e.to_string() } else { format!("{e}\n{log}") })
        }
    }
}

/// Keeps the first lines only: they explain a failed start, and sessions can run for days.
fn collect_log(pipe: Option<impl Read + Send + 'static>, log: &Arc<Mutex<Vec<String>>>) {
    let Some(pipe) = pipe else { return };
    let log = log.clone();
    spawn(move || {
        for line in BufReader::new(pipe).lines().map_while(Result::ok) {
            let mut log = log.lock().unwrap();
            if log.len() < 50 {
                log.push(line);
            }
        }
    });
}

fn handshake(server: &mut Child, port: u16) -> io::Result<(TcpStream, TcpStream, String)> {
    let deadline = Instant::now() + Duration::from_secs(10);
    // adb accepts the connection even when nothing listens on the device yet.
    // Only the dummy byte proves that the server is there.
    let mut video = loop {
        let mut stream = TcpStream::connect((Ipv4Addr::LOCALHOST, port))?;
        stream.set_read_timeout(Some(Duration::from_secs(10)))?;
        if stream.read_exact(&mut [0]).is_ok() {
            break stream;
        }
        if server.try_wait()?.is_some() {
            return Err(io::Error::other("scrcpy-server đã dừng"));
        }
        if Instant::now() > deadline {
            return Err(io::Error::other("scrcpy-server không phản hồi"));
        }
        sleep(Duration::from_millis(100));
    };
    let control = TcpStream::connect((Ipv4Addr::LOCALHOST, port))?;
    control.set_nodelay(true)?;

    let mut name = [0; DEVICE_NAME_LEN];
    video.read_exact(&mut name)?;
    let mut codec = [0; 4];
    video.read_exact(&mut codec)?;
    if u32::from_be_bytes(codec) != H264 {
        return Err(io::Error::other("Thiết bị không gửi được video H.264"));
    }
    video.set_read_timeout(None)?;
    let name = String::from_utf8_lossy(&name).trim_end_matches('\0').to_string();
    Ok((video, control, name))
}

fn read_packet(stream: &mut impl Read) -> io::Result<Vec<u8>> {
    let mut packet = vec![0; 12];
    stream.read_exact(&mut packet)?;
    let is_session = packet[0] & 0x80 != 0;
    if !is_session {
        let size = u32::from_be_bytes([packet[8], packet[9], packet[10], packet[11]]) as usize;
        if size > MAX_PACKET {
            return Err(io::Error::other("packet too large"));
        }
        packet.resize(12 + size, 0);
        stream.read_exact(&mut packet[12..])?;
    }
    Ok(packet)
}

/// Closed sockets normally end the server, but a sleeping device may not notice them.
fn stop_server(server: &mut Child) {
    for _ in 0..10 {
        if !matches!(server.try_wait(), Ok(None)) {
            return;
        }
        sleep(Duration::from_millis(100));
    }
    let _ = server.kill();
    let _ = server.wait();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_stream_into_packets() {
        let session = [0x80, 0, 0, 0, 0, 0, 5, 0, 0, 0, 2, 0x80];
        let frame = [0x20, 0, 0, 0, 0, 0, 0, 9, 0, 0, 0, 3, 1, 2, 3];
        let mut stream = io::Cursor::new([&session[..], &frame[..]].concat());
        assert_eq!(read_packet(&mut stream).unwrap(), session);
        assert_eq!(read_packet(&mut stream).unwrap(), frame);
        assert!(read_packet(&mut stream).is_err());
    }

    #[test]
    fn rejects_oversized_packet() {
        let header = [0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, 0xff, 0xff];
        assert!(read_packet(&mut &header[..]).is_err());
    }
}
