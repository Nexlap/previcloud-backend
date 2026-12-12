const { test } = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const http = require('node:http')
const express = require('express')
const { createGooglePlayDeveloperApi, readConfig } = require('../server/utils/googlePlayDeveloperApi')
const { deriveGooglePlaySnapshot } = require('../server/utils/googlePlayBilling')
const { accountLinkId, encryptPurchaseToken, decryptPurchaseToken, parsePubSubRtdn,
  verifyPubSubOidcToken } = require('../server/utils/googlePlayRtdn')
const { createGooglePlayBilling } = require('../server/routes/googlePlayBilling')
const { createGooglePlayReconciliation } = require('../server/utils/googlePlayReconciliation')
const { createGooglePlayBillingWorker, retryDelay } = require('../server/utils/googlePlayBillingWorker')

const env = { PC_ENVIRONMENT: 'local-test', PC_ENABLE_LOCAL_SAAS: 'true', PC_ENABLE_GOOGLE_PLAY_BILLING: 'true',
  GOOGLE_PLAY_PACKAGE_NAME: 'it.previcloud.app', GOOGLE_PLAY_SERVICE_ACCOUNT_JSON: JSON.stringify({
    client_email: 'play-fixture@fixture-project.iam.gserviceaccount.com', private_key: 'fixture private key',
  }), GOOGLE_PLAY_ACCOUNT_LINK_SECRET: 'account-link-secret-fixture-32-bytes-minimum',
  GOOGLE_PLAY_TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
  GOOGLE_PLAY_RTDN_PUSH_AUDIENCE: 'https://local.example/rtdn',
  GOOGLE_PLAY_RTDN_PUSH_SERVICE_ACCOUNT_EMAIL: 'pubsub-fixture@fixture-project.iam.gserviceaccount.com',
  GOOGLE_PLAY_PUBSUB_SUBSCRIPTION: 'projects/fixture/subscriptions/previcloud-rtdn' }
const accountId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const operationId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const mapping = { product_id: 'fixture.base.monthly', provider_plan_id: 'base-monthly', plan_code: 'base', billing_period: 'monthly' }
const purchase = (overrides = {}) => ({
  kind: 'androidpublisher#subscriptionPurchaseV2', testPurchase: {}, startTime: '2026-11-30T12:00:00Z',
  subscriptionState: 'SUBSCRIPTION_STATE_ACTIVE', externalAccountIdentifiers: { obfuscatedExternalAccountId: 'bound' },
  lineItems: [{ productId: mapping.product_id, expiryTime: '2026-12-30T12:00:00Z', latestSuccessfulOrderId: 'GPA.12345-12345-12345-12345', offerDetails: { basePlanId: mapping.provider_plan_id }, autoRenewingPlan: { autoRenewEnabled: true } }],
  ...overrides,
})

test('subscriptionsv2 adapter uses server-side OAuth and read-only Google endpoints', async () => {
  assert.equal(readConfig({ GOOGLE_PLAY_PACKAGE_NAME: 'bad', GOOGLE_PLAY_SERVICE_ACCOUNT_JSON: '{}' }), null)
  const calls = []
  const serviceAccount = { client_email: 'play-fixture@fixture-project.iam.gserviceaccount.com', private_key: crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }) }
  const api = createGooglePlayDeveloperApi({ env: { ...env, GOOGLE_PLAY_SERVICE_ACCOUNT_JSON: JSON.stringify(serviceAccount) }, fetchImpl: async (url, init) => {
    calls.push({ url: String(url), method: init.method })
    if (String(url).includes('oauth2.googleapis.com/token')) return { ok: true, json: async () => ({ access_token: 'fixture-access-token', expires_in: 3600 }) }
    return { ok: true, json: async () => purchase() }
  }, now: () => Date.parse('2026-11-30T12:00:00Z') })
  const result = await api.getSubscription('purchase-token-fixture')
  assert.equal(result.kind, 'androidpublisher#subscriptionPurchaseV2')
  assert.match(calls[1].url, /applications\/it\.previcloud\.app\/purchases\/subscriptionsv2\/tokens\/purchase-token-fixture$/)
  assert.deepEqual(calls.map((call) => call.method), ['POST', 'GET'])
  assert.equal(calls.some((call) => call.method !== 'GET' && !call.url.includes('oauth2.googleapis.com/token')), false)
})

