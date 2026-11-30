import 'dotenv/config'
import bcrypt from 'bcryptjs'
import cors from 'cors'
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
import express from 'express'
import rateLimit from 'express-rate-limit'
import helmet from 'helmet'
import mysql from 'mysql2/promise'
import { sendPasswordResetOtp, sendRegistrationOtp } from './mailer.js'
import { registerShopRoutes } from './shop.js'

const ADMIN_ROLES = ['admin', 'superadmin']
const isAdminRole = (role) => ADMIN_ROLES.includes(role)

const requiredDatabaseSettings = ['DB_HOST', 'DB_USER', 'DB_NAME']
const missingSettings = requiredDatabaseSettings.filter((setting) => !process.env[setting])
const placeholderSettings = ['DB_HOST', 'DB_USER', 'DB_PASSWORD', 'DB_NAME'].filter((setting) => {
  const value = process.env[setting]?.trim()
  return value?.startsWith('<') && value.endsWith('>')
})

if (missingSettings.length > 0) {
  throw new Error(`Missing database configuration: ${missingSettings.join(', ')}`)
}

if (placeholderSettings.length > 0) {
  throw new Error(
    `Database configuration still contains placeholder values: ${placeholderSettings.join(', ')}. ` +
      'Replace them with the real TiDB connection values in backend/.env.',
  )
}

const app = express()
const port = Number(process.env.PORT) || 3000
const sessionCookieName = 'dua_sap_session'
const sessionMaxAgeMs = 30 * 24 * 60 * 60 * 1000
const temporarySessionMaxAgeMs = 12 * 60 * 60 * 1000
const adminSessionMaxAgeMs = 8 * 60 * 60 * 1000
const dummyPasswordHash = bcrypt.hashSync(randomBytes(12).toString('hex'), 12)
const cookieSameSite = (process.env.COOKIE_SAME_SITE || 'lax').toLowerCase()

if (!['lax', 'strict', 'none'].includes(cookieSameSite)) {
  throw new Error('COOKIE_SAME_SITE must be lax, strict, or none.')
}

const sessionCookieOptions = {
  httpOnly: true,
  secure: process.env.NODE_ENV === 'production' || cookieSameSite === 'none',
  sameSite: cookieSameSite,
  path: '/',
}

const databaseOptions = {
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT) || 3306,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD ?? '',
  database: process.env.DB_NAME,
  waitForConnections: true,
  connectionLimit: 10,
}

if (process.env.DB_SSL === 'true') {
  databaseOptions.ssl = { minVersion: 'TLSv1.2' }
}

const pool = mysql.createPool({
  ...databaseOptions,
})

const frontendOrigins = process.env.FRONTEND_ORIGIN
  ? process.env.FRONTEND_ORIGIN.split(',').map((origin) => origin.trim()).filter(Boolean)
  : ['http://localhost:5173', 'http://127.0.0.1:5173', 'http://localhost:5174', 'http://127.0.0.1:5174']

if (process.env.TRUST_PROXY) app.set('trust proxy', Number(process.env.TRUST_PROXY) || process.env.TRUST_PROXY)
app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }))
app.use(cors({ origin: frontendOrigins, credentials: true }))
app.use(express.json({ limit: '64kb' }))

// ---------- Giới hạn số lần gọi (chống dò mật khẩu, spam OTP và spam đơn) ----------
const limiter = (windowMinutes, max, message, options = {}) =>
  rateLimit({
    windowMs: windowMinutes * 60 * 1000,
    limit: max,
    standardHeaders: true,
    legacyHeaders: false,
    message: { message },
    ...options,
  })

const tooMany = 'Bạn thao tác quá nhiều lần. Vui lòng thử lại sau ít phút.'
app.use('/api', limiter(15, 600, tooMany))
// Đăng nhập: chỉ tính các lần sai.
app.use(['/api/admin/handoff', '/api/admin/exchange'], limiter(15, 30, tooMany))
app.use('/api/login', limiter(15, 10, 'Đăng nhập sai quá nhiều lần. Vui lòng thử lại sau 15 phút.', { skipSuccessfulRequests: true }))
app.use(['/api/register', '/api/forgot-password', '/api/reset-password'], limiter(15, 20, tooMany))
app.use('/api/change-password', limiter(15, 10, tooMany))
app.use('/api/orders/lookup', limiter(15, 30, tooMany))
app.use('/api/orders', limiter(60, 30, 'Bạn đặt hàng quá nhiều lần. Vui lòng thử lại sau.', {
  skip: (request) => request.method !== 'POST',
}))

