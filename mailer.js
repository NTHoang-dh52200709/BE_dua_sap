import nodemailer from 'nodemailer'

const brevoKey = process.env.BREVO_API_KEY?.trim() || ''
const relayUrl = process.env.MAIL_RELAY_URL?.trim() || ''
const relaySecret = process.env.MAIL_RELAY_SECRET?.trim() || ''
const smtpConfigured = Boolean(process.env.SMTP_HOST)

const transporter = smtpConfigured
  ? nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT) || 465,
      secure: process.env.SMTP_SECURE !== 'false',
      auth: process.env.SMTP_USER
        ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS ?? '' }
        : undefined,
      // Đặt thời gian chờ ngắn: nếu máy chủ chặn cổng SMTP thì báo lỗi sau vài giây thay vì treo 2 phút.
      connectionTimeout: 10000,
      greetingTimeout: 10000,
      socketTimeout: 20000,
    })
  : null

export const isMailConfigured = Boolean(relayUrl) || Boolean(brevoKey) || smtpConfigured

const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]
))

const formatPrice = (value) => `${Number(value || 0).toLocaleString('vi-VN')}đ`

const layout = (body) =>
  `<div style="font-family:Arial,sans-serif;max-width:520px;margin:auto;color:#18231D">` +
  `<h2 style="color:#0E5135;margin-bottom:4px">Dừa sáp Trà Vinh</h2>${body}` +
  `<p style="color:#5b675f;font-size:13px;margin-top:24px">Email này được gửi tự động, vui lòng không trả lời.</p></div>`

// Tách "Tên <email>" thành { name, email } cho API gửi mail.
export const parseSender = (value) => {
  const text = String(value || '').trim()
  const match = text.match(/^"?([^"<]*?)"?\s*<([^>]+)>$/)
  return match ? { name: match[1].trim() || undefined, email: match[2].trim() } : { email: text }
}

// Gửi qua API HTTPS của Brevo (cổng 443). Dùng khi hosting chặn các cổng SMTP, ví dụ Render gói miễn phí.
async function sendViaBrevo({ to, subject, text, html }) {
  const response = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: { 'api-key': brevoKey, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      sender: parseSender(process.env.SMTP_FROM || process.env.SMTP_USER),
      to: [{ email: to }],
      subject,
      textContent: text,
      htmlContent: html,
    }),
    signal: AbortSignal.timeout(15000),
  })
  if (!response.ok) {
    throw new Error(`Brevo trả về ${response.status}: ${(await response.text()).slice(0, 300)}`)
  }
}

