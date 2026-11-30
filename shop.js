// API bán hàng: sản phẩm, đặt hàng, tra cứu đơn, quản trị.
import { randomBytes } from 'node:crypto'
import { sendOrderEmail } from './mailer.js'

const SHIPPING_FEE = Math.max(0, Number(process.env.SHIPPING_FEE ?? 30000) || 0)
const FREE_SHIPPING_FROM = Math.max(0, Number(process.env.FREE_SHIPPING_FROM ?? 500000) || 0)
const BANK = {
  bankName: process.env.BANK_NAME?.trim() || '',
  accountNumber: process.env.BANK_ACCOUNT?.trim() || '',
  accountName: process.env.BANK_ACCOUNT_NAME?.trim() || '',
}
const BANK_ENABLED = Boolean(BANK.bankName && BANK.accountNumber && BANK.accountName)

const ORDER_STATUSES = ['pending', 'confirmed', 'shipping', 'completed', 'cancelled']
const NEXT_STATUSES = {
  pending: ['confirmed', 'cancelled'],
  confirmed: ['shipping', 'cancelled'],
  shipping: ['completed', 'cancelled'],
  completed: [],
  cancelled: [],
}
const MAX_LINES = 30
const MAX_QUANTITY = 99

const httpError = (status, message) => Object.assign(new Error(message), { status, expose: true })

const text = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '')
const normalizePhone = (value) => (typeof value === 'string' ? value.replace(/[\s.\-()]/g, '') : '')
const isPhone = (value) => /^(0|\+84)\d{9,10}$/.test(value)
const isEmail = (value) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)

export const shippingFeeFor = (subtotal) =>
  subtotal === 0 || (FREE_SHIPPING_FROM > 0 && subtotal >= FREE_SHIPPING_FROM) ? 0 : SHIPPING_FEE

const toProduct = (row) => ({
  id: row.id,
  slug: row.slug,
  name: row.name,
  category: row.category,
  badge: row.badge,
  shortDescription: row.short_description,
  description: row.description,
  image: row.image,
  price: row.price,
  unit: row.unit,
  stock: row.stock,
  featured: Boolean(row.featured),
  isActive: Boolean(row.is_active),
  sortOrder: row.sort_order,
})

const toOrder = (row, items = []) => ({
  id: row.id,
  code: row.code,
  customerName: row.customer_name,
  phone: row.phone,
  email: row.email,
  address: row.address,
  note: row.note,
  paymentMethod: row.payment_method,
  status: row.status,
  subtotal: row.subtotal,
  shippingFee: row.shipping_fee,
  total: row.total,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  items: items.map((item) => ({
    productId: item.product_id,
    name: item.product_name,
    image: item.product_image,
    unit: item.unit,
    unitPrice: item.unit_price,
    quantity: item.quantity,
    lineTotal: item.line_total,
  })),
  bank: row.payment_method === 'bank' && BANK_ENABLED ? BANK : null,
})

const generateOrderCode = () => {
  const now = new Date(Date.now() + 7 * 60 * 60 * 1000) // giờ Việt Nam
  const date = now.toISOString().slice(2, 10).replaceAll('-', '')
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  const suffix = Array.from(randomBytes(5), (byte) => alphabet[byte % alphabet.length]).join('')
  return `DS${date}${suffix}`
}

const loadOrdersWithItems = async (db, orderRows) => {
  if (orderRows.length === 0) return []
  const ids = orderRows.map((row) => row.id)
  const [items] = await db.query('SELECT * FROM order_items WHERE order_id IN (?) ORDER BY id', [ids])
  return orderRows.map((row) => toOrder(row, items.filter((item) => item.order_id === row.id)))
}