const getCookieToken = (request) => {
  const prefix = `${sessionCookieName}=`
  const cookie = request.headers.cookie
    ?.split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(prefix))
  return cookie ? cookie.slice(prefix.length) : ''
}

const getSessionToken = (request) => {
  // Trang quản trị (host riêng) gửi token qua header Authorization: Bearer <token>.
  const bearer = request.headers.authorization?.match(/^Bearer\s+([\w-]{20,128})$/i)
  if (bearer) return bearer[1]
  const prefix = `${sessionCookieName}=`
  const cookie = request.headers.cookie
    ?.split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(prefix))
  return cookie ? cookie.slice(prefix.length) : ''
}

const toUser = (row) => ({
  id: row.id,
  fullName: row.full_name,
  email: row.email,
  role: row.role,
  phone: row.phone || '',
  addressLine: row.address_line || '',
  ward: row.ward || '',
  province: row.province || '',
})

const findSessionUser = async (request) => {
  const sessionToken = getSessionToken(request)
  if (!sessionToken) return null

  const tokenHash = createHash('sha256').update(sessionToken).digest('hex')
  const [rows] = await pool.execute(
    `SELECT users.id, users.full_name, users.email, users.role,
            users.phone, users.address_line, users.ward, users.province
     FROM user_sessions
     INNER JOIN users ON users.id = user_sessions.user_id
     WHERE user_sessions.token_hash = ?
     AND user_sessions.expires_at > UTC_TIMESTAMP()
     LIMIT 1`,
    [tokenHash],
  )
  if (rows.length === 0) return null
  return toUser(rows[0])
}

// Bắt buộc đăng nhập.
const authenticate = async (request, response, next) => {
  try {
    const user = await findSessionUser(request)
    if (!user) {
      response.status(401).json({ message: 'Phiên đăng nhập không hợp lệ hoặc đã hết hạn.' })
      return
    }
    response.locals.user = user
    next()
  } catch (error) {
    next(error)
  }
}

// Không bắt buộc đăng nhập (khách vãng lai vẫn đặt hàng được).
const optionalAuthenticate = async (request, response, next) => {
  try {
    response.locals.user = await findSessionUser(request)
    next()
  } catch (error) {
    next(error)
  }
}

app.get('/api/health', async (_request, response, next) => {
  try {
    await pool.query('SELECT 1')
    response.json({ status: 'ok' })
  } catch (error) {
    next(error)
  }
})

const OTP_MINUTES = 10
const OTP_RESEND_SECONDS = 60
const OTP_MAX_ATTEMPTS = 5
const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

const hashOtp = (email, otp) => createHash('sha256').update(`${email}:${otp}`).digest('hex')
const utcSql = (date) => date.toISOString().slice(0, 19).replace('T', ' ')

const otpMatches = (email, otp, storedHash) => {
  const given = Buffer.from(hashOtp(email, otp), 'hex')
  const stored = Buffer.from(storedHash, 'hex')
  return given.length === stored.length && timingSafeEqual(given, stored)
}

