import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import {
  destroyManagedAsset,
  enqueueReplacedAsset,
  parseManagedAsset,
  processCloudinaryDeletions,
  processReplacedAsset,
} from '../src/modules/cloudinary/cloudinary-assets.js'
import { BlogRepository } from '../src/modules/blogs/blog.repository.js'
import { CatalogRepository } from '../src/modules/catalog/catalog.repository.js'

const config = { cloudName: 'coolcare-test', apiKey: 'test-key', apiSecret: 'test-secret' }
const oldUrl = 'https://res.cloudinary.com/coolcare-test/image/upload/v123/coolcare/profile-photos/old.jpg'

test('only URLs belonging to this Cloudinary account and CoolCare folder are managed', () => {
  assert.deepEqual(parseManagedAsset(oldUrl, config.cloudName), {
    publicId: 'coolcare/profile-photos/old', resourceType: 'image',
  })
  assert.deepEqual(parseManagedAsset(
    'https://res.cloudinary.com/coolcare-test/raw/upload/v123/coolcare/certificates/a.pdf',
    config.cloudName,
  ), { publicId: 'coolcare/certificates/a.pdf', resourceType: 'raw' })
  for (const url of [
    'https://res.cloudinary.com/other/image/upload/v123/coolcare/old.jpg',
    'https://evil.example/coolcare-test/image/upload/v123/coolcare/old.jpg',
    'https://res.cloudinary.com/coolcare-test/image/upload/v123/other/old.jpg',
    `${oldUrl}?foo=bar`,
  ]) assert.equal(parseManagedAsset(url, config.cloudName), null)
})

test('replacement queues only the previous managed asset', async () => {
  const calls = []
  const client = { query: async (...args) => { calls.push(args) } }
  await enqueueReplacedAsset(client, oldUrl, 'https://res.cloudinary.com/coolcare-test/image/upload/v124/coolcare/profile-photos/new.jpg', config.cloudName)
  await enqueueReplacedAsset(client, oldUrl, oldUrl, config.cloudName)
  await enqueueReplacedAsset(client, 'https://example.com/other.jpg', null, config.cloudName)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0][1], [oldUrl])
})

test('saving a new blog cover queues its previous cover in the same transaction', async () => {
  const calls = []
  const cleanupCalls = []
  const previous = 'https://res.cloudinary.com/da36bkpx5/image/upload/v123/coolcare/profile-photos/old.jpg'
  const next = 'https://res.cloudinary.com/da36bkpx5/image/upload/v124/coolcare/blog-covers/new.jpg'
  const repository = new BlogRepository({ audit: () => {},
    cleanup: async (...args) => cleanupCalls.push(args), transaction: async (work) => work({
    query: async (sql, params) => {
      calls.push({ sql, params })
      if (sql.startsWith('SELECT * FROM blogs')) return { rows: [{ id: 'blog-id', thumbnail_url: previous }] }
      if (sql.startsWith('UPDATE blogs')) return { rows: [{ id: 'blog-id', thumbnail_url: next }] }
      return { rows: [] }
    },
  }) })
  await repository.save('blog-id', { thumbnail_url: next }, 'admin-id', 'UPDATE')
  assert.ok(calls.some(({ sql, params }) =>
    sql.startsWith('INSERT INTO cloudinary_deletion_queue') && params[0] === previous))
  assert.deepEqual(cleanupCalls, [[previous, next]])
})

test('removing a catalog category image queues its previous image', async () => {
  const calls = []
  const cleanupCalls = []
  const previous = 'https://res.cloudinary.com/da36bkpx5/image/upload/v123/coolcare/service-categories/old.png'
  const repository = new CatalogRepository({ audit: () => {},
    cleanup: async (...args) => cleanupCalls.push(args), transaction: async (work) => work({
    query: async (sql, params) => {
      calls.push({ sql, params })
      if (sql.includes('FROM service_categories') && sql.includes('FOR UPDATE'))
        return { rows: [{ id: 'category-id', image_url: previous }] }
      if (sql.startsWith('UPDATE service_categories'))
        return { rows: [{ id: 'category-id', image_url: null }] }
      return { rows: [] }
    },
  }) })
  await repository.mutate('categories', 'category-id', { image_url: null }, 'UPDATE', 'admin-id')
  assert.ok(calls.some(({ sql, params }) =>
    sql.startsWith('INSERT INTO cloudinary_deletion_queue') && params[0] === previous))
  assert.deepEqual(cleanupCalls, [[previous, null]])
})

