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
- See each device's connection, proxy and `frida-server` state in one list.
- Open the screens, set the proxy, install a CA or APKs, or install and start `frida-server` on several devices at once, with a result for each.

**Android pentesting tools**

- List running, user and system apps by name and package, with their PIDs. Filter by either, launch, stop, or copy a package name.
- Save an app's APK, with its splits, to the Downloads folder.
- List native processes and stop them.
- Live logcat, filtered by app, level, text or regular expression, and saved to a file.
- Run any `adb` command and see its output as it arrives.
- Point a device's HTTP proxy at Burp, or turn it off, in one click. A Burp listening on `127.0.0.1` is reached through adb, so the device does not have to share a network with the computer.
- Install Burp's CA, or one from a file, in the user certificate store. Needs root and a module that makes apps trust that store, such as [Always Trust User Certificates](https://github.com/NVISOsecurity/AlwaysTrustUserCerts).
- Run a Frida project's npm scripts on an app, on one or several devices at once, with their screens next to it.
- Ready-made Frida scripts: bypass SSL pinning, bypass root detection, and receive a fake SMS. They need `frida-server` on the device and the `frida` command on the computer.
- Record a screen to an MP4 file, also while it is hidden or the window is minimized.
- Save a screenshot, or the private data of an app as a tar file (needs root), to the Downloads folder.
- Keep a phone awake while its screen is open, turn off its own display, stop receiving its clipboard, and turn off adb over the network.
- Download, install, start and stop `frida-server`. The build is picked for the device's CPU, defaults to the version of Frida on your computer, and is checked against the SHA-256 published on GitHub when there is one.

Audio forwarding is not supported.

## Download

