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
cd src-tauri && cargo clippy --all-targets -- -D warnings   # CI bắt buộc không có cảnh báo
npm run smoke                          # thử bản release với hai điện thoại giả (cần đóng app đang mở)
```

Phải chạy `prepare-resources` trước lần `cargo build` đầu tiên, vì `tauri.conf.json` đóng gói `resources/*`. Tạo bộ cài NSIS (bỏ `--no-bundle`) sẽ khiến Tauri tải công cụ vào `%LOCALAPPDATA%\tauri` trên ổ C.

Để kiểm thử UI tự động, đặt `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9333` rồi điều khiển app qua Chrome DevTools Protocol.

`scripts/smoke.mjs` làm sẵn việc đó: adb giả (`fake-adb.rs`) và một server nói giao thức scrcpy gửi video H.264 thật. Thêm bước mới vào `steps`. Nó dùng thư mục tạm riêng nên không đụng cấu hình đã lưu, và xoá video nó quay trong Tải xuống. Chỉ file lỗi của app là có thêm một dòng mỗi lần chạy.

## CI và phát hành

- Action được ghim theo mã commit, số phiên bản ở chú thích. Nâng thì đổi cả hai.

- `ci.yml` chạy khi đẩy lên `main` và trên pull request, không chạy khi đẩy nhánh khác (tránh chạy hai lần cho một PR).
- Đẩy tag `vX.Y.Z` thì `release.yml` build và phát hành `Scrcpy-Manager-Setup.exe`, `Scrcpy-Manager-Portable.zip`. Phiên bản lấy từ tag, không cần sửa `tauri.conf.json`. Trước khi đẩy tag, ghi các thay đổi người dùng thấy được vào `#tab-changelog` trong `index.html`, dưới đúng số phiên bản của tag.

## Kiến trúc

```
điện thoại: scrcpy-server ──(adb forward: socket video + control)── session.rs
session.rs ── Channel (gói nhị phân) ──> screen.ts: protocol.ts → WebCodecs → canvas
screen.ts  ── invoke('send_control', bytes) ──> session.rs ──> điện thoại
```

- **Rust chỉ chuyển tiếp byte.** `session.rs` khởi động server, bắt tay, cắt luồng video thành từng gói nguyên vẹn. Ý nghĩa của gói và cách mã hoá thông điệp điều khiển chỉ nằm ở `src/protocol.ts`.
- **Vòng đời phiên** thuộc về luồng đọc video trong `session.rs`. Mọi kiểu kết thúc (người dùng đóng, rút cáp, server chết) đều đi qua luồng này: dọn socket và tiến trình, xoá khỏi `Sessions`, rồi gửi một gói rỗng. Giao diện chỉ gỡ màn hình khi nhận gói rỗng đó.
- **Thứ tự thông điệp điều khiển** do `ControlQueue` trong `screen.ts` bảo đảm: mỗi lúc chỉ một `invoke`. Không gọi `send_control` trực tiếp, vì các lệnh song song có thể đảo thứ tự chạm.
- Lệnh Tauri nào chờ adb phải dùng `#[tauri::command(async)]` để không làm đơ UI, và không được giữ khoá `Sessions` trong lúc chờ. Các lệnh này chiếm một trong 64 luồng chung (đặt trong `main`), nên lệnh chạy tới khi người dùng dừng (`run_adb`, `frida_run_project`) phải ở `spawn_blocking`.
- `Adb::shell` bỏ cuộc sau 60 giây, `Adb::run` thì không vì còn dùng để chép file.
- **Màn hình tự đóng** khác với bị đóng: `closing` trong `screen.ts` và `stopped` trong `session.rs`. Chỉ trường hợp đầu có thông báo Mở lại và một dòng trong file lỗi.
- **File lỗi** (`errors.rs`, `logs/errors.txt`) để người dùng đính vào issue công khai: không ghi serial, IP, tên app. Lỗi JS chỉ ghi khi là `Error`, vì chuỗi lỗi từ adb có thể có serial.
- **Quay video** (`recording.ts`, `recording.rs`): `MediaRecorder` trên canvas, mỗi giây ghi một phần xuống đĩa. Phải dùng `avc3`, vì `avc1` giữ cỡ cũ sau khi xoay. Khung hiện tại được vẽ lại đều đặn, nếu không thời gian màn hình đứng yên bị mất. Khi đang quay, màn hình bị ẩn vẫn được giải mã.
- **Thu nhỏ cửa sổ:** trang vẫn báo `visible`, nên `layout()` dựa vào `tauri://resize` có cỡ 0 để ẩn các màn hình.
- **Đóng cửa sổ** đi qua `beforeClose` trong `main.ts` (hỏi tắt proxy, lưu video đang quay). Lỗi ở đó không được giữ cửa sổ lại.
- `adb connect` trả mã thoát 0 cả khi thất bại, nên `adb.rs` phải đọc nội dung đầu ra.

- **Sáu tab** (Màn hình, Thiết bị, Frida, Log, Lệnh adb, Có gì mới) và các mục của trang thiết bị chỉ được ẩn/hiện bằng `hidden`. Không gỡ phần tử màn hình khi chuyển tab, vì phiên vẫn đang chạy.
- **Bố cục màn hình:** `layout.ts` tính kích thước ảnh sao cho các máy có diện tích gần bằng nhau, `layout()` trong `main.ts` áp dụng. Header và hàng nút có kích thước cố định lấy từ hằng số trong `layout.ts`. Chế độ tự động chuyển sang xem một máy khi có ảnh hẹp hơn 150 px.
- **Trang thiết bị** (`#tab-device`) mở khi bấm tên máy. `#tab-frida`, `#tab-log`, `#tab-adb` chỉ có một bản, được chuyển (`movePanel`) giữa trang này và `main`; `#tab-apps` chỉ có ở trang này. Máy của trang chính là thiết bị đích, không có trạng thái thứ hai. Mở trang không tự mở màn hình.
- **Một vùng màn hình dùng chung:** `#screen-stage` được chuyển giữa tab Màn hình, Frida → Project và cột ghim của trang thiết bị, không có bản thứ hai. Ở Project chỉ hiện máy đã chọn, ở cột ghim chỉ hiện máy của trang (`belongsToStage`), các màn hình khác bị ẩn nhưng phải giữ nguyên chỗ trong DOM, vì thứ tự DOM là thứ tự người dùng đã xếp. Vì vậy `layout()` chia hàng bằng `grid-row` và lề trái chứ không bọc từng hàng. Đồng loạt cũng chỉ tới các máy đang thuộc vùng này.
- **Trang Project** chia chỗ bằng lớp CSS, không gỡ phần tử: `output-min`, `output-max` trên `#frida-project` (`runs.ts`), chiều cao đầu ra ở `config.outputSize`, chiều rộng ở `config.outputWidth` khi đặt bên cạnh (`output-beside`, mặc định, trừ khi `config.outputBelow`). Cửa sổ hẹp hơn 1000 px luôn đặt bên dưới, ngưỡng này nằm ở cả `runs.ts` lẫn `style.css`. Đặt bên dưới mà vùng thấp hơn `ROOM` thì chỉ hiện một trong hai (`output-tight`, `screens-first`). Ẩn màn hình là ẩn `#project-screen-slot`; phiên vẫn chạy và `layout()` tự coi như bị ẩn vì vùng có kích thước 0.
- **Không đặt `transform`, `scale` hay `container-type` lên `main` hoặc phần tử bao ngoài màn hình**: menu của màn hình dùng `position: fixed` và sẽ bị lệch.
- **Chuyển động** chỉ để trả lời thao tác, không dùng cho chuyển tab, dòng log hay kéo thanh chia, và không bao giờ đổi cỡ video dần dần. CSS dùng `--quick`, `--enter`, `--leave`. Bằng JavaScript thì phải qua `animate()` (`motion.ts`), vì quy tắc `prefers-reduced-motion` trong `style.css` không tắt được Web Animations. Đổi chỗ màn hình (`moveScreens`) đặt `translate` lên `.screen` trong 180 ms, sau khi `layout()` đã đóng menu. Nút gọi việc lâu thì trả promise cho `wait()` để có vòng quay.
- **Biểu tượng** dùng ở nhiều chỗ là `<symbol>` trong `index.html`, lấy bằng `icon()`. Không dùng ký tự như ✕ hay ⋯ làm biểu tượng.
- **Phím tắt** nằm trong `main.ts`. Khi bàn phím đang ở canvas, mọi phím thuộc về điện thoại, trừ Ctrl+K và Alt+1…9 được bắt trước ở pha capture. Các phím còn lại (Ctrl+số, Ctrl+Enter, Ctrl+F) nghe ở pha bubble và bỏ qua khi `defaultPrevented`. Thêm phím mới thì theo cách thứ hai.
- **Bảng lệnh** (`palette.ts`) chỉ hiện và tìm (`search.ts`, bỏ dấu tiếng Việt); danh sách lệnh do `showPalette` trong `main.ts` và `loadAppCommands` trong `tools.ts` đưa vào. App được đọc lại mỗi lần mở, tên điền sau, nên phải giữ nguyên dòng đang chọn khi danh sách đổi. Lệnh chạy sau khi hộp thoại đã đóng và trả tiêu điểm.
- **Danh sách app** là một điểm dừng Tab, đi lại bằng mũi tên (`arrows.ts`). Hàng mới được nhận qua `MutationObserver`, không cần gọi lại.
- **Màn hình bị ẩn** (`setVisible(false)`) bỏ khung hình nhưng vẫn đọc gói config. Khi hiện lại, chỉ xin key frame nếu đã bỏ khung.
- **Thiết bị đích** của Ứng dụng, Frida, Log và Lệnh adb nằm trong `tools.ts`, chỉ đổi khi người dùng chọn, mở trang của một máy, hoặc máy đó đổi kết nối; mỗi lần đổi phát `targetChanges`. Máy bị ngắt thì vẫn giữ lựa chọn. Thao tác phải dùng serial chụp lúc bấm.
- **Hàng máy của trang Project** (`#project-devices`, `renderDevices` trong `run.ts`) là nơi duy nhất chọn máy ở trang này: ô tích là máy sẽ chạy, `focused` là máy đang xem, dùng chung cho màn hình (`layout()` hỏi `project.focusedDevice`) và đầu ra. Không đặt `focused` là xem tất cả. Nút phóng to của màn hình cũng đổi `focused`, `zoomed` chỉ dùng cho tab Màn hình.
- **Số và màu của máy** (`marks.ts`, `assignMarks` trong `devices.ts`) lưu ở `config.devices[serial].mark`, giống nhau giữa USB và Wi-Fi, giữ tới khi quên máy. Màu lặp lại sau 5 máy nên luôn hiện kèm số.
- **Thông báo** nằm ở phần trống của header mà mọi tab đều chừa, đi qua `notice.ts`: mỗi việc một thẻ, lỗi giữ tới khi người dùng đóng. File này cũng ghi danh sách Hoạt động (50 việc gần nhất, chỉ trong bộ nhớ).
- **Drawer** (`drawer.ts`) mỗi lúc một nội dung: công cụ nhanh của một máy, Kết nối, Hoạt động. Công cụ nhanh gắn với máy đã mở nó, không đổi thiết bị đích. Mọi thao tác app/Frida đi qua `actOnToolDevice` để khoá theo serial ở cả drawer lẫn tab.
- **Cấu hình và thiết bị đã nhớ** nằm trong `localStorage` (`src/store.ts`), khoá theo serial. Bản dev và bản release có origin khác nhau nên không dùng chung.
- **Thao tác hàng loạt** (`bulk.ts`) chạy song song trên các máy đã tích. Ô tích chỉ hiện khi có từ 2 máy sẵn sàng, các nút chỉ hiện khi đã chọn máy và thay chỗ tiêu đề nên danh sách không nhảy. Không có khoá chung: mỗi máy khoá bằng `withDeviceLock` (màn hình, proxy, CA, khởi động lại) hoặc `withToolDeviceLock` (APK, frida-server), máy đang bận bị bỏ qua. Mỗi máy ghi một dòng Hoạt động, cả lượt chỉ có một thẻ thông báo và chỉ khi kết quả không đang hiện. Máy mất kết nối thì mất tích, quay lại không tự được chọn. `bulk.ts` không import `main.ts`.
- **Danh sách thiết bị:** hàng máy sẵn sàng được giữ qua mỗi lần vẽ (`syncList`), nên nút trong hàng phải tra máy theo serial lúc bấm, không giữ tham chiếu. Cột Frida (`readFridaCell`) đọc khi máy kết nối, khi mở tab và sau thao tác, không đọc theo nhịp 2 giây.
- **Xác nhận** dùng `ask()` (`ask.ts`), không dùng `confirm()` vì nó làm đứng mọi video. Trong lúc hỏi, thiết bị đích có thể đổi, nên phải lấy máy trước khi hỏi.
- **So sánh máy theo serial**, không theo tham chiếu: danh sách máy được tạo lại sau mỗi lần quét.
- **Gộp USB và Wi-Fi** (`devices.ts`): `adb.rs` đọc `ro.serialno` ở luồng nền làm `id`, vì một máy Wi-Fi bị treo không được làm chậm danh sách. Máy đã nhớ cũng gộp như vậy. Chỉ gộp khi có nhiều nhất một cáp, vì máy rẻ có thể trùng serial. `devices` trong `main.ts` là danh sách đã gộp, `connections` là mọi kết nối; phiên màn hình vẫn theo serial của từng kết nối.
- **Đồng loạt** (`broadcast.ts`): chỉ lặp lại thông điệp đi qua `input` trong `screen.ts`. Việc nội bộ của một màn hình (`resetVideo`) phải dùng `send`. Cử chỉ kết thúc trên đúng những máy nó bắt đầu, nếu không sẽ có ngón tay bị kẹt.
- **Kéo thả APK:** `dragDropEnabled: true` làm sự kiện kéo thả HTML5 không chạy trên Windows, nên đổi chỗ màn hình dùng pointer events. Nghe sự kiện cần `capabilities/main.json`.
- **Lệnh adb, Log và project chạy trong app** cùng dùng `console.rs` (`src/adb.ts`), mỗi lệnh có id riêng. Đầu ra nằm ở `output.ts`, màu do `ansi.ts` đọc: Lệnh adb dùng `outputView` (mỗi máy một văn bản), project dùng `linesView` (mọi máy chung một danh sách dòng, lọc bằng `hidden`). `lines.ts` giữ dòng chưa xong riêng theo từng lượt chạy để hai máy không dính vào một dòng. `RunEvent::Exit` phải dừng mọi lệnh, vì `logcat` không tự kết thúc và Windows không dừng tiến trình con theo app. Log, đầu ra và lịch sử lệnh giữ riêng theo máy (`stateForTarget`, trong bộ nhớ), lệnh của máy khác vẫn chạy khi chuyển máy. `deviceStateSerial` chuyển chúng sang serial mới khi máy đổi giữa USB và Wi-Fi. `LogParser.keep` là các dòng bị bỏ sau cùng khi đầy, đặt theo app đang lọc. Log chỉ có PID; `logcat.ts` ghép tên app từ `list_apps` và dòng `Start proc`.
- **Không cho tải lại trang** (F5, Ctrl+R, menu chuột phải bị chặn trong `main.ts`): tải lại làm mất mọi màn hình và log, và Tauri gửi lại mọi `invoke` đang chờ nên lệnh chạy hai lần. `Console::run` từ chối lệnh trùng kênh để tiến trình cũ không bị bỏ rơi khi Vite tải lại trang.
- **Đổi chất lượng** nghĩa là mở phiên mới, thay vào chỗ cũ, rồi mới đóng phiên cũ. Vì vậy một thiết bị có thể có hai phiên trong chốc lát, và `onClose` chỉ được xoá phiên của chính nó.
- **Clipboard:** server tự báo khi clipboard điện thoại đổi, Rust ghi vào clipboard máy tính (webview chỉ ghi được khi có focus). Chiều ngược lại đi qua Ctrl+V. Android không cho đọc clipboard khi máy đang khoá.
- **Proxy** (`proxy.rs`) là cài đặt chung của cả điện thoại. Địa chỉ loopback đi qua `adb reverse`, mất khi rút cáp hoặc adbd khởi động lại, nên trạng thái luôn đọc từ thiết bị chứ không lưu trong app. Tắt bằng cách ghi `:0`, không xoá khoá.
- **CA** (`cert.rs`) chỉ được chép vào kho người dùng; module Magisk mới là thứ đưa nó vào kho hệ thống khi khởi động. Không thấy module thì từ chối cài, và app không tự mount. Ghi dạng PEM vì module chép nguyên file mà Flutter không đọc được DER.
- **Trang chạy project** (`run.ts`, logic thuần ở `project.ts`) có danh sách máy riêng, không đổi thiết bị đích. Mở trong trang thiết bị thì chỉ chạy máy của trang (`fixed`) và không được làm mất danh sách đã chọn ở tab ngoài. Danh sách này lưu theo serial (`config.projectDevices`) và chỉ tự chọn lại lúc mở app, tới khi người dùng đổi lựa chọn. Máy chưa sẵn sàng bị bỏ qua kèm lý do, không tự cài gì bằng root. `run.ts` không import `main.ts`, nhận hàm mở màn hình qua tham số. App không biết terminal đã đóng hay chưa, nên chỉ ghi "đã mở terminal". Chạy trong app thì có trạng thái thật (`runs.ts`): mỗi máy một lượt chạy, chạy lại sẽ dừng lượt cũ.
- **Project Frida** chạy script npm của chính project, app không biên dịch gì. `config.runIn` chọn một trong ba cách, cùng lấy tham số đã kiểm tra từ `Run::npm_args` trong `frida.rs`, vì serial, package và tên script nằm trên dòng lệnh của `cmd` hoặc PowerShell:
  - Trong app (`project_process`): không có cửa sổ, stdin là pipe phải giữ mở vì `frida` đọc lệnh REPL từ đó. Dừng phải dùng `taskkill /T`, vì `frida` nằm sâu dưới `npm`. Không dùng cách này cho lệnh adb, vì sẽ dừng cả adb server. Lệnh chạy lâu nên phải ở `spawn_blocking`.
  - Màu của đầu ra cần cả `FORCE_COLOR` (npm, node) lẫn `PYCHARM_HOSTED`: Frida in qua colorama, và colorama chỉ giữ màu cho pipe khi có biến thứ hai.
  - Terminal (`open_project`): phải mở bằng `start`, vì tạo console trực tiếp sẽ thừa hưởng đầu ra đã chuyển hướng của app. Thư mục chỉ đi qua `current_dir`.
  - Chỉ chép lệnh (`project_command`): mỗi máy một dòng, dùng được ở cmd, PowerShell và Git Bash, không cần máy sẵn sàng. Đường dẫn có ký tự mà shell diễn giải thì từ chối.
  - Luôn gọi `npm.cmd`: trong PowerShell, `npm` là `npm.ps1`, có thể bị chặn chạy script hoặc làm mất `--`.
- **Hộp thoại chọn thư mục** dùng `rfd`, không dùng `tauri-plugin-dialog`: bản mới của plugin cần Rust 1.94, bản cũ kéo theo việc đổi phiên bản Tauri.
- **Script có sẵn** nằm ở `agents/*.ts`, là vài dòng gọi `@nquangit/f-kit`; `prepare-resources` biên dịch thành `resources/frida-*.js`. Logic hook sửa ở f-kit, không sửa ở đây. Bypass mở terminal; SMS chạy `frida -q` ngầm trong `com.android.phone` và chỉ tính là xong khi đầu ra có `SMS_SENT`.
- **Tab Frida** có ba phần (Project, Script có sẵn, frida-server), chỉ ẩn/hiện bằng `hidden`. Chỉ server đang chạy và bản khớp máy tính nằm ở danh sách chính; các bản khác trong `<details>` tĩnh để giữ trạng thái mở.
- **Tên app** (`apps::names`) đọc bằng `list_apps` của `scrcpy-server`, mất vài giây và chỉ có ở app có biểu tượng mở. Vì vậy danh sách hiện package trước, tên điền sau vào dòng đang có. App đang chạy đứng đầu, nhưng thứ tự (`appOrder`) chỉ xếp lại khi bấm Làm mới hoặc mở lại danh sách, để dòng vừa bấm không chạy chỗ khác. Đọc lại cùng một máy thì giữ nguyên các dòng (`shownKey`, `syncRows` trong `tools.ts`): dựng lại sẽ mất chỗ cuộn, tiêu điểm và đóng menu ⋯. Vì dòng được giữ, nút trong dòng chỉ được dùng thứ không đổi, như package. `readAppNames` nhớ theo serial, gọi `invalidateAppNames` khi app trên máy thay đổi. Tên do app tự đặt nên luôn hiện kèm package, và mọi lệnh chỉ dùng package.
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
- File Frida giữ tên gốc `frida-server-<phiên bản>-android-<abi>` trong `/data/local/tmp`. Bản tải về được kiểm SHA-256 lấy từ trang release (`expanded_assets`, không dùng API GitHub vì giới hạn 60 lượt/giờ mỗi IP), rồi đẩy qua stdin của `adb exec-in`, không ghi ra đĩa máy tính. `shared_download` cho các máy cài cùng lúc dùng chung một lần tải.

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
