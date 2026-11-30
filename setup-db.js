import 'dotenv/config'
import { readFile } from 'node:fs/promises'
import mysql from 'mysql2/promise'

const database = process.env.DB_NAME || 'dua_sap'
if (!/^[a-zA-Z0-9_]+$/.test(database)) {
  throw new Error('DB_NAME chỉ được chứa chữ cái, chữ số và dấu gạch dưới.')
}

let connection
try {
  connection = await mysql.createConnection({
    host: process.env.DB_HOST || '127.0.0.1',
    port: Number(process.env.DB_PORT) || 3306,
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    ssl: process.env.DB_SSL === 'true' ? { minVersion: 'TLSv1.2' } : undefined,
    connectTimeout: 10000,
    multipleStatements: true,
  })

  // Tạo database + bảng (nếu chưa có). Bảng users cũ đã tồn tại sẽ không bị thay đổi bởi CREATE TABLE IF NOT EXISTS,
  // nên cột role được bổ sung riêng ngay sau đó.
  const sql = await readFile(new URL('./database.sql', import.meta.url), 'utf8')
  const [schemaPart, seedPart] = sql.replaceAll('dua_sap', database).split('-- ===== Dữ liệu sản phẩm ban đầu')
  await connection.query(schemaPart)

  const [roleColumn] = await connection.query(
    `SELECT COLUMN_NAME FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'users' AND COLUMN_NAME = 'role'`,
    [database],
  )
  if (roleColumn.length === 0) {
    await connection.query(
      "ALTER TABLE users ADD COLUMN role VARCHAR(20) NOT NULL DEFAULT 'customer' AFTER password_hash",
    )
    console.log('Đã bổ sung cột role cho bảng users.')
  }

  // Thông tin hồ sơ: số điện thoại và địa chỉ giao hàng mặc định.
  const profileColumns = {
    phone: "VARCHAR(20) NOT NULL DEFAULT ''",
    address_line: "VARCHAR(250) NOT NULL DEFAULT ''",
    ward: "VARCHAR(120) NOT NULL DEFAULT ''",
    province: "VARCHAR(120) NOT NULL DEFAULT ''",
  }
  for (const [column, definition] of Object.entries(profileColumns)) {
    const [existing] = await connection.query(
      `SELECT COLUMN_NAME FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'users' AND COLUMN_NAME = ?`,
      [database, column],
    )
    if (existing.length === 0) {
      await connection.query(`ALTER TABLE users ADD COLUMN ${column} ${definition}`)
      console.log(`Đã bổ sung cột ${column} cho bảng users.`)
    }
  }

  // Chưa có admin tổng nhưng đã có admin: nâng tài khoản admin tạo sớm nhất lên admin tổng.
  const [[{ supers }]] = await connection.query("SELECT COUNT(*) AS supers FROM users WHERE role = 'superadmin'")
  if (Number(supers) === 0) {
    const [promoted] = await connection.query(
      "UPDATE users SET role = 'superadmin' WHERE role = 'admin' ORDER BY created_at, id LIMIT 1",
    )
    if (promoted.affectedRows > 0) console.log('Đã nâng tài khoản admin đầu tiên lên admin tổng.')
  }

  await connection.query(`-- ===== Dữ liệu sản phẩm ban đầu${seedPart}`)
  const [[{ total }]] = await connection.query('SELECT COUNT(*) AS total FROM products')

  console.log(`Đã tạo database ${database}: users, user_sessions, products, orders, order_items (${total} sản phẩm).`)
} catch (error) {
  console.error(`Không thể tạo database (${error.code || 'UNKNOWN'}): ${error.sqlMessage || error.message}`)
  process.exitCode = 1
} finally {
  if (connection) await connection.end()
}
