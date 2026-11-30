// Tạo tài khoản admin tổng (superadmin, không cần OTP). Admin tổng cấp quyền cho admin khác,
// đặt lại mật khẩu và xóa tài khoản; không ai khác có thể sửa hay xóa tài khoản này.
// Cách dùng:  npm run create-admin -- email@cua-ban.com "Họ và tên"
// Mật khẩu được hỏi trực tiếp trong cửa sổ dòng lệnh (hiện dấu * khi gõ).
import bcrypt from 'bcryptjs'
import 'dotenv/config'
import mysql from 'mysql2/promise'

const email = String(process.argv[2] || '').trim().toLowerCase()
const fullName = String(process.argv[3] || '').trim()

if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || fullName.length < 2 || fullName.length > 100) {
  console.error('Cách dùng: npm run create-admin -- email@cua-ban.com "Họ và tên"')
  process.exit(1)
}

const NEWLINE = String.fromCharCode(10)

// Đọc mật khẩu: hiện dấu * cho mỗi ký tự, hỗ trợ xóa lùi (Backspace) và dán.
const askHidden = (question) => new Promise((resolve) => {
  const { stdin, stdout } = process
  let value = ''
  stdout.write(question)
  stdin.setRawMode?.(true)
  stdin.resume()
  stdin.setEncoding('utf8')

  const finish = () => {
    stdin.removeListener('data', onData)
    stdin.setRawMode?.(false)
    stdin.pause()
    stdout.write(NEWLINE)
    resolve(value)
  }
  const onData = (chunk) => {
    for (const char of chunk) {
      if (char === '\r' || char === '\n') return finish()
      if (char === '\u0003') {
        stdout.write(NEWLINE)
        process.exit(130)
      }
      if (char === '\u007f' || char === '\b') {
        if (value.length > 0) {
          value = value.slice(0, -1)
          stdout.write('\b \b')
        }
      } else if (char >= ' ') {
        value += char
        stdout.write('*')
      }
    }
  }
  stdin.on('data', onData)
})

let password = ''
for (let attempt = 1; attempt <= 3; attempt += 1) {
  const first = await askHidden('Mật khẩu (8–72 ký tự): ')
  if (first.length < 8 || Buffer.byteLength(first, 'utf8') > 72) {
    console.error('Mật khẩu cần từ 8 ký tự và tối đa 72 byte. Thử lại.')
    continue
  }
  const second = await askHidden('Nhập lại mật khẩu: ')
  if (second === first) {
    password = first
    break
  }
  console.error(`Mật khẩu nhập lại không khớp (lần ${attempt}/3). Thử lại.`)
}
if (!password) {
  console.error('Không đặt được mật khẩu. Hãy chạy lại lệnh.')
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
  await connection.execute(
    "INSERT INTO users (full_name, email, password_hash, role) VALUES (?, ?, ?, 'superadmin')",
    [fullName, email, await bcrypt.hash(password, 12)],
  )
  console.log(`Đã tạo tài khoản admin tổng ${email}. Đăng nhập tại trang quản trị bằng email và mật khẩu vừa nhập.`)
} catch (error) {
  if (error.code === 'ER_DUP_ENTRY') {
    console.error(`Email ${email} đã có tài khoản. Hãy dùng email khác, hoặc cấp quyền trong trang quản trị / chạy: npm run make-admin -- ${email}`)
  } else {
    console.error(`Không thể tạo tài khoản (${error.code || 'UNKNOWN'}): ${error.sqlMessage || error.message}`)
  }
  process.exitCode = 1
} finally {
  await connection.end()
}
