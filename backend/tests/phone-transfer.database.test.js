import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { pool } from '../src/config/database.js'
import { ensurePhoneTransferAudit, transferCustomerPhone } from '../src/modules/users/phone-transfer.js'

test('phone transfer SQL works against the database and rolls back all test data', {
  skip: process.env.RUN_PHONE_TRANSFER_DB_TESTS !== '1',
}, async () => {
  const client = await pool.connect()
  const sourceId = randomUUID()
  const targetId = randomUUID()
  const actorId = randomUUID()
  const phone = '0901234567'
  await client.query('BEGIN')
  try {
    await ensurePhoneTransferAudit(client)
    const role = (await client.query("SELECT id FROM roles WHERE code='CUSTOMER' LIMIT 1")).rows[0]
    const adminRole = (await client.query("SELECT id FROM roles WHERE code='ADMIN' LIMIT 1")).rows[0]
    assert.ok(role)
    assert.ok(adminRole)
    await client.query(`INSERT INTO users(id,role_id,email,full_name,status)
      VALUES($1,$2,$3,'Test administrator','ACTIVE')`,
    [actorId, adminRole.id, `admin-${actorId}@example.test`])
    for (const [id, suffix, value] of [
      [sourceId, 'previous', phone], [targetId, 'new', null],
    ]) {
      await client.query(`INSERT INTO users(id,role_id,email,full_name,phone,status)
        VALUES($1,$2,$3,$4,$5,'ACTIVE')`,
      [id, role.id, `${suffix}-${id}@example.test`, suffix, value])
    }
    const customerId = randomUUID()
    const targetCustomerId = randomUUID()
    await client.query('INSERT INTO customer_profiles(id,user_id) VALUES($1,$2)',
      [customerId, sourceId])
    await client.query('INSERT INTO customer_profiles(id,user_id) VALUES($1,$2)',
      [targetCustomerId, targetId])
    await client.query(`INSERT INTO customer_addresses
      (customer_id,recipient_name,phone,address_line,ward,city,is_default)
      VALUES($1,'Previous owner',$2,'1 Test Street','Ninh Kiều','Cần Thơ',TRUE)`,
    [customerId, phone])
    await client.query(`INSERT INTO customer_addresses
      (customer_id,recipient_name,phone,address_line,ward,city,is_default)
      VALUES($1,'New owner',$2,'2 Test Street','Cái Khế','Cần Thơ',TRUE)`,
    [targetCustomerId, phone])

    const result = await transferCustomerPhone(sourceId, actorId, {
      expectedPhone: phone,
      targetEmail: `new-${targetId}@example.test`,
      reason: 'Verified ownership and notified the previous account owner.',
    }, (work) => work(client))
    assert.deepEqual(result, { previousUserId: sourceId, newUserId: targetId })
    const users = await client.query('SELECT id,phone FROM users WHERE id IN ($1,$2)',
      [sourceId, targetId])
    assert.equal(users.rows.find((user) => user.id === sourceId).phone, null)
    assert.equal(users.rows.find((user) => user.id === targetId).phone, phone)
    const addresses = await client.query('SELECT count(*)::int AS total FROM customer_addresses WHERE customer_id IN ($1,$2) AND phone=$3',
      [customerId, targetCustomerId, phone])
    assert.equal(addresses.rows[0].total, 2)
    const audit = await client.query('SELECT count(*)::int AS total FROM phone_transfer_audit WHERE previous_user_id=$1',
      [sourceId])
    assert.equal(audit.rows[0].total, 1)
  } finally {
    await client.query('ROLLBACK')
    client.release()
    await pool.end()
  }
})