| File | Use |
| --- | --- |
| [Scrcpy-Manager-Setup.exe](https://github.com/nquangit/scrmgr/releases/latest/download/Scrcpy-Manager-Setup.exe) | Installer |
| [Scrcpy-Manager-Portable.zip](https://github.com/nquangit/scrmgr/releases/latest/download/Scrcpy-Manager-Portable.zip) | Unzip and run, needs the WebView2 runtime |
| [SHA256SUMS.txt](https://github.com/nquangit/scrmgr/releases/latest/download/SHA256SUMS.txt) | Checksums |

`adb` and `scrcpy-server` are included. The files are not code-signed, so Windows SmartScreen may show a warning.

The app looks for a new release on GitHub when it starts. The installed version can download it, check its SHA-256 and update itself; the portable version opens the download page. Only one copy of the app runs at a time: opening it again brings its window to the front.

**Requirements:** Windows, and a device with Android 5.0 or later. Mirroring does not need root; starting and stopping `frida-server`, and stopping a process, does.

## Getting started

1. On the phone, enable **Developer options**, then **USB debugging**.
2. Plug in the cable and accept the debugging prompt on the phone.
3. Click **Mở màn hình** (Open screen). Repeat for each device.

To go wireless, click the device's name, then **Chuyển sang Wi-Fi** (Switch to Wi-Fi), and unplug the cable. On Android 11+ you can skip the cable: open **Wireless debugging** on the phone and use **Ghép nối bằng mã** (Pair with code).

Click a device's name to open its page: **Tổng quan** (Overview), **Ứng dụng** (Apps), **Frida**, **Log** and **Lệnh adb** (adb commands), all for that device. **Mở màn hình** there keeps its screen next to them. Each device keeps its own log and adb output while you look at another one. The tabs on the left open the same Frida, log and adb tools with a device picker. The lightning button on a screen opens quick tools for that device: stop or restart the current app, and start or stop Frida.

To intercept traffic, start Burp, check its address under **Proxy Burp** on the **Thiết bị** (Devices) tab, then click **Bật proxy Burp** on the device's page. Click **Tắt proxy** before you disconnect it, or the phone stays without a network. Closing the app offers to do this, and plugging the phone in again offers to restore its way to Burp.

To read HTTPS, click **Cài CA từ Burp** (Install CA from Burp) on the device's page and let the phone restart. To remove the CA, delete it from the user credentials in the phone's settings and restart.

With two or more devices connected, tick them in the **Thiết bị** list to open their screens, turn the proxy on or off, install a CA or APKs, or install and start the `frida-server` that matches your computer on all of them at once. The result of each device is listed there, and a busy device is skipped. After a new CA you can restart those phones together.

To record a screen, choose **Quay video** (Record) in its **⋯** menu, and stop with the red button above it. The video goes to the Downloads folder.

In the filter of a log, `-word` leaves out the lines with that word, and `/one|two/` is a regular expression. While an app is chosen, its lines are kept longest.

To run a Frida project, open **Frida → Project** on the left and choose its folder, one of the scripts in its `package.json`, the app and the devices, then click **Chạy** (Run). The screens of those devices open on the same page, and each device runs `npm run <script> -- -D <serial> -f <package>` (`-p <pid>` to attach). The script must pass these to `frida`. Devices that are not ready are skipped, and the row of devices says why. In that row, the box picks where the project runs, and the name shows only that device's screen and output. **Tất cả** (All) shows them together, each line marked with the number and colour of its device. Change a device's number in the **⋯** menu of its screen. Scripts such as a build run on the computer only: clear **Chạy với thiết bị và app** (Run with a device and app) if the guess is wrong. **⋯ → Chạy project Frida…** on an app opens the same form on that device's page, with the app chosen.

**Chạy bằng** (Run with) above the button chooses where a project runs:

- **Trong app** (In the app): the output shows beside the screens, or below them in a narrow window, with a filter, a box to type Frida commands (<kbd>↑</kbd> recalls the last ones) and a **Dừng** (Stop) button. With all devices shown, the command and **Dừng tất cả** (Stop all) go to every one of them. Running again on a device stops its previous run, and closing the app stops them all. Drag the bar next to the output to resize it, or use its buttons to shrink or maximize it, or to put it below the screens. **Ẩn màn hình** (Hide screens) leaves the whole page to the output. The double arrow next to **Project** collapses the column of choices to a run button.
- **Terminal**: a separate cmd, Windows PowerShell or PowerShell 7 window for each device. Use this for Tab completion and command history.
- **Chỉ chép lệnh** (Only copy the command): copies one command for each device and runs nothing.

The **⋯** menu of an app also has the SSL pinning and root bypasses. They restart the app and last until you close their terminal. **Script có sẵn** (Ready-made scripts) under **Frida** has the fake SMS form: a numeric sender and up to 70 characters. Use these only on devices and apps you are allowed to test.

## Mouse and keyboard

| Input | Action |
| --- | --- |
| Left click / drag | Touch / swipe |
| Right click, <kbd>Esc</kbd> | Back |
| Middle click | Home |
| Wheel | Scroll |
| <kbd>Ctrl</kbd>+<kbd>V</kbd> | Paste the computer's clipboard |
| <kbd>Ctrl</kbd>+<kbd>A</kbd>…<kbd>Z</kbd> | Sent to the device, except <kbd>Ctrl</kbd>+<kbd>K</kbd> |
| <kbd>F6</kbd> | Move the keyboard between the device and its buttons |
| <kbd>Ctrl</kbd>+<kbd>K</kbd> | Find an app, a device or a command, with or without Vietnamese marks. Add a device or an action to narrow it down, such as `vi log` |
| <kbd>Alt</kbd>+<kbd>1</kbd>…<kbd>9</kbd> | Go to the device with that number: its screen on **Màn hình**, otherwise the device that the page is about |
| <kbd>Ctrl</kbd>+<kbd>1</kbd>…<kbd>6</kbd> | Switch tabs |
| <kbd>Ctrl</kbd>+<kbd>F</kbd> | Go to the filter of the page, unless the keyboard is on a device |
| <kbd>Ctrl</kbd>+<kbd>Enter</kbd> | Run the project on the **Project** page, unless the keyboard is on a device |
| Arrow keys | Move in a list of apps, which is one stop for <kbd>Tab</kbd> |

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

Tests: `npm test`, `cargo test` in `src-tauri`, and `npm run smoke`, which uses the release build with fake phones. Made with [Tauri 2](https://tauri.app), Rust, TypeScript and WebCodecs. Architecture notes are in [CLAUDE.md](CLAUDE.md) (Vietnamese).

Found a bug or missing something? [Open an issue](https://github.com/nquangit/scrmgr/issues). If the app crashed, add `%LOCALAPPDATA%\dev.scrcpymanager.desktop\logs\errors.txt`. Read it first: it is meant to hold no device or app names.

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
- Bật, tắt proxy Burp cho từng máy; qua cáp USB thì không cần chung mạng.
- Cài CA của Burp vào kho chứng chỉ người dùng (cần root và module như Always Trust User Certificates).
- Chạy project Frida: chọn thư mục, action trong `package.json`, app và một hoặc nhiều máy, xem màn hình các máy ngay bên cạnh.
- Script Frida có sẵn: bypass SSL pinning, bypass root và làm máy nhận SMS giả.
- Quay màn hình ra file MP4, chụp màn hình, lấy dữ liệu riêng của app (cần root), lưu vào thư mục Tải xuống.
- Giữ máy thức, tắt đèn màn hình điện thoại, ngừng nhận clipboard, tắt adb qua mạng.
- Tự kiểm tra bản mới khi mở app; bản cài đặt cập nhật bằng một nút, bản portable mở trang tải.
- Công cụ pentest Android: danh sách app theo tên và package, kèm PID; tải, cài, chạy, dừng `frida-server` (chạy và dừng cần root).

**Cách dùng:** tải [bộ cài](https://github.com/nquangit/scrmgr/releases/latest/download/Scrcpy-Manager-Setup.exe) hoặc [bản portable](https://github.com/nquangit/scrmgr/releases/latest/download/Scrcpy-Manager-Portable.zip), bật **Gỡ lỗi USB** trên điện thoại, cắm cáp, chấp nhận yêu cầu gỡ lỗi rồi bấm **Mở màn hình**.

## License

[Apache License 2.0](LICENSE).

## Credits

Built on [scrcpy](https://github.com/Genymobile/scrcpy) by Genymobile and Romain Vimont (Apache License 2.0). [Frida](https://frida.re) is downloaded from its official releases on request. This is an unofficial project, not affiliated with either.
