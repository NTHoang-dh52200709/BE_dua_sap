# Backend Dừa Sáp — Node.js + MySQL

Gồm hai phần: **tài khoản** (đăng ký, đăng nhập) và **bán hàng** (sản phẩm, giỏ hàng, đặt hàng, tra cứu đơn, quản trị). Code bán hàng nằm trong `shop.js`.

Thư mục backend độc lập, ngang hàng với frontend. API tài khoản được kế thừa từ PR #1, dùng Express, mysql2, bcrypt và cookie HttpOnly. Mật khẩu được băm; truy vấn dữ liệu người dùng dùng tham số SQL.

## Chạy trên Windows

Cài Node.js 22 trở lên và MySQL 8, khởi động dịch vụ MySQL. Trong PowerShell tại thư mục dự án:

```powershell
cd backend
npm ci
Copy-Item .env.example .env
```

Sửa `.env`: điền `DB_USER`, `DB_PASSWORD`, `DB_HOST`, `DB_PORT` theo MySQL của bạn. MySQL local mặc định dùng cổng 3306 và `DB_SSL=false`; chỉ để mật khẩu trống nếu tài khoản MySQL thực sự không có mật khẩu. `DB_NAME` mặc định là `dua_sap`.

```powershell
npm run db:setup
npm run dev
```

`db:setup` tạo database và bảng nếu chưa có (users, user_sessions, products, orders, order_items), nạp 6 sản phẩm mẫu và tự thêm cột `role` nếu database cũ chưa có. Lệnh không xóa dữ liệu, chạy lại không ghi đè giá/tồn kho đã sửa. Tài khoản dùng bước này cần quyền tạo database và bảng. Có thể nhập `database.sql` bằng MySQL Workbench thay thế (file SQL dùng tên mặc định `dua_sap`).

Kiểm tra kết nối database và API:

```powershell
Invoke-RestMethod http://localhost:3000/api/health
```

Kết quả thành công: `status: ok`. Dùng `npm start` để chạy không theo dõi thay đổi; `npm run check` để kiểm tra cú pháp.

## API

| Phương thức | Đường dẫn | Nội dung JSON |
| --- | --- | --- |
| GET | /api/health | Kiểm tra API và MySQL |
| POST | /api/register | fullName, email, password |
| POST | /api/login | email, password, remember (boolean tùy chọn) |
| GET | /api/me | Thông tin người dùng theo cookie phiên |
| POST | /api/logout | Thu hồi phiên và xóa cookie |

### API bán hàng

| Phương thức | Đường dẫn | Ghi chú |
| --- | --- | --- |
| GET | /api/shop/config | Phí giao hàng, mức miễn phí giao, phương thức thanh toán |
| GET | /api/products | Danh sách sản phẩm đang bán |
| GET | /api/products/:slug | Chi tiết một sản phẩm |
| POST | /api/orders | Đặt hàng: `customer {fullName, phone, email?, address, note?}`, `paymentMethod` (`cod`/`bank`), `items [{productId, quantity}]`. Không cần đăng nhập; nếu đã đăng nhập đơn được gắn vào tài khoản |
| GET | /api/orders/mine | Đơn hàng của tài khoản đang đăng nhập |
| POST | /api/orders/lookup | Tra cứu đơn: `code`, `phone` |
| POST | /api/orders/:code/cancel | Khách tự hủy khi đơn còn "Chờ xác nhận" (chủ tài khoản, hoặc gửi kèm `phone`) |
| GET | /api/admin/summary | Thống kê nhanh (quản trị) |
| GET | /api/admin/orders?status=&q= | Danh sách đơn (quản trị) |
| PATCH | /api/admin/orders/:id | Đổi trạng thái: `pending → confirmed → shipping → completed`, hoặc `cancelled` |
| GET / POST | /api/admin/products | Xem tất cả / thêm sản phẩm (quản trị) |
| PUT | /api/admin/products/:id | Sửa giá, tồn kho, mô tả, ẩn/hiện sản phẩm (quản trị) |

Giá và tồn kho luôn được tính lại ở máy chủ khi đặt hàng (khách không sửa giá được). Đặt hàng chạy trong transaction có khóa dòng nên không bán vượt tồn kho; hủy đơn sẽ hoàn lại tồn kho.

### Tài khoản quản trị

1. Đăng ký tài khoản trên website như bình thường.
2. Chạy `npm run make-admin -- email@cua-ban.com`.
3. Tải lại website, vào **Tài khoản → Quản trị cửa hàng** (hoặc mở `/quan-tri`).

### Cấu hình bán hàng trong `.env`

```
SHIPPING_FEE=30000          # phí giao hàng (VND)
FREE_SHIPPING_FROM=500000   # đơn từ mức này được miễn phí giao (0 = tắt)
BANK_NAME=Vietcombank       # điền đủ 3 dòng BANK_* để bật thanh toán chuyển khoản
BANK_ACCOUNT=0123456789
BANK_ACCOUNT_NAME=NGUYEN VAN A
```

Nếu để trống BANK_*, website chỉ nhận thanh toán khi nhận hàng (COD).

Mật khẩu đăng ký cần ít nhất 8 ký tự và tối đa 72 byte UTF-8. Email phải duy nhất. Đăng ký xong cần đăng nhập. Phiên ghi nhớ tồn tại tối đa 30 ngày; phiên thường tối đa 12 giờ trên máy chủ.

## Kết nối frontend

Frontend hiện có mặc định gọi API cùng hostname ở cổng 3000. Chạy `npm run dev` trong thư mục `frontend` ở terminal khác và mở http://localhost:5173. Khi đổi địa chỉ API, đặt `VITE_API_URL` trong `frontend/.env.local` rồi khởi động lại Vite. Đặt `FRONTEND_ORIGIN` trong backend theo địa chỉ frontend chính xác.

Không commit `.env`. Khi triển khai thực tế, dùng HTTPS và tài khoản MySQL riêng chỉ có quyền cần thiết. Nếu frontend và backend khác site, cấu hình `COOKIE_SAME_SITE=none` và HTTPS.

Thư mục `frontend/backend` từ PR vẫn được giữ nguyên. Để dùng bản này, chỉ khởi động backend tại thư mục này, tránh chạy hai API cùng cổng 3000. Thư mục này nằm ngoài repository Git hiện tại của frontend; cần đưa vào repository phù hợp nếu muốn chia sẻ qua Git.
