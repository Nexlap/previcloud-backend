const crypto = require('node:crypto')
const { decryptPurchaseToken } = require('./googlePlayRtdn')
const { createGooglePlayReconciliation } = require('./googlePlayReconciliation')

function retryDelay(attempt, random = Math.random) {
  const ceiling = Math.min(6 * 60 * 60_000, 5_000 * (2 ** Math.min(Math.max(attempt - 1, 0), 12)))
  return Math.floor(ceiling * (0.75 + random() * 0.5))
}

function permanentFailure(code) {
  return ['invalid_token', 'not_test_purchase', 'account_binding_mismatch', 'token_already_associated',
    'linked_token_conflict', 'transaction_reuse', 'event_conflict', 'unsupported_line_items',
    'unsupported_subscription_state', 'successful_order_missing', 'invalid_period'].includes(code)
}

function createGooglePlayBillingWorker({ supabase, api, env = process.env, now = Date.now, random = Math.random }) {
  const reconciliation = createGooglePlayReconciliation({ supabase, api, env, now })

  async function rpc(name, args) {
    const { data, error } = await supabase.rpc(name, args)
    if (error) throw new Error('Google Play worker persistence unavailable')
    return data
  }

  async function finishEvent(event, state, error = null, delay = 0) {
    const finished = await rpc('google_play_finish_rtdn', {
      p_message_id: event.message_id, p_lease: event.lease_token, p_state: state,
      p_error: error, p_next_attempt: new Date(now() + delay).toISOString(),
    })
    if (finished !== true) throw new Error('Google RTDN lease lost')
  }

  async function processRtdn() {
    const claimed = await rpc('google_play_claim_rtdn')
    const event = Array.isArray(claimed) ? claimed[0] : null
    if (!event) return 'idle'
    let token
    try { token = decryptPurchaseToken(event.purchase_token_ciphertext, env.GOOGLE_PLAY_TOKEN_ENCRYPTION_KEY) } catch {
      await finishEvent(event, 'dead', 'token_decryption_failed')
      return 'failed_permanent'
    }
    const result = await reconciliation.reconcile({ purchaseToken: token, notificationType: event.notification_type,
      providerOrderId: event.provider_order_id || null,
      eventId: `google-rtdn-${event.message_id}`, eventTimeMillis: Number(event.event_time_millis) })
    if (['applied', 'duplicate', 'stale', 'pending'].includes(result.result)) {
      await finishEvent(event, 'applied')
      return result.result === 'pending' ? 'pending' : 'applied'
    }
    if (result.result === 'provider_conflict') {
      const conflictCode = /^[a-z0-9_]{1,60}$/.test(result.reason || '') ? result.reason : 'provider_conflict'
      await finishEvent(event, 'blocked_provider', conflictCode, retryDelay(event.attempts, random))
      return 'blocked_provider'
    }
    const code = result.result || 'provider_unavailable'
    if (code === 'product_not_configured') {
      await finishEvent(event, 'blocked_provider', code, retryDelay(event.attempts, random))
      return 'blocked_provider'
    }
    if (permanentFailure(code)) {
      await finishEvent(event, 'dead', code)
      return 'failed_permanent'
    }
    await finishEvent(event, 'retry', code, retryDelay(event.attempts, random))
    return 'retry_scheduled'
  }

  async function processPeriodicReconciliation() {
    const claimed = await rpc('google_play_claim_due_reconciliation')
    const subscription = Array.isArray(claimed) ? claimed[0] : null
    if (!subscription) return 'idle'
    let token
    try { token = decryptPurchaseToken(subscription.purchase_token_ciphertext, env.GOOGLE_PLAY_TOKEN_ENCRYPTION_KEY) } catch {
      await rpc('google_play_finish_reconciliation', { p_hash: subscription.purchase_token_hash,
        p_lease: subscription.lease_token, p_success: false, p_error: 'token_decryption_failed',
        p_next_attempt: new Date(now() + 24 * 60 * 60_000).toISOString() })
      return 'failed_permanent'
    }
    const eventId = `google-periodic-${crypto.createHash('sha256').update(String(subscription.purchase_token_hash)).digest('hex').slice(0, 40)}-${now()}`
    const result = await reconciliation.reconcile({ accountId: subscription.account_id,
      operationId: subscription.operation_id || undefined, purchaseToken: token, eventId, eventTimeMillis: now() })
    const good = ['applied', 'duplicate', 'stale', 'pending', 'provider_conflict'].includes(result.result)
    const conflictCode = /^[a-z0-9_]{1,60}$/.test(result.reason || '') ? result.reason : 'provider_conflict'
    const providerConflict = result.result === 'provider_conflict'
    await rpc('google_play_finish_reconciliation', { p_hash: subscription.purchase_token_hash,
      p_lease: subscription.lease_token, p_success: good && !providerConflict,
      p_error: providerConflict ? conflictCode : good ? null : (result.result || 'provider_unavailable'),
      p_next_attempt: new Date(now() + (result.result === 'provider_conflict' ? 15 * 60_000 : 24 * 60 * 60_000)).toISOString() })
    return good ? (providerConflict ? 'blocked_provider' : result.result) : 'retry_scheduled'
  }

  return { processRtdn, processPeriodicReconciliation, retryDelay: (attempt) => retryDelay(attempt, random) }
}

module.exports = { createGooglePlayBillingWorker, retryDelay, permanentFailure }
