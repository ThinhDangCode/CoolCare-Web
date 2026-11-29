import { createHmac } from 'node:crypto'
import { pool } from '../../config/database.js'
import { TechnicianWalletRepository } from './wallet.repository.js'
import { zaloOrderId, TOPUP_TIMEOUT_MS, topupExpired } from './wallet.domain.js'
import { queryVnpay } from '../payments/vnpay-query.js'

export { TOPUP_TIMEOUT_MS }

// Use the matching official /v2/query when an explicit URL is missing.
// Custom gateways must provide their own HTTPS query endpoint.
export function zaloQueryUrl(env = process.env) {
  if (env.ZALOPAY_QUERY_URL?.trim()) {
    const url = new URL(env.ZALOPAY_QUERY_URL.trim())
    if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Invalid ZALOPAY_QUERY_URL')
    return url.toString()
  }
  try {
    const create = new URL(env.ZALOPAY_CREATE_URL)
    if (create.protocol === 'https:' && !create.username && !create.password && !create.port &&
        ['sb-openapi.zalopay.vn', 'openapi.zalopay.vn'].includes(create.hostname) &&
        create.pathname === '/v2/create') return `${create.origin}/v2/query`
  } catch { /* Missing/invalid config is not evidence of failure. */ }
  return null
}

// Return code 2 also covers invalid requests, insufficient balance, etc.
// Only a confirmed expired order can be closed. Not-found can also mean
// a merchant/config mismatch, so keep it open for later reconciliation.
// A successful query must match the expected amount.
export function interpretZaloTopupQuery(result, topup) {
  const processing = result?.is_processing
  if (processing != null && processing !== false && processing !== 0 && processing !== "false") return { status: 'UNKNOWN' }
  if (Number(result?.return_code) === 1 && result.zp_trans_id &&
      Number(result.amount) === Number(topup.amount)) {
    const ref = result.zp_trans_id
    if (!['string', 'number'].includes(typeof ref) ||
        (typeof ref === 'number' && !Number.isSafeInteger(ref))) return { status: 'UNKNOWN' }
    if (/^[1-9]\d{0,99}$/.test(String(ref))) return { status: 'SUCCESS', reference: String(ref) }
  }
  const subCode = Number(result?.sub_return_code)
  if (Number(result?.return_code) === 2 && subCode === -54) {
    return { status: 'FAILED', reference: `zalopay:query:${zaloOrderId(topup)}:${subCode}` }
  }
  return { status: 'UNKNOWN' }
}

export async function queryTopupGateway(topup) {
  if (topup.method === 'VNPAY') return queryVnpay({
    txnRef: topup.id, amount: topup.amount,
    orderInfo: `CoolCare Topup ${topup.topup_code}`, createdAt: topup.created_at,
    // Do not infer definitive failure from a not-found query alone.
    expired: false,
  })
  if (topup.method !== 'ZALOPAY' || !process.env.ZALOPAY_APP_ID || !process.env.ZALOPAY_KEY1) return { status: 'UNKNOWN' }
  const url = zaloQueryUrl()
  if (!url) return { status: 'UNKNOWN' }
  const appId = process.env.ZALOPAY_APP_ID
  const key = process.env.ZALOPAY_KEY1
  const orderId = zaloOrderId(topup)
  const mac = createHmac('sha256', key).update(`${appId}|${orderId}|${key}`).digest('hex')
  const response = await fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ app_id: appId, app_trans_id: orderId, mac }),
    signal: AbortSignal.timeout(8_000), redirect: 'error',
  })
  if (!response.ok) throw new Error(`ZaloPay top-up query HTTP ${response.status}`)
  return interpretZaloTopupQuery(await response.json(), topup)
}

export async function reconcileTopup(id, {
  repository = new TechnicianWalletRepository(), query = queryTopupGateway,
} = {}) {
  const topup = await repository.getById(id)
  if (!topup || !['PENDING', 'PROCESSING'].includes(topup.payment_status)) return topup
  let result
  try { result = await query(topup) }
  catch (error) {
    console.error('Top-up gateway reconciliation failed', { id, message: error.message })
    return repository.getById(id)
  }
  if (!result?.reference || !String(result.reference).trim()) return repository.getById(id)
  if (result?.status === 'SUCCESS') {
    await repository.settle(id, topup.method, result.reference)
  } else if (result?.status === 'FAILED') {
    const expired = topupExpired(topup)
    await repository.failVerified(id, topup.method, result.reference,
      expired ? 'CANCELLED' : 'FAILED')
  }
  return repository.getById(id)
}

// Keyset pagination avoids starving newer expired orders when old ones remain
// unresolved, and avoids skipping rows when another callback closes an order.
export function createTopupExpiryScanner({ db = pool, reconcile = reconcileTopup } = {}) {
  let cursor = null
  return async function scan({ limit = 30 } = {}) {
    const fetchBatch = point => db.query(`SELECT id, created_at::text AS cursor_time FROM technician_topups
      WHERE payment_status IN (0,1) AND created_at <= NOW()-INTERVAL '15 minutes'
        AND ($2::timestamptz IS NULL OR (created_at,id) > ($2::timestamptz,$3::uuid))
      ORDER BY created_at ASC,id ASC LIMIT $1`, [limit, point?.cursor_time ?? null, point?.id ?? null])
    let rows = (await fetchBatch(cursor)).rows
    if (!rows.length && cursor) {
      cursor = null
      rows = (await fetchBatch(null)).rows
    }
    cursor = rows.length < limit ? null : rows.at(-1)
    for (let index = 0; index < rows.length; index += 4) {
      await Promise.all(rows.slice(index, index + 4).map(async row => {
        try { await reconcile(row.id) }
        catch (error) { console.error('Top-up reconciliation error', { id: row.id, message: error.message }) }
      }))
    }
    return rows.length
  }
}

export const reconcileExpiredTopups = createTopupExpiryScanner()

export function startTopupExpiryWorker({ intervalMs = 60_000, run = reconcileExpiredTopups } = {}) {
  let running = false
  const tick = async () => {
    if (running) return
    running = true
    try { await run() } catch (error) { console.error('Top-up expiry worker failed', error) }
    finally { running = false }
  }
  const timer = setInterval(tick, intervalMs)
  timer.unref?.()
  void tick()
  return () => clearInterval(timer)
}
