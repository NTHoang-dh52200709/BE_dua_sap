# Triển khai backend: Render + TiDB Cloud

Backend chạy trên **Render** (server Node.js), database MySQL chạy trên **TiDB Cloud**.
Website và trang quản trị nằm trên Vercel và gọi API của backend này.

## 1. Tạo database trên TiDB Cloud

1. Đăng ký tại https://tidbcloud.com rồi tạo một cluster **Serverless** (gói miễn phí), chọn khu vực gần Việt Nam (ví dụ Singapore).
2. Vào cluster, bấm **Connect**, chọn **General** (kết nối từ bất kỳ đâu) rồi tạo mật khẩu.
   Ghi lại 4 thông tin: **Host**, **Port** (thường là `4000`), **User** (dạng `abcd1234.root`) và **Password**.
3. Tạo bảng và dữ liệu mẫu **từ máy bạn**: tạo file `backend/.env.cloud` (đã được Git bỏ qua) rồi chạy lệnh:

   ```
   DB_HOST=gateway01.xxx.prod.aws.tidbcloud.com
   DB_PORT=4000
   DB_USER=abcd1234.root
   DB_PASSWORD=mat-khau-tidb
   DB_NAME=dua_sap
   DB_SSL=true
   ```

   ```powershell
   cd backend
   node --env-file=.env.cloud setup-db.js
   ```

   Thấy dòng "Đã tạo database dua_sap..." là xong.
4. Tạo tài khoản admin tổng trên database này:

   ```powershell
   node --env-file=.env.cloud create-admin.js admin@cua-ban.com "Tên Quản Trị"
   ```

## 2. Tạo server trên Render

1. Đăng ký tại https://render.com bằng tài khoản GitHub.
2. **New → Blueprint**, chọn repo `BE_dua_sap`. Render đọc file `render.yaml` và hỏi các biến bí mật:
   - `DB_HOST`, `DB_USER`, `DB_PASSWORD`: lấy ở bước 1.
   - `FRONTEND_ORIGIN`: địa chỉ website và trang quản trị trên Vercel, ví dụ
     `https://ten-web.vercel.app,https://ten-admin.vercel.app` (không có dấu `/` ở cuối).
   - `SMTP_USER`, `SMTP_PASS` (mật khẩu ứng dụng Gmail), `SMTP_FROM`.
3. Đợi build xong, Render cấp địa chỉ dạng `https://dua-sap-api.onrender.com`.
4. Kiểm tra: mở `https://dua-sap-api.onrender.com/api/health`, kết quả đúng là `{"status":"ok"}`.

> Gói miễn phí của Render tự "ngủ" khi lâu không có người dùng, lần gọi đầu tiên sau đó chậm khoảng 30–60 giây.

## 3. Nối website và trang quản trị trên Vercel

- **Website:** trình duyệt gọi `/api/...` cùng tên miền với website, Vercel chuyển tiếp về Render
  (để cookie đăng nhập hoạt động trên mọi trình duyệt). Thêm vào `vercel.json` của website, **trước** mục cuối cùng:

  ```json
  { "source": "/api/:path*", "destination": "https://dua-sap-api.onrender.com/api/:path*" }
  ```

  Biến môi trường trên Vercel của website: `VITE_ADMIN_URL=https://ten-admin.vercel.app`
  (không đặt `VITE_API_URL`).
- **Trang quản trị:** đặt `VITE_API_URL=https://dua-sap-api.onrender.com` và
  `VITE_SITE_URL=https://ten-web.vercel.app`.

## 3b. Gửi email (vì Render chặn cổng SMTP)

Render gói miễn phí chặn các cổng gửi mail (25, 465, 587), nên backend không gửi trực tiếp bằng Gmail được.
Cách đang dùng: website trên Vercel gửi hộ qua hàm `api/send-mail.js` (Vercel không chặn cổng này).

1. Tạo một khóa bí mật ngẫu nhiên (chạy trên máy, dán kết quả vào cả hai nơi bên dưới):

   ```powershell
   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
   ```
2. **Vercel của website** (Settings → Environment Variables), rồi **Redeploy**:
   - `MAIL_RELAY_SECRET` = khóa bí mật vừa tạo
   - `MAIL_SMTP_USER` = địa chỉ Gmail dùng để gửi
   - `MAIL_SMTP_PASS` = mật khẩu ứng dụng Gmail (16 ký tự)
   - `MAIL_FROM` = `Dừa sáp Trà Vinh <địa-chỉ-gmail>`
3. **Render** (dịch vụ `dua-sap-api` → Environment):
   - `MAIL_RELAY_URL` = `https://ten-web.vercel.app/api/send-mail`
   - `MAIL_RELAY_SECRET` = **cùng** khóa bí mật ở bước 2

## 4. Lưu ý

- Mật khẩu và khóa chỉ nằm trong biến môi trường của Render, không đưa vào Git.
- Khi website gọi API qua Vercel, mọi khách dùng chung một địa chỉ IP ở phía backend, nên giới hạn số lần đăng nhập sai
  được tính chung. Dùng tên miền riêng (ví dụ `api.ten-mien.vn`) sẽ khắc phục điều này.
- Đổi cấu hình trên Render xong, dịch vụ tự khởi động lại.