// Bước 1: nhận thông tin đăng ký, gửi OTP qua email. Chưa tạo tài khoản.
app.post('/api/register', async (request, response, next) => {
  const { fullName, email, password } = request.body ?? {}
  const normalizedName = typeof fullName === 'string' ? fullName.trim() : ''
  const normalizedEmail = typeof email === 'string' ? email.trim().toLowerCase() : ''

  if (
    normalizedName.length < 2 ||
    normalizedName.length > 100 ||
    !emailPattern.test(normalizedEmail) ||
    typeof password !== 'string' ||
    password.length < 8 ||
    Buffer.byteLength(password, 'utf8') > 72
  ) {
    response.status(400).json({
      message: 'Vui lòng nhập họ tên, email hợp lệ và mật khẩu từ 8 ký tự, tối đa 72 byte UTF-8.',
    })
    return
  }

  try {
    const [existing] = await pool.execute('SELECT id FROM users WHERE email = ? LIMIT 1', [normalizedEmail])
    if (existing.length > 0) {
      response.status(409).json({ message: 'Email này đã được đăng ký.' })
      return
    }

    const [pending] = await pool.execute(
      'SELECT TIMESTAMPDIFF(SECOND, last_sent_at, UTC_TIMESTAMP()) AS waited FROM pending_registrations WHERE email = ? LIMIT 1',
      [normalizedEmail],
    )
    if (pending.length > 0) {
      const waited = Number(pending[0].waited)
      if (waited < OTP_RESEND_SECONDS) {
        response.status(429).json({
          message: `Vui lòng đợi ${Math.ceil(OTP_RESEND_SECONDS - waited)} giây trước khi yêu cầu mã mới.`,
        })
        return
      }
    }

    const otp = String(randomInt(0, 1000000)).padStart(6, '0')
    const passwordHash = await bcrypt.hash(password, 12)
    const now = new Date()

    await pool.execute('DELETE FROM pending_registrations WHERE expires_at <= UTC_TIMESTAMP()')
    await pool.execute(
      `INSERT INTO pending_registrations (email, full_name, password_hash, otp_hash, attempts, expires_at, last_sent_at)
       VALUES (?, ?, ?, ?, 0, ?, ?)
       ON DUPLICATE KEY UPDATE full_name = VALUES(full_name), password_hash = VALUES(password_hash),
         otp_hash = VALUES(otp_hash), attempts = 0, expires_at = VALUES(expires_at), last_sent_at = VALUES(last_sent_at)`,
      [
        normalizedEmail,
        normalizedName,
        passwordHash,
        hashOtp(normalizedEmail, otp),
        utcSql(new Date(now.getTime() + OTP_MINUTES * 60 * 1000)),
        utcSql(now),
      ],
    )

    try {
      await sendRegistrationOtp({ to: normalizedEmail, fullName: normalizedName, otp, minutes: OTP_MINUTES })
    } catch (mailError) {
      console.error('Gửi email OTP thất bại:', mailError)
      await pool.execute('DELETE FROM pending_registrations WHERE email = ?', [normalizedEmail])
      response.status(502).json({ message: 'Không gửi được email xác nhận. Vui lòng kiểm tra email và thử lại.' })
      return
    }

    response.status(202).json({
      message: `Đã gửi mã xác nhận đến ${normalizedEmail}.`,
      email: normalizedEmail,
      expiresInMinutes: OTP_MINUTES,
      resendAfterSeconds: OTP_RESEND_SECONDS,
    })
  } catch (error) {
    next(error)
  }
})

// Bước 2: kiểm tra OTP, đúng thì mới tạo tài khoản.
app.post('/api/register/verify', async (request, response, next) => {
  const { email, otp } = request.body ?? {}
  const normalizedEmail = typeof email === 'string' ? email.trim().toLowerCase() : ''
  const code = typeof otp === 'string' ? otp.trim() : ''

  if (!emailPattern.test(normalizedEmail) || !/^\d{6}$/.test(code)) {
    response.status(400).json({ message: 'Vui lòng nhập mã gồm 6 chữ số.' })
    return
  }

  try {
    const [rows] = await pool.execute(
      `SELECT full_name, password_hash, otp_hash, attempts, expires_at <= UTC_TIMESTAMP() AS expired
       FROM pending_registrations WHERE email = ? LIMIT 1`,
      [normalizedEmail],
    )
    const pending = rows[0]
    if (!pending || pending.expired) {
      if (pending) await pool.execute('DELETE FROM pending_registrations WHERE email = ?', [normalizedEmail])
      response.status(400).json({ message: 'Mã đã hết hạn hoặc chưa được yêu cầu. Vui lòng đăng ký lại.' })
      return
    }

    if (pending.attempts >= OTP_MAX_ATTEMPTS) {
      await pool.execute('DELETE FROM pending_registrations WHERE email = ?', [normalizedEmail])
      response.status(429).json({ message: 'Bạn đã nhập sai quá nhiều lần. Vui lòng đăng ký lại để nhận mã mới.' })
      return
    }

    if (!otpMatches(normalizedEmail, code, pending.otp_hash)) {
      await pool.execute('UPDATE pending_registrations SET attempts = attempts + 1 WHERE email = ?', [normalizedEmail])
      const left = OTP_MAX_ATTEMPTS - pending.attempts - 1
      response.status(400).json({
        message: left > 0 ? `Mã không đúng. Bạn còn ${left} lần thử.` : 'Mã không đúng. Vui lòng đăng ký lại để nhận mã mới.',
      })
      return
    }

    let userId
    try {
      const [result] = await pool.execute(
        'INSERT INTO users (full_name, email, password_hash) VALUES (?, ?, ?)',
        [pending.full_name, normalizedEmail, pending.password_hash],
      )
      userId = result.insertId
    } catch (error) {
      if (error.code === 'ER_DUP_ENTRY') {
        await pool.execute('DELETE FROM pending_registrations WHERE email = ?', [normalizedEmail])
        response.status(409).json({ message: 'Email này đã được đăng ký.' })
        return
      }
      throw error
    }
    await pool.execute('DELETE FROM pending_registrations WHERE email = ?', [normalizedEmail])

    response.status(201).json({
      message: 'Xác nhận thành công. Tài khoản đã được tạo.',
      user: { id: userId, fullName: pending.full_name, email: normalizedEmail, role: 'customer' },
    })
  } catch (error) {
    next(error)
  }
})

