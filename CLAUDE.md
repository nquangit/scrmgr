# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Mục tiêu

App desktop (Tauri 2 + Rust, giao diện TypeScript thuần, tiếng Việt) quản lý thiết bị Android qua adb (USB và Wi-Fi). Mở và điều khiển nhiều màn hình cùng lúc trong **một cửa sổ duy nhất**, mọi thao tác làm được qua UI. Kèm công cụ cho pentest Android: danh sách app/package, quản lý `frida-server`.

Không nhúng hay gọi client `scrcpy` gốc: client đó là C/SDL, mỗi tiến trình chỉ mở một thiết bị trong cửa sổ riêng. App này tự đóng vai client và chỉ dùng lại `scrcpy-server`, build từ submodule `vendor/scrcpy`.

## Lệnh

Cần: Rust ≥ 1.92 (MSVC), Node ≥ 24, JDK (`javac` trong PATH), Android SDK (platform ≥ 35, build-tools, platform-tools).

Không ghi dữ liệu tải về hay build vào ổ C. Đặt các biến này trước (Git Bash):

```bash
export ANDROID_HOME='D:\bin\Android\SDK' CARGO_HOME='F:/tmp/cargo-home' npm_config_cache='F:/tmp/npm-cache' TEMP='F:\tmp\temp' TMP='F:\tmp\temp'
```

```bash
git submodule update --init            # lấy mã nguồn scrcpy
npm install
npm run prepare-resources              # build scrcpy-server và script Frida, chép adb vào src-tauri/resources (bị gitignore)
npx tauri dev                          # chạy app
npx tauri build --no-bundle            # bản release, chưa đóng gói
npm run build                          # kiểm tra kiểu + build giao diện
npm test                               # test TypeScript
node --test --test-name-pattern="touch" src/protocol.test.ts
cd src-tauri && cargo test             # test Rust
cd src-tauri && cargo test adb::tests::finds_wifi_ip
```

Phải chạy `prepare-resources` trước lần `cargo build` đầu tiên, vì `tauri.conf.json` đóng gói `resources/*`. Tạo bộ cài NSIS (bỏ `--no-bundle`) sẽ khiến Tauri tải công cụ vào `%LOCALAPPDATA%\tauri` trên ổ C.

Để kiểm thử UI tự động, đặt `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9333` rồi điều khiển app qua Chrome DevTools Protocol.

## CI và phát hành

- `ci.yml` chạy khi đẩy lên `main` và trên pull request, không chạy khi đẩy nhánh khác (tránh chạy hai lần cho một PR).
- Đẩy tag `vX.Y.Z` thì `release.yml` build và phát hành `Scrcpy-Manager-Setup.exe`, `Scrcpy-Manager-Portable.zip`. Phiên bản lấy từ tag, không cần sửa `tauri.conf.json`.

## Kiến trúc

```
điện thoại: scrcpy-server ──(adb forward: socket video + control)── session.rs
session.rs ── Channel (gói nhị phân) ──> screen.ts: protocol.ts → WebCodecs → canvas
screen.ts  ── invoke('send_control', bytes) ──> session.rs ──> điện thoại
```

- **Rust chỉ chuyển tiếp byte.** `session.rs` khởi động server, bắt tay, cắt luồng video thành từng gói nguyên vẹn. Ý nghĩa của gói và cách mã hoá thông điệp điều khiển chỉ nằm ở `src/protocol.ts`.
- **Vòng đời phiên** thuộc về luồng đọc video trong `session.rs`. Mọi kiểu kết thúc (người dùng đóng, rút cáp, server chết) đều đi qua luồng này: dọn socket và tiến trình, xoá khỏi `Sessions`, rồi gửi một gói rỗng. Giao diện chỉ gỡ màn hình khi nhận gói rỗng đó.
- **Thứ tự thông điệp điều khiển** do `ControlQueue` trong `screen.ts` bảo đảm: mỗi lúc chỉ một `invoke`. Không gọi `send_control` trực tiếp, vì các lệnh song song có thể đảo thứ tự chạm.
- Lệnh Tauri nào chờ adb phải dùng `#[tauri::command(async)]` để không làm đơ UI, và không được giữ khoá `Sessions` trong lúc chờ.
- `adb connect` trả mã thoát 0 cả khi thất bại, nên `adb.rs` phải đọc nội dung đầu ra.

