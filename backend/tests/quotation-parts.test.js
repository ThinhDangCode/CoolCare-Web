import test from 'node:test'
import assert from 'node:assert/strict'
import { checkQuotationInput, assertBookingQuotationTotal } from '../src/modules/quotations/quotation-pricing.js'
import { InvoiceRepository } from '../src/modules/invoices/invoice.repository.js'
import { voucherDiscount, bookingVoucherLimit } from '../src/modules/vouchers/voucher-policy.js'

const labor = { itemType: 'LABOR', description: 'Công thay tụ', quantity: 1, unitPrice: 100000 }
const service = { itemType: 'SERVICE', serviceId: '11111111-1111-4111-8111-111111111111', description: 'Vệ sinh', quantity: 1, unitPrice: 150000 }
const quote = (overrides = {}, type = 'ADDITIONAL') => checkQuotationInput({
  items: [labor], issueDescription: 'Cần thay tụ', partsAmount: 300000, note: 'Tụ điện × 1', ...overrides,
}, type)

test('parts are included once in the quote total, never in labor or a quotation_items row', () => {
  const q = quote()
  assert.equal(q.subtotal, 400000)
  assert.equal(q.laborAmount, 100000)
  assert.equal(q.partsAmount, 300000)
  assert.equal(q.items.length, 1)
  assert.equal(q.items[0].total, 100000)
  assert.equal(q.items[0].itemType, 'LABOR')
  assert.equal(q.note, 'Tụ điện × 1')
})

test('service, labor and parts remain separate in an initial quotation', () => {
  const q = quote({ items: [service, labor] }, 'INITIAL')
  assert.equal(q.subtotal, 550000)
  assert.equal(q.laborAmount, 100000)
  assert.equal(q.partsAmount, 300000)
  assert.equal(q.items[0].serviceId, service.serviceId)
  assert.equal(q.issueDescription, null)
})

test('parts-only additional quote is valid without a fake labor line', () => {
  const q = quote({ items: [] })
  assert.deepEqual(q.items, [])
  assert.equal(q.laborAmount, 0)
  assert.equal(q.subtotal, 300000)
  assert.equal(q.partsAmount, 300000)
})

test('old client without partsAmount remains supported', () => {
  const q = quote({ partsAmount: undefined, note: undefined })
  assert.equal(q.partsAmount, 0)
  assert.equal(q.subtotal, 100000)
})

test('zero-parts empty quote and missing reason are rejected', () => {
  assert.throws(() => quote({ items: [], partsAmount: 0 }), { code: 'INVALID_QUOTATION_ITEMS' })
  assert.throws(() => quote({ issueDescription: '  ' }), { code: 'ADDITIONAL_REASON_REQUIRED' })
})

test('positive parts require a description in the existing note', () => {
  assert.throws(() => quote({ note: '  ' }), { code: 'PARTS_NOTE_REQUIRED' })
})

for (const value of [-1, Infinity, NaN, null, true, '', 'abc', '1.001', '10000000000', {}, []]) {
  test(`rejects invalid parts: ${String(value)} (${typeof value})`, () => {
    assert.throws(() => quote({ partsAmount: value }), { code: 'INVALID_PARTS_AMOUNT' })
  })
}

test('rejects unsupported PART rows, invalid line quantities and nonzero item discounts', () => {
  for (const change of [{ itemType: 'PART' }, { quantity: 0 }, { quantity: 1.0001 }, { unitPrice: -1 }, { unitPrice: 0.001 }, { discountAmount: 1 }, { serviceId: service.serviceId }]) {
    assert.throws(() => quote({ items: [{ ...labor, ...change }] }), { code: 'INVALID_QUOTATION_ITEM' })
  }
})

test('rounds each line once at DB precision and sums the rounded values', () => {
  const q = quote({ items: [{ ...labor, quantity: 0.5, unitPrice: 0.01 }, { ...labor, quantity: 0.5, unitPrice: 0.01 }], partsAmount: '0.01' })
  assert.equal(q.items[0].total, 0.01)
  assert.equal(q.items[1].total, 0.01)
  assert.equal(q.laborAmount, 0.02)
  assert.equal(q.subtotal, 0.03)
})

test('rejects line and aggregate overflow before PostgreSQL insert', () => {
  assert.throws(() => quote({ items: [{ ...labor, quantity: 2, unitPrice: 9999999999.99 }] }), { code: 'INVALID_QUOTATION_TOTAL' })
  assert.throws(() => quote({ partsAmount: 9999999999.99 }), { code: 'INVALID_QUOTATION_TOTAL' })
  assert.equal(quote({ items: [], partsAmount: 9999999999.99 }).subtotal, 9999999999.99)
})

test('additional quote with parts leaves voucher and commission basis at accepted service/labor only', () => {
  const initial = quote({ items: [service], partsAmount: 0 }, 'INITIAL')
  const extra = quote()
  const acceptedSubtotal = initial.subtotal + extra.subtotal
  const acceptedParts = initial.partsAmount + extra.partsAmount
  // Mirrors the existing DB snapshot formula; not a live trigger test.
  const eligible = acceptedSubtotal - acceptedParts
  assert.equal(acceptedSubtotal, 550000)
  assert.equal(eligible, 250000)
  assert.equal(bookingVoucherLimit(eligible, 0.2), 50000)
  assert.equal(voucherDiscount({ discount_type: 'PERCENTAGE', discount_value: 10, minimum_order_amount: 0, maximum_discount: 50000 }, eligible), 25000)
  assert.equal(acceptedSubtotal - eligible * 0.2, 500000)
})