// ---------- Quên mật khẩu ----------
// Bước 1: gửi OTP nếu email có tài khoản. Luôn trả về cùng một thông báo để không lộ email nào đã đăng ký.
app.post('/api/forgot-password', async (request, response, next) => {
  const email = typeof request.body?.email === 'string' ? request.body.email.trim().toLowerCase() : ''
  if (!emailPattern.test(email)) {
    response.status(400).json({ message: 'Vui lòng nhập email hợp lệ.' })
    return
  }

  const reply = () => response.status(202).json({
    message: `Nếu ${email} đã đăng ký, chúng tôi vừa gửi mã đặt lại mật khẩu đến email này.`,
    email,
    expiresInMinutes: OTP_MINUTES,
    resendAfterSeconds: OTP_RESEND_SECONDS,
  })

  try {
    const [users] = await pool.execute('SELECT full_name FROM users WHERE email = ? LIMIT 1', [email])
    if (users.length === 0) {
      reply()
      return
    }

    const [recent] = await pool.execute(
      'SELECT TIMESTAMPDIFF(SECOND, last_sent_at, UTC_TIMESTAMP()) AS waited FROM password_resets WHERE email = ? LIMIT 1',
      [email],
    )
    if (recent.length > 0 && Number(recent[0].waited) < OTP_RESEND_SECONDS) {
      response.status(429).json({
        message: `Vui lòng đợi ${Math.ceil(OTP_RESEND_SECONDS - Number(recent[0].waited))} giây trước khi yêu cầu mã mới.`,
      })
      return
    }

    const otp = String(randomInt(0, 1000000)).padStart(6, '0')
    const now = new Date()
    await pool.execute('DELETE FROM password_resets WHERE expires_at <= UTC_TIMESTAMP()')
    await pool.execute(
      `INSERT INTO password_resets (email, otp_hash, attempts, expires_at, last_sent_at)
       VALUES (?, ?, 0, ?, ?)
       ON DUPLICATE KEY UPDATE otp_hash = VALUES(otp_hash), attempts = 0,
         expires_at = VALUES(expires_at), last_sent_at = VALUES(last_sent_at)`,
      [email, hashOtp(`reset:${email}`, otp), utcSql(new Date(now.getTime() + OTP_MINUTES * 60 * 1000)), utcSql(now)],
    )

    try {
      await sendPasswordResetOtp({ to: email, fullName: users[0].full_name, otp, minutes: OTP_MINUTES })
    } catch (mailError) {
      console.error('Gửi email đặt lại mật khẩu thất bại:', mailError)
      await pool.execute('DELETE FROM password_resets WHERE email = ?', [email])
      response.status(502).json({ message: 'Không gửi được email. Vui lòng thử lại sau.' })
      return
    }
    reply()
  } catch (error) {
    next(error)
  }
})