test('replaced assets are processed immediately and only once', async () => {
  const previous = 'https://res.cloudinary.com/da36bkpx5/image/upload/v123/coolcare/blog-covers/old.jpg'
  const next = 'https://res.cloudinary.com/da36bkpx5/image/upload/v124/coolcare/blog-covers/new.jpg'
  const calls = []
  const cleanup = async (options) => { calls.push(options); return 1 }
  assert.equal(await processReplacedAsset(previous, next, cleanup), 1)
  assert.equal(await processReplacedAsset(previous, previous, cleanup), 0)
  assert.deepEqual(calls, [{ assetUrl: previous }])
})

test('destroy signs the Cloudinary request and asks for CDN invalidation', async () => {
  let request
  await destroyManagedAsset(parseManagedAsset(oldUrl, config.cloudName), {
    config,
    fetchImpl: async (url, options) => {
      request = { url, options }
      return { ok: true, json: async () => ({ result: 'ok' }) }
    },
  })
  assert.equal(request.url, 'https://api.cloudinary.com/v1_1/coolcare-test/image/destroy')
  const fields = request.options.body
  assert.equal(fields.get('public_id'), 'coolcare/profile-photos/old')
  assert.equal(fields.get('invalidate'), 'true')
  assert.equal(fields.get('api_key'), 'test-key')
  const signed = `invalidate=true&public_id=coolcare/profile-photos/old&timestamp=${fields.get('timestamp')}test-secret`
  assert.equal(fields.get('signature'), createHash('sha1').update(signed).digest('hex'))
})

test('worker keeps a still-referenced asset and never calls Cloudinary', async () => {
  const calls = []
  let first = true
  const transaction = async (work) => work({ query: async (sql, params) => {
    calls.push({ sql, params })
    if (sql.startsWith('SELECT id,asset_url')) {
      if (!first) return { rows: [] }
      first = false
      return { rows: [{ id: 1, asset_url: oldUrl, attempts: 0 }] }
    }
    if (sql.startsWith('SELECT EXISTS')) return { rows: [{ referenced: true }] }
    return { rows: [] }
  } })
  const count = await processCloudinaryDeletions({ transaction, config,
    fetchImpl: async () => { throw new Error('must not delete') } })
  assert.equal(count, 0)
  const referenceSql = calls.find(({ sql }) => sql.startsWith('SELECT EXISTS'))?.sql
  assert.match(referenceSql, /chat_messages WHERE file_url/)
  assert.match(referenceSql, /invoices WHERE pdf_url/)
  assert.ok(calls.some(({ sql }) => sql.includes("INTERVAL '1 day'")))
})

test('worker deletes an unreferenced asset and removes its queue entry', async () => {
  const calls = []
  let available = true
  const transaction = async (work) => work({ query: async (sql, params) => {
    calls.push({ sql, params })
    if (sql.startsWith('SELECT id,asset_url')) {
      if (!available) return { rows: [] }
      available = false
      return { rows: [{ id: 2, asset_url: oldUrl, attempts: 0 }] }
    }
    if (sql.startsWith('SELECT EXISTS')) return { rows: [{ referenced: false }] }
    return { rows: [] }
  } })
  const count = await processCloudinaryDeletions({ transaction, config,
    fetchImpl: async () => ({ ok: true, json: async () => ({ result: 'ok' }) }) })
  assert.equal(count, 1)
  assert.ok(calls.some(({ sql, params }) =>
    sql.startsWith('DELETE FROM cloudinary_deletion_queue') && params[0] === 2))
})

test('immediate avatar cleanup selects only the replaced asset', async () => {
  let selected = false
  const transaction = async (work) => work({ query: async (sql, params) => {
    if (sql.startsWith('SELECT id,asset_url')) {
      assert.match(sql, /AND asset_url=\$1/)
      assert.deepEqual(params, [oldUrl])
      selected = true
      return { rows: [{ id: 3, asset_url: oldUrl, attempts: 0 }] }
    }
    if (sql.startsWith('SELECT EXISTS')) return { rows: [{ referenced: false }] }
    return { rows: [] }
  } })
  const count = await processCloudinaryDeletions({ transaction, config, assetUrl: oldUrl,
    fetchImpl: async () => ({ ok: true, json: async () => ({ result: 'ok' }) }) })
  assert.equal(selected, true)
  assert.equal(count, 1)
})
