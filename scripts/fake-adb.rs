//! Answers like adb with two phones, for `smoke.mjs`. Built with plain `rustc`, without dependencies.

use std::{env, fs, thread::sleep, time::Duration};

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    let (serial, command) = match args[..] {
        ["-s", serial, ref command @ ..] => (serial, command.join(" ")),
        _ => ("", args.join(" ")),
    };
    // What a phone keeps between two commands.
    let proxy = env::current_exe().unwrap().with_file_name(format!("proxy-{serial}"));
    let reverse = proxy.with_extension("reverse");
    if command == "devices -l" {
        println!("List of devices attached");
        println!("serial1 device product:phone model:Test_Phone device:phone transport_id:1");
        println!("serial2 device product:phone model:Other_Phone device:phone transport_id:2");
    } else if command.contains("ro.serialno") {
        println!("{serial}");
    } else if command.contains("settings get global http_proxy") {
        println!("{}", fs::read_to_string(proxy).unwrap_or("null".into()));
    } else if let Some(value) = command.strip_prefix("shell settings put global http_proxy ") {
        fs::write(proxy, value.split(' ').next().unwrap()).unwrap();
    } else if command == "reverse --list" {
        print!("{}", fs::read_to_string(reverse).unwrap_or_default());
    } else if let Some(ports) = command.strip_prefix("reverse tcp:") {
        fs::write(reverse, format!("UsbFfs tcp:{ports}\n")).unwrap();
    } else if command.starts_with("forward tcp:0") {
        println!("{}", env::var("FAKE_PHONE_PORT").unwrap());
    } else if command.contains("com.genymobile.scrcpy.Server") && !command.contains("list_apps") {
        sleep(Duration::from_secs(600));
    } else if command.starts_with("logcat") {
        for number in 0.. {
            println!("01-02 03:04:05.678  10  10 I Test: line {number}");
            sleep(Duration::from_millis(50));
        }
    }
}