// Bước 2: kiểm tra OTP rồi đặt mật khẩu mới, đăng xuất mọi thiết bị.
app.post('/api/reset-password', async (request, response, next) => {
  const { email, otp, newPassword } = request.body ?? {}
  const normalizedEmail = typeof email === 'string' ? email.trim().toLowerCase() : ''
  const code = typeof otp === 'string' ? otp.trim() : ''

  if (!emailPattern.test(normalizedEmail) || !/^\d{6}$/.test(code)) {
    response.status(400).json({ message: 'Vui lòng nhập mã gồm 6 chữ số.' })
    return
  }
  if (typeof newPassword !== 'string' || newPassword.length < 8 || Buffer.byteLength(newPassword, 'utf8') > 72) {
    response.status(400).json({ message: 'Mật khẩu mới cần từ 8 ký tự, tối đa 72 byte UTF-8.' })
    return
  }

  try {
    const [rows] = await pool.execute(
      'SELECT otp_hash, attempts, expires_at <= UTC_TIMESTAMP() AS expired FROM password_resets WHERE email = ? LIMIT 1',
      [normalizedEmail],
    )
    const reset = rows[0]
    if (!reset || reset.expired) {
      if (reset) await pool.execute('DELETE FROM password_resets WHERE email = ?', [normalizedEmail])
      response.status(400).json({ message: 'Mã đã hết hạn hoặc chưa được yêu cầu. Vui lòng yêu cầu mã mới.' })
      return
    }
    if (reset.attempts >= OTP_MAX_ATTEMPTS) {
      await pool.execute('DELETE FROM password_resets WHERE email = ?', [normalizedEmail])
      response.status(429).json({ message: 'Bạn đã nhập sai quá nhiều lần. Vui lòng yêu cầu mã mới.' })
      return
    }
    if (!otpMatches(`reset:${normalizedEmail}`, code, reset.otp_hash)) {
      await pool.execute('UPDATE password_resets SET attempts = attempts + 1 WHERE email = ?', [normalizedEmail])
      const left = OTP_MAX_ATTEMPTS - reset.attempts - 1
      response.status(400).json({
        message: left > 0 ? `Mã không đúng. Bạn còn ${left} lần thử.` : 'Mã không đúng. Vui lòng yêu cầu mã mới.',
      })
      return
    }

    const passwordHash = await bcrypt.hash(newPassword, 12)
    const [users] = await pool.execute('SELECT id FROM users WHERE email = ? LIMIT 1', [normalizedEmail])
    if (users.length > 0) {
      await pool.execute('UPDATE users SET password_hash = ? WHERE id = ?', [passwordHash, users[0].id])
      await pool.execute('DELETE FROM user_sessions WHERE user_id = ?', [users[0].id])
    }
    await pool.execute('DELETE FROM password_resets WHERE email = ?', [normalizedEmail])
    response.json({ message: 'Đã đặt lại mật khẩu. Hãy đăng nhập bằng mật khẩu mới.' })
  } catch (error) {
    next(error)
  }
})

app.post('/api/login', async (request, response, next) => {
  const { email, password } = request.body ?? {}
  const normalizedEmail = typeof email === 'string' ? email.trim().toLowerCase() : ''

  if (typeof password === 'string' && Buffer.byteLength(password, 'utf8') > 72) {
    response.status(400).json({
      message: 'Mật khẩu không được vượt quá 72 byte UTF-8.',
    })
    return
  }

  if (
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail) ||
    typeof password !== 'string' ||
    password.length === 0
  ) {
    response.status(400).json({
      message: 'Vui lòng nhập email và mật khẩu.',
    })
    return
  }

  try {
    const [rows] = await pool.execute(
      'SELECT id, full_name, email, password_hash, role, phone, address_line, ward, province FROM users WHERE email = ? LIMIT 1',
      [normalizedEmail],
    )

    if (rows.length === 0) {
      response.status(401).json({ message: 'Email hoặc mật khẩu không đúng.' })
      return
    }

    const user = rows[0]
    const passwordMatches = await bcrypt.compare(password, user.password_hash)

    if (!passwordMatches) {
      response.status(401).json({ message: 'Email hoặc mật khẩu không đúng.' })
      return
    }

    const remember = request.body?.remember === true
    const maxAge = remember ? sessionMaxAgeMs : temporarySessionMaxAgeMs
    const sessionToken = randomBytes(32).toString('base64url')
    const tokenHash = createHash('sha256').update(sessionToken).digest('hex')
    const expiresAt = new Date(Date.now() + maxAge)
      .toISOString()
      .slice(0, 19)
      .replace('T', ' ')

    await pool.execute(
      'DELETE FROM user_sessions WHERE expires_at <= UTC_TIMESTAMP()',
    )
    await pool.execute(
      'INSERT INTO user_sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)',
      [tokenHash, user.id, expiresAt],
    )

    response.cookie(sessionCookieName, sessionToken, {
      ...sessionCookieOptions,
      ...(remember ? { maxAge: sessionMaxAgeMs } : {}),
    })
    response.json({
      message: 'Đăng nhập thành công.',
      user: toUser(user),
    })
  } catch (error) {
    next(error)
  }
})

