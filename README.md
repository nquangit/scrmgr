# Scrcpy Manager

**Mirror and control multiple Android devices in one window on Windows, over USB or Wi-Fi.** Built on [scrcpy](https://github.com/Genymobile/scrcpy)'s server, with an app list and a `frida-server` manager for Android pentesting.

[![CI](https://github.com/nquangit/scrmgr/actions/workflows/ci.yml/badge.svg)](https://github.com/nquangit/scrmgr/actions/workflows/ci.yml)
[![Latest release](https://img.shields.io/github/v/release/nquangit/scrmgr)](https://github.com/nquangit/scrmgr/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/nquangit/scrmgr/total)](https://github.com/nquangit/scrmgr/releases)

[Download](#download) · [Getting started](#getting-started) · [Shortcuts](#mouse-and-keyboard) · [Build](#build-from-source) · [Tiếng Việt](#tiếng-việt)

The original scrcpy client opens one window per device. Scrcpy Manager is its own client: every screen is a tile in the same window, and everything is done from the UI, with no command line. The interface is currently in Vietnamese only.

## Features

**Screen mirroring and control**

- Several Android screens side by side, with automatic, single-row or 1–4 column layouts. Drag to reorder, or view one at a time.
- Broadcast mode: repeat touches, keys and text on every open screen.
- Touch, scroll, keyboard, navigation, volume, power and rotation.
- Four quality presets per device, from 720p at 30 fps to native resolution at 60 fps.
- Clipboard sync in both directions, and Unicode text input.

**Device management**

- Connect over USB or Wi-Fi, and switch a USB device to Wi-Fi in one click.
- Wireless debugging with a pairing code (Android 11+).
- A phone connected over both USB and Wi-Fi is listed once.
- Drop `.apk` files on a screen to install them, split APKs included.
- Remembers devices and their quality setting.

**Android pentesting tools**

- List running, user and system packages with their PIDs. Filter, launch, stop, or copy a package name.
- Save an app's APK, with its splits, to the Downloads folder.
- List native processes and stop them.
- Live logcat, filtered by app, level or text, and saved to a file.
- Run any `adb` command and see its output as it arrives.
- Download, install, start and stop `frida-server`. The build is picked for the device's CPU, defaults to the version of Frida on your computer, and is checked against the SHA-256 published on GitHub when there is one.

Audio forwarding and screen recording are not supported.

## Download

| File | Use |
| --- | --- |
| [Scrcpy-Manager-Setup.exe](https://github.com/nquangit/scrmgr/releases/latest/download/Scrcpy-Manager-Setup.exe) | Installer |
| [Scrcpy-Manager-Portable.zip](https://github.com/nquangit/scrmgr/releases/latest/download/Scrcpy-Manager-Portable.zip) | Unzip and run, needs the WebView2 runtime |
| [SHA256SUMS.txt](https://github.com/nquangit/scrmgr/releases/latest/download/SHA256SUMS.txt) | Checksums |

`adb` and `scrcpy-server` are included. The files are not code-signed, so Windows SmartScreen may show a warning.

**Requirements:** Windows, and a device with Android 5.0 or later. Mirroring does not need root; starting and stopping `frida-server`, and stopping a process, does.

## Getting started

1. On the phone, enable **Developer options**, then **USB debugging**.
2. Plug in the cable and accept the debugging prompt on the phone.
3. Click **Mở màn hình** (Open screen). Repeat for each device.

To go wireless, open the device's **⋯** menu, click **Chuyển sang Wi-Fi** (Switch to Wi-Fi) and unplug the cable. On Android 11+ you can skip the cable: open **Wireless debugging** on the phone and use **Ghép nối bằng mã** (Pair with code).

For the app list and Frida, click **Ứng dụng** (Apps) or **Frida** on a device, or use the tabs on the left. The lightning button on a screen opens quick tools for that device: stop or restart the current app, and start or stop Frida.

## Mouse and keyboard

| Input | Action |
| --- | --- |
| Left click / drag | Touch / swipe |
| Right click, <kbd>Esc</kbd> | Back |
| Middle click | Home |
| Wheel | Scroll |
| <kbd>Ctrl</kbd>+<kbd>V</kbd> | Paste the computer's clipboard |
| <kbd>Ctrl</kbd>+<kbd>A</kbd>…<kbd>Z</kbd> | Sent to the device |
| <kbd>F6</kbd> | Move the keyboard between the device and its buttons |
| <kbd>Ctrl</kbd>+<kbd>1</kbd>…<kbd>6</kbd> | Switch tabs |

## Build from source

You need Rust 1.92+ (MSVC), Node.js 24+, a JDK, and the Android SDK (platform 35+, build-tools, platform-tools) with `ANDROID_HOME` set.

```bash
git clone --recurse-submodules https://github.com/nquangit/scrmgr.git
cd scrmgr
npm install
npm run prepare-resources   # builds scrcpy-server and copies adb
npx tauri dev               # run
npx tauri build             # build the installer
```

Tests: `npm test`, and `cargo test` in `src-tauri`. Made with [Tauri 2](https://tauri.app), Rust, TypeScript and WebCodecs. Architecture notes are in [CLAUDE.md](CLAUDE.md) (Vietnamese).

Found a bug or missing something? [Open an issue](https://github.com/nquangit/scrmgr/issues).

## Responsible use

Use the pentesting tools only on devices and apps you own or are authorized to test.

## Tiếng Việt

**Scrcpy Manager** là phần mềm Windows để chiếu và điều khiển nhiều điện thoại Android cùng lúc trong một cửa sổ, qua cáp USB hoặc Wi-Fi. Giao diện tiếng Việt, không cần gõ lệnh, không cần root để chiếu màn hình.

- Xem nhiều màn hình cạnh nhau, kéo để sắp xếp, phóng to từng máy, chỉnh chất lượng riêng.
- Điều khiển đồng loạt: thao tác trên một máy, mọi máy đang mở cùng làm theo.
- Điều khiển bằng chuột và bàn phím, gõ được tiếng Việt, đồng bộ clipboard hai chiều.
- Chuyển từ USB sang Wi-Fi bằng một nút, ghép nối bằng mã trên Android 11+.
- Kéo file `.apk` vào màn hình để cài, lấy APK của app về máy tính.
- Xem và lọc logcat, chạy lệnh `adb` trực tiếp, xem và dừng tiến trình native (dừng cần root).
- Công cụ pentest Android: danh sách app/package kèm PID; tải, cài, chạy, dừng `frida-server` (chạy và dừng cần root).

**Cách dùng:** tải [bộ cài](https://github.com/nquangit/scrmgr/releases/latest/download/Scrcpy-Manager-Setup.exe) hoặc [bản portable](https://github.com/nquangit/scrmgr/releases/latest/download/Scrcpy-Manager-Portable.zip), bật **Gỡ lỗi USB** trên điện thoại, cắm cáp, chấp nhận yêu cầu gỡ lỗi rồi bấm **Mở màn hình**.

## License

[Apache License 2.0](LICENSE).

## Credits

Built on [scrcpy](https://github.com/Genymobile/scrcpy) by Genymobile and Romain Vimont (Apache License 2.0). [Frida](https://frida.re) is downloaded from its official releases on request. This is an unofficial project, not affiliated with either.