test('subscriptionsv2 maps a provider 404 to an invalid purchase token', async () => {
  const serviceAccount = { client_email: 'play-fixture@fixture-project.iam.gserviceaccount.com', private_key:
    crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }) }
  const api = createGooglePlayDeveloperApi({ env: { ...env, GOOGLE_PLAY_SERVICE_ACCOUNT_JSON: JSON.stringify(serviceAccount) },
    fetchImpl: async (url) => String(url).includes('oauth2.googleapis.com/token')
      ? { ok: true, json: async () => ({ access_token: 'fixture-access-token', expires_in: 3600 }) }
      : { ok: false, status: 404 }, now: () => Date.parse('2026-11-30T12:00:00Z') })
  await assert.rejects(api.getSubscription('invalid-token-fixture'), { code: 'invalid_token' })
})

test('Google authoritative states map to verified status without trusting client price or plan', () => {
  const active = deriveGooglePlaySnapshot({ purchase: purchase(), mapping, now: Date.parse('2026-11-30T12:00:00Z') })
  assert.equal(active.status, 'active')
  assert.equal(active.plan, 'base')
  assert.equal(active.paymentStatus, 'paid')
  assert.equal(deriveGooglePlaySnapshot({ purchase: purchase({ subscriptionState: 'SUBSCRIPTION_STATE_PENDING', startTime: undefined,
    lineItems: [{ productId: mapping.product_id, offerDetails: { basePlanId: mapping.provider_plan_id } }] }), mapping,
    now: Date.parse('2026-11-30T12:00:00Z') }).status, 'pending')
  assert.equal(deriveGooglePlaySnapshot({ purchase: purchase({ subscriptionState: 'SUBSCRIPTION_STATE_IN_GRACE_PERIOD' }), mapping,
    now: Date.parse('2026-11-30T12:00:00Z') }).paymentStatus, 'failed')
  assert.equal(deriveGooglePlaySnapshot({ purchase: purchase({ subscriptionState: 'SUBSCRIPTION_STATE_ON_HOLD' }), mapping,
    now: Date.parse('2026-11-30T12:00:00Z') }).status, 'on_hold')
  assert.equal(deriveGooglePlaySnapshot({ purchase: purchase({ subscriptionState: 'SUBSCRIPTION_STATE_CANCELED' }), mapping,
    now: Date.parse('2026-11-30T12:00:00Z') }).status, 'canceled')
  assert.equal(deriveGooglePlaySnapshot({ purchase: purchase({ subscriptionState: 'SUBSCRIPTION_STATE_EXPIRED' }), mapping,
    now: Date.parse('2026-11-30T12:00:00Z') }).status, 'expired')
  assert.equal(deriveGooglePlaySnapshot({ purchase: purchase({ subscriptionState: 'SUBSCRIPTION_STATE_EXPIRED' }), mapping,
    order: { state: 'REFUNDED' }, now: Date.parse('2026-11-30T12:00:00Z') }).status, 'refunded')
  assert.equal(deriveGooglePlaySnapshot({ purchase: purchase({ testPurchase: null }), mapping }).error, 'not_test_purchase')
  assert.equal(deriveGooglePlaySnapshot({ purchase: purchase(), mapping: null }).error, 'product_not_configured')
  assert.equal(deriveGooglePlaySnapshot({ purchase: purchase({ lineItems: [{ productId: 'unknown', expiryTime: '2026-12-30T12:00:00Z', offerDetails: { basePlanId: 'unknown' } }] }), mapping,
    now: Date.parse('2026-11-30T12:00:00Z') }).error, 'product_not_configured')
})