// Gửi qua hàm gửi hộ trên Vercel (api/send-mail.js của website). Dùng khi hosting chặn cổng SMTP.
async function sendViaRelay({ to, subject, text, html }) {
  const response = await fetch(relayUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${relaySecret}` },
    body: JSON.stringify({ to, subject, text, html }),
    signal: AbortSignal.timeout(20000),
  })
  if (!response.ok) {
    throw new Error(`Relay trả về ${response.status}: ${(await response.text()).slice(0, 200)}`)
  }
}

// Gửi email. Ưu tiên hàm gửi hộ (MAIL_RELAY_URL), rồi API Brevo (BREVO_API_KEY), sau đó SMTP. Khi chưa cấu hình SMTP (môi trường phát triển) thì in nội dung ra console backend.
export async function sendMail({ to, subject, text, html }) {
  if (relayUrl) {
    if (!relaySecret) throw new Error('Thiếu MAIL_RELAY_SECRET.')
    await sendViaRelay({ to, subject, text, html })
    return
  }
  if (brevoKey) {
    await sendViaBrevo({ to, subject, text, html })
    return
  }
  if (!transporter) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('SMTP chưa được cấu hình, không thể gửi email.')
    }
    console.log(`[DEV] Chưa cấu hình SMTP. Email tới ${to} — ${subject}\n${text}`)
    return
  }
  await transporter.sendMail({
    from: process.env.SMTP_FROM || process.env.SMTP_USER,
    to,
    subject,
    text,
    html,
  })
}

const otpMail = ({ to, fullName, otp, minutes, subject, purpose }) =>
  sendMail({
    to,
    subject: `${subject}: ${otp}`,
    text:
      `Xin chào ${fullName},\n\n${purpose} là: ${otp}\n` +
      `Mã có hiệu lực trong ${minutes} phút. Không chia sẻ mã này với bất kỳ ai.\n\n` +
      'Nếu bạn không yêu cầu, hãy bỏ qua email này.',
    html: layout(
      `<p>Xin chào <strong>${escapeHtml(fullName)}</strong>,</p><p>${escapeHtml(purpose)}:</p>` +
      `<p style="font-size:32px;letter-spacing:8px;font-weight:700;color:#0E5135;margin:16px 0">${otp}</p>` +
      `<p>Mã có hiệu lực trong ${minutes} phút. Không chia sẻ mã này với bất kỳ ai.</p>` +
      '<p style="color:#5b675f;font-size:13px">Nếu bạn không yêu cầu, hãy bỏ qua email này.</p>',
    ),
  })

export const sendRegistrationOtp = ({ to, fullName, otp, minutes }) =>
  otpMail({
    to, fullName, otp, minutes,
    subject: 'Mã xác nhận đăng ký',
    purpose: 'Mã xác nhận đăng ký tài khoản Dừa sáp Trà Vinh của bạn',
  })

export const sendPasswordResetOtp = ({ to, fullName, otp, minutes }) =>
  otpMail({
    to, fullName, otp, minutes,
    subject: 'Mã đặt lại mật khẩu',
    purpose: 'Mã đặt lại mật khẩu tài khoản Dừa sáp Trà Vinh của bạn',
  })

const ORDER_MAIL = {
  pending: { subject: 'Đã nhận đơn hàng', lead: 'Cảm ơn bạn đã đặt hàng! Chúng tôi đã nhận đơn và sẽ gọi điện xác nhận sớm.' },
  confirmed: { subject: 'Đơn hàng đã được xác nhận', lead: 'Đơn hàng của bạn đã được xác nhận và đang được chuẩn bị.' },
  shipping: { subject: 'Đơn hàng đang được giao', lead: 'Đơn hàng của bạn đã được giao cho đơn vị vận chuyển. Vui lòng giữ điện thoại để nhận hàng.' },
  completed: { subject: 'Đơn hàng đã hoàn thành', lead: 'Đơn hàng đã giao thành công. Cảm ơn bạn đã ủng hộ dừa sáp Trà Vinh!' },
  cancelled: { subject: 'Đơn hàng đã được hủy', lead: 'Đơn hàng của bạn đã được hủy. Nếu cần hỗ trợ, vui lòng liên hệ cửa hàng.' },
}

// Gửi email thông báo trạng thái đơn hàng. Không ném lỗi: lỗi gửi mail không được làm hỏng đơn hàng.
export async function sendOrderEmail(order) {
  const info = ORDER_MAIL[order?.status]
  if (!info || !order.email) return
  try {
    const rows = order.items
      .map((item) => `${item.name} × ${item.quantity} — ${formatPrice(item.lineTotal)}`)
    const bank = order.bank
      ? `\nChuyển khoản: ${order.bank.bankName} · ${order.bank.accountNumber} · ${order.bank.accountName}, nội dung: ${order.code}`
      : ''
    await sendMail({
      to: order.email,
      subject: `${info.subject} ${order.code}`,
      text:
        `Xin chào ${order.customerName},\n\n${info.lead}\n\nMã đơn: ${order.code}\n${rows.join('\n')}\n` +
        `Phí giao hàng: ${formatPrice(order.shippingFee)}\nTổng cộng: ${formatPrice(order.total)}\n` +
        `Giao đến: ${order.address}${order.status === 'pending' ? bank : ''}`,
      html: layout(
        `<p>Xin chào <strong>${escapeHtml(order.customerName)}</strong>,</p><p>${escapeHtml(info.lead)}</p>` +
        `<p>Mã đơn: <strong>${escapeHtml(order.code)}</strong></p>` +
        `<table style="width:100%;border-collapse:collapse;font-size:14px">` +
        order.items.map((item) =>
          `<tr><td style="padding:6px 0;border-bottom:1px solid #eee">${escapeHtml(item.name)} × ${item.quantity}</td>` +
          `<td style="padding:6px 0;border-bottom:1px solid #eee;text-align:right">${formatPrice(item.lineTotal)}</td></tr>`,
        ).join('') +
        `<tr><td style="padding:6px 0">Phí giao hàng</td><td style="text-align:right">${formatPrice(order.shippingFee)}</td></tr>` +
        `<tr><td style="padding:6px 0"><strong>Tổng cộng</strong></td><td style="text-align:right"><strong>${formatPrice(order.total)}</strong></td></tr></table>` +
        `<p>Giao đến: ${escapeHtml(order.address)}</p>` +
        (order.status === 'pending' && order.bank
          ? `<p>Chuyển khoản: <strong>${escapeHtml(order.bank.bankName)} · ${escapeHtml(order.bank.accountNumber)} · ${escapeHtml(order.bank.accountName)}</strong>, nội dung: <strong>${escapeHtml(order.code)}</strong></p>`
          : ''),
      ),
    })
  } catch (error) {
    console.error(`Gửi email đơn ${order.code} thất bại:`, error.message)
  }
}
