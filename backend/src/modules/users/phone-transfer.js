import { pool, withTransaction } from '../../config/database.js'
import { AppError } from '../../utils.js'

// Created at startup so a fresh checkout has the same audit protection.
export async function ensurePhoneTransferAudit(queryable = pool) {
  await queryable.query(`CREATE TABLE IF NOT EXISTS phone_transfer_audit (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    actor_id UUID NOT NULL REFERENCES users(id),
    previous_user_id UUID NOT NULL REFERENCES users(id),
    new_user_id UUID NOT NULL REFERENCES users(id),
    phone VARCHAR(20) NOT NULL,
    reason TEXT NOT NULL,
    removed_address_count INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`)
}

export async function transferCustomerPhone(sourceId, actorId, input,
  transaction = withTransaction) {
  if (sourceId === actorId)
    throw new AppError(403, 'PHONE_TRANSFER_SELF_FORBIDDEN', 'Không thể chuyển số của tài khoản Admin.')
  return transaction(async (db) => {
    // Lock both rows in a stable order, then recheck the phone while locked.
    const { rows } = await db.query(`SELECT u.id,u.email,u.phone,u.status,r.code AS role
      FROM users u JOIN roles r ON r.id=u.role_id
      WHERE u.id=$1 OR LOWER(u.email)=$2
      ORDER BY u.id FOR UPDATE OF u`, [sourceId, input.targetEmail])
    const source = rows.find((row) => row.id === sourceId)
    const target = rows.find((row) => row.email.toLowerCase() === input.targetEmail)
    if (!source || !target) throw new AppError(404, 'PHONE_TRANSFER_USER_NOT_FOUND',
      'Không tìm thấy một trong hai tài khoản. Hãy kiểm tra lại email người nhận.')
    if (source.id === target.id) throw new AppError(422, 'PHONE_TRANSFER_SAME_USER',
      'Hai tài khoản phải khác nhau.')
    if (source.role !== 'CUSTOMER' || target.role !== 'CUSTOMER')
      throw new AppError(403, 'PHONE_TRANSFER_ROLE_INVALID', 'Chỉ có thể chuyển số giữa tài khoản khách hàng.')
    if (source.phone !== input.expectedPhone) throw new AppError(409, 'PHONE_TRANSFER_STALE',
      'Số điện thoại của tài khoản cũ đã thay đổi. Hãy tải lại danh sách.')
    if (target.phone) throw new AppError(409, 'PHONE_TRANSFER_TARGET_HAS_PHONE',
      'Tài khoản nhận đã có số điện thoại. Hãy kiểm tra lại hồ sơ.')
    if (target.status !== 'ACTIVE') throw new AppError(409, 'PHONE_TRANSFER_TARGET_INACTIVE',
      'Tài khoản nhận cần đang hoạt động.')

    // Booking creation uses this same per-customer lock.
    await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [sourceId])

    const active = await db.query(`SELECT 1 FROM bookings b
      LEFT JOIN customer_profiles cp ON cp.id=b.customer_id
      WHERE cp.user_id=$1 AND b.status NOT IN ('COMPLETED','CANCELLED') LIMIT 1`, [sourceId])
    if (active.rows.length) throw new AppError(409, 'PHONE_TRANSFER_ACTIVE_BOOKING',
      'Tài khoản cũ còn lịch đặt chưa kết thúc. Hãy xử lý thông tin liên hệ trước khi chuyển số.')
    const activeJob = await db.query(`SELECT 1 FROM booking_technicians bt
      JOIN technician_profiles tp ON tp.id=bt.technician_id
      JOIN bookings b ON b.id=bt.booking_id
      WHERE tp.user_id=$1 AND b.status NOT IN ('COMPLETED','CANCELLED')
        AND bt.status IN ('SELECTED','ACCEPTED') LIMIT 1`, [sourceId])
    if (activeJob.rows.length) throw new AppError(409, 'PHONE_TRANSFER_ACTIVE_JOB',
      'Kỹ thuật viên còn công việc chưa kết thúc. Hãy xử lý thông tin liên hệ trước khi chuyển số.')

    // Saved addresses are reusable contact details. Remove only the addresses
    // carrying the released number; booking address/phone snapshots stay intact.
    const profile = await db.query('SELECT id FROM customer_profiles WHERE user_id=$1', [sourceId])
    let removedAddressCount = 0
    if (profile.rows[0]) {
      const customerId = profile.rows[0].id
      const addresses = await db.query(`SELECT id FROM customer_addresses
        WHERE customer_id=$1 AND phone=$2 FOR UPDATE`, [customerId, source.phone])
      for (const address of addresses.rows) {
        await db.query(`UPDATE bookings SET customer_address_id=NULL
          WHERE customer_address_id=$1 AND customer_id=$2`, [address.id, customerId])
        await db.query('DELETE FROM customer_addresses WHERE id=$1 AND customer_id=$2',
          [address.id, customerId])
      }
      removedAddressCount = addresses.rows.length
      await db.query(`UPDATE customer_addresses SET is_default=TRUE,updated_at=CURRENT_TIMESTAMP
        WHERE id=(SELECT id FROM customer_addresses WHERE customer_id=$1
          ORDER BY is_default DESC,created_at DESC LIMIT 1)
        AND NOT EXISTS(SELECT 1 FROM customer_addresses WHERE customer_id=$1 AND is_default=TRUE)`,
      [customerId])
    }

    await db.query(`UPDATE users SET phone=NULL,phone_verified_at=NULL,updated_at=CURRENT_TIMESTAMP
      WHERE id=$1`, [sourceId])
    await db.query(`UPDATE users SET phone=$1,phone_verified_at=NULL,updated_at=CURRENT_TIMESTAMP
      WHERE id=$2`, [source.phone, target.id])
    await db.query(`INSERT INTO phone_transfer_audit
      (actor_id,previous_user_id,new_user_id,phone,reason,removed_address_count)
      VALUES ($1,$2,$3,$4,$5,$6)`,
    [actorId, sourceId, target.id, source.phone, input.reason, removedAddressCount])
    return { previousUserId: sourceId, newUserId: target.id, removedAddressCount }
  })
}