- **Sáu tab** (Màn hình, Thiết bị, Ứng dụng, Frida, Log, Lệnh adb) chỉ được ẩn/hiện bằng `hidden`. Không gỡ phần tử màn hình khi chuyển tab, vì phiên vẫn đang chạy.
- **Bố cục màn hình:** `layout.ts` tính kích thước ảnh sao cho các máy có diện tích gần bằng nhau, `layout()` trong `main.ts` áp dụng. Header và hàng nút có kích thước cố định lấy từ hằng số trong `layout.ts`. Chế độ tự động chuyển sang xem một máy khi có ảnh hẹp hơn 150 px.
- **Màn hình bị ẩn** (`setVisible(false)`) bỏ khung hình nhưng vẫn đọc gói config. Khi hiện lại, chỉ xin key frame nếu đã bỏ khung.
- **Thiết bị đích** của Ứng dụng, Frida, Log và Lệnh adb nằm trong `tools.ts`, chỉ đổi khi người dùng chọn. Máy bị ngắt thì vẫn giữ lựa chọn. Thao tác phải dùng serial chụp lúc bấm.
- **Thông báo** đi qua `notice.ts`: mỗi việc một thẻ, lỗi giữ tới khi người dùng đóng. File này cũng ghi danh sách Hoạt động (50 việc gần nhất, chỉ trong bộ nhớ).
- **Drawer** (`drawer.ts`) mỗi lúc một nội dung: công cụ nhanh của một máy, Kết nối, Hoạt động. Công cụ nhanh gắn với máy đã mở nó, không đổi thiết bị đích. Mọi thao tác app/Frida đi qua `actOnToolDevice` để khoá theo serial ở cả drawer lẫn tab.
- **Cấu hình và thiết bị đã nhớ** nằm trong `localStorage` (`src/store.ts`), khoá theo serial. Bản dev và bản release có origin khác nhau nên không dùng chung.
- **Gộp USB và Wi-Fi** (`devices.ts`): `adb.rs` đọc `ro.serialno` ở luồng nền làm `id`, vì một máy Wi-Fi bị treo không được làm chậm danh sách. Chỉ gộp khi có nhiều nhất một cáp, vì máy rẻ có thể trùng serial. `devices` trong `main.ts` là danh sách đã gộp, `connections` là mọi kết nối; phiên màn hình vẫn theo serial của từng kết nối.
- **Đồng loạt** (`broadcast.ts`): chỉ lặp lại thông điệp đi qua `input` trong `screen.ts`. Việc nội bộ của một màn hình (`resetVideo`) phải dùng `send`. Cử chỉ kết thúc trên đúng những máy nó bắt đầu, nếu không sẽ có ngón tay bị kẹt.
- **Kéo thả APK:** `dragDropEnabled: true` làm sự kiện kéo thả HTML5 không chạy trên Windows, nên đổi chỗ màn hình dùng pointer events. Nghe sự kiện cần `capabilities/main.json`.
- **Lệnh adb và Log** cùng dùng `console.rs` (`src/adb.ts`), mỗi lệnh có id riêng. `RunEvent::Exit` phải dừng mọi lệnh, vì `logcat` không tự kết thúc và Windows không dừng tiến trình con theo app. Log chỉ có PID; `logcat.ts` ghép tên app từ `list_apps` và dòng `Start proc`.
- **Đổi chất lượng** nghĩa là mở phiên mới, thay vào chỗ cũ, rồi mới đóng phiên cũ. Vì vậy một thiết bị có thể có hai phiên trong chốc lát, và `onClose` chỉ được xoá phiên của chính nó.
- **Clipboard:** server tự báo khi clipboard điện thoại đổi, Rust ghi vào clipboard máy tính (webview chỉ ghi được khi có focus). Chiều ngược lại đi qua Ctrl+V. Android không cho đọc clipboard khi máy đang khoá.
- **Proxy** (`proxy.rs`) là cài đặt chung của cả điện thoại. Địa chỉ loopback đi qua `adb reverse`, mất khi rút cáp hoặc adbd khởi động lại, nên trạng thái luôn đọc từ thiết bị chứ không lưu trong app. Tắt bằng cách ghi `:0`, không xoá khoá.
- **CA** (`cert.rs`) chỉ được chép vào kho người dùng; module Magisk mới là thứ đưa nó vào kho hệ thống khi khởi động. Không thấy module thì từ chối cài, và app không tự mount. Ghi dạng PEM vì module chép nguyên file mà Flutter không đọc được DER.
- **Project Frida** (`frida::run_project`) chạy `npm run dev` của chính project trong cửa sổ terminal riêng, app không biên dịch hay đọc đầu ra. Phải mở bằng `start`: tạo console trực tiếp sẽ thừa hưởng đầu ra đã chuyển hướng của app. Serial và package nằm trên dòng lệnh của `cmd` nên phải kiểm tra; thư mục chỉ đi qua `current_dir`.
- **Script có sẵn** nằm ở `agents/*.ts`, là vài dòng gọi `@nquangit/f-kit`; `prepare-resources` biên dịch thành `resources/frida-*.js`. Logic hook sửa ở f-kit, không sửa ở đây. Bypass mở terminal; SMS chạy `frida -q` ngầm trong `com.android.phone` và chỉ tính là xong khi đầu ra có `SMS_SENT`.
- **Gắn Frida** phải dùng `-p` với PID từ `pidof`: `-N` chỉ thấy app có biểu tượng mở.
- **Giữ máy thức và Nhận clipboard** là tuỳ chọn lúc mở phiên, nên đổi chúng sẽ mở lại các màn hình đang mở. Dùng `keep_active`, không dùng `stay_awake`: khi thay phiên, phiên cũ kết thúc sau và sẽ hoàn nguyên cài đặt mà phiên mới đang cần.
- **Lấy dữ liệu nhị phân** từ thiết bị phải dùng `exec-out`, vì `adb shell` trên Windows đổi ký tự xuống dòng. `exec-out` không trả mã thoát và im lặng khi đứt kết nối, nên `pull_data` tự gắn `END_MARK` ở cuối.
- **Cập nhật** (`update.rs`): chỉ bản có `uninstall.exe` bên cạnh (bản cài bằng NSIS) mới tự cập nhật: tải `Scrcpy-Manager-Setup.exe`, bắt buộc khớp SHA-256 của GitHub, chạy `/P /UPDATE /R` rồi thoát app. Đổi tên file này trong `release.yml` sẽ làm hỏng cập nhật của mọi bản đã phát hành. `installer.nsh` dừng adb server trước khi chép nếu nó đang khoá `adb.exe` của app, vì server sống lâu hơn app. Tải từ GitHub Releases dùng chung `github.rs` với Frida.
- **Một app mỗi lúc:** `tauri-plugin-single-instance` phải là plugin đầu tiên. Bản debug không khoá và không kiểm tra cập nhật, để chạy được cạnh bản đã cài.
- **Tắt adb Wi-Fi** khởi động lại adbd: mọi phiên, Frida và `adb reverse` của máy đó đều bị ngắt.

