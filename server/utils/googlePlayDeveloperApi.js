const crypto = require('node:crypto')

const PLAY_SCOPE = 'https://www.googleapis.com/auth/androidpublisher'
const TOKEN_URL = 'https://oauth2.googleapis.com/token'
const API_ROOT = 'https://androidpublisher.googleapis.com/androidpublisher/v3'

function safeCode(error) {
  if (error?.code === 'invalid_token') return 'invalid_token'
  if (error?.code === 'play_not_found') return 'invalid_token'
  if (error?.code === 'play_forbidden' || error?.code === 'play_unauthorized') return 'provider_configuration'
  return 'provider_unavailable'
}

function readConfig(env = process.env) {
  const packageName = env.GOOGLE_PLAY_PACKAGE_NAME || ''
  const raw = env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON || ''
  if (!/^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)+$/.test(packageName) || !raw) return null
  let credentials
  try { credentials = JSON.parse(raw) } catch { return null }
  if (typeof credentials.client_email !== 'string' || !/^[^\s@]+@[^\s@]+\.iam\.gserviceaccount\.com$/.test(credentials.client_email) ||
      typeof credentials.private_key !== 'string' || !credentials.private_key.includes('PRIVATE KEY')) return null
  return { packageName, credentials }
}

function createGooglePlayDeveloperApi({ env = process.env, fetchImpl = globalThis.fetch, now = Date.now } = {}) {
  const config = readConfig(env)
  let cachedToken = null

  function requireConfig() {
    if (!config || typeof fetchImpl !== 'function') {
      const error = new Error('Google Play provider unavailable')
      error.code = 'provider_unavailable'
      throw error
    }
    return config
  }

  async function accessToken() {
    const { credentials } = requireConfig()
    if (cachedToken && cachedToken.expiry > now() + 60_000) return cachedToken.value
    const issued = Math.floor(now() / 1000)
    const enc = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
    const unsigned = `${enc({ alg: 'RS256', typ: 'JWT' })}.${enc({ iss: credentials.client_email, scope: PLAY_SCOPE,
      aud: TOKEN_URL, iat: issued, exp: issued + 3600 })}`
    const signature = crypto.sign('RSA-SHA256', Buffer.from(unsigned), credentials.private_key).toString('base64url')
    const assertion = `${unsigned}.${signature}`
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 8000)
    try {
      const response = await fetchImpl(TOKEN_URL, {
        method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
        signal: controller.signal,
      })
      if (!response.ok) throw Object.assign(new Error('Google OAuth unavailable'), { code: 'provider_unavailable' })
      const body = await response.json()
      if (typeof body.access_token !== 'string' || !Number.isFinite(body.expires_in)) {
        throw Object.assign(new Error('Google OAuth unavailable'), { code: 'provider_unavailable' })
      }
      cachedToken = { value: body.access_token, expiry: now() + Math.min(body.expires_in, 3600) * 1000 }
      return cachedToken.value
    } catch (error) {
      if (error?.code) throw error
      throw Object.assign(new Error('Google OAuth unavailable'), { code: 'provider_unavailable' })
    } finally { clearTimeout(timeout) }
  }

  async function getJson(path) {
    const { packageName } = requireConfig()
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 8000)
    try {
      const response = await fetchImpl(`${API_ROOT}/applications/${encodeURIComponent(packageName)}${path}`, {
        method: 'GET', headers: { authorization: `Bearer ${await accessToken()}`, accept: 'application/json' },
        signal: controller.signal,
      })
      if (response.status === 404 || response.status === 410) throw Object.assign(new Error('Google purchase not found'), { code: 'invalid_token' })
      if (response.status === 401) throw Object.assign(new Error('Google credentials rejected'), { code: 'play_unauthorized' })
      if (response.status === 403) throw Object.assign(new Error('Google API permission denied'), { code: 'play_forbidden' })
      if (response.status === 429 || response.status >= 500) throw Object.assign(new Error('Google API unavailable'), { code: 'provider_unavailable' })
      if (!response.ok) throw Object.assign(new Error('Google API request rejected'), { code: 'provider_unavailable' })
      return await response.json()
    } catch (error) {
      if (error?.code) throw error
      throw Object.assign(new Error('Google API unavailable'), { code: 'provider_unavailable' })
    } finally { clearTimeout(timeout) }
  }

  return {
    configured: Boolean(config),
    packageName: config?.packageName || null,
    getSubscription(purchaseToken) {
      if (typeof purchaseToken !== 'string' || purchaseToken.length < 8 || purchaseToken.length > 4096) {
        throw Object.assign(new Error('Invalid purchase token'), { code: 'invalid_token' })
      }
      return getJson(`/purchases/subscriptionsv2/tokens/${encodeURIComponent(purchaseToken)}`)
    },
    getOrder(orderId) {
      if (typeof orderId !== 'string' || !/^GPA\.[A-Za-z0-9.-]{5,200}$/.test(orderId)) {
        throw Object.assign(new Error('Invalid Google order'), { code: 'invalid_order' })
      }
      return getJson(`/orders/${encodeURIComponent(orderId)}`)
    },
  }
}

module.exports = { createGooglePlayDeveloperApi, readConfig, safeCode, PLAY_SCOPE, TOKEN_URL, API_ROOT }