test('Play account binding and encrypted token storage do not expose the purchase token', () => {
  const token = 'sensitive-purchase-token-fixture'
  const ciphertext = encryptPurchaseToken(token, env.GOOGLE_PLAY_TOKEN_ENCRYPTION_KEY)
  assert.equal(decryptPurchaseToken(ciphertext, env.GOOGLE_PLAY_TOKEN_ENCRYPTION_KEY), token)
  assert.equal(ciphertext.includes(token), false)
  assert.equal(accountLinkId(accountId, env.GOOGLE_PLAY_ACCOUNT_LINK_SECRET).length <= 64, true)
  const decoded = { packageName: env.GOOGLE_PLAY_PACKAGE_NAME, eventTimeMillis: String(Date.now()),
    subscriptionNotification: { notificationType: 2, purchaseToken: token } }
  const data = Buffer.from(JSON.stringify(decoded)).toString('base64')
  assert.equal(parsePubSubRtdn({ message: { messageId: 'msg-1', data } }, env.GOOGLE_PLAY_PACKAGE_NAME).notificationType, 'SUBSCRIPTION_RENEWED')
  assert.throws(() => parsePubSubRtdn({ message: { messageId: 'msg-2', data } }, 'other.package'), { code: 'invalid_rtdn' })
  const voidedData = Buffer.from(JSON.stringify({ packageName: env.GOOGLE_PLAY_PACKAGE_NAME,
    eventTimeMillis: String(Date.now()), voidedPurchaseNotification: { productType: 1,
      purchaseToken: token, orderId: 'GPA.12345-12345-12345-12345', refundType: 1 } })).toString('base64')
  const voided = parsePubSubRtdn({ message: { messageId: 'msg-void', data: voidedData } }, env.GOOGLE_PLAY_PACKAGE_NAME)
  assert.equal(voided.notificationType, 'SUBSCRIPTION_VOIDED')
  assert.equal(voided.providerOrderId, 'GPA.12345-12345-12345-12345')
})

test('Pub/Sub push OIDC enforces signature, audience, issuer and configured service account', async () => {
  const pair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
  const kid = `fixture-${crypto.randomUUID()}`
  const jwk = { ...pair.publicKey.export({ format: 'jwk' }), kid, kty: 'RSA', alg: 'RS256', use: 'sig' }
  const now = Math.floor(Date.now() / 1000)
  const enc = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url')
  const head = enc({ alg: 'RS256', kid, typ: 'JWT' })
  const claims = enc({ iss: 'https://accounts.google.com', aud: env.GOOGLE_PLAY_RTDN_PUSH_AUDIENCE,
    email: env.GOOGLE_PLAY_RTDN_PUSH_SERVICE_ACCOUNT_EMAIL, email_verified: true, iat: now, exp: now + 300 })
  const signingInput = `${head}.${claims}`
  const jwt = `${signingInput}.${crypto.sign('RSA-SHA256', Buffer.from(signingInput), pair.privateKey).toString('base64url')}`
  const fetchImpl = async () => ({ ok: true, headers: { get: () => 'public, max-age=300' }, json: async () => ({ keys: [jwk] }) })
  assert.equal(await verifyPubSubOidcToken(`Bearer ${jwt}`, { audience: env.GOOGLE_PLAY_RTDN_PUSH_AUDIENCE,
    serviceAccountEmail: env.GOOGLE_PLAY_RTDN_PUSH_SERVICE_ACCOUNT_EMAIL, fetchImpl }), true)
  assert.equal(await verifyPubSubOidcToken(`Bearer ${jwt}`, { audience: 'wrong',
    serviceAccountEmail: env.GOOGLE_PLAY_RTDN_PUSH_SERVICE_ACCOUNT_EMAIL, fetchImpl }), false)
  const tampered = `${signingInput}.${Buffer.from('bad-signature').toString('base64url')}`
  assert.equal(await verifyPubSubOidcToken(`Bearer ${tampered}`, { audience: env.GOOGLE_PLAY_RTDN_PUSH_AUDIENCE,
    serviceAccountEmail: env.GOOGLE_PLAY_RTDN_PUSH_SERVICE_ACCOUNT_EMAIL, fetchImpl }), false)
})

