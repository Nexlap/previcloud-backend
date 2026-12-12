const crypto = require('node:crypto')

const CERTS_URL = 'https://www.googleapis.com/oauth2/v3/certs'
const keyCache = { expiresAt: 0, keys: new Map() }

function safeEqual(left, right) {
  const a = Buffer.from(String(left || ''))
  const b = Buffer.from(String(right || ''))
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}

function accountLinkId(accountId, secret) {
  if (typeof secret !== 'string' || Buffer.byteLength(secret) < 32) throw new Error('Google account-link configuration unavailable')
  return `pc_${crypto.createHmac('sha256', secret).update(accountId).digest('base64url')}`
}

function tokenHash(token) { return crypto.createHash('sha256').update(token).digest() }
function tokenHashHex(token) { return tokenHash(token).toString('hex') }

function encryptPurchaseToken(token, encodedKey) {
  const key = Buffer.from(encodedKey || '', 'base64')
  if (key.length !== 32) throw new Error('Google token encryption unavailable')
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
  const encrypted = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()])
  return `v1.${iv.toString('base64url')}.${cipher.getAuthTag().toString('base64url')}.${encrypted.toString('base64url')}`
}

function decryptPurchaseToken(value, encodedKey) {
  const key = Buffer.from(encodedKey || '', 'base64')
  const parts = typeof value === 'string' ? value.split('.') : []
  if (key.length !== 32 || parts.length !== 4 || parts[0] !== 'v1') throw new Error('Google token decryption unavailable')
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(parts[1], 'base64url'))
  decipher.setAuthTag(Buffer.from(parts[2], 'base64url'))
  return Buffer.concat([decipher.update(Buffer.from(parts[3], 'base64url')), decipher.final()]).toString('utf8')
}

async function loadGoogleKeys(fetchImpl = globalThis.fetch, now = Date.now) {
  if (keyCache.expiresAt > now() && keyCache.keys.size) return keyCache.keys
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 8000)
  try {
    const response = await fetchImpl(CERTS_URL, { headers: { accept: 'application/json' }, signal: controller.signal })
    if (!response.ok) throw new Error('Pub/Sub identity verification unavailable')
    const body = await response.json()
    const entries = Array.isArray(body.keys) ? body.keys : []
    if (!entries.length) throw new Error('Pub/Sub identity verification unavailable')
    const keys = new Map(entries.filter((key) => key.kid && key.kty === 'RSA' && key.n && key.e)
      .map((key) => [key.kid, key]))
    const maxAge = Number(/max-age=(\d+)/i.exec(response.headers.get('cache-control') || '')?.[1] || 300)
    keyCache.keys = keys
    keyCache.expiresAt = now() + Math.min(Math.max(maxAge, 60), 3600) * 1000
    return keys
  } finally { clearTimeout(timeout) }
}

async function verifyPubSubOidcToken(authorization, { audience, serviceAccountEmail, fetchImpl, now = Date.now } = {}) {
  if (typeof authorization !== 'string' || !authorization.startsWith('Bearer ') || !audience || !serviceAccountEmail) return false
  const token = authorization.slice(7).trim()
  const parts = token.split('.')
  if (parts.length !== 3) return false
  try {
    const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'))
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
    if (header.alg !== 'RS256' || typeof header.kid !== 'string' ||
        !['accounts.google.com', 'https://accounts.google.com'].includes(claims.iss) ||
        !(claims.aud === audience || (Array.isArray(claims.aud) && claims.aud.includes(audience))) ||
        claims.email_verified !== true || !safeEqual(claims.email, serviceAccountEmail) ||
        !Number.isFinite(claims.exp) || claims.exp <= Math.floor(now() / 1000) ||
        !Number.isFinite(claims.iat) || claims.iat > Math.floor(now() / 1000) + 60) return false
    const keys = await loadGoogleKeys(fetchImpl, now)
    const jwk = keys.get(header.kid)
    if (!jwk) return false
    const key = crypto.createPublicKey({ key: jwk, format: 'jwk' })
    return crypto.verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), key,
      Buffer.from(parts[2], 'base64url'))
  } catch { return false }
}

