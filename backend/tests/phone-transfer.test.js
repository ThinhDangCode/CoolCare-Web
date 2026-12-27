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

function fixture() {
  const calls = []
  const db = { query: async (sql, values = []) => {
    calls.push({ sql, values })
    if (sql.includes('FROM users u JOIN roles')) return { rows: [
      { id: sourceId, email: 'old@example.com', phone: input.expectedPhone,
        status: 'ACTIVE', role: 'CUSTOMER' },
      { id: targetId, email: input.targetEmail, phone: null,
        status: 'ACTIVE', role: 'CUSTOMER' },
    ] }
    return { rows: [] }
  } }
  return { calls, transaction: (work) => work(db) }
}

test('Admin transfer changes only account phones and records evidence', async () => {
  const { calls, transaction } = fixture()
  const result = await transferCustomerPhone(sourceId, actorId,
    validatePhoneTransfer(input), transaction)
  assert.deepEqual(result, {
    previousUserId: sourceId, newUserId: targetId,
  })
  assert.equal(calls.some(({ sql }) =>
    /customer_addresses|bookings|booking_technicians/.test(sql)), false)
  assert.ok(calls.some(({ sql, values }) =>
    sql.includes('UPDATE users SET phone=NULL') && values[0] === sourceId))
  assert.ok(calls.some(({ sql, values }) =>
    sql.includes('UPDATE users SET phone=$1') && values[1] === targetId))
  assert.ok(calls.some(({ sql, values }) =>
    sql.includes('INSERT INTO phone_transfer_audit') && values[4] === input.reason))
})

test('Missing business confirmations report each required step', () => {
  assert.throws(() => validatePhoneTransfer({
    ...input, verifiedOwnership: false, previousOwnerNotified: false,
  }), (error) => {
    assert.equal(error.code, 'VALIDATION_ERROR')
    assert.match(error.details.verifiedOwnership, /quyền sử dụng số/)
    assert.match(error.details.previousOwnerNotified, /thông báo cho chủ tài khoản cũ/)
    return true
  })
})
