// Only server-side provider responses and the stored customer mapping belong
// here. Event payload metadata and browser input never determine the account.
function priceCatalog(prices) {
  return Object.entries(prices || {}).flatMap(([key, value]) => {
    if (value && typeof value === 'object') return [{ id: value.id, plan: value.plan, period: value.period, cents: value.cents }]
    const [plan, requestedPeriod] = key.split('_')
    const normalizedPlan = ['base', 'ai'].includes(plan) ? plan : null
    const period = requestedPeriod === 'annual' ? 'annual' : 'monthly'
    return normalizedPlan ? [{ id: value, plan: normalizedPlan, period,
      cents: normalizedPlan === 'base' ? (period === 'annual' ? 3830 : 399) : (period === 'annual' ? 9590 : 999) }] : []
  }).filter((entry) => typeof entry.id === 'string')
}

async function verifyBillingSnapshot({ provider, lookupAccount, subscriptionId, prices, expectedCustomer, mode = 'test', requireInvoicePriceLine = false }) {
  const expectedLiveMode = mode === 'live'
  if (!['test', 'live'].includes(mode)) throw new Error('unverified')
  if (!/^sub_[A-Za-z0-9]+$/.test(subscriptionId || '')) throw new Error('unverified')
  const subscription = await provider.retrieveSubscription(subscriptionId)
  if (!subscription || subscription.id !== subscriptionId || subscription.livemode !== expectedLiveMode ||
      !/^cus_[A-Za-z0-9]+$/.test(subscription.customer || '')) throw new Error('unverified')
  if (expectedCustomer && subscription.customer !== expectedCustomer) throw new Error('unverified')
  const accountId = await lookupAccount(subscription.customer)
  if (!accountId) throw new Error('unmapped')
  const items = subscription.items?.data
  if (!Array.isArray(items) || items.length !== 1) throw new Error('unverified')
  const item = items[0]
  const periodStart = item.current_period_start ?? subscription.current_period_start
  const periodEnd = item.current_period_end ?? subscription.current_period_end
  const mappedPrice = priceCatalog(prices).find((candidate) => candidate.id === item.price?.id)
  const plan = mappedPrice?.plan
  const expectedInterval = mappedPrice?.period === 'annual' ? 'year' : 'month'
  if (!mappedPrice || !plan || item.price.livemode !== expectedLiveMode || item.price.currency !== 'eur' ||
      item.price.unit_amount !== mappedPrice.cents ||
      item.price.recurring?.interval !== expectedInterval || item.price.recurring?.interval_count !== 1 ||
      item.quantity !== 1 || !Number.isSafeInteger(periodStart) ||
      !Number.isSafeInteger(periodEnd) || periodStart >= periodEnd) {
    throw new Error('unverified')
  }
  const statuses = { active: 'active', past_due: 'past_due', canceled: 'canceled', unpaid: 'expired' }
  let status = statuses[subscription.status]
  if (!status) throw new Error('unverified')
  if (status === 'active' && subscription.cancel_at_period_end === true) status = 'canceled'
  let invoiceId = null
  if (status === 'active' || status === 'canceled' || (mode === 'test' && status === 'past_due')) {
    const invoice = await provider.retrieveInvoice(subscription.latest_invoice)
    const invoiceSubscription = invoice?.subscription || invoice?.parent?.subscription_details?.subscription
    const paidExpected = status === 'active' || status === 'canceled'
    if (!invoice || invoice.livemode !== expectedLiveMode || invoice.customer !== subscription.customer ||
        (paidExpected ? (invoice.status !== 'paid' || invoice.paid !== true || invoice.paid_out_of_band !== false) :
          (!['open', 'uncollectible'].includes(invoice.status) || invoice.paid !== false)) ||
        invoiceSubscription !== subscriptionId || !/^in_[A-Za-z0-9]+$/.test(invoice.id || '')) throw new Error('unverified')
    invoiceId = invoice.id
    if (paidExpected && (mode === 'live' || requireInvoicePriceLine)) {
      const invoiceLines = invoice.lines?.data || []
      const matchingLine = invoiceLines.some((line) => {
        const linePrice = line.price?.id || line.pricing?.price_details?.price
        return linePrice === item.price.id && (line.quantity == null || line.quantity === 1)
      })
      if (!matchingLine) throw new Error('unverified')
    }
  }
  return {
    accountId, customerId: subscription.customer, subscriptionId, plan, period: mappedPrice.period, status,
    periodStart, periodEnd, invoiceId,
    operationId: /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i.test(subscription.metadata?.pc_checkout_operation_id || '')
      ? subscription.metadata.pc_checkout_operation_id : null,
  }
}