test('invoice snapshots parts and fallback SQL cannot add original services to a parts-only accepted quote', async () => {
  const calls = []
  const repository = new InvoiceRepository({ transaction: async work => work({ query: async (sql, params) => {
    calls.push({ sql, params })
    if (sql.includes('FROM payments p')) return { rows: [{ bookingId: 'booking', customerId: 'customer', amount: 300000, subtotal: 300000, discountAmount: 0, paidAt: '2026-11-29T00:00:00Z' }] }
    if (sql.includes('SELECT id FROM invoices')) return { rowCount: 0 }
    if (sql.includes('SUM(parts_amount)')) return { rows: [{ parts: '300000.00' }] }
    if (sql.includes('INSERT INTO invoices(')) return { rows: [{ id: 'invoice' }] }
    return { rowCount: 0, rows: [] }
  } }) })
  assert.equal(await repository.ensureInvoice('payment'), true)
  const invoice = calls.find(c => c.sql.includes('INSERT INTO invoices('))
  assert.equal(invoice.params[3], '300000.00')
  const fallback = calls.find(c => c.sql.includes('FROM booking_unit_services bus'))
  assert.match(fallback.sql, /NOT EXISTS \(SELECT 1 FROM quotations q\s+WHERE q.booking_id = \$2 AND q.status = 'ACCEPTED'\)/)
})


test('additional quotation cannot overflow the booking subtotal; rejected quotes are ignored', () => {
  const existing = [{ status: 'ACCEPTED', subtotal: '9999900000.00' }]
  assert.throws(() => assertBookingQuotationTotal(existing, quote()), { code: 'INVALID_QUOTATION_TOTAL' })
  assert.doesNotThrow(() => assertBookingQuotationTotal([{ ...existing[0], status: 'REJECTED' }], quote()))
})

const part = (description, quantity, unitPrice) => ({ description, quantity, unitPrice })
const namedParts = [part('Tụ điện', 2, 100000), part('Dây điện', 1.5, 20000)]

test('named parts are summed server-side and preserved in the existing note, separate from labor', () => {
  const q = quote({ partsItems: namedParts, partsAmount: 230000, note: 'Bảo hành theo nhà sản xuất' })
  assert.equal(q.partsAmount, 230000)
  assert.equal(q.subtotal, 330000)
  assert.equal(q.laborAmount, 100000)
  assert.equal(q.items.length, 1)
  assert.match(q.note, /Tụ điện — 2 × 100000 VND = 200000 VND/)
  assert.match(q.note, /Dây điện — 1.5 × 20000 VND = 30000 VND/)
  assert.match(q.note, /Bảo hành theo nhà sản xuất/)
})

test('named parts-only quotation needs no manually entered note or labor line', () => {
  const q = quote({ items: [], partsItems: namedParts, partsAmount: undefined, note: '' })
  assert.equal(q.subtotal, 230000)
  assert.equal(q.partsAmount, 230000)
  assert.deepEqual(q.items, [])
  assert.match(q.note, /Tụ điện/)
})

test('rejects client totals that do not match the named parts, including an empty list', () => {
  for (const partsItems of [namedParts, []]) {
    assert.throws(() => quote({ partsItems, partsAmount: 1 }), { code: 'PARTS_TOTAL_MISMATCH' })
  }
})

test('named parts round per line at the same precision as labor', () => {
  const q = quote({ items: [], partsItems: [part('A', 0.5, 0.01), part('B', 0.5, 0.01)], partsAmount: 0.02, note: '' })
  assert.equal(q.partsAmount, 0.02)
  assert.equal(q.subtotal, 0.02)
})

test('named parts validate name, quantity, price, list size and amount limits', () => {
  for (const raw of [null, [], part('', 1, 100), part('a'.repeat(121), 1, 100), part('A\nB', 1, 100), part('A', 0, 100), part('A', -1, 100), part('A', 1.0001, 100), part('A', 1, -1), part('A', 1, 0), part('A', 1, 1.001)]) {
    assert.throws(() => quote({ partsItems: [raw], partsAmount: undefined }), { code: 'INVALID_PARTS_ITEM' })
  }
  for (const partsItems of [null, {}, Array(21).fill(namedParts[0])]) {
    assert.throws(() => quote({ partsItems, partsAmount: undefined }), { code: 'INVALID_PARTS_ITEMS' })
  }
  assert.throws(() => quote({ partsItems: [part('A', 2, 9999999999.99)], partsAmount: undefined }), { code: 'INVALID_QUOTATION_TOTAL' })
})

test('all named parts remain in the saved note even with a long optional customer note', () => {
  const partsItems = Array.from({ length: 20 }, (_, i) => part(`Linh kiện ${i} ${'x'.repeat(90)}`, 1, 100))
  const q = quote({ partsItems, partsAmount: 2000, note: 'z'.repeat(2000) })
  assert.equal(q.partsAmount, 2000)
  assert.match(q.note, /Linh kiện 19 /)
  assert.ok(q.note.endsWith('z'.repeat(2000)))
})

test('named parts leave commission and voucher bases unchanged', () => {
  const q = quote({ items: [service, labor], partsItems: namedParts, partsAmount: 230000 })
  const eligible = q.subtotal - q.partsAmount
  assert.equal(q.subtotal, 480000)
  assert.equal(eligible, 250000)
  assert.equal(bookingVoucherLimit(eligible, 0.2), 50000)
  assert.equal(voucherDiscount({ discount_type: 'PERCENTAGE', discount_value: 10, minimum_order_amount: 0, maximum_discount: 50000 }, eligible), 25000)
})