const notificationNames = new Map([
  [1, 'SUBSCRIPTION_RECOVERED'], [2, 'SUBSCRIPTION_RENEWED'], [3, 'SUBSCRIPTION_CANCELED'],
  [4, 'SUBSCRIPTION_PURCHASED'], [5, 'SUBSCRIPTION_ON_HOLD'], [6, 'SUBSCRIPTION_IN_GRACE_PERIOD'],
  [7, 'SUBSCRIPTION_RESTARTED'], [8, 'SUBSCRIPTION_PRICE_CHANGE_CONFIRMED'], [9, 'SUBSCRIPTION_DEFERRED'],
  [10, 'SUBSCRIPTION_PAUSED'], [11, 'SUBSCRIPTION_PAUSE_SCHEDULE_CHANGED'], [12, 'SUBSCRIPTION_REVOKED'],
  [13, 'SUBSCRIPTION_EXPIRED'], [17, 'SUBSCRIPTION_PRICE_STEP_UP_CONSENT_UPDATED'],
  [18, 'SUBSCRIPTION_PENDING_PURCHASE_CANCELED'], [19, 'SUBSCRIPTION_PRICE_CHANGE_UPDATED'],
])

function parsePubSubRtdn(body, expectedPackageName) {
  const message = body?.message
  const messageId = message?.messageId || message?.message_id
  const data = message?.data
  if (typeof messageId !== 'string' || messageId.length < 1 || messageId.length > 250 ||
      typeof data !== 'string' || data.length > 128_000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
    throw Object.assign(new Error('Invalid Pub/Sub envelope'), { code: 'invalid_rtdn' })
  }
  let decoded
  try { decoded = JSON.parse(Buffer.from(data, 'base64').toString('utf8')) } catch {
    throw Object.assign(new Error('Invalid RTDN payload'), { code: 'invalid_rtdn' })
  }
  if (decoded.packageName !== expectedPackageName || !Number.isSafeInteger(Number(decoded.eventTimeMillis)) || Number(decoded.eventTimeMillis) <= 0) {
    throw Object.assign(new Error('RTDN package or timestamp mismatch'), { code: 'invalid_rtdn' })
  }
  if (decoded.testNotification) return { kind: 'test', messageId }
  const sub = decoded.subscriptionNotification
  if (sub && Number.isInteger(sub.notificationType) && typeof sub.purchaseToken === 'string' &&
      sub.purchaseToken.length >= 8 && sub.purchaseToken.length <= 4096) {
    return { kind: 'subscription', messageId, packageName: decoded.packageName,
      eventTimeMillis: Number(decoded.eventTimeMillis), notificationType: notificationNames.get(sub.notificationType) || `SUBSCRIPTION_NOTIFICATION_${sub.notificationType}`,
      purchaseToken: sub.purchaseToken, payloadHash: crypto.createHash('sha256').update(data).digest() }
  }
  const voided = decoded.voidedPurchaseNotification
  if (voided && Number(voided.productType) === 1 && typeof voided.purchaseToken === 'string' &&
      voided.purchaseToken.length >= 8 && voided.purchaseToken.length <= 4096) {
    if (typeof voided.orderId !== 'string' || !/^GPA\.[A-Za-z0-9.-]{5,200}$/.test(voided.orderId)) {
      throw Object.assign(new Error('Invalid voided order reference'), { code: 'invalid_rtdn' })
    }
    return { kind: 'subscription', messageId, packageName: decoded.packageName,
      eventTimeMillis: Number(decoded.eventTimeMillis), notificationType: 'SUBSCRIPTION_VOIDED',
      purchaseToken: voided.purchaseToken, providerOrderId: voided.orderId,
      payloadHash: crypto.createHash('sha256').update(data).digest() }
  }
  return { kind: 'ignored', messageId }
}

module.exports = { accountLinkId, tokenHash, tokenHashHex, encryptPurchaseToken, decryptPurchaseToken,
  verifyPubSubOidcToken, parsePubSubRtdn, CERTS_URL }