// Đọc dữ liệu sản phẩm từ form quản trị.
const readProductInput = (body, { partial }) => {
  const input = {}
  const fields = {
    name: ['name', 150],
    category: ['category', 60],
    badge: ['badge', 60],
    shortDescription: ['short_description', 500],
    description: ['description', 5000],
    image: ['image', 255],
    unit: ['unit', 60],
  }
  for (const [key, [column, max]] of Object.entries(fields)) {
    if (body[key] === undefined) continue
    input[column] = text(body[key], max)
  }
  for (const [key, column] of [['price', 'price'], ['stock', 'stock'], ['sortOrder', 'sort_order']]) {
    if (body[key] === undefined) continue
    const value = Number(body[key])
    if (!Number.isInteger(value) || value < 0 || value > 1_000_000_000) {
      throw httpError(400, `Giá trị "${key}" phải là số nguyên không âm.`)
    }
    input[column] = value
  }
  for (const [key, column] of [['isActive', 'is_active'], ['featured', 'featured']]) {
    if (body[key] === undefined) continue
    input[column] = body[key] ? 1 : 0
  }
  if (body.slug !== undefined) {
    input.slug = text(body.slug, 120).toLowerCase()
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(input.slug)) {
      throw httpError(400, 'Slug chỉ gồm chữ thường không dấu, số và dấu gạch ngang.')
    }
  }
  if (input.image !== undefined && input.image && !/^(\/|https:\/\/)/.test(input.image)) {
    throw httpError(400, 'Ảnh phải là đường dẫn bắt đầu bằng / hoặc https://')
  }

  const required = ['slug', 'name', 'category', 'short_description', 'image', 'price', 'unit']
  for (const column of required) {
    if (!partial && (input[column] === undefined || input[column] === '')) {
      throw httpError(400, 'Vui lòng nhập đủ slug, tên, nhóm, mô tả ngắn, ảnh, giá và quy cách.')
    }
    if (partial && input[column] === '') {
      throw httpError(400, 'Không được để trống tên, nhóm, mô tả ngắn, ảnh hoặc quy cách.')
    }
  }
  return input
}

