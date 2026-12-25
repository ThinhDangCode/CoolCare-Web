import assert from 'node:assert/strict'
import test from 'node:test'
import { transferCustomerPhone } from '../src/modules/users/phone-transfer.js'
import { validatePhoneTransfer } from '../src/modules/users/user.validation.js'

const sourceId = '11111111-1111-4111-8111-111111111111'
const targetId = '22222222-2222-4222-8222-222222222222'
const actorId = '33333333-3333-4333-8333-333333333333'
const input = {
  expectedPhone: '0901234567', targetEmail: 'new@example.com',
  reason: 'Đã xác minh thuê bao và đối chiếu bằng chứng chuyển quyền sử dụng.',
  verifiedOwnership: true, previousOwnerNotified: true,
}

function fixture({ activeBooking = false } = {}) {
  const calls = []
  const db = { query: async (sql, values = []) => {
    calls.push({ sql, values })
    if (sql.includes('FROM users u JOIN roles')) return { rows: [
      { id: sourceId, email: 'old@example.com', phone: input.expectedPhone,
        status: 'ACTIVE', role: 'CUSTOMER' },
      { id: targetId, email: input.targetEmail, phone: null,
        status: 'ACTIVE', role: 'CUSTOMER' },
    ] }
    if (sql.includes('FROM bookings b') && sql.includes('customer_profiles cp'))
      return { rows: activeBooking ? [{ '?column?': 1 }] : [] }
    if (sql.includes('FROM booking_technicians bt')) return { rows: [] }
    if (sql.includes('SELECT id FROM customer_profiles')) return { rows: [{ id: 'customer-id' }] }
    if (sql.includes('SELECT id FROM customer_addresses'))
      return { rows: [{ id: 'old-address' }] }
    return { rows: [] }
  } }
  return { calls, transaction: (work) => work(db) }
}

test('Admin transfer is atomic, clears the stale saved address and records evidence', async () => {
  const { calls, transaction } = fixture()
  const result = await transferCustomerPhone(sourceId, actorId,
    validatePhoneTransfer(input), transaction)
  assert.deepEqual(result, {
    previousUserId: sourceId, newUserId: targetId, removedAddressCount: 1,
  })
  assert.ok(calls.some(({ sql }) => sql.includes('pg_advisory_xact_lock')))
  assert.ok(calls.some(({ sql }) => sql.includes('customer_address_id=NULL')))
  assert.ok(calls.some(({ sql }) => sql.includes('DELETE FROM customer_addresses')))
  assert.ok(calls.some(({ sql, values }) =>
    sql.includes('UPDATE users SET phone=NULL') && values[0] === sourceId))
  assert.ok(calls.some(({ sql, values }) =>
    sql.includes('UPDATE users SET phone=$1') && values[1] === targetId))
  assert.ok(calls.some(({ sql, values }) =>
    sql.includes('INSERT INTO phone_transfer_audit') && values[4] === input.reason))
})

test('Active booking blocks transfer before either account changes', async () => {
  const { calls, transaction } = fixture({ activeBooking: true })
  await assert.rejects(
    transferCustomerPhone(sourceId, actorId, validatePhoneTransfer(input), transaction),
    { code: 'PHONE_TRANSFER_ACTIVE_BOOKING' }
  )
  assert.equal(calls.some(({ sql }) => sql.includes('UPDATE users SET phone=')), false)
})

test('Unverified admin request is rejected', () => {
  assert.throws(() => validatePhoneTransfer({ ...input, verifiedOwnership: false }),
    { code: 'VALIDATION_ERROR' })
})
