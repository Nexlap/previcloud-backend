// Only server-side provider responses and the stored customer mapping belong
// here. Event payload metadata and browser input never determine the account.
async function verifyBillingSnapshot({ provider, lookupAccount, subscriptionId, prices, expectedCustomer }) {
  if (!/^sub_[A-Za-z0-9]+$/.test(subscriptionId || '')) throw new Error('unverified')
  const subscription = await provider.retrieveSubscription(subscriptionId)
  if (!subscription || subscription.id !== subscriptionId || subscription.livemode !== false ||
      !/^cus_[A-Za-z0-9]+$/.test(subscription.customer || '')) throw new Error('unverified')
  if (expectedCustomer && subscription.customer !== expectedCustomer) throw new Error('unverified')
  const accountId = await lookupAccount(subscription.customer)
  if (!accountId) throw new Error('unmapped')
  const items = subscription.items?.data
  if (!Array.isArray(items) || items.length !== 1) throw new Error('unverified')
  const item = items[0]
  const periodStart = item.current_period_start ?? subscription.current_period_start
  const periodEnd = item.current_period_end ?? subscription.current_period_end
  const plan = item.price?.id === prices.base ? 'base' : item.price?.id === prices.ai ? 'ai' : null
  if (!plan || item.price.livemode !== false || item.price.currency !== 'eur' ||
      item.price.unit_amount !== (plan === 'base' ? 399 : 999) ||
      item.price.recurring?.interval !== 'month' || item.price.recurring?.interval_count !== 1 ||
      item.quantity !== 1 || !Number.isSafeInteger(periodStart) ||
      !Number.isSafeInteger(periodEnd) || periodStart >= periodEnd) {
    throw new Error('unverified')
  }
  const statuses = { active: 'active', past_due: 'past_due', canceled: 'expired', unpaid: 'expired' }
  let status = statuses[subscription.status]
  if (!status) throw new Error('unverified')
  if (status === 'active' && subscription.cancel_at_period_end === true) status = 'canceled'
  if (status === 'active' || status === 'canceled') {
    const invoice = await provider.retrieveInvoice(subscription.latest_invoice)
    const invoiceSubscription = invoice?.subscription || invoice?.parent?.subscription_details?.subscription
    if (!invoice || invoice.livemode !== false || invoice.customer !== subscription.customer ||
        invoice.status !== 'paid' || invoice.paid !== true || invoice.paid_out_of_band !== false ||
        invoiceSubscription !== subscriptionId) throw new Error('unverified')
  }
  return {
    accountId, customerId: subscription.customer, subscriptionId, plan, status,
    periodStart, periodEnd,
  }
}

async function reconcileBillingSnapshot({ provider, supabase, eventId, leaseToken, subscriptionId, eventCreated, prices }) {
  async function rpc(name, params) {
    const { data, error } = await supabase.rpc(name, params)
    if (error) throw new Error('reconciliation_unavailable')
    return data
  }
  if (!/^sub_[A-Za-z0-9]+$/.test(subscriptionId || '')) throw new Error('unverified')
  if (!Number.isSafeInteger(eventCreated) || eventCreated <= 0) throw new Error('unverified')
  const initial = await provider.retrieveSubscription(subscriptionId)
  if (!initial || initial.id !== subscriptionId || initial.livemode !== false ||
      !/^cus_[A-Za-z0-9]+$/.test(initial.customer || '')) throw new Error('unverified')
  const generation = await rpc('billing_test_begin_reconcile', {
    p_event: eventId, p_token: leaseToken, p_subscription: subscriptionId, p_customer: initial.customer,
  })
  if (!Number.isSafeInteger(generation) || generation < 1) throw new Error('reconciliation_unavailable')
  const snapshot = await verifyBillingSnapshot({
    provider, subscriptionId, prices, expectedCustomer: initial.customer,
    lookupAccount: (customer) => rpc('billing_test_account_for_customer', { p_customer: customer }),
  })
  const result = await rpc('billing_test_apply_reconcile', {
    p_event: eventId, p_token: leaseToken, p_subscription: subscriptionId,
    p_customer: snapshot.customerId, p_generation: generation, p_plan: snapshot.plan,
    p_status: snapshot.status, p_start: new Date(snapshot.periodStart * 1000).toISOString(),
    p_end: new Date(snapshot.periodEnd * 1000).toISOString(),
    p_payment: ['active', 'canceled'].includes(snapshot.status) ? 'paid' : 'unpaid',
    p_event_created: new Date(eventCreated * 1000).toISOString(),
  })
  if (!['applied', 'duplicate'].includes(result)) throw new Error(`reconciliation_${result}`)
  return result
}

module.exports = { verifyBillingSnapshot, reconcileBillingSnapshot }
