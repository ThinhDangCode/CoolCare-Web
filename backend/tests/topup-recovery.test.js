import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { AppError } from '../src/utils.js'
import { TechnicianWalletRepository } from '../src/modules/technician-wallet/wallet.repository.js'
import { createTopupWithRecovery } from '../src/modules/technician-wallet/wallet.routes.js'
import { interpretZaloTopupQuery, reconcileTopup, createTopupExpiryScanner } from '../src/modules/technician-wallet/topup-expiry.worker.js'
const owner = { technician_id: randomUUID(), account_id: randomUUID() }
const userId = randomUUID()
const active = { id: randomUUID(), amount: 1000000, method: 'ZALOPAY', created_at: new Date(), payment_status: 'PROCESSING', expired: false }
const input = { amount: 500000, method: 'VNPAY', key: randomUUID() }
function fakeRepository({ latest = active, ack = active, prior = null } = {}) {
  const queries = []
  const db = { async query(sql, params) {
    queries.push(sql)
    let rows = []
    if (sql.includes('FROM technician_profiles tp')) rows = [owner]
    else if (sql.includes('WHERE t.idempotency_key')) rows = prior ? [prior] : []
    else if (sql.includes('WHERE id=$1 AND technician_id=$2')) rows = ack && params[0] === ack.id ? [ack] : []
    else if (sql.includes('AS expired')) rows = latest ? [latest] : []
    else if (sql.includes('FROM payment_methods')) rows = [{ id: randomUUID() }]
    else if (sql.includes('INSERT INTO technician_topups')) rows = [{ id: params[0], amount: params[5], method: params[7], payment_status: 0 }]
    return { rows, rowCount: rows.length }
  } }
  return { repo: new TechnicianWalletRepository({ queryable: db, transaction: work => work(db) }), queries }
}
test('fresh uncertain top-up requires acknowledgement; confirmed independent deposit does not close old order', async () => {
  const { repo, queries } = fakeRepository()
  await assert.rejects(repo.create(userId, input), e => e.code === 'TOPUP_ALREADY_ACTIVE' && e.details.topupId === active.id)
  const result = await repo.create(userId, { ...input, acknowledgedTopupId: active.id })
  assert.equal(result.amount, 500000)
  assert.equal(result.payment_status, 'PENDING')
  assert.ok(!queries.some(q => /UPDATE technician_topups/.test(q)))
})
test('expired uncertain top-up also requires acknowledgement', async () => {
  const old = { ...active, expired: true, created_at: new Date(Date.now()-1000000) }
  const { repo } = fakeRepository({ latest: old, ack: old })
  await assert.rejects(repo.create(userId, input), e => e.code === 'TOPUP_EXPIRED_UNVERIFIED')
  assert.equal((await repo.create(userId, { ...input, acknowledgedTopupId: old.id })).payment_status, 'PENDING')
})
test('reject foreign, stale or newly successful acknowledgement', async () => {
  await assert.rejects(fakeRepository({ ack: null }).repo.create(userId, { ...input, acknowledgedTopupId: active.id }), e => e.code === 'TOPUP_ACK_INVALID')
  await assert.rejects(fakeRepository({ latest: { ...active, id: randomUUID() } }).repo.create(userId, { ...input, acknowledgedTopupId: active.id }), e => e.code === 'TOPUP_ALREADY_ACTIVE')
  await assert.rejects(fakeRepository({ ack: { ...active, payment_status: 'SUCCESS' } }).repo.create(userId, { ...input, acknowledgedTopupId: active.id }), e => e.code === 'TOPUP_PREVIOUS_SETTLED')
})
test('idempotency replay returns original row without inserting another', async () => {
  const prior = { ...active, amount: input.amount, method: input.method, technician_id: owner.technician_id }
  const { repo, queries } = fakeRepository({ prior })
  assert.equal((await repo.create(userId, input)).id, prior.id)
  assert.ok(!queries.some(q => q.includes('INSERT INTO technician_topups')))
})
test('retry reconciles blocking order immediately, before the 15-minute deadline', async () => {
  const error = new AppError(409, 'TOPUP_ALREADY_ACTIVE', 'pending', { topupId: active.id })
  const repo = { create: async () => { throw error }, getOwned: async () => active }
  for (const [status, code] of [['SUCCESS','TOPUP_PREVIOUS_SETTLED'], ['CANCELLED','TOPUP_PREVIOUS_CLOSED'], ['PROCESSING','TOPUP_ALREADY_ACTIVE']]) {
    await assert.rejects(createTopupWithRecovery(repo,userId,input,async id => { assert.equal(id,active.id); return {...active,payment_status:status} }), e => e.code === code)
  }
})
test('ZaloPay query never closes ambiguous/not-found or mismatched amount', () => {
  for (const result of [{return_code:2,sub_return_code:-101},{return_code:2,sub_return_code:-54,is_processing:true},{return_code:1,amount:1,zp_trans_id:'123'}]) assert.equal(interpretZaloTopupQuery(result,active).status,'UNKNOWN')
  assert.equal(interpretZaloTopupQuery({return_code:2,sub_return_code:-54,is_processing:false},active).status,'FAILED')
  assert.deepEqual(interpretZaloTopupQuery({return_code:1,amount:1000000,zp_trans_id:'123'},active),{status:'SUCCESS',reference:'123'})
})
test('reconciliation preserves unknown; late success is posted only once', async () => {
  let row = {...active,created_at:new Date(Date.now()-1000000)}; let settled=0; let closed=0
  const repo = {getById:async()=>row,settle:async()=>{settled++;row={...row,payment_status:'SUCCESS'}},failVerified:async()=>{closed++}}
  await reconcileTopup(row.id,{repository:repo,query:async()=>({status:'UNKNOWN'})})
  assert.equal(closed,0); assert.equal(row.payment_status,'PROCESSING')
  for(let i=0;i<2;i++) await reconcileTopup(row.id,{repository:repo,query:async()=>({status:'SUCCESS',reference:'123'})})
  assert.equal(settled,1)
})
test('expiry scanner advances past unresolved rows', async () => {
  const rows = [1,2,3].map(n=>({id:randomUUID(),cursor_time:`2026-01-0${n} 00:00:00+00`}))
  const seen=[]; const db={query:async(_sql,[limit,time])=>({rows:rows.filter(r=>!time||r.cursor_time>time).slice(0,limit)})}
  const scan=createTopupExpiryScanner({db,reconcile:async id=>seen.push(id)})
  await scan({limit:2}); await scan({limit:2}); assert.deepEqual(seen,rows.map(r=>r.id))
})