// ---------- Quản lý tài khoản (chỉ quản trị viên) ----------
const requireAdminUser = (_request, response, next) => {
  if (!isAdminRole(response.locals.user?.role)) {
    response.status(403).json({ message: 'Bạn không có quyền truy cập trang quản trị.' })
    return
  }
  next()
}

// Chỉ admin tổng (superadmin): cấp quyền, đặt lại mật khẩu, xóa tài khoản.
const requireSuperAdmin = (_request, response, next) => {
  if (response.locals.user?.role !== 'superadmin') {
    response.status(403).json({ message: 'Chỉ admin tổng mới có quyền thực hiện thao tác này.' })
    return
  }
  next()
}

const toAccount = (row) => ({
  id: row.id,
  fullName: row.full_name,
  email: row.email,
  phone: row.phone || '',
  role: row.role,
  createdAt: row.created_at,
})

// Chuyển phiên: admin đã đăng nhập trên website nhận một mã dùng một lần (60 giây)
// để trang quản trị đổi lấy token, không phải đăng nhập lại.
app.post('/api/admin/handoff', authenticate, requireAdminUser, async (_request, response, next) => {
  try {
    const code = randomBytes(32).toString('base64url')
    await pool.execute('DELETE FROM admin_handoffs WHERE expires_at <= UTC_TIMESTAMP()')
    await pool.execute(
      'INSERT INTO admin_handoffs (code_hash, user_id, expires_at) VALUES (?, ?, ?)',
      [createHash('sha256').update(code).digest('hex'), response.locals.user.id, utcSql(new Date(Date.now() + 60 * 1000))],
    )
    response.json({ code })
  } catch (error) {
    next(error)
  }
})

app.post('/api/admin/exchange', async (request, response, next) => {
  const code = typeof request.body?.code === 'string' ? request.body.code : ''
  if (!/^[\w-]{20,128}$/.test(code)) {
    response.status(400).json({ message: 'Mã chuyển phiên không hợp lệ.' })
    return
  }
  const codeHash = createHash('sha256').update(code).digest('hex')
  try {
    const [rows] = await pool.execute(
      `SELECT users.id, users.full_name, users.email, users.role, users.phone, users.address_line, users.ward, users.province
       FROM admin_handoffs INNER JOIN users ON users.id = admin_handoffs.user_id
       WHERE admin_handoffs.code_hash = ? AND admin_handoffs.expires_at > UTC_TIMESTAMP() LIMIT 1`,
      [codeHash],
    )
    // Xóa trước khi cấp token: mã chỉ dùng được một lần, kể cả khi hai yêu cầu đến cùng lúc.
    const [deleted] = await pool.execute('DELETE FROM admin_handoffs WHERE code_hash = ?', [codeHash])
    const user = rows[0]
    if (!user || deleted.affectedRows !== 1 || !isAdminRole(user.role)) {
      response.status(401).json({ message: 'Mã chuyển phiên đã hết hạn. Vui lòng đăng nhập lại.' })
      return
    }

    const sessionToken = randomBytes(32).toString('base64url')
    await pool.execute(
      'INSERT INTO user_sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)',
      [createHash('sha256').update(sessionToken).digest('hex'), user.id, utcSql(new Date(Date.now() + adminSessionMaxAgeMs))],
    )
    response.json({ token: sessionToken, expiresInHours: 8, user: toUser(user) })
  } catch (error) {
    next(error)
  }
})

app.get('/api/admin/users', authenticate, requireAdminUser, async (request, response, next) => {
  const search = typeof request.query.q === 'string' ? request.query.q.trim().slice(0, 100) : ''
  const role = ['superadmin', 'admin', 'customer'].includes(request.query.role) ? request.query.role : null
  const where = []
  const params = []
  if (search) {
    where.push('(email LIKE ? OR full_name LIKE ? OR phone LIKE ?)')
    params.push(`%${search}%`, `%${search}%`, `%${search}%`)
  }
  if (role) {
    where.push('role = ?')
    params.push(role)
  }
  try {
    const [rows] = await pool.query(
      `SELECT id, full_name, email, phone, role, created_at FROM users
       ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY FIELD(role, 'superadmin', 'admin', 'customer'), created_at DESC, id DESC LIMIT 100`,
      params,
    )
    response.json({ users: rows.map(toAccount) })
  } catch (error) {
    next(error)
  }
})

