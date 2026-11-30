// Cấp quyền quản trị cho một tài khoản đã đăng ký.
// Cách dùng:  npm run make-admin -- email@cua-ban.com
import 'dotenv/config'
import mysql from 'mysql2/promise'

const email = String(process.argv[2] || '').trim().toLowerCase()
if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
  console.error('Cách dùng: npm run make-admin -- email@cua-ban.com')
  process.exit(1)
}

const connection = await mysql.createConnection({
  host: process.env.DB_HOST || '127.0.0.1',
  port: Number(process.env.DB_PORT) || 3306,
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || 'dua_sap',
  ssl: process.env.DB_SSL === 'true' ? { minVersion: 'TLSv1.2' } : undefined,
})

try {
  const [result] = await connection.execute("UPDATE users SET role = 'admin' WHERE email = ?", [email])
  if (result.affectedRows === 0) {
    console.error(`Không tìm thấy tài khoản ${email}. Hãy đăng ký trên website trước.`)
    process.exitCode = 1
  } else {
    console.log(`Đã cấp quyền quản trị cho ${email}. Tải lại website để thấy mục Quản trị.`)
  }
} finally {
  await connection.end()
}
