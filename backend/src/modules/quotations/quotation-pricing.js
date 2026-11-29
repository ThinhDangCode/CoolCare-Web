import { AppError, validateUuid } from '../../utils.js'

const fail = (code, message) => { throw new AppError(422, code, message) }
// Both money and quantity are numeric(12, scale) in the existing DB.
const MAX_UNITS = 999_999_999_999n

function scaled(value, scale, code, message) {
  if (typeof value !== 'number' && typeof value !== 'string') fail(code, message)
  const text = String(value).trim()
  if (!/^\d+(?:\.\d+)?$/.test(text) || text.length > 32) fail(code, message)
  const [whole, fraction = ''] = text.split('.')
  if (fraction.length > scale) fail(code, message)
  const units = BigInt(whole) * 10n ** BigInt(scale) + BigInt(fraction.padEnd(scale, '0'))
  if (units > MAX_UNITS) fail(code, message)
  return units
}

const amount = units => Number(units) / 100
const invalidItem = 'Hạng mục báo giá không hợp lệ.'
const invalidTotal = 'Tổng tiền báo giá vượt giới hạn cho phép.'

export function checkQuotationInput(body, type) {
  if (!body || !Array.isArray(body.items) || body.items.length > 40) {
    fail('INVALID_QUOTATION_ITEMS', 'Báo giá có tối đa 40 hạng mục dịch vụ/tiền công.')
  }
  if (type === 'ADDITIONAL' && (!body.issueDescription || !String(body.issueDescription).trim())) {
    fail('ADDITIONAL_REASON_REQUIRED', 'Cần nêu lý do báo giá bổ sung.')
  }
  // The DB stores parts as an aggregate and a human-readable note, not PART rows.
  // New clients send individual parts; calculate their prices on the server.
  let parts = 0n
  let note = String(body.note ?? '').trim().slice(0, 2000)
  if (body.partsItems !== undefined) {
    if (!Array.isArray(body.partsItems) || body.partsItems.length > 20) {
      fail('INVALID_PARTS_ITEMS', 'Báo giá có tối đa 20 hạng mục vật tư, linh kiện.')
    }
    const details = body.partsItems.map(raw => {
      const invalid = 'Tên linh kiện, số lượng hoặc đơn giá không hợp lệ.'
      if (!raw || typeof raw !== 'object' || Array.isArray(raw) || typeof raw.description !== 'string') {
        fail('INVALID_PARTS_ITEM', invalid)
      }
      const name = raw.description.trim()
      if (!name || name.length > 120 || /[\x00-\x1f\x7f]/.test(name)) fail('INVALID_PARTS_ITEM', invalid)
      const quantity = scaled(raw.quantity, 3, 'INVALID_PARTS_ITEM', invalid)
      const price = scaled(raw.unitPrice, 2, 'INVALID_PARTS_ITEM', invalid)
      const total = (quantity * price + 500n) / 1000n
      if (quantity === 0n || total === 0n) fail('INVALID_PARTS_ITEM', invalid)
      if (total > MAX_UNITS || parts + total > MAX_UNITS) fail('INVALID_QUOTATION_TOTAL', invalidTotal)
      parts += total
      return `• ${name} — ${Number(quantity) / 1000} × ${amount(price)} VND = ${amount(total)} VND`
    })
    if (body.partsAmount !== undefined && scaled(body.partsAmount, 2,
      'INVALID_PARTS_AMOUNT', 'Tiền vật tư không hợp lệ.') !== parts) {
      fail('PARTS_TOTAL_MISMATCH', 'Tổng tiền vật tư không khớp với các hạng mục.')
    }
    if (details.length) note = ['Vật tư, linh kiện:', ...details, ...(note ? ['', note] : [])].join('\n')
  } else {
    // Compatibility with the previous aggregate-only app.
    parts = scaled(body.partsAmount === undefined ? 0 : body.partsAmount, 2,
      'INVALID_PARTS_AMOUNT', 'Tiền vật tư phải là số không âm, tối đa 2 chữ số thập phân và trong giới hạn cho phép.')
    if (parts > 0n && !note) fail('PARTS_NOTE_REQUIRED', 'Cần ghi rõ vật tư, linh kiện trong ghi chú.')
  }
  if (!body.items.length && parts === 0n) {
    fail('INVALID_QUOTATION_ITEMS', 'Cần ít nhất một hạng mục hoặc chi phí vật tư.')
  }
  let labor = 0n
  let service = 0n
  const items = body.items.map(raw => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('INVALID_QUOTATION_ITEM', invalidItem)
    const description = String(raw.description ?? '').trim()
    const itemType = raw.itemType
    if (!['LABOR', 'SERVICE'].includes(itemType) || !description || description.length > 500 ||
        (itemType === 'SERVICE' && !raw.serviceId) || (itemType === 'LABOR' && raw.serviceId)) {
      fail('INVALID_QUOTATION_ITEM', invalidItem)
    }
    if (raw.serviceId) validateUuid(raw.serviceId)
    const quantity = scaled(raw.quantity, 3, 'INVALID_QUOTATION_ITEM', invalidItem)
    const price = scaled(raw.unitPrice, 2, 'INVALID_QUOTATION_ITEM', invalidItem)
    const discount = scaled(raw.discountAmount ?? 0, 2, 'INVALID_QUOTATION_ITEM', invalidItem)
    if (quantity === 0n || discount !== 0n) fail('INVALID_QUOTATION_ITEM', invalidItem)
    // Round each line to cents once, using integer arithmetic (half up).
    const total = (quantity * price + 500n) / 1000n
    if (total > MAX_UNITS) fail('INVALID_QUOTATION_TOTAL', invalidTotal)
    if (itemType === 'LABOR') labor += total
    else service += total
    return { itemType, description, quantity: Number(quantity) / 1000, unitPrice: amount(price),
      discount: 0, total: amount(total), serviceId: raw.serviceId ?? null, unit: String(raw.unit || 'lần').slice(0, 20) }
  })
  const subtotal = labor + service + parts
  if (subtotal > MAX_UNITS) fail('INVALID_QUOTATION_TOTAL', invalidTotal)
  return {
    items, subtotal: amount(subtotal), partsAmount: amount(parts), laborAmount: amount(labor),
    note,
    issueDescription: type === 'ADDITIONAL' ? String(body.issueDescription).trim() : null,
  }
}

// The booking subtotal has the same numeric(12,2) limit as each quotation.
// Called under the booking lock before inserting an additional draft.
export function assertBookingQuotationTotal(existing, input) {
  const toCents = value => scaled(value, 2, 'INVALID_QUOTATION_TOTAL', invalidTotal)
  const accepted = existing.filter(q => q.status === 'ACCEPTED')
    .reduce((sum, q) => sum + toCents(q.subtotal), 0n)
  if (accepted + toCents(input.subtotal) > MAX_UNITS) fail('INVALID_QUOTATION_TOTAL', invalidTotal)
}