// Tìm tài khoản đích cho các thao tác quản lý. Admin tổng và chính mình không bao giờ bị tác động.
const loadManageTarget = async (request, response) => {
  const id = Number(request.params.id)
  if (!Number.isInteger(id) || id <= 0) {
    response.status(400).json({ message: 'Yêu cầu không hợp lệ.' })
    return null
  }
  if (id === response.locals.user.id) {
    response.status(409).json({ message: 'Bạn không thể thực hiện thao tác này với chính mình.' })
    return null
  }
  const [rows] = await pool.execute(
    'SELECT id, full_name, email, phone, role, created_at FROM users WHERE id = ? LIMIT 1',
    [id],
  )
  const target = rows[0]
  if (!target) {
    response.status(404).json({ message: 'Không tìm thấy tài khoản.' })
    return null
  }
  if (target.role === 'superadmin') {
    response.status(403).json({ message: 'Không thể thay đổi hay xóa tài khoản admin tổng.' })
    return null
  }
  return target
}

const audit = (response, action) => console.log(`[AUDIT] ${response.locals.user.email}: ${action}`)

// Cấp hoặc thu hồi quyền quản trị (chỉ admin tổng).
app.patch('/api/admin/users/:id', authenticate, requireAdminUser, requireSuperAdmin, async (request, response, next) => {
  const role = request.body?.role
  if (!['admin', 'customer'].includes(role)) {
    response.status(400).json({ message: 'Yêu cầu không hợp lệ.' })
    return
  }
  try {
    const target = await loadManageTarget(request, response)
    if (!target) return
    if (target.role !== role) {
      await pool.execute('UPDATE users SET role = ? WHERE id = ?', [role, target.id])
      // Thu hồi quyền: đăng xuất người đó khỏi mọi thiết bị để quyền mất hiệu lực ngay.
      if (role === 'customer') await pool.execute('DELETE FROM user_sessions WHERE user_id = ?', [target.id])
      audit(response, `đổi quyền ${target.email}: ${target.role} -> ${role}`)
    }
    response.json({ user: toAccount({ ...target, role }) })
  } catch (error) {
    next(error)
  }
})

// Đặt lại mật khẩu khi tài khoản gặp sự cố: tạo mật khẩu tạm, hiển thị một lần, đăng xuất mọi thiết bị.
app.post('/api/admin/users/:id/reset-password', authenticate, requireAdminUser, requireSuperAdmin, async (request, response, next) => {
  try {
    const target = await loadManageTarget(request, response)
    if (!target) return
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789'
    const temporaryPassword = Array.from(randomBytes(12), (byte) => alphabet[byte % alphabet.length]).join('')
    await pool.execute('UPDATE users SET password_hash = ? WHERE id = ?', [await bcrypt.hash(temporaryPassword, 12), target.id])
    await pool.execute('DELETE FROM user_sessions WHERE user_id = ?', [target.id])
    audit(response, `đặt lại mật khẩu ${target.email}`)
    response.json({ email: target.email, temporaryPassword })
  } catch (error) {
    next(error)
  }
})

// Xóa tài khoản (chỉ admin tổng). Đơn hàng cũ vẫn được giữ lại, chỉ mất liên kết với tài khoản.
app.delete('/api/admin/users/:id', authenticate, requireAdminUser, requireSuperAdmin, async (request, response, next) => {
  try {
    const target = await loadManageTarget(request, response)
    if (!target) return
    await pool.execute('DELETE FROM users WHERE id = ?', [target.id])
    audit(response, `xóa tài khoản ${target.email}`)
    response.json({ message: `Đã xóa tài khoản ${target.email}.` })
  } catch (error) {
    next(error)
  }
})

app.get('/api/me', authenticate, (_request, response) => {
  response.json({ user: response.locals.user })
})

const phonePattern = /^(0|\+84)[\d\s.]{9,13}$/

