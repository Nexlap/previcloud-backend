const express = require('express')
const verifyDefaultUser = require('../middleware/auth')
const { supabase: defaultSupabase } = require('../config')
const { createGooglePlayDeveloperApi } = require('../utils/googlePlayDeveloperApi')
const { createGooglePlayReconciliation, deterministicOperationId, bytea } = require('../utils/googlePlayReconciliation')
const { accountLinkId, tokenHash, encryptPurchaseToken, verifyPubSubOidcToken, parsePubSubRtdn } = require('../utils/googlePlayRtdn')

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const enabled = (env) => env.PC_ENVIRONMENT === 'local-test' && env.PC_ENABLE_LOCAL_SAAS === 'true' &&
  env.PC_ENABLE_GOOGLE_PLAY_BILLING === 'true'

function safeResultCode(value) {
  return /^[a-z0-9_]{1,60}$/.test(value || '') ? value : 'reconciliation_failed'
}

function createGooglePlayBilling({ supabase = defaultSupabase, verifyUser = verifyDefaultUser,
  env = process.env, api = createGooglePlayDeveloperApi({ env }), verifyPush = verifyPubSubOidcToken,
  now = Date.now, logger = null } = {}) {
  const router = express.Router()
  const service = createGooglePlayReconciliation({ supabase, api, env, now })
  // Billing state is private to the SaaS schema; never rely on the default `public` schema.
  const saasDb = typeof supabase.schema === 'function' ? supabase.schema('previcloud_saas') : supabase

  function unavailable(res) { return res.status(503).json({ code: 'GOOGLE_PLAY_UNAVAILABLE' }) }
  async function authenticated(req, res) {
    const user = await verifyUser(req, res)
    if (!user) return null
    return user
  }

  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store')
    if (!enabled(env)) return res.status(404).json({ code: 'NOT_FOUND' })
    next()
  })

  router.get('/api/saas/billing/google/account-context', async (req, res) => {
    try {
      const user = await authenticated(req, res)
      if (!user) return
      const obfuscated = accountLinkId(user.id, env.GOOGLE_PLAY_ACCOUNT_LINK_SECRET)
      const { data: current, error: readError } = await saasDb.from('google_play_account_contexts')
        .select('obfuscated_account_id').eq('account_id', user.id).maybeSingle()
      if (readError) return unavailable(res)
      if (current && current.obfuscated_account_id !== obfuscated) {
        return res.status(409).json({ code: 'ACCOUNT_CONTEXT_ROTATION_REQUIRED' })
      }
      if (!current) {
        const { error } = await saasDb.from('google_play_account_contexts').insert({
          account_id: user.id, obfuscated_account_id: obfuscated,
        })
        if (error) return unavailable(res)
      }
      return res.json({ obfuscatedAccountId: obfuscated })
    } catch { return unavailable(res) }
  })

  async function verifyPurchase(accountId, operationId, purchaseToken, eventId = null, eventTimeMillis = null) {
    const hash = tokenHash(purchaseToken)
    const hashValue = bytea(hash)
    const { data: existing, error: existingError } = await saasDb.from('google_play_purchase_operations')
      .select('purchase_token_hash,state,result_code,provider_event_id,created_at').eq('account_id', accountId)
      .eq('operation_id', operationId).maybeSingle()
    if (existingError) return { result: 'persistence_unavailable' }
    const { data: tokenOperation, error: tokenError } = await saasDb.from('google_play_purchase_operations')
      .select('operation_id,state,result_code,provider_event_id').eq('account_id', accountId)
      .eq('purchase_token_hash', hashValue).maybeSingle()
    if (tokenError) return { result: 'persistence_unavailable' }
    if (existing && existing.purchase_token_hash !== hashValue) return { result: 'idempotency_conflict' }
    if (tokenOperation && tokenOperation.operation_id !== operationId) {
      if (tokenOperation.state === 'verifying') {
        return { result: 'pending', state: 'verifying', code: 'verification_in_progress', operationId: tokenOperation.operation_id }
      }
      return { result: tokenOperation.state, code: tokenOperation.result_code, operationId: tokenOperation.operation_id }
    }
    if (existing && ['applied', 'blocked_provider', 'expired', 'revoked'].includes(existing.state)) {
      return { result: existing.state, code: existing.result_code, operationId }
    }
    const createdAt = existing?.created_at || new Date(now()).toISOString()
    const { error: saveError } = await saasDb.from('google_play_purchase_operations').upsert({
      account_id: accountId, operation_id: operationId, purchase_token_hash: hashValue,
      state: 'verifying', result_code: null, provider_event_id: eventId || `google-verify-${operationId}`,
      updated_at: new Date(now()).toISOString(), ...(existing ? {} : { created_at: createdAt }),
    }, { onConflict: 'account_id,operation_id' })
    if (saveError?.code === '23505') {
      const { data: winner } = await saasDb.from('google_play_purchase_operations')
        .select('operation_id,state,result_code').eq('account_id', accountId).eq('purchase_token_hash', hashValue).maybeSingle()
      if (winner) return { result: 'pending', state: winner.state, code: 'verification_in_progress', operationId: winner.operation_id }
    }
    if (saveError) return { result: 'persistence_unavailable' }

    const result = await service.reconcile({ accountId, operationId, purchaseToken,
      eventId: eventId || `google-verify-${operationId}`, eventTimeMillis: eventTimeMillis ?? Date.parse(createdAt) })
    const finalState = result.result === 'applied' || result.result === 'duplicate' || result.result === 'stale'
      ? (result.state === 'pending' ? 'pending' : result.state === 'expired' ? 'expired' : result.state === 'revoked' || result.state === 'refunded' ? 'revoked' : 'applied')
      : ['provider_conflict', 'product_not_configured'].includes(result.result) ? 'blocked_provider'
        : result.result === 'pending' ? 'pending' : 'failed'
    const { error: updateError } = await saasDb.from('google_play_purchase_operations').update({
      state: finalState, result_code: safeResultCode(result.result), updated_at: new Date(now()).toISOString(),
      provider_event_id: eventId || `google-verify-${operationId}`,
    }).eq('account_id', accountId).eq('operation_id', operationId)
    if (updateError) return { result: 'persistence_unavailable', operationId }
    return { ...result, state: finalState, code: safeResultCode(result.result), operationId }
  }

  router.post('/api/saas/billing/google/verify', async (req, res) => {
    try {
      const user = await authenticated(req, res)
      if (!user) return
      const body = req.body || {}
      if (Object.keys(body).some((key) => !['purchaseToken', 'operationId'].includes(key)) ||
          typeof body.purchaseToken !== 'string' || body.purchaseToken.length < 8 || body.purchaseToken.length > 4096 ||
          typeof body.operationId !== 'string' || !uuid.test(body.operationId)) {
        return res.status(400).json({ code: 'INVALID_GOOGLE_PURCHASE' })
      }
      if (!api.configured || !env.GOOGLE_PLAY_TOKEN_ENCRYPTION_KEY || !env.GOOGLE_PLAY_ACCOUNT_LINK_SECRET) return unavailable(res)
      const result = await verifyPurchase(user.id, body.operationId, body.purchaseToken)
      const code = result.result
      if (['applied', 'duplicate', 'stale', 'pending', 'blocked_provider', 'provider_conflict', 'product_not_configured', 'expired', 'revoked'].includes(code)) return res.status(200).json(result)
      const status = code === 'token_already_associated' || code === 'account_binding_mismatch' || code === 'idempotency_conflict' ? 409
        : code === 'invalid_token' || code === 'not_test_purchase' ? 422
          : code === 'account_unlinked' ? 428 : 503
      return res.status(status).json({ code: safeResultCode(code), operationId: result.operationId || body.operationId })
    } catch (error) {
      if (logger) logger.warn?.({ code: safeResultCode(error?.code) }, 'Google Play verify failed')
      return unavailable(res)
    }
  })

  router.post('/api/saas/billing/google/restore', async (req, res) => {
    try {
      const user = await authenticated(req, res)
      if (!user) return
      const body = req.body || {}
      if (Object.keys(body).some((key) => key !== 'purchaseTokens') || !Array.isArray(body.purchaseTokens) ||
          body.purchaseTokens.length > 10 || body.purchaseTokens.some((token) => typeof token !== 'string' || token.length < 8 || token.length > 4096)) {
        return res.status(400).json({ code: 'INVALID_GOOGLE_RESTORE' })
      }
      if (!api.configured || !env.GOOGLE_PLAY_TOKEN_ENCRYPTION_KEY || !env.GOOGLE_PLAY_ACCOUNT_LINK_SECRET) return unavailable(res)
      const results = []
      for (const purchaseToken of [...new Set(body.purchaseTokens)]) {
        const digest = tokenHash(purchaseToken)
        const operationId = deterministicOperationId(user.id, digest)
        const result = await verifyPurchase(user.id, operationId, purchaseToken)
        results.push({ operationId, state: result.state || result.result, code: safeResultCode(result.result) })
      }
      return res.json({ results })
    } catch { return unavailable(res) }
  })

  router.get('/api/saas/billing/google/reconciliation/:operationId', async (req, res) => {
    try {
      const user = await authenticated(req, res)
      if (!user) return
      if (!uuid.test(req.params.operationId)) return res.status(400).json({ code: 'INVALID_OPERATION' })
      const { data, error } = await saasDb.from('google_play_purchase_operations')
        .select('state,result_code,updated_at').eq('account_id', user.id).eq('operation_id', req.params.operationId).maybeSingle()
      if (error) return unavailable(res)
      if (!data) return res.status(404).json({ code: 'NOT_FOUND' })
      return res.json({ state: data.state, code: data.result_code, updatedAt: data.updated_at })
    } catch { return unavailable(res) }
  })

  async function rtdnHandler(req, res) {
    try {
      if (!enabled(env) || !api.configured || !env.GOOGLE_PLAY_RTDN_PUSH_AUDIENCE ||
          !env.GOOGLE_PLAY_RTDN_PUSH_SERVICE_ACCOUNT_EMAIL || !env.GOOGLE_PLAY_PUBSUB_SUBSCRIPTION ||
          !env.GOOGLE_PLAY_TOKEN_ENCRYPTION_KEY || !req.get('authorization')) {
        return res.status(503).json({ code: 'GOOGLE_PLAY_RTDN_UNAVAILABLE' })
      }
      const valid = await verifyPush(req.get('authorization'), {
        audience: env.GOOGLE_PLAY_RTDN_PUSH_AUDIENCE,
        serviceAccountEmail: env.GOOGLE_PLAY_RTDN_PUSH_SERVICE_ACCOUNT_EMAIL,
      })
      if (!valid) return res.status(401).json({ code: 'INVALID_PUBSUB_IDENTITY' })
      if (req.body?.subscription !== env.GOOGLE_PLAY_PUBSUB_SUBSCRIPTION) return res.status(401).json({ code: 'INVALID_PUBSUB_SUBSCRIPTION' })
      const envelope = parsePubSubRtdn(req.body, api.packageName)
      if (envelope.kind === 'test' || envelope.kind === 'ignored') return res.status(204).end()
      const ciphertext = encryptPurchaseToken(envelope.purchaseToken, env.GOOGLE_PLAY_TOKEN_ENCRYPTION_KEY)
      const { error } = await saasDb.from('google_play_rtdn_inbox').insert({
        message_id: envelope.messageId, package_name: envelope.packageName, notification_type: envelope.notificationType,
        provider_order_id: envelope.providerOrderId || null,
        event_time_millis: envelope.eventTimeMillis, purchase_token_hash: bytea(tokenHash(envelope.purchaseToken)),
        purchase_token_ciphertext: ciphertext, payload_hash: bytea(envelope.payloadHash), state: 'received',
      })
      if (error?.code === '23505') {
        const { data: prior, error: readError } = await saasDb.from('google_play_rtdn_inbox')
          .select('payload_hash').eq('message_id', envelope.messageId).maybeSingle()
        if (readError) return res.status(503).json({ code: 'INBOX_UNAVAILABLE' })
        if (prior?.payload_hash === bytea(envelope.payloadHash)) return res.status(204).end()
        return res.status(409).json({ code: 'MESSAGE_ID_CONFLICT' })
      }
      if (error) return res.status(503).json({ code: 'INBOX_UNAVAILABLE' })
      return res.status(204).end()
    } catch (error) {
      if (logger) logger.warn?.({ code: safeResultCode(error?.code) }, 'Google RTDN intake failed')
      return res.status(error?.code === 'invalid_rtdn' ? 400 : 503).json({ code: error?.code === 'invalid_rtdn' ? 'INVALID_RTDN' : 'GOOGLE_PLAY_RTDN_UNAVAILABLE' })
    }
  }

  return { router, rtdnHandler, enabled: enabled(env) }
}

module.exports = { createGooglePlayBilling, enabled }