function memorySupabase({ userRef = null, claimResult = 'claimed' } = {}) {
  const tables = new Map()
  const calls = []
  function rows(table) { if (!tables.has(table)) tables.set(table, []); return tables.get(table) }
  const supabase = {
    calls,
    async rpc(name, args) {
      calls.push([name, args])
      if (name === 'google_play_lookup_token') return { data: userRef ? [userRef] : [], error: null }
      if (name === 'google_play_contract_exists') return { data: false, error: null }
      if (name === 'saas_claim_store_purchase') return { data: { result: claimResult, claim_token: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' }, error: null }
      if (name === 'saas_apply_verified_store_event') return { data: 'applied', error: null }
      throw new Error(`unexpected rpc ${name}`)
    },
    from(table) {
      const filters = {}
      const builder = {
        select() { return builder },
        eq(key, value) { filters[key] = value; return builder },
        async maybeSingle() { return { data: rows(table).find((row) => Object.entries(filters).every(([k, v]) => row[k] === v)) || null, error: null } },
        async insert(value) {
          const unique = table === 'google_play_rtdn_inbox' && rows(table).some((row) => row.message_id === value.message_id)
          if (unique) return { error: { code: '23505' } }
          rows(table).push({ ...value }); return { error: null }
        },
        async upsert(value) {
          const found = rows(table).findIndex((row) => row.account_id === value.account_id && row.operation_id === value.operation_id)
          if (found >= 0) rows(table)[found] = { ...rows(table)[found], ...value }
          else rows(table).push({ ...value })
          return { error: null }
        },
        update(value) {
          const query = { eq(key, filter) { filters[key] = filter; return query },
            then(resolve) { const row = rows(table).find((item) => Object.entries(filters).every(([k, v]) => item[k] === v)); if (row) Object.assign(row, value); resolve({ error: null }) } }
          return query
        },
      }
      return builder
    },
    schema() { return supabase },
    rows,
  }
  return supabase
}

async function withServer(app, run) {
  const server = http.createServer(app)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${server.address().port}`
  try { await run(url) } finally { await new Promise((resolve) => server.close(resolve)) }
}

test('authenticated verify uses server mapping and operation idempotency, not client price fields', async () => {
  const db = memorySupabase()
  db.rows('provider_product_mappings').push({ provider: 'google', ...mapping })
  let boundId = null
  let googleReads = 0
  const api = { configured: true, packageName: env.GOOGLE_PLAY_PACKAGE_NAME,
    getSubscription: async () => { googleReads += 1; return purchase({ externalAccountIdentifiers: { obfuscatedExternalAccountId: boundId } }) } }
  const billing = createGooglePlayBilling({ supabase: db, env, api,
    logger: { warn: (...args) => { process.stderr.write(JSON.stringify(args[0]) + '\n') } },
    verifyUser: async (req, res) => req.headers.authorization === 'Bearer valid' ? { id: accountId } : (res.status(401).json({ code: 'AUTH_REQUIRED' }), null) })
  const app = express(); app.use(express.json()); app.use(billing.router)
  await withServer(app, async (url) => {
    const context = await fetch(`${url}/api/saas/billing/google/account-context`, { headers: { authorization: 'Bearer valid' } })
    assert.equal(context.status, 200)
    boundId = (await context.json()).obfuscatedAccountId
    const response = await fetch(`${url}/api/saas/billing/google/verify`, { method: 'POST', headers: {
      authorization: 'Bearer valid', 'content-type': 'application/json' }, body: JSON.stringify({ purchaseToken: 'purchase-token-fixture', operationId }) })
    const responseText = await response.text()
    assert.equal(response.status, 200, responseText)
    assert.equal(JSON.parse(responseText).state, 'applied')
    assert.equal(db.calls.some(([name]) => name === 'saas_apply_verified_store_event'), true)
    const duplicate = await fetch(`${url}/api/saas/billing/google/verify`, { method: 'POST', headers: {
      authorization: 'Bearer valid', 'content-type': 'application/json' }, body: JSON.stringify({ purchaseToken: 'purchase-token-fixture', operationId }) })
    assert.equal(duplicate.status, 200)
    assert.equal(googleReads, 1, 'same account/operation must not re-query Google or apply twice')
    const status = await fetch(`${url}/api/saas/billing/google/reconciliation/${operationId}`, { headers: { authorization: 'Bearer valid' } })
    assert.equal(status.status, 200)
    assert.equal((await status.json()).state, 'applied')
    const restore = await fetch(`${url}/api/saas/billing/google/restore`, { method: 'POST', headers: {
      authorization: 'Bearer valid', 'content-type': 'application/json' }, body: JSON.stringify({ purchaseTokens: [] }) })
    assert.equal(restore.status, 200)
    const tampered = await fetch(`${url}/api/saas/billing/google/verify`, { method: 'POST', headers: {
      authorization: 'Bearer valid', 'content-type': 'application/json' }, body: JSON.stringify({ purchaseToken: 'purchase-token-fixture', operationId, plan: 'ai' }) })
    assert.equal(tampered.status, 400)
    const unauthenticated = await fetch(`${url}/api/saas/billing/google/restore`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ purchaseTokens: [] }) })
    assert.equal(unauthenticated.status, 401)
  })
})

test('verified Google purchase conflicting with active Stripe is retained and does not activate a second contract', async () => {
  const db = memorySupabase({ claimResult: 'active_contract' })
  db.rows('provider_product_mappings').push({ provider: 'google', ...mapping })
  let boundId = null
  const api = { configured: true, packageName: env.GOOGLE_PLAY_PACKAGE_NAME,
    getSubscription: async () => purchase({ externalAccountIdentifiers: { obfuscatedExternalAccountId: boundId } }) }
  const billing = createGooglePlayBilling({ supabase: db, env, api,
    verifyUser: async (req, res) => req.headers.authorization === 'Bearer valid' ? { id: accountId } : (res.status(401).json({ code: 'AUTH_REQUIRED' }), null) })
  const app = express(); app.use(express.json()); app.use(billing.router)
  await withServer(app, async (url) => {
    const context = await fetch(`${url}/api/saas/billing/google/account-context`, { headers: { authorization: 'Bearer valid' } })
    boundId = (await context.json()).obfuscatedAccountId
    const response = await fetch(`${url}/api/saas/billing/google/verify`, { method: 'POST', headers: {
      authorization: 'Bearer valid', 'content-type': 'application/json' }, body: JSON.stringify({ purchaseToken: 'purchase-token-fixture', operationId }) })
    const body = await response.json()
    assert.equal(response.status, 200)
    assert.equal(body.result, 'provider_conflict')
    assert.equal(body.reason, 'active_contract')
    assert.equal(db.rows('google_play_subscription_tokens').length, 1)
    assert.equal(db.rows('google_play_subscription_tokens')[0].purchase_token_ciphertext.includes('purchase-token-fixture'), false)
    assert.equal(db.calls.some(([name]) => name === 'saas_apply_verified_store_event'), false)
  })
})

test('historical or partial voided order is retained for review without revoking the current subscription', async () => {
  const db = memorySupabase()
  db.rows('provider_product_mappings').push({ provider: 'google', ...mapping })
  db.rows('google_play_account_contexts').push({ account_id: accountId,
    obfuscated_account_id: accountLinkId(accountId, env.GOOGLE_PLAY_ACCOUNT_LINK_SECRET) })
  let latestOrder = 'GPA.12345-12345-12345-12345'
  const api = { getSubscription: async () => purchase({ lineItems: [{ ...purchase().lineItems[0], latestSuccessfulOrderId: latestOrder }], externalAccountIdentifiers: {
    obfuscatedExternalAccountId: accountLinkId(accountId, env.GOOGLE_PLAY_ACCOUNT_LINK_SECRET) } }), getOrder: async (id) => ({
    orderId: id, state: id === 'GPA.older-12345' ? 'REFUNDED' : 'PARTIALLY_REFUNDED' }) }
  const service = createGooglePlayReconciliation({ supabase: db, api, env })
  const historical = await service.reconcile({ accountId, operationId, purchaseToken: 'purchase-token-fixture',
    notificationType: 'SUBSCRIPTION_VOIDED', providerOrderId: 'GPA.older-12345' })
  assert.equal(historical.result, 'provider_conflict')
  assert.equal(historical.reason, 'historical_order_voided')
  latestOrder = 'GPA.current-partial'
  const partial = await service.reconcile({ accountId, operationId, purchaseToken: 'purchase-token-fixture',
    notificationType: 'SUBSCRIPTION_VOIDED', providerOrderId: 'GPA.current-partial' })
  assert.equal(partial.result, 'provider_conflict')
  assert.equal(partial.reason, 'refund_requires_review')
  assert.equal(db.rows('google_play_subscription_tokens').length, 1)
  assert.equal(db.calls.some(([name]) => name === 'saas_apply_verified_store_event'), false)
})

test('RTDN authenticates Pub/Sub, persists only encrypted token material, and deduplicates message IDs', async () => {
  const db = memorySupabase()
  const api = { configured: true, packageName: env.GOOGLE_PLAY_PACKAGE_NAME }
  const billing = createGooglePlayBilling({ supabase: db, env, api, verifyPush: async (authorization) => authorization === 'Bearer pubsub' })
  const app = express(); app.post('/api/saas/billing/google/rtdn', express.json({ limit: '256kb' }), billing.rtdnHandler)
  const inner = { packageName: env.GOOGLE_PLAY_PACKAGE_NAME, eventTimeMillis: String(Date.now()),
    subscriptionNotification: { notificationType: 2, purchaseToken: 'purchase-token-fixture' } }
  const body = { subscription: env.GOOGLE_PLAY_PUBSUB_SUBSCRIPTION,
    message: { messageId: 'pubsub-message-1', data: Buffer.from(JSON.stringify(inner)).toString('base64') } }
  await withServer(app, async (url) => {
    const send = () => fetch(`${url}/api/saas/billing/google/rtdn`, { method: 'POST', headers: {
      authorization: 'Bearer pubsub', 'content-type': 'application/json' }, body: JSON.stringify(body) })
    assert.equal((await send()).status, 204)
    assert.equal(db.rows('google_play_rtdn_inbox')[0].payload_hash,
      require('../server/utils/googlePlayReconciliation').bytea(parsePubSubRtdn(body, env.GOOGLE_PLAY_PACKAGE_NAME).payloadHash))
    const duplicate = await send()
    assert.equal(duplicate.status, 204, await duplicate.text())
    const changedInner = { ...inner, eventTimeMillis: String(Number(inner.eventTimeMillis) + 1) }
    const conflict = await fetch(`${url}/api/saas/billing/google/rtdn`, { method: 'POST', headers: {
      authorization: 'Bearer pubsub', 'content-type': 'application/json' }, body: JSON.stringify({ ...body,
      message: { ...body.message, data: Buffer.from(JSON.stringify(changedInner)).toString('base64') } }) })
    assert.equal(conflict.status, 409)
    assert.equal(db.rows('google_play_rtdn_inbox').length, 1)
    const persisted = db.rows('google_play_rtdn_inbox')[0]
    assert.equal(persisted.purchase_token_ciphertext.includes('purchase-token-fixture'), false)
    assert.equal((await fetch(`${url}/api/saas/billing/google/rtdn`, { method: 'POST', headers: {
      authorization: 'Bearer invalid', 'content-type': 'application/json' }, body: JSON.stringify(body) })).status, 401)
  })
})

test('worker retains transient Google failures in retryable inbox with backoff', async () => {
  const token = 'purchase-token-fixture'
  const cipher = encryptPurchaseToken(token, env.GOOGLE_PLAY_TOKEN_ENCRYPTION_KEY)
  const finishCalls = []
  const supabase = { async rpc(name, args) {
    if (name === 'google_play_claim_rtdn') return { data: [{ message_id: 'msg-fixture', notification_type: 'SUBSCRIPTION_RENEWED',
      event_time_millis: Date.now(), purchase_token_ciphertext: cipher, attempts: 2, lease_token: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' }], error: null }
    if (name === 'google_play_lookup_token') return { data: [], error: null }
    if (name === 'google_play_finish_rtdn') { finishCalls.push(args); return { data: true, error: null } }
    throw new Error('unexpected RPC')
  } }
  const worker = createGooglePlayBillingWorker({ supabase, api: { getSubscription: async () => { throw Object.assign(new Error('offline'), { code: 'provider_unavailable' }) } },
    env, now: () => 1_800_000_000_000, random: () => 0 })
  assert.equal(await worker.processRtdn(), 'retry_scheduled')
  assert.equal(finishCalls[0].p_state, 'retry')
  assert.equal(finishCalls[0].p_error, 'provider_unavailable')
  assert.ok(Date.parse(finishCalls[0].p_next_attempt) > 1_800_000_000_000)
  assert.equal(retryDelay(100, () => 0) <= 6 * 60 * 60_000, true)
})