// Cập nhật thông tin cá nhân và địa chỉ giao hàng mặc định.
app.put('/api/profile', authenticate, async (request, response, next) => {
  const body = request.body ?? {}
  const text = (value) => (typeof value === 'string' ? value.trim() : '')
  const fullName = text(body.fullName)
  const phone = text(body.phone)
  const addressLine = text(body.addressLine)
  const ward = text(body.ward)
  const province = text(body.province)

  if (fullName.length < 2 || fullName.length > 100) {
    response.status(400).json({ message: 'Họ tên cần từ 2 đến 100 ký tự.' })
    return
  }
  if (phone && !phonePattern.test(phone)) {
    response.status(400).json({ message: 'Số điện thoại không hợp lệ, ví dụ 0901234567.' })
    return
  }
  if (addressLine.length > 250 || ward.length > 120 || province.length > 120) {
    response.status(400).json({ message: 'Địa chỉ quá dài.' })
    return
  }

  try {
    const { id } = response.locals.user
    await pool.execute(
      'UPDATE users SET full_name = ?, phone = ?, address_line = ?, ward = ?, province = ? WHERE id = ?',
      [fullName, phone, addressLine, ward, province, id],
    )
    response.json({
      message: 'Đã lưu thông tin.',
      user: { ...response.locals.user, fullName, phone, addressLine, ward, province },
    })
  } catch (error) {
    next(error)
  }
})

// Đổi mật khẩu: yêu cầu mật khẩu hiện tại, đăng xuất các thiết bị khác.
app.post('/api/change-password', authenticate, async (request, response, next) => {
  const { currentPassword, newPassword } = request.body ?? {}

  if (typeof currentPassword !== 'string' || currentPassword.length === 0) {
    response.status(400).json({ message: 'Vui lòng nhập mật khẩu hiện tại.' })
    return
  }
  if (
    typeof newPassword !== 'string' ||
    newPassword.length < 8 ||
    Buffer.byteLength(newPassword, 'utf8') > 72
  ) {
    response.status(400).json({ message: 'Mật khẩu mới cần từ 8 ký tự, tối đa 72 byte UTF-8.' })
    return
  }
  if (newPassword === currentPassword) {
    response.status(400).json({ message: 'Mật khẩu mới phải khác mật khẩu hiện tại.' })
    return
  }

  try {
    const { id } = response.locals.user
    const [rows] = await pool.execute('SELECT password_hash FROM users WHERE id = ? LIMIT 1', [id])
    if (rows.length === 0 || !(await bcrypt.compare(currentPassword, rows[0].password_hash))) {
      response.status(400).json({ message: 'Mật khẩu hiện tại không đúng.' })
      return
    }

    const passwordHash = await bcrypt.hash(newPassword, 12)
    const currentTokenHash = createHash('sha256').update(getSessionToken(request)).digest('hex')
    await pool.execute('UPDATE users SET password_hash = ? WHERE id = ?', [passwordHash, id])
    await pool.execute('DELETE FROM user_sessions WHERE user_id = ? AND token_hash <> ?', [id, currentTokenHash])
    response.json({ message: 'Đã đổi mật khẩu. Các thiết bị khác đã bị đăng xuất.' })
  } catch (error) {
    next(error)
  }
})

app.post('/api/logout', async (request, response, next) => {
  // Xóa cả token Bearer (trang quản trị) và phiên cookie (website) để đăng xuất ở đâu cũng đăng xuất hẳn.
  const tokens = new Set([getSessionToken(request), getCookieToken(request)].filter(Boolean))
  try {
    for (const token of tokens) {
      const tokenHash = createHash('sha256').update(token).digest('hex')
      await pool.execute('DELETE FROM user_sessions WHERE token_hash = ?', [tokenHash])
    }
    response.clearCookie(sessionCookieName, sessionCookieOptions)
    response.status(204).end()
  } catch (error) {
    next(error)
  }
})

registerShopRoutes(app, { pool, authenticate, optionalAuthenticate })

app.use('/api', (_request, response) => {
  response.status(404).json({ message: 'Không tìm thấy API.' })
})

app.use((error, _request, response, _next) => {
  if (error.expose && error.status) {
    response.status(error.status).json({ message: error.message })
    return
  }
  console.error('API request failed:', error)
  const status = error.status === 400 ? 400 : 500
  response.status(status).json({
    message: status === 400 ? 'Dữ liệu JSON không hợp lệ.' : 'Lỗi máy chủ.',
  })
})

const server = app.listen(port, () => {
  console.log(`Dừa Sáp API đang chạy tại http://localhost:${port}`)
})

const shutdown = async () => {
  server.close(async () => {
    await pool.end()
    process.exit(0)
  })
}

process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