### Lệnh chạy trên thiết bị (`apps.rs`, `cert.rs`, `frida.rs`, `processes.rs`, `proxy.rs`)

- `adb shell` ghép tham số thành một chuỗi cho shell của thiết bị, `frida.rs` và `cert.rs` còn chạy bằng root. Mọi giá trị đưa vào `Adb::shell` phải qua hàm kiểm tra (`check_package`, `is_server_file`, `is_version`, `parse_address`). Ngoại lệ duy nhất là tab Lệnh adb: người dùng tự gõ cả lệnh.
- Tiến trình nền phải chuyển hướng cả stdin, stdout, stderr, nếu không `adb shell` không bao giờ trả về.
- Tên file APK do thiết bị trả về là dữ liệu không tin cậy: `package_apks` kiểm tra trước khi ghi xuống đĩa.
- File Frida giữ tên gốc `frida-server-<phiên bản>-android-<abi>` trong `/data/local/tmp`. Bản tải về được kiểm SHA-256 lấy từ trang release (`expanded_assets`, không dùng API GitHub vì giới hạn 60 lượt/giờ mỗi IP), rồi đẩy qua stdin của `adb exec-in`, không ghi ra đĩa máy tính.

## Giao thức scrcpy

Giao thức là nội bộ của scrcpy và đổi theo từng phiên bản; server từ chối client khác phiên bản. Khi nâng submodule:

1. Checkout tag mới trong `vendor/scrcpy`.
2. Sửa `SERVER_VERSION` trong `session.rs` (`prepare-resources` báo lỗi nếu lệch).
3. Đối chiếu `protocol.ts` với `app/src/control_msg.c`, `app/tests/test_control_msg_serialize.c`, và `handshake()` với `DesktopConnection.java`, `Streamer.java`. Tin mã nguồn hơn `doc/develop.md`, tài liệu này có thể cũ hơn.

Các điểm dễ sai:

- Dùng tunnel `forward`: adb chấp nhận kết nối ngay cả khi server chưa chạy, chỉ byte giả đầu tiên mới chứng minh server đã sẵn sàng.
- H.264 ở dạng Annex B, SPS/PPS nằm trong gói config riêng và phải được ghép vào trước mỗi key frame.
- Toạ độ chạm phải đi kèm đúng kích thước khung video hiện tại, nếu không server bỏ qua sự kiện.
- Android chỉ gõ trực tiếp được ký tự ASCII; ký tự khác (tiếng Việt) được gửi bằng clipboard + dán.

Không sửa file trong `vendor/scrcpy`. Khác biệt cần cho việc build nằm trong `scripts/prepare-resources.mjs`.
