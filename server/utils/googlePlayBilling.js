function safeDate(value) {
  const parsed = typeof value === 'string' ? Date.parse(value) : NaN
  return Number.isFinite(parsed) ? parsed : null
}

function deriveGooglePlaySnapshot({ purchase, mapping, now = Date.now(), notificationType = '', order = null }) {
  if (!purchase || purchase.kind !== 'androidpublisher#subscriptionPurchaseV2' || purchase.testPurchase == null) {
    return { error: 'not_test_purchase' }
  }
  if (!Array.isArray(purchase.lineItems) || purchase.lineItems.length !== 1) return { error: 'unsupported_line_items' }
  const item = purchase.lineItems[0]
  const productId = item?.productId
  const basePlanId = item?.offerDetails?.basePlanId
  if (!productId || !basePlanId || !mapping || mapping.product_id !== productId ||
      mapping.provider_plan_id !== basePlanId || !['base', 'ai'].includes(mapping.plan_code) ||
      !['monthly', 'annual'].includes(mapping.billing_period)) return { error: 'product_not_configured' }

  const parsedPeriodEnd = safeDate(item.expiryTime)
  const start = safeDate(purchase.startTime)
  const state = purchase.subscriptionState
  const periodEnd = parsedPeriodEnd ?? (state === 'SUBSCRIPTION_STATE_PENDING' ? now + 1 : null)
  if (periodEnd === null) return { error: 'invalid_period' }
  let status
  let paymentStatus
  if (order?.state === 'REFUNDED') {
    status = 'refunded'; paymentStatus = 'refunded'
  } else if (state === 'SUBSCRIPTION_STATE_PENDING') {
    status = 'pending'; paymentStatus = 'pending'
  } else if (state === 'SUBSCRIPTION_STATE_ACTIVE') {
    status = periodEnd > now ? 'active' : 'expired'; paymentStatus = 'paid'
  } else if (state === 'SUBSCRIPTION_STATE_CANCELED') {
    status = periodEnd > now ? 'canceled' : 'expired'; paymentStatus = 'paid'
  } else if (state === 'SUBSCRIPTION_STATE_IN_GRACE_PERIOD') {
    status = 'past_due'; paymentStatus = 'failed'
  } else if (state === 'SUBSCRIPTION_STATE_ON_HOLD' || state === 'SUBSCRIPTION_STATE_PAUSED') {
    status = 'on_hold'; paymentStatus = 'failed'
  } else if (state === 'SUBSCRIPTION_STATE_EXPIRED' || state === 'SUBSCRIPTION_STATE_PENDING_PURCHASE_CANCELED') {
    if (notificationType === 'SUBSCRIPTION_REVOKED') { status = 'revoked'; paymentStatus = 'revoked' }
    else { status = 'expired'; paymentStatus = item.latestSuccessfulOrderId ? 'paid' : 'failed' }
  } else {
    return { error: 'unsupported_subscription_state' }
  }

  const orderId = typeof item.latestSuccessfulOrderId === 'string' && /^GPA\.[A-Za-z0-9.-]{5,200}$/.test(item.latestSuccessfulOrderId)
    ? item.latestSuccessfulOrderId : null
  if (paymentStatus === 'paid' && !orderId) return { error: 'successful_order_missing' }
  const periodStart = start ?? (status === 'pending' ? now : Math.min(now, periodEnd - 1))
  if (periodStart >= periodEnd) return { error: 'invalid_period' }
  return {
    status, paymentStatus, plan: mapping.plan_code, billingPeriod: mapping.billing_period,
    productId, providerPlanId: basePlanId, transactionId: orderId,
    periodStart, periodEnd, purchaseStartedAt: start ?? now,
    linkedPurchaseToken: typeof purchase.linkedPurchaseToken === 'string' ? purchase.linkedPurchaseToken : null,
    obfuscatedAccountId: purchase.externalAccountIdentifiers?.obfuscatedExternalAccountId ?? null,
    autoRenewEnabled: item.autoRenewingPlan?.autoRenewEnabled === true,
  }
}

module.exports = { deriveGooglePlaySnapshot, safeDate }