export function registerShopRoutes(app, { pool, authenticate, optionalAuthenticate }) {
  const requireAdmin = (_request, response, next) => {
    if (!['admin', 'superadmin'].includes(response.locals.user?.role)) {
      response.status(403).json({ message: 'Bạn không có quyền truy cập trang quản trị.' })
      return
    }
    next()
  }

  // ---------- Cửa hàng ----------
  app.get('/api/shop/config', (_request, response) => {
    response.json({
      shippingFee: SHIPPING_FEE,
      freeShippingFrom: FREE_SHIPPING_FROM,
      paymentMethods: BANK_ENABLED ? ['cod', 'bank'] : ['cod'],
      bank: BANK_ENABLED ? BANK : null,
    })
  })

  app.get('/api/products', async (_request, response, next) => {
    try {
      const [rows] = await pool.query(
        'SELECT * FROM products WHERE is_active = 1 ORDER BY sort_order, id',
      )
      response.json({ products: rows.map(toProduct) })
    } catch (error) {
      next(error)
    }
  })

  app.get('/api/products/:slug', async (request, response, next) => {
    try {
      const [rows] = await pool.execute(
        'SELECT * FROM products WHERE slug = ? AND is_active = 1 LIMIT 1',
        [String(request.params.slug)],
      )
      if (rows.length === 0) {
        response.status(404).json({ message: 'Không tìm thấy sản phẩm.' })
        return
      }
      response.json({ product: toProduct(rows[0]) })
    } catch (error) {
      next(error)
    }
  })

  // ---------- Đặt hàng ----------
  app.post('/api/orders', optionalAuthenticate, async (request, response, next) => {
    const body = request.body ?? {}
    const customer = body.customer ?? {}
    const name = text(customer.fullName, 100)
    const phone = normalizePhone(customer.phone)
    const email = text(customer.email, 255).toLowerCase()
    const address = text(customer.address, 500)
    const note = text(customer.note, 500)
    const paymentMethod = body.paymentMethod === 'bank' && BANK_ENABLED ? 'bank' : 'cod'

    if (name.length < 2) return response.status(400).json({ message: 'Vui lòng nhập họ tên người nhận.' })
    if (!isPhone(phone)) return response.status(400).json({ message: 'Số điện thoại không hợp lệ.' })
    if (!isEmail(email)) return response.status(400).json({ message: 'Vui lòng nhập email hợp lệ để nhận thông báo đơn hàng.' })
    if (address.length < 10) return response.status(400).json({ message: 'Vui lòng nhập địa chỉ giao hàng đầy đủ.' })

    // Gộp các dòng trùng sản phẩm, kiểm tra số lượng.
    const quantities = new Map()
    if (!Array.isArray(body.items) || body.items.length === 0 || body.items.length > MAX_LINES) {
      return response.status(400).json({ message: 'Giỏ hàng trống hoặc không hợp lệ.' })
    }
    for (const item of body.items) {
      const productId = Number(item?.productId)
      const quantity = Number(item?.quantity)
      if (!Number.isInteger(productId) || productId <= 0 || !Number.isInteger(quantity) || quantity < 1) {
        return response.status(400).json({ message: 'Giỏ hàng không hợp lệ.' })
      }
      quantities.set(productId, (quantities.get(productId) || 0) + quantity)
    }
    for (const quantity of quantities.values()) {
      if (quantity > MAX_QUANTITY) {
        return response.status(400).json({ message: `Mỗi sản phẩm đặt tối đa ${MAX_QUANTITY} đơn vị.` })
      }
    }

    let connection
    try {
      connection = await pool.getConnection()
      await connection.beginTransaction()

      // Khóa dòng sản phẩm để không bán vượt tồn kho khi nhiều người đặt cùng lúc.
      const ids = [...quantities.keys()]
      const [products] = await connection.query(
        'SELECT id, name, image, unit, price, stock, is_active FROM products WHERE id IN (?) FOR UPDATE',
        [ids],
      )
      const byId = new Map(products.map((product) => [product.id, product]))

      const lines = []
      for (const [productId, quantity] of quantities) {
        const product = byId.get(productId)
        if (!product || !product.is_active) {
          throw httpError(409, 'Có sản phẩm trong giỏ đã ngừng bán. Vui lòng cập nhật giỏ hàng.')
        }
        if (product.stock < quantity) {
          throw httpError(
            409,
            product.stock === 0
              ? `"${product.name}" đã hết hàng.`
              : `"${product.name}" chỉ còn ${product.stock} ${product.unit.toLowerCase()}.`,
          )
        }
        lines.push({ product, quantity, lineTotal: product.price * quantity })
      }

      const subtotal = lines.reduce((sum, line) => sum + line.lineTotal, 0)
      const shippingFee = shippingFeeFor(subtotal)
      const total = subtotal + shippingFee
      const userId = response.locals.user?.id ?? null

      let orderId
      let code
      for (let attempt = 0; attempt < 5 && !orderId; attempt += 1) {
        code = generateOrderCode()
        try {
          const [result] = await connection.execute(
            `INSERT INTO orders
              (code, user_id, customer_name, phone, email, address, note, payment_method, subtotal, shipping_fee, total)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [code, userId, name, phone, email || null, address, note || null, paymentMethod, subtotal, shippingFee, total],
          )
          orderId = result.insertId
        } catch (error) {
          if (error.code !== 'ER_DUP_ENTRY') throw error
        }
      }
      if (!orderId) throw new Error('Không tạo được mã đơn hàng.')

      for (const { product, quantity, lineTotal } of lines) {
        await connection.execute(
          `INSERT INTO order_items
            (order_id, product_id, product_name, product_image, unit, unit_price, quantity, line_total)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [orderId, product.id, product.name, product.image, product.unit, product.price, quantity, lineTotal],
        )
        await connection.execute('UPDATE products SET stock = stock - ? WHERE id = ?', [quantity, product.id])
      }

      await connection.commit()

      const [[orderRow]] = await pool.execute('SELECT * FROM orders WHERE id = ?', [orderId])
      const [order] = await loadOrdersWithItems(pool, [orderRow])
      sendOrderEmail(order)
      response.status(201).json({ message: 'Đặt hàng thành công.', order })
    } catch (error) {
      if (connection) await connection.rollback().catch(() => {})
      next(error)
    } finally {
      connection?.release()
    }
  })

  // Đơn hàng của tài khoản đang đăng nhập.
  app.get('/api/orders/mine', authenticate, async (_request, response, next) => {
    try {
      const [rows] = await pool.execute(
        'SELECT * FROM orders WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT 50',
        [response.locals.user.id],
      )
      response.json({ orders: await loadOrdersWithItems(pool, rows) })
    } catch (error) {
      next(error)
    }
  })

  // Tra cứu đơn cho khách không đăng nhập: cần đúng mã đơn + số điện thoại.
  app.post('/api/orders/lookup', async (request, response, next) => {
    const code = text(request.body?.code, 20).toUpperCase()
    const phone = normalizePhone(request.body?.phone)
    if (!code || !phone) {
      response.status(400).json({ message: 'Vui lòng nhập mã đơn và số điện thoại.' })
      return
    }
    try {
      const [rows] = await pool.execute('SELECT * FROM orders WHERE code = ? AND phone = ? LIMIT 1', [code, phone])
      if (rows.length === 0) {
        response.status(404).json({ message: 'Không tìm thấy đơn hàng với mã và số điện thoại này.' })
        return
      }
      const [order] = await loadOrdersWithItems(pool, rows)
      response.json({ order })
    } catch (error) {
      next(error)
    }
  })

  // Khách tự hủy đơn khi đơn còn chờ xác nhận (chủ đơn đã đăng nhập, hoặc đúng mã + SĐT).
  app.post('/api/orders/:code/cancel', optionalAuthenticate, async (request, response, next) => {
    const code = text(request.params.code, 20).toUpperCase()
    const phone = normalizePhone(request.body?.phone)
    let connection
    try {
      connection = await pool.getConnection()
      await connection.beginTransaction()
      const [rows] = await connection.execute('SELECT * FROM orders WHERE code = ? LIMIT 1 FOR UPDATE', [code])
      const order = rows[0]
      const userId = response.locals.user?.id
      const isOwner = order && ((userId && order.user_id === userId) || (phone && order.phone === phone))
      if (!isOwner) throw httpError(404, 'Không tìm thấy đơn hàng.')
      if (order.status !== 'pending') throw httpError(409, 'Đơn hàng đã được xác nhận, vui lòng liên hệ cửa hàng để hủy.')

      await restock(connection, order.id)
      await connection.execute("UPDATE orders SET status = 'cancelled' WHERE id = ?", [order.id])
      await connection.commit()

      const [[orderRow]] = await pool.execute('SELECT * FROM orders WHERE id = ?', [order.id])
      const [updated] = await loadOrdersWithItems(pool, [orderRow])
      sendOrderEmail(updated)
      response.json({ message: 'Đã hủy đơn hàng.', order: updated })
    } catch (error) {
      if (connection) await connection.rollback().catch(() => {})
      next(error)
    } finally {
      connection?.release()
    }
  })

  const restock = async (connection, orderId) => {
    const [items] = await connection.execute(
      'SELECT product_id, quantity FROM order_items WHERE order_id = ? AND product_id IS NOT NULL',
      [orderId],
    )
    for (const item of items) {
      await connection.execute('UPDATE products SET stock = stock + ? WHERE id = ?', [item.quantity, item.product_id])
    }
  }

  // ---------- Quản trị ----------
  app.get('/api/admin/summary', authenticate, requireAdmin, async (_request, response, next) => {
    try {
      const [[summary]] = await pool.query(
        `SELECT
           COUNT(*) AS totalOrders,
           COALESCE(SUM(status = 'pending'), 0) AS pendingOrders,
           COALESCE(SUM(CASE WHEN status = 'completed' THEN total ELSE 0 END), 0) AS completedRevenue,
           COALESCE(SUM(CASE WHEN status <> 'cancelled' THEN total ELSE 0 END), 0) AS activeRevenue
         FROM orders`,
      )
      const [[{ lowStock }]] = await pool.query(
        'SELECT COUNT(*) AS lowStock FROM products WHERE is_active = 1 AND stock <= 5',
      )
      response.json({
        totalOrders: Number(summary.totalOrders),
        pendingOrders: Number(summary.pendingOrders),
        completedRevenue: Number(summary.completedRevenue),
        activeRevenue: Number(summary.activeRevenue),
        lowStock: Number(lowStock),
      })
    } catch (error) {
      next(error)
    }
  })

  app.get('/api/admin/orders', authenticate, requireAdmin, async (request, response, next) => {
    const status = ORDER_STATUSES.includes(request.query.status) ? request.query.status : null
    const search = text(request.query.q, 100)
    const where = []
    const params = []
    if (status) {
      where.push('status = ?')
      params.push(status)
    }
    if (search) {
      where.push('(code LIKE ? OR phone LIKE ? OR customer_name LIKE ?)')
      params.push(`%${search}%`, `%${search}%`, `%${search}%`)
    }
    try {
      const [rows] = await pool.query(
        `SELECT * FROM orders ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
         ORDER BY created_at DESC, id DESC LIMIT 200`,
        params,
      )
      response.json({ orders: await loadOrdersWithItems(pool, rows) })
    } catch (error) {
      next(error)
    }
  })

  app.patch('/api/admin/orders/:id', authenticate, requireAdmin, async (request, response, next) => {
    const id = Number(request.params.id)
    const nextStatus = request.body?.status
    if (!Number.isInteger(id) || !ORDER_STATUSES.includes(nextStatus)) {
      response.status(400).json({ message: 'Trạng thái không hợp lệ.' })
      return
    }
    let connection
    try {
      connection = await pool.getConnection()
      await connection.beginTransaction()
      const [rows] = await connection.execute('SELECT * FROM orders WHERE id = ? FOR UPDATE', [id])
      const order = rows[0]
      if (!order) throw httpError(404, 'Không tìm thấy đơn hàng.')
      if (order.status !== nextStatus) {
        if (!NEXT_STATUSES[order.status].includes(nextStatus)) {
          throw httpError(409, 'Không thể chuyển đơn sang trạng thái này.')
        }
        if (nextStatus === 'cancelled') await restock(connection, order.id)
        await connection.execute('UPDATE orders SET status = ? WHERE id = ?', [nextStatus, id])
      }
      await connection.commit()
      const [[orderRow]] = await pool.execute('SELECT * FROM orders WHERE id = ?', [id])
      const [updated] = await loadOrdersWithItems(pool, [orderRow])
      if (order.status !== nextStatus) sendOrderEmail(updated)
      response.json({ order: updated })
    } catch (error) {
      if (connection) await connection.rollback().catch(() => {})
      next(error)
    } finally {
      connection?.release()
    }
  })

  app.get('/api/admin/products', authenticate, requireAdmin, async (_request, response, next) => {
    try {
      const [rows] = await pool.query('SELECT * FROM products ORDER BY sort_order, id')
      response.json({ products: rows.map(toProduct) })
    } catch (error) {
      next(error)
    }
  })

  app.post('/api/admin/products', authenticate, requireAdmin, async (request, response, next) => {
    try {
      const input = readProductInput(request.body ?? {}, { partial: false })
      const columns = Object.keys(input)
      const [result] = await pool.query(
        `INSERT INTO products (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
        Object.values(input),
      )
      const [[row]] = await pool.execute('SELECT * FROM products WHERE id = ?', [result.insertId])
      response.status(201).json({ product: toProduct(row) })
    } catch (error) {
      if (error.code === 'ER_DUP_ENTRY') {
        response.status(409).json({ message: 'Slug này đã được dùng cho sản phẩm khác.' })
        return
      }
      next(error)
    }
  })

  app.put('/api/admin/products/:id', authenticate, requireAdmin, async (request, response, next) => {
    const id = Number(request.params.id)
    try {
      if (!Number.isInteger(id)) throw httpError(400, 'Mã sản phẩm không hợp lệ.')
      const input = readProductInput(request.body ?? {}, { partial: true })
      const columns = Object.keys(input)
      if (columns.length === 0) throw httpError(400, 'Không có thay đổi nào.')
      const [result] = await pool.query(
        `UPDATE products SET ${columns.map((column) => `${column} = ?`).join(', ')} WHERE id = ?`,
        [...Object.values(input), id],
      )
      if (result.affectedRows === 0) throw httpError(404, 'Không tìm thấy sản phẩm.')
      const [[row]] = await pool.execute('SELECT * FROM products WHERE id = ?', [id])
      response.json({ product: toProduct(row) })
    } catch (error) {
      if (error.code === 'ER_DUP_ENTRY') {
        response.status(409).json({ message: 'Slug này đã được dùng cho sản phẩm khác.' })
        return
      }
      next(error)
    }
  })
}
