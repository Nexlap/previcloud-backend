const crypto = require('node:crypto')
const { deriveGooglePlaySnapshot } = require('./googlePlayBilling')
const { accountLinkId, tokenHash, tokenHashHex, encryptPurchaseToken } = require('./googlePlayRtdn')

const bytea = (buffer) => `\\x${Buffer.from(buffer).toString('hex')}`

function deterministicOperationId(accountId, hash) {
  const bytes = crypto.createHash('sha256').update(`${accountId}:${Buffer.from(hash).toString('hex')}`).digest().subarray(0, 16)
  bytes[6] = (bytes[6] & 0x0f) | 0x50
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

function createGooglePlayReconciliation({ supabase, api, env = process.env, now = Date.now }) {
  const saasDb = typeof supabase.schema === 'function' ? supabase.schema('previcloud_saas') : supabase
  async function rpc(name, args) {
    const { data, error } = await supabase.rpc(name, args)
    if (error) throw Object.assign(new Error('Google Play persistence unavailable'), { code: 'persistence_unavailable' })
    return data
  }

  async function lookupToken(hash) {
    const data = await rpc('google_play_lookup_token', { p_hash: bytea(hash) })
    return Array.isArray(data) ? data[0] || null : null
  }

  async function mappingFor(productId, basePlanId) {
    const { data, error } = await saasDb.from('provider_product_mappings')
      .select('plan_code,billing_period,product_id,provider_plan_id')
      .eq('provider', 'google').eq('product_id', productId).eq('provider_plan_id', basePlanId).maybeSingle()
    if (error) throw Object.assign(new Error('Google product catalog unavailable'), { code: 'persistence_unavailable' })
    return data || null
  }

  async function retainVerifiedToken({ tokenDigest, resolvedAccount, externalId, opId, purchaseToken, retryAt }) {
    const { error } = await saasDb.from('google_play_subscription_tokens').upsert({
      purchase_token_hash: bytea(tokenDigest), account_id: resolvedAccount, external_id: externalId, operation_id: opId,
      purchase_token_ciphertext: encryptPurchaseToken(purchaseToken, env.GOOGLE_PLAY_TOKEN_ENCRYPTION_KEY),
      next_reconcile_at: new Date(retryAt).toISOString(), lease_token: null, lease_until: null,
      attempts: 0, last_error_code: null, updated_at: new Date(now()).toISOString(),
    }, { onConflict: 'purchase_token_hash' })
    return !error
  }

  async function reconcile({ accountId = null, operationId = null, purchaseToken, notificationType = '', eventId = null,
    eventTimeMillis = null, providerOrderId = null, createClaim = true }) {
    const tokenDigest = tokenHash(purchaseToken)
    const tokenHex = tokenHashHex(purchaseToken)
    const reference = await lookupToken(tokenDigest)
    if (reference && accountId && reference.account_id !== accountId) {
      return { result: 'token_already_associated' }
    }
    let purchase
    try { purchase = await api.getSubscription(purchaseToken) } catch (error) {
      return { result: error?.code === 'invalid_token' ? 'invalid_token' : 'provider_unavailable' }
    }
    if (env.PC_ENVIRONMENT === 'local-test' && purchase.testPurchase == null) return { result: 'not_test_purchase' }
    const linkedHash = purchase.linkedPurchaseToken ? tokenHash(purchase.linkedPurchaseToken) : null
    const linkedReference = linkedHash ? await lookupToken(linkedHash) : null
    if (linkedReference && accountId && linkedReference.account_id !== accountId) return { result: 'token_already_associated' }
    if (linkedReference && reference && linkedReference.external_id !== reference.external_id) return { result: 'linked_token_conflict' }
    let resolvedAccount = accountId || reference?.account_id || linkedReference?.account_id || null
    if (reference && !resolvedAccount) resolvedAccount = reference.account_id
    if (linkedReference && resolvedAccount && linkedReference.account_id !== resolvedAccount) return { result: 'token_already_associated' }
    if (!resolvedAccount) {
      const obfuscated = purchase.externalAccountIdentifiers?.obfuscatedExternalAccountId
      if (typeof obfuscated !== 'string') return { result: 'account_unlinked' }
      const { data: context, error } = await saasDb.from('google_play_account_contexts')
        .select('account_id').eq('obfuscated_account_id', obfuscated).maybeSingle()
      if (error) return { result: 'persistence_unavailable' }
      resolvedAccount = context?.account_id || null
    }
    if (!resolvedAccount) return { result: 'account_unlinked' }
    const { data: accountContext, error: contextError } = await saasDb.from('google_play_account_contexts')
      .select('obfuscated_account_id').eq('account_id', resolvedAccount).maybeSingle()
    if (contextError) return { result: 'persistence_unavailable' }
    if (!reference && accountContext?.obfuscated_account_id !== purchase.externalAccountIdentifiers?.obfuscatedExternalAccountId) {
      return { result: 'account_binding_mismatch' }
    }
    if (accountId && resolvedAccount !== accountId) return { result: 'account_binding_mismatch' }

    const line = purchase.lineItems?.[0]
    const mapping = await mappingFor(line?.productId, line?.offerDetails?.basePlanId)
    const externalId = reference?.external_id || linkedReference?.external_id || `gp_${tokenHex}`
    const opId = operationId || reference?.operation_id || deterministicOperationId(resolvedAccount, tokenDigest)
    const stableEventId = eventId || `google-verify-${opId}`
    const createdMs = Number.isSafeInteger(eventTimeMillis) && eventTimeMillis > 0 ? eventTimeMillis : now()
    let order = null
    const orderIdToVerify = providerOrderId || (['SUBSCRIPTION_REVOKED', 'SUBSCRIPTION_VOIDED'].includes(notificationType)
      ? line?.latestSuccessfulOrderId : null)
    if (orderIdToVerify) {
      try { order = await api.getOrder(orderIdToVerify) } catch {
        return { result: 'provider_unavailable' }
      }
      if (providerOrderId && line?.latestSuccessfulOrderId && providerOrderId !== line.latestSuccessfulOrderId) {
        const saved = await retainVerifiedToken({ tokenDigest, resolvedAccount, externalId, opId, purchaseToken,
          retryAt: now() + 15 * 60_000 })
        if (!saved) return { result: 'persistence_unavailable', operationId: opId }
        return { result: 'provider_conflict', reason: 'historical_order_voided', orderState: order?.state || 'unknown',
          operationId: opId, accountId: resolvedAccount, externalId }
      }
      if (providerOrderId && ['PARTIALLY_REFUNDED', 'PENDING_REFUND'].includes(order?.state)) {
        const saved = await retainVerifiedToken({ tokenDigest, resolvedAccount, externalId, opId, purchaseToken,
          retryAt: now() + 15 * 60_000 })
        if (!saved) return { result: 'persistence_unavailable', operationId: opId }
        return { result: 'provider_conflict', reason: 'refund_requires_review', orderState: order.state,
          operationId: opId, accountId: resolvedAccount, externalId }
      }
    }
    const snapshot = deriveGooglePlaySnapshot({ purchase, mapping, now: now(), notificationType, order })
    if (snapshot.error) {
      if (snapshot.error === 'product_not_configured') {
        const saved = await retainVerifiedToken({ tokenDigest, resolvedAccount, externalId, opId, purchaseToken,
          retryAt: now() + 15 * 60_000 })
        if (!saved) return { result: 'persistence_unavailable', operationId: opId }
        return { result: 'product_not_configured', operationId: opId, accountId: resolvedAccount, externalId }
      }
      return { result: snapshot.error }
    }

    let claimToken = null
    const contractExists = await rpc('google_play_contract_exists', { p_account: resolvedAccount, p_external_id: externalId })
    const needsInitialClaim = !contractExists && createClaim
    if (needsInitialClaim) {
      const claim = await rpc('saas_claim_store_purchase', {
        p_account: resolvedAccount, p_operation: opId, p_provider: 'google', p_plan: snapshot.plan,
        p_billing_period: snapshot.billingPeriod, p_product_id: snapshot.productId, p_provider_plan_id: snapshot.providerPlanId,
      })
      if (claim?.result !== 'claimed' && claim?.result !== 'purchase_in_progress') {
        const claimResult = claim?.result || 'claim_unavailable'
        if (['active_contract', 'stripe_checkout_pending'].includes(claimResult)) {
          const saved = await retainVerifiedToken({ tokenDigest, resolvedAccount, externalId, opId, purchaseToken,
            retryAt: now() + 15 * 60_000 })
          if (!saved) return { result: 'persistence_unavailable', operationId: opId }
          return { result: 'provider_conflict', reason: claimResult, operationId: opId, accountId: resolvedAccount, externalId }
        }
        if (claimResult === 'product_not_configured') {
          const saved = await retainVerifiedToken({ tokenDigest, resolvedAccount, externalId, opId, purchaseToken,
            retryAt: now() + 15 * 60_000 })
          if (!saved) return { result: 'persistence_unavailable', operationId: opId }
          return { result: 'product_not_configured', operationId: opId, accountId: resolvedAccount, externalId }
        }
        return { result: claimResult }
      }
      claimToken = claim.claim_token || null
      if (!claimToken && claim?.result === 'purchase_in_progress') {
        const pending = await rpc('google_play_purchase_claim_token', { p_account: resolvedAccount, p_operation: opId })
        claimToken = Array.isArray(pending) ? pending[0]?.claim_token || null : null
      }
      if (!claimToken) return { result: 'purchase_in_progress', operationId: opId }
    }

    if (snapshot.status === 'pending') {
      if (!await retainVerifiedToken({ tokenDigest, resolvedAccount, externalId, opId, purchaseToken,
        retryAt: now() + 5 * 60 * 1000 })) return { result: 'persistence_unavailable', operationId: opId }
      return { result: 'pending', operationId: opId, accountId: resolvedAccount, externalId, state: 'pending' }
    }

    const result = await rpc('saas_apply_verified_store_event', {
      p_provider: 'google', p_event_id: stableEventId, p_event_type: notificationType || 'PURCHASE_VERIFICATION',
      p_event_created_at: new Date(createdMs).toISOString(), p_account: resolvedAccount, p_operation: needsInitialClaim ? opId : null,
      p_claim_token: needsInitialClaim ? claimToken : null, p_product_id: snapshot.productId,
      p_provider_plan_id: snapshot.providerPlanId, p_transaction_id: snapshot.transactionId,
      p_external_id: externalId, p_plan: snapshot.plan, p_billing_period: snapshot.billingPeriod,
      p_status: snapshot.status, p_period_start: new Date(snapshot.periodStart).toISOString(),
      p_period_end: new Date(snapshot.periodEnd).toISOString(), p_revision: createdMs,
      p_provenance: 'google_play_api', p_payment_status: snapshot.paymentStatus, p_reference_hash: bytea(tokenDigest),
    })
    if (!['applied', 'duplicate', 'stale', 'pending', 'provider_conflict', 'product_not_configured'].includes(result)) {
      return { result: result || 'reconciliation_failed', operationId: opId }
    }

    if (!await retainVerifiedToken({ tokenDigest, resolvedAccount, externalId, opId, purchaseToken,
      retryAt: now() + 24 * 60 * 60_000 })) return { result: 'persistence_unavailable', operationId: opId }
    if (operationId) {
      const state = ['provider_conflict', 'product_not_configured'].includes(result) ? 'blocked_provider'
        : snapshot.status === 'pending' ? 'pending' : snapshot.status === 'expired' ? 'expired'
          : snapshot.status === 'revoked' || snapshot.status === 'refunded' ? 'revoked' : 'applied'
      const { error: operationError } = await saasDb.from('google_play_purchase_operations').update({
        state, result_code: result, provider_event_id: stableEventId, updated_at: new Date(now()).toISOString(),
      }).eq('account_id', resolvedAccount).eq('operation_id', operationId)
      if (operationError) return { result: 'persistence_unavailable', operationId: opId }
    }
    return { result, operationId: opId, accountId: resolvedAccount, externalId, state: snapshot.status }
  }

  return { reconcile, lookupToken }
}

module.exports = { createGooglePlayReconciliation, deterministicOperationId, bytea }
