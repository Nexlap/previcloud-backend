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
    if (productionTestIsolation && event.type === 'charge.refunded') {
      const chargeId = object?.id
      if (!/^ch_[A-Za-z0-9]+$/.test(chargeId || '') || typeof provider.retrieveCharge !== 'function') throw new Error('unverified')
      const charge = await provider.retrieveCharge(chargeId)
      const invoiceId = typeof charge?.invoice === 'string' ? charge.invoice : charge?.invoice?.id
      const customerId = typeof charge?.customer === 'string' ? charge.customer : charge?.customer?.id
      if (!charge || charge.id !== chargeId || charge.livemode !== false || charge.refunded !== true ||
          !Number.isSafeInteger(charge.amount) || charge.amount <= 0 || !Number.isSafeInteger(charge.amount_refunded) ||
          charge.amount_refunded <= 0 || charge.amount_refunded > charge.amount || !/^cus_[A-Za-z0-9]+$/.test(customerId || '') ||
          !/^in_[A-Za-z0-9]+$/.test(invoiceId || '')) throw new Error('unverified')
      const invoice = await provider.retrieveInvoice(invoiceId)
      const invoiceSubscription = invoice?.subscription || invoice?.parent?.subscription_details?.subscription
      if (!invoice || invoice.id !== invoiceId || invoice.livemode !== false || invoice.customer !== customerId ||
          invoice.status !== 'paid' || invoice.paid !== true || invoice.paid_out_of_band !== false ||
          !/^sub_[A-Za-z0-9]+$/.test(invoiceSubscription || '')) throw new Error('unverified')
      const refunded = await supabase.rpc('billing_test_record_verified_refund', {
        p_event: entry.event_id, p_token: entry.lease_token, p_subscription: invoiceSubscription,
        p_customer: customerId, p_invoice: invoiceId, p_charge: chargeId,
        p_amount: charge.amount_refunded, p_full: charge.amount_refunded >= charge.amount,
      })
      if (refunded.error || !['applied', 'duplicate'].includes(refunded.data)) throw new Error('refund_update_unavailable')
      return 'applied'
    }
    if (productionTestIsolation && event.type.startsWith('charge.dispute.')) {
      const disputeId = object?.id
      if (!/^dp_[A-Za-z0-9]+$/.test(disputeId || '') || typeof provider.retrieveDispute !== 'function') throw new Error('unverified')
      const dispute = await provider.retrieveDispute(disputeId)
      if (!dispute || dispute.id !== disputeId || dispute.livemode !== false) throw new Error('unverified')
      let outcome
      if (event.type === 'charge.dispute.created') outcome = 'open'
      else if (event.type === 'charge.dispute.closed' && dispute.status === 'won') outcome = 'won'
      else if (event.type === 'charge.dispute.closed' && dispute.status === 'lost') outcome = 'lost'
      else throw new Error('unverified')
      const disputeCharge = typeof dispute.charge === 'string' ? dispute.charge : dispute.charge?.id
      if (!/^ch_[A-Za-z0-9]+$/.test(disputeCharge || '') || typeof provider.retrieveCharge !== 'function') throw new Error('unverified')
      const charge = await provider.retrieveCharge(disputeCharge)
      const invoiceId = typeof charge?.invoice === 'string' ? charge.invoice : charge?.invoice?.id
      const customerId = typeof charge?.customer === 'string' ? charge.customer : charge?.customer?.id
      if (!charge || charge.id !== disputeCharge || charge.livemode !== false ||
          !/^cus_[A-Za-z0-9]+$/.test(customerId || '') || !/^in_[A-Za-z0-9]+$/.test(invoiceId || '')) throw new Error('unverified')
      const invoice = await provider.retrieveInvoice(invoiceId)
      const invoiceSubscription = invoice?.subscription || invoice?.parent?.subscription_details?.subscription
      if (!invoice || invoice.id !== invoiceId || invoice.livemode !== false || invoice.customer !== customerId ||
          invoice.status !== 'paid' || invoice.paid !== true || invoice.paid_out_of_band !== false ||
          !/^sub_[A-Za-z0-9]+$/.test(invoiceSubscription || '')) throw new Error('unverified')
      const recorded = await supabase.rpc('billing_test_record_verified_referral_dispute', {
        p_event: entry.event_id, p_token: entry.lease_token, p_subscription: invoiceSubscription,
        p_customer: customerId, p_invoice: invoiceId, p_dispute: disputeId, p_outcome: outcome,
      })
      if (!recorded.error && recorded.data === 'unmapped') {
        const ignored = await supabase.rpc('billing_test_ignore_event', {
          p_id: entry.event_id, p_token: entry.lease_token, p_reason: 'no_referral_credit_for_disputed_invoice',
        })
        if (ignored.error || ignored.data !== true) throw new Error('ignore_event_unavailable')
        return 'ignored'
      }
      if (recorded.error || !['applied', 'duplicate'].includes(recorded.data)) throw new Error('referral_dispute_update_unavailable')
      return 'applied'
    }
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
      eventCreated: event.created, prices: verifiedPrices, mode, strictTestInvoiceLine: productionTestIsolation, productionTestIsolation,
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
