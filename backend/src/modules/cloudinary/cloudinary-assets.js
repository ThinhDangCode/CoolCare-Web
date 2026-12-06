import { createHash } from 'node:crypto'
import { pool, withTransaction } from '../../config/database.js'
import { env } from '../../config/env.js'

// Only assets uploaded by CoolCare to its own Cloudinary environment may be deleted.
export function parseManagedAsset(url, cloudName = env.cloudinary.cloudName) {
  if (!cloudName || typeof url !== 'string') return null
  let parsed
  try { parsed = new URL(url) } catch { return null }
  if (parsed.protocol !== 'https:' || parsed.hostname !== 'res.cloudinary.com' ||
      parsed.port || parsed.search || parsed.hash || parsed.username || parsed.password) return null
  const parts = parsed.pathname.split('/').filter(Boolean)
  if (parts[0] !== cloudName || !['image', 'raw'].includes(parts[1]) ||
      parts[2] !== 'upload' || !/^v\d+$/.test(parts[3] ?? '') ||
      parts[4] !== 'coolcare' || parts.length < 6) return null
  let publicId
  try { publicId = decodeURIComponent(parts.slice(4).join('/')) } catch { return null }
  if (parts[1] === 'image') publicId = publicId.replace(/\.[^./]+$/, '')
  if (!publicId.startsWith('coolcare/') || publicId.includes('..') ||
      /[\u0000-\u001f]/.test(publicId)) return null
  return { publicId, resourceType: parts[1] }
}

export async function ensureCloudinaryDeletionQueue(queryable = pool) {
  await queryable.query(`CREATE TABLE IF NOT EXISTS cloudinary_deletion_queue (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    asset_url TEXT NOT NULL UNIQUE,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`)
}

export async function enqueueReplacedAsset(client, previousUrl, nextUrl, cloudName = env.cloudinary.cloudName) {
  if (!previousUrl || previousUrl === nextUrl || !parseManagedAsset(previousUrl, cloudName)) return
  await client.query(`INSERT INTO cloudinary_deletion_queue(asset_url)
    VALUES($1) ON CONFLICT(asset_url) DO UPDATE
    SET next_attempt_at=CURRENT_TIMESTAMP`, [previousUrl])
}

const referenceQuery = `SELECT EXISTS (
  SELECT 1 FROM users WHERE avatar_url=$1
  UNION ALL SELECT 1 FROM blogs WHERE thumbnail_url=$1
  UNION ALL SELECT 1 FROM service_categories WHERE image_url=$1
  UNION ALL SELECT 1 FROM technician_profiles WHERE identity_front_url=$1 OR identity_back_url=$1
  UNION ALL SELECT 1 FROM technician_certifications WHERE document_url=$1
  UNION ALL SELECT 1 FROM technician_certification_submissions WHERE document_url=$1
  UNION ALL SELECT 1 FROM chat_messages WHERE file_url=$1
  UNION ALL SELECT 1 FROM invoices WHERE pdf_url=$1
) AS referenced`

export async function destroyManagedAsset(asset, { fetchImpl = fetch, config = env.cloudinary } = {}) {
  if (!config.cloudName || !config.apiKey || !config.apiSecret)
    throw new Error('Cloudinary deletion credentials are not configured')
  const timestamp = String(Math.floor(Date.now() / 1000))
  const signed = { invalidate: 'true', public_id: asset.publicId, timestamp }
  const signature = createHash('sha1')
    .update(Object.entries(signed).sort(([a], [b]) => a.localeCompare(b))
      .map(([key, value]) => `${key}=${value}`).join('&') + config.apiSecret)
    .digest('hex')
  const response = await fetchImpl(
    `https://api.cloudinary.com/v1_1/${encodeURIComponent(config.cloudName)}/${asset.resourceType}/destroy`,
    { method: 'POST', body: new URLSearchParams({ ...signed, api_key: config.apiKey, signature }),
      signal: AbortSignal.timeout(15_000) },
  )
  const result = await response.json().catch(() => ({}))
  if (!response.ok || !['ok', 'not found'].includes(result.result))
    throw new Error(`Cloudinary destroy failed (${response.status})`)
}

export async function processCloudinaryDeletions({ transaction = withTransaction, fetchImpl = fetch,
  config = env.cloudinary, assetUrl = null } = {}) {
  if (!config.cloudName || !config.apiKey || !config.apiSecret) return 0
  let processed = 0
  for (let index = 0; index < (assetUrl ? 1 : 20); index++) {
    const found = await transaction(async (client) => {
      const row = (await client.query(`SELECT id,asset_url,attempts FROM cloudinary_deletion_queue
        WHERE next_attempt_at<=CURRENT_TIMESTAMP ${assetUrl ? 'AND asset_url=$1' : ''}
        ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED`, assetUrl ? [assetUrl] : [])).rows[0]
      if (!row) return false
      const asset = parseManagedAsset(row.asset_url, config.cloudName)
      if (!asset) {
        await client.query('DELETE FROM cloudinary_deletion_queue WHERE id=$1', [row.id])
        return true
      }
      const referenced = (await client.query(referenceQuery, [row.asset_url])).rows[0]?.referenced
      if (referenced) {
        await client.query(`UPDATE cloudinary_deletion_queue
          SET next_attempt_at=CURRENT_TIMESTAMP+INTERVAL '1 day' WHERE id=$1`, [row.id])
        return true
      }
      try {
        await destroyManagedAsset(asset, { fetchImpl, config })
        await client.query('DELETE FROM cloudinary_deletion_queue WHERE id=$1', [row.id])
        processed++
      } catch (error) {
        const minutes = Math.min(1440, 2 ** Math.min(Number(row.attempts ?? 0), 10))
        await client.query(`UPDATE cloudinary_deletion_queue SET attempts=attempts+1,
          next_attempt_at=CURRENT_TIMESTAMP+($2::int * INTERVAL '1 minute') WHERE id=$1`,
        [row.id, minutes])
        console.error('Cloudinary asset deletion will be retried:', error.message)
      }
      return true
    })
    if (!found) break
  }
  return processed
}

export async function processReplacedAsset(previousUrl, nextUrl, cleanup = processCloudinaryDeletions) {
  if (!previousUrl || previousUrl === nextUrl || !parseManagedAsset(previousUrl)) return 0
  try {
    return await cleanup({ assetUrl: previousUrl })
  } catch (error) {
    console.error('Cloudinary asset deletion will be retried:', error)
    return 0
  }
}

export function startCloudinaryDeletionWorker() {
  if (!env.cloudinary.apiKey || !env.cloudinary.apiSecret)
    console.warn('Cloudinary cleanup is waiting for CLOUDINARY_API_KEY and CLOUDINARY_API_SECRET')
  const tick = () => processCloudinaryDeletions().catch(error =>
    console.error('Cloudinary deletion worker failed:', error))
  void tick()
  const timer = setInterval(tick, 60_000)
  timer.unref()
  return () => clearInterval(timer)
}
