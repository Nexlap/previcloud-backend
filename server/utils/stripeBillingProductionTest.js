const crypto = require('node:crypto')
const { safeOrigin } = require('./stripeBillingProduction')

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

function createProductionTestBilling({ stripe, supabase, returnOrigin, prices }) {
  const origin = safeOrigin(returnOrigin)
  if (!prices || !/^price_[A-Za-z0-9]+$/.test(prices.base || '') ||
      !/^price_[A-Za-z0-9]+$/.test(prices.ai || '') ||
      !/^price_[A-Za-z0-9]+$/.test(prices.base_annual || '') ||
      !/^price_[A-Za-z0-9]+$/.test(prices.ai_annual || '') ||
      new Set(Object.values(prices)).size !== 4) throw new Error('Stripe Test price catalog unavailable')

  async function rpc(name, args) {
    const { data, error } = await supabase.rpc(name, args)
    if (error) throw new Error('Stripe Test store unavailable')
    return data
  }
  function priceId(plan, period) { return prices[`${plan}${period === 'annual' ? '_annual' : ''}`] }
  function cents(plan, period) {
    if (period === 'annual') return plan === 'base' ? 3830 : 9590
    return plan === 'base' ? 399 : 999
  }
  async function ownedCustomer(customerId, accountId) {
    const customer = await stripe.customers.retrieve(customerId)
    if (!customer || customer.deleted || customer.livemode !== false ||
        customer.metadata?.previcloud_account_id !== accountId || customer.metadata?.pc_billing_mode !== 'test') {
      throw new Error('Stripe Test customer ownership unavailable')
    }
    return customer
  }
  async function checkout(accountId, plan, period, operationId) {
    if (!uuid.test(accountId || '') || !uuid.test(operationId || '') || !['base', 'ai'].includes(plan) ||
        !['monthly', 'annual'].includes(period)) throw new Error('Invalid Test checkout request')
    const price = await stripe.prices.retrieve(priceId(plan, period))
    if (price.livemode !== false || price.active !== true || price.currency !== 'eur' ||
        price.unit_amount !== cents(plan, period) ||
        price.recurring?.interval !== (period === 'annual' ? 'year' : 'month') || price.recurring?.interval_count !== 1) {
      throw new Error('Stripe Test Price does not match the approved catalog')
    }
    const claim = await rpc('billing_test_claim', {
      p_account: accountId, p_operation: operationId, p_plan: plan, p_period: period,
    })
    if (!claim || !['claimed', 'existing'].includes(claim.result)) {
      const error = new Error('Stripe Test checkout unavailable')
      error.code = claim?.result || 'unavailable'
      throw error
    }
    if (claim.result === 'existing') {
      const existing = await stripe.checkout.sessions.retrieve(claim.session_id)
      if (existing.livemode !== false || existing.customer !== claim.customer_id) throw new Error('Test checkout ownership mismatch')
      if (existing.status === 'open' && existing.url) return { url: existing.url }
      const error = new Error('Test checkout requires reconciliation')
      error.code = 'reconciliation_required'
      throw error
    }

    const stable = crypto.createHash('sha256').update(`${accountId}:${operationId}`).digest('hex')
    let customerId = claim.customer_id
    if (customerId) await ownedCustomer(customerId, accountId)
    else {
      const customer = await stripe.customers.create({
        metadata: { previcloud_account_id: accountId, pc_billing_mode: 'test' },
      }, { idempotencyKey: `pc-test-customer-${accountId}` })
      if (!customer?.id || customer.livemode !== false ||
          customer.metadata?.previcloud_account_id !== accountId || customer.metadata?.pc_billing_mode !== 'test') {
        throw new Error('Stripe Test customer creation unavailable')
      }
      customerId = customer.id
    }
    const bound = await rpc('billing_test_bind_customer', {
      p_account: accountId, p_operation: operationId, p_token: claim.lease_token, p_customer: customerId,
    })
    if (bound !== true) throw new Error('Stripe Test customer binding rejected')
    const session = await stripe.checkout.sessions.create({
      customer: customerId,
      mode: 'subscription',
      line_items: [{ price: priceId(plan, period), quantity: 1 }],
      success_url: new URL('/dashboard/settings?billing=return', origin).href,
      cancel_url: new URL('/dashboard/settings?billing=cancelled', origin).href,
      subscription_data: { metadata: { previcloud_account_id: accountId, pc_billing_mode: 'test' } },
    }, { idempotencyKey: `pc-test-checkout-${stable}` })
    let sessionUrl
    try { sessionUrl = new URL(session.url) } catch { throw new Error('Unexpected Stripe Test Checkout response') }
    if (session.livemode !== false || session.customer !== customerId || !session.id ||
        sessionUrl.protocol !== 'https:' || sessionUrl.hostname !== 'checkout.stripe.com') {
      throw new Error('Unexpected Stripe Test Checkout response')
    }
    const saved = await rpc('billing_test_save_checkout', {
      p_account: accountId, p_operation: operationId, p_token: claim.lease_token,
      p_session: session.id, p_expires: new Date(session.expires_at * 1000).toISOString(),
    })
    if (saved !== true) throw new Error('Stripe Test checkout persistence rejected')
    return { url: session.url }
  }
  async function portal(accountId) {
    const customerId = await rpc('billing_test_customer', { p_account: accountId })
    if (!customerId) throw new Error('Stripe Test customer unavailable')
    await ownedCustomer(customerId, accountId)
    const session = await stripe.billingPortal.sessions.create({
      customer: customerId, return_url: new URL('/dashboard/settings', origin).href,
    })
    let portalUrl
    try { portalUrl = new URL(session.url) } catch { throw new Error('Stripe Test portal unavailable') }
    if (portalUrl.protocol !== 'https:' || portalUrl.hostname !== 'billing.stripe.com') {
      throw new Error('Stripe Test portal unavailable')
    }
    return { url: session.url }
  }
  return { checkout, portal }
}

module.exports = { createProductionTestBilling }
