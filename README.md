# OpenCode Studio

Phiên bản desktop bọc quanh **OpenCode** với giao diện gốc 100% full màn hình, tích hợp sẵn **tự động xoay IP qua Cloudflare WARP 1.1.1.1 (chỉ áp dụng riêng cho OpenCode)**, **nút gạt bật/tắt `AGENTS.md`**, và **video nền YouTube 60fps** giải mã bằng GPU.

---

## Tính năng nổi bật

1. **Giao diện OpenCode thật 100% & Hồ sơ cô lập:**
   - Tự động khởi chạy `opencode-cli serve --service` ở cổng riêng (`28900`) và tự động đăng nhập thẳng vào workspace, không đụng chạm tới các bản OpenCode khác trên máy.
   - Toàn bộ cấu hình, dữ liệu, cache được lưu riêng tại `%USERPROFILE%\.opencode-studio`.

2. **Tự động xoay IP Cloudflare WARP 1.1.1.1 tích hợp sẵn (Zero-Config):**
   - Khi gặp lỗi hết hạn mức / rate-limit (`429`, `403`, `FreeTierError`, `too many requests`), app tự động:
     1. Đăng ký một danh tính Cloudflare WARP 1.1.1.1 mới trực tiếp qua API (`api.cloudflareclient.com`).
     2. Tạo tunnel SOCKS5 cục bộ (`127.0.0.1:40000`) qua `wireproxy` (nếu có sẵn) hoặc `warp-cli` (fallback).
     3. Gán `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` **chỉ cho tiến trình `opencode-cli`**, không làm đổi IP các ứng dụng khác trên Windows, rồi tự khởi động lại server OpenCode.
   - Hỗ trợ thêm danh sách Proxy HTTP / SOCKS5 cá nhân, kiểm tra ping TCP và xoay định kỳ.

3. **Quản lý `AGENTS.md` bằng nút gạt:**
   - Bấm **AGENTS** trên thanh pill góc trên phải để dán nội dung hoặc chọn file `.md` / `.txt` từ máy.
   - Gạt **ON / OFF** để bật hoặc tắt `AGENTS.md` ngay lập tức (khi tắt vẫn giữ nguyên bản nháp đã dán).

4. **Video nền YouTube 60fps không lag:**
   - Bấm biểu tượng **YouTube** trên thanh pill để dán link YouTube bất kỳ (tải về local bằng `yt-dlp` ở độ phân giải lên tới 1080p/60fps để chạy offline mượt, tự lặp lại khi hết video).
   - Có nút gạt **ON / OFF** tắt hẳn video nền, chỉnh độ rõ (`8%–65%`), và nút **Mute + thanh trượt âm lượng**.

---

## Yêu cầu hệ thống

- **Windows 10 / 11 (x64)**
- **Node.js 20+** ([nodejs.org](https://nodejs.org))
- **OpenCode CLI** (cài sẵn từ OpenCode Desktop hoặc `opencode` trong `PATH`)
- *(Tùy chọn)* `yt-dlp` + `ffmpeg` trong `PATH` nếu muốn dán link YouTube mới trực tiếp trong app.
- *(Tùy chọn)* `wireproxy.exe` (tự động nhận diện nếu có sẵn ở `~/.opencode-studio/bin/wireproxy.exe` hoặc trong gói OpenCode Desktop) hoặc Cloudflare WARP (`warp-cli`).

---

## Hướng dẫn cài đặt & sử dụng

```bash
# 1. Clone repo về máy
git clone https://github.com/hanhdevsgu/opencode-studio.git
cd opencode-studio

# 2. Cài đặt thư viện
npm install

# 3. Chạy kiểm tra unit test (tùy chọn)
npm test

# 4. Mở ứng dụng
npm start
```

### Sử dụng nhanh trên thanh điều khiển (góc trên bên phải)
- **Icon OpenCode + chấm xanh:** Mở bảng xem thông tin server, log và cài đặt nâng cao (`Port`, `opencode.json`).
- **Biểu tượng YouTube + nút gạt:** Dán link YouTube để đổi video nền, chỉnh độ rõ, hoặc gạt **OFF** để tắt hẳn video nền.
- **Nút âm lượng + thanh trượt:** Bật/tắt tiếng hoặc chỉnh âm lượng video nền.
- **Nút `WARP` + `Rotate`:** Xem/chỉnh chế độ xoay IP hoặc bấm **Rotate** để đổi IP ngay lập tức.
- **Nút `AGENTS` + nút gạt:** Dán/nạp file `AGENTS.md` riêng cho app và bật/tắt bằng một cú gạt.