async function reconcileBillingSnapshot({ provider, supabase, eventId, leaseToken, subscriptionId, eventCreated, prices, mode = 'test', strictTestInvoiceLine = false, productionTestIsolation = false }) {
  async function rpc(name, params) {
    const { data, error } = await supabase.rpc(name, params)
    if (error) throw new Error('reconciliation_unavailable')
    return data
  }
  if (!/^sub_[A-Za-z0-9]+$/.test(subscriptionId || '')) throw new Error('unverified')
  if (!Number.isSafeInteger(eventCreated) || eventCreated <= 0) throw new Error('unverified')
  const initial = await provider.retrieveSubscription(subscriptionId)
  const expectedLiveMode = mode === 'live'
  if (!['test', 'live'].includes(mode) || !initial || initial.id !== subscriptionId || initial.livemode !== expectedLiveMode ||
      !/^cus_[A-Za-z0-9]+$/.test(initial.customer || '')) throw new Error('unverified')
  let generation = null
  if (mode === 'test') {
    generation = await rpc('billing_test_begin_reconcile', {
      p_event: eventId, p_token: leaseToken, p_subscription: subscriptionId, p_customer: initial.customer,
    })
    if (!Number.isSafeInteger(generation) || generation < 1) throw new Error('reconciliation_unavailable')
  }
  const snapshot = await verifyBillingSnapshot({
    provider, subscriptionId, prices, expectedCustomer: initial.customer,
    mode, requireInvoicePriceLine: mode === 'live' || strictTestInvoiceLine,
    lookupAccount: (customer) => rpc(mode === 'live' ? 'saas_billing_account_for_customer' : 'billing_test_account_for_customer', { p_customer: customer }),
  })
  let result = mode === 'live'
    ? await rpc('saas_billing_apply_verified_snapshot', {
      p_event: eventId, p_token: leaseToken, p_subscription: subscriptionId,
      p_customer: snapshot.customerId, p_plan: snapshot.plan, p_period: snapshot.period,
      p_status: snapshot.status, p_start: new Date(snapshot.periodStart * 1000).toISOString(),
      p_end: new Date(snapshot.periodEnd * 1000).toISOString(),
      p_paid: ['active', 'canceled'].includes(snapshot.status), p_event_created: eventCreated,
    })
    : await rpc(productionTestIsolation ? 'billing_test_apply_reconcile_v2' : 'billing_test_apply_reconcile', {
      ...(productionTestIsolation ? { p_invoice_id: snapshot.invoiceId, p_operation: snapshot.operationId } : {}),
      p_event: eventId, p_token: leaseToken, p_subscription: subscriptionId,
      p_customer: snapshot.customerId, p_generation: generation, p_plan: snapshot.plan, p_period: snapshot.period,
      p_status: snapshot.status, p_start: new Date(snapshot.periodStart * 1000).toISOString(),
      p_end: new Date(snapshot.periodEnd * 1000).toISOString(),
      p_payment: ['active', 'canceled'].includes(snapshot.status) ? 'paid' : 'unpaid',
      p_event_created: new Date(eventCreated * 1000).toISOString(),
    })
  if (productionTestIsolation && mode === 'test' && snapshot.status === 'past_due' && snapshot.invoiceId) {
    const marked = await rpc('billing_test_mark_promo_payment_failed', {
      p_event: eventId, p_subscription: subscriptionId, p_invoice: snapshot.invoiceId,
    })
    if (marked !== true) throw new Error('payment_failed_promo_update_unavailable')
  }
  if (!['applied', 'duplicate'].includes(result)) throw new Error(`reconciliation_${result}`)
  if (productionTestIsolation && mode === 'test' && snapshot.operationId) {
    const creditResult = snapshot.status === 'active' || snapshot.status === 'canceled'
      ? await rpc('billing_test_redeem_referral_credit', { p_account: snapshot.accountId, p_operation: snapshot.operationId, p_invoice: snapshot.invoiceId })
      : snapshot.status === 'past_due'
        ? await rpc('billing_test_release_referral_credit', { p_account: snapshot.accountId, p_operation: snapshot.operationId })
        : true
    if (creditResult !== true) throw new Error('referral_credit_reconciliation_unavailable')
  }
  return result
}

module.exports = { verifyBillingSnapshot, reconcileBillingSnapshot }
