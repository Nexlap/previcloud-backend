const { reconcileBillingSnapshot } = require('./stripeBillingReconcile')

// Existing retry-only entry point remains available for older callers.
async function retryOneBillingEvent(supabase, adapter) {
  const claimed = await supabase.rpc('saas_billing_claim_event')
  if (claimed.error) throw new Error('Billing event claim unavailable')
  const event = claimed.data?.[0]
  if (!event) return 'idle'
  let code = 'unverified'
  try {
    await adapter.retrieveEvent(event.event_id)
  } catch {
    code = 'provider_unavailable'
  }
  const result = await supabase.rpc('saas_billing_fail_event', {
    p_id: event.event_id, p_token: event.lease_token, p_error: code,
  })
  if (result.error || result.data !== true) throw new Error('Billing event lease lost')
  return 'retry_scheduled'
}

async function loadProductionPrices(supabase) {
  const mapped = {}
  for (const [plan, period] of [['base', 'monthly'], ['ai', 'monthly'], ['base', 'annual'], ['ai', 'annual']]) {
    const { data, error } = await supabase.rpc('saas_billing_price_for_plan', { p_plan: plan, p_period: period })
    if (error) throw new Error('Billing price catalog unavailable')
    if (data && /^price_[A-Za-z0-9]+$/.test(data)) mapped[`${plan}_${period}`] = {
      id: data, plan, period, cents: plan === 'base' ? (period === 'monthly' ? 399 : 3830) : (period === 'monthly' ? 999 : 9590),
    }
  }
  if (Object.keys(mapped).length !== 4) throw new Error('Production Billing price catalog is incomplete')
  return mapped
}

async function processOneBillingEvent({ supabase, provider, prices, testEventId, onClaim, mode = 'test', productionTestIsolation = false }) {
  if (!['test', 'live'].includes(mode) || (mode === 'live' && testEventId)) throw new Error('Invalid Billing worker mode')
  if (productionTestIsolation && mode !== 'test') throw new Error('Production test isolation requires test mode')
  const rpcName = (testName, liveName) => productionTestIsolation ? testName : liveName
  const claimed = testEventId
    ? await supabase.rpc(productionTestIsolation ? 'billing_test_claim_event' : 'saas_billing_claim_test_event', { p_event: testEventId })
    : await supabase.rpc(rpcName('billing_test_claim_event', 'saas_billing_claim_event'))
  if (claimed.error) throw new Error('Billing event claim unavailable')
  const entry = claimed.data?.[0]
  if (!entry) return 'idle'
  if (onClaim) await onClaim(entry)
  try {
    // Fetch the event by its persisted ID. Never use the webhook body as a
    // payment or account assertion.
    const event = await provider.retrieveEvent(entry.event_id)
    if (!event || event.id !== entry.event_id || event.type !== entry.event_type ||
        event.livemode !== (mode === 'live') || !Number.isSafeInteger(event.created) || event.created <= 0) throw new Error('unverified')
    if (['customer.updated', 'subscription_schedule.created', 'subscription_schedule.updated'].includes(event.type)) {
      const ignored = await supabase.rpc(rpcName('billing_test_ignore_event', 'saas_billing_ignore_event'), {
        p_id: entry.event_id, p_token: entry.lease_token, p_reason: 'non_entitlement_event',
      })
      if (ignored.error) throw new Error('ignore_event_unavailable')
      if (ignored.data !== true) throw new Error('Billing event lease lost')
      return 'ignored'
    }
    const object = event.data?.object
    let subscriptionId
    if (event.type.startsWith('customer.subscription.')) subscriptionId = object?.id
    else if (event.type.startsWith('invoice.')) subscriptionId = object?.subscription || object?.parent?.subscription_details?.subscription
    else if (event.type === 'checkout.session.completed') subscriptionId = object?.subscription
    if (subscriptionId && typeof subscriptionId === 'object') subscriptionId = subscriptionId.id
    if (typeof subscriptionId !== 'string' || !/^sub_[A-Za-z0-9]+$/.test(subscriptionId)) {
      throw new Error('unmapped')
    }
    const verifiedPrices = mode === 'live' ? await loadProductionPrices(supabase) : prices
    return await reconcileBillingSnapshot({
      provider, supabase, eventId: entry.event_id, leaseToken: entry.lease_token, subscriptionId,
      eventCreated: event.created, prices: verifiedPrices, mode, strictTestInvoiceLine: productionTestIsolation,
    })
  } catch (error) {
    const message = String(error?.message || '')
    const permanentCode = ['unverified', 'unmapped', 'conflict', 'invalid'].find((code) =>
      message === code || message.endsWith(`_${code}`) || message.endsWith(`reconciliation_${code}`))
    if (permanentCode) {
      const permanent = await supabase.rpc(rpcName('billing_test_mark_event_permanent', 'saas_billing_mark_event_permanent'), {
        p_id: entry.event_id, p_token: entry.lease_token, p_error: permanentCode,
      })
      if (permanent.error || permanent.data !== true) throw new Error('Billing event lease lost')
      return 'failed_permanent'
    }
    const code = 'provider_unavailable'
    const failed = await supabase.rpc(rpcName('billing_test_fail_event', 'saas_billing_fail_event'), {
      p_id: entry.event_id, p_token: entry.lease_token, p_error: code,
    })
    if (failed.error || failed.data !== true) throw new Error('Billing event lease lost')
    return 'retry_scheduled'
  }
}

module.exports = { retryOneBillingEvent, processOneBillingEvent, loadProductionPrices }
