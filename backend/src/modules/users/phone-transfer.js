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

    // Only users.phone represents account ownership. Address and booking contact
    // numbers are independent and must never be used to detect a duplicate.
    await db.query(`UPDATE users SET phone=NULL,phone_verified_at=NULL,updated_at=CURRENT_TIMESTAMP
      WHERE id=$1`, [sourceId])
    await db.query(`UPDATE users SET phone=$1,phone_verified_at=NULL,updated_at=CURRENT_TIMESTAMP
      WHERE id=$2`, [source.phone, target.id])
    await db.query(`INSERT INTO phone_transfer_audit
      (actor_id,previous_user_id,new_user_id,phone,reason)
      VALUES ($1,$2,$3,$4,$5)`,
    [actorId, sourceId, target.id, source.phone, input.reason])
    return { previousUserId: sourceId, newUserId: target.id }
  })
}
