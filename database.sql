CREATE DATABASE IF NOT EXISTS dua_sap
  CHARACTER SET utf8mb4
  COLLATE utf8mb4_unicode_ci;

USE dua_sap;

-- ===== Tài khoản =====
CREATE TABLE IF NOT EXISTS users (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  full_name VARCHAR(100) NOT NULL,
  email VARCHAR(255) NOT NULL,
  password_hash VARCHAR(255) NOT NULL,
  role VARCHAR(20) NOT NULL DEFAULT 'customer' COMMENT 'customer | admin',
  phone VARCHAR(20) NOT NULL DEFAULT '',
  address_line VARCHAR(250) NOT NULL DEFAULT '',
  ward VARCHAR(120) NOT NULL DEFAULT '',
  province VARCHAR(120) NOT NULL DEFAULT '',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY users_email_unique (email)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS user_sessions (
  token_hash CHAR(64) NOT NULL,
  user_id BIGINT UNSIGNED NOT NULL,
  expires_at DATETIME NOT NULL COMMENT 'UTC expiry',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (token_hash),
  KEY user_sessions_user_id_idx (user_id),
  KEY user_sessions_expires_at_idx (expires_at),
  CONSTRAINT user_sessions_user_fk
    FOREIGN KEY (user_id) REFERENCES users (id)
    ON DELETE CASCADE
) ENGINE=InnoDB;

-- Đăng ký chờ xác nhận OTP: tài khoản chỉ được tạo vào bảng users sau khi nhập đúng mã.
CREATE TABLE IF NOT EXISTS pending_registrations (
  email VARCHAR(255) NOT NULL,
  full_name VARCHAR(100) NOT NULL,
  password_hash VARCHAR(255) NOT NULL,
  otp_hash CHAR(64) NOT NULL,
  attempts TINYINT UNSIGNED NOT NULL DEFAULT 0,
  expires_at DATETIME NOT NULL COMMENT 'UTC expiry',
  last_sent_at DATETIME NOT NULL COMMENT 'UTC',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (email),
  KEY pending_registrations_expires_idx (expires_at)
) ENGINE=InnoDB;

-- Mã OTP đặt lại mật khẩu (quên mật khẩu).
CREATE TABLE IF NOT EXISTS password_resets (
  email VARCHAR(255) NOT NULL,
  otp_hash CHAR(64) NOT NULL,
  attempts TINYINT UNSIGNED NOT NULL DEFAULT 0,
  expires_at DATETIME NOT NULL COMMENT 'UTC expiry',
  last_sent_at DATETIME NOT NULL COMMENT 'UTC',
  PRIMARY KEY (email),
  KEY password_resets_expires_idx (expires_at)
) ENGINE=InnoDB;

-- Mã chuyển phiên từ website sang trang quản trị (sống 60 giây, dùng một lần).
CREATE TABLE IF NOT EXISTS admin_handoffs (
  code_hash CHAR(64) NOT NULL,
  user_id BIGINT UNSIGNED NOT NULL,
  expires_at DATETIME NOT NULL COMMENT 'UTC expiry',
  PRIMARY KEY (code_hash),
  KEY admin_handoffs_expires_idx (expires_at),
  CONSTRAINT admin_handoffs_user_fk
    FOREIGN KEY (user_id) REFERENCES users (id)
    ON DELETE CASCADE
) ENGINE=InnoDB;

-- ===== Bán hàng =====
CREATE TABLE IF NOT EXISTS products (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  slug VARCHAR(120) NOT NULL,
  name VARCHAR(150) NOT NULL,
  category VARCHAR(60) NOT NULL,
  badge VARCHAR(60) NULL,
  short_description VARCHAR(500) NOT NULL,
  description TEXT NULL,
  image VARCHAR(255) NOT NULL,
  price INT UNSIGNED NOT NULL COMMENT 'VND',
  unit VARCHAR(60) NOT NULL,
  stock INT UNSIGNED NOT NULL DEFAULT 0,
  sort_order INT NOT NULL DEFAULT 0,
  featured TINYINT(1) NOT NULL DEFAULT 0,
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY products_slug_unique (slug),
  KEY products_active_sort_idx (is_active, sort_order)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS orders (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  code VARCHAR(20) NOT NULL,
  user_id BIGINT UNSIGNED NULL,
  customer_name VARCHAR(100) NOT NULL,
  phone VARCHAR(20) NOT NULL,
  email VARCHAR(255) NULL,
  address VARCHAR(500) NOT NULL,
  note VARCHAR(500) NULL,
  payment_method VARCHAR(20) NOT NULL COMMENT 'cod | bank',
  status VARCHAR(20) NOT NULL DEFAULT 'pending' COMMENT 'pending | confirmed | shipping | completed | cancelled',
  subtotal INT UNSIGNED NOT NULL,
  shipping_fee INT UNSIGNED NOT NULL,
  total INT UNSIGNED NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY orders_code_unique (code),
  KEY orders_user_id_idx (user_id),
  KEY orders_status_idx (status),
  KEY orders_created_at_idx (created_at),
  CONSTRAINT orders_user_fk
    FOREIGN KEY (user_id) REFERENCES users (id)
    ON DELETE SET NULL
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS order_items (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  order_id BIGINT UNSIGNED NOT NULL,
  product_id INT UNSIGNED NULL,
  product_name VARCHAR(150) NOT NULL,
  product_image VARCHAR(255) NULL,
  unit VARCHAR(60) NOT NULL,
  unit_price INT UNSIGNED NOT NULL,
  quantity INT UNSIGNED NOT NULL,
  line_total INT UNSIGNED NOT NULL,
  PRIMARY KEY (id),
  KEY order_items_order_id_idx (order_id),
  CONSTRAINT order_items_order_fk
    FOREIGN KEY (order_id) REFERENCES orders (id)
    ON DELETE CASCADE,
  CONSTRAINT order_items_product_fk
    FOREIGN KEY (product_id) REFERENCES products (id)
    ON DELETE SET NULL
) ENGINE=InnoDB;

-- ===== Dữ liệu sản phẩm ban đầu (lấy từ 6 sản phẩm trên website) =====
-- INSERT IGNORE: chạy lại không ghi đè giá/tồn kho đã sửa trong trang quản trị.
-- Giá và quy cách là giá mẫu, chỉnh lại trong trang Quản trị cho đúng thực tế.
INSERT IGNORE INTO products
  (slug, name, category, badge, short_description, description, image, price, unit, stock, sort_order, featured)
VALUES
  ('dua-sap-tuoi', 'Dừa sáp tươi', 'Tươi sống', 'Nguyên bản',
   'Cơm dừa dày, mềm xốp và dịch dừa sánh là điểm nhấn của trái sáp tươi. Dùng trực tiếp để cảm nhận kết cấu hoặc làm nguyên liệu cho món ăn yêu thích.',
   'Trái dừa sáp được tuyển chọn từ các vườn ở Cầu Kè, Trà Vinh. Khi đạt độ thu hoạch, trái sáp có cơm dày, mềm xốp và dẻo, dịch dừa sánh hơn dừa thường. Ngon nhất khi dằm cùng sữa đặc và đá, xay sinh tố hoặc dùng làm nguyên liệu cho bánh, kem. Độ đặc ruột có thể khác nhau giữa từng trái. Bảo quản nơi thoáng mát, dùng trong vài ngày sau khi nhận.',
   '/images/duasaptuoi.jpg', 150000, 'Trái', 40, 1, 1),
  ('dua-sap-soi', 'Dừa sáp sợi', 'Sơ chế', 'Thủ công',
   'Cơm dừa sáp được cắt sợi và chế biến thành sản phẩm tiện dùng. Có thể kết hợp với sữa chua, trái cây hoặc bánh để tạo thêm vị béo và độ dẻo.',
   'Cơm dừa sáp được cắt sợi và chế biến thành sản phẩm tiện dùng, giữ vị béo dịu và độ dẻo đặc trưng. Ăn kèm sữa chua, chè, trái cây hoặc dùng làm topping cho bánh. Bảo quản ngăn mát sau khi mở nắp.',
   '/images/duasapsoi.jpg', 95000, 'Hũ 500g', 60, 2, 0),
  ('keo-dua-sap', 'Kẹo dừa sáp', 'Quà tặng', 'Quà nhỏ',
   'Từng viên kẹo gói hương vị dừa sáp trong hình thức nhỏ gọn. Vị nguyên bản, lá dứa và ca cao đem đến nhiều lựa chọn để thưởng thức hoặc làm quà.',
   'Kẹo dừa sáp với ba vị nguyên bản, lá dứa và ca cao. Từng viên được gói riêng, tiện mang theo hoặc làm quà biếu. Bảo quản nơi khô ráo, tránh ánh nắng trực tiếp.',
   '/images/keoduasap.jpg', 45000, 'Hộp 250g', 120, 3, 0),
  ('banh-dua-sap', 'Bánh dừa sáp', 'Ẩm thực', 'Bếp địa phương',
   'Cơm dừa sáp bổ sung vị béo và độ mềm cho các công thức bánh. Cách phối hợp nguyên liệu mang đến những biến tấu phù hợp với bữa ăn nhẹ hoặc bàn trà.',
   'Bánh làm từ cơm dừa sáp kết hợp nguyên liệu địa phương, vị béo nhẹ và mềm. Phù hợp cho bữa ăn nhẹ, bàn trà hoặc làm quà. Bảo quản nơi khô ráo, đậy kín sau khi mở.',
   '/images/banhduasap.png', 65000, 'Hộp 300g', 80, 4, 0),
  ('do-uong-dua-sap', 'Đồ uống dừa sáp', 'Đồ uống', 'Mát lành',
   'Sinh tố và các thức uống pha cùng sữa khai thác độ sánh mềm của cơm dừa sáp. Có thể biến tấu với trái cây, đá và mức ngọt phù hợp khẩu vị.',
   'Thức uống pha cùng sữa, khai thác độ sánh mềm của cơm dừa sáp. Uống lạnh ngon hơn; có thể thêm đá hoặc trái cây theo khẩu vị. Bảo quản ngăn mát và dùng trước hạn in trên bao bì.',
   '/images/thucuongtuduasap.jpg', 60000, 'Lốc 4 chai', 70, 5, 0),
  ('qua-tang-dac-san', 'Quà tặng đặc sản', 'Quà tặng', 'Trà Vinh',
   'Các sản phẩm đóng hộp giúp người dùng mang hương vị dừa sáp về làm quà. Một hộp đặc sản cũng là lời giới thiệu về vùng trồng và người làm ra sản phẩm.',
   'Hộp quà tổng hợp các sản phẩm từ dừa sáp Trà Vinh, đóng gói chỉn chu để biếu tặng. Mỗi hộp kèm thông tin về vùng trồng Cầu Kè và chỉ dẫn địa lý của sản phẩm.',
   '/images/quatang.jpg', 350000, 'Hộp quà', 30, 6, 1);
