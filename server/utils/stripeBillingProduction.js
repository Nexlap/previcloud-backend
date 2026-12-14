const crypto = require('node:crypto')

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const stripeId = /^price_[A-Za-z0-9]+$/

function safeOrigin(value) {
  let origin
  try { origin = new URL(value) } catch { throw new Error('Billing return origin unavailable') }
  if (origin.protocol !== 'https:' || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) {
    throw new Error('Billing return origin must be a plain HTTPS origin')
  }
  return origin
}

function createProductionBilling({ stripe, supabase, returnOrigin, portalConfigurationId }) {
  const origin = safeOrigin(returnOrigin)
  if (!/^bpc_[A-Za-z0-9]+$/.test(portalConfigurationId || '')) throw new Error('Stripe Portal configuration unavailable')
  async function rpc(name, args) {
    const { data, error } = await supabase.rpc(name, args)
    if (error) throw new Error('Production Billing store unavailable')
    return data
  }
  async function priceFor(plan, period) {
    const id = await rpc('saas_billing_price_for_plan', { p_plan: plan, p_period: period })
    if (!stripeId.test(id || '')) {
      const error = new Error('Price not configured')
      error.code = 'price_unconfigured'
      throw error
    }
    const price = await stripe.prices.retrieve(id)
    const cents = plan === 'base' ? (period === 'monthly' ? 399 : 3830) : (period === 'monthly' ? 999 : 9590)
    if (price.livemode !== true || price.active !== true || price.currency !== 'eur' || price.unit_amount !== cents ||
        price.recurring?.interval !== (period === 'annual' ? 'year' : 'month') || price.recurring?.interval_count !== 1) {
      throw new Error('Stripe Price does not match the approved Billing catalog')
    }
    return { id, price }
  }
  async function customerOwnedBy(customerId, accountId) {
    if (!/^cus_[A-Za-z0-9]+$/.test(customerId || '')) throw new Error('Billing customer unavailable')
    const customer = await stripe.customers.retrieve(customerId)
    if (!customer || customer.deleted || customer.livemode !== true ||
        customer.metadata?.previcloud_account_id !== accountId || customer.metadata?.pc_billing_mode !== 'live') {
      throw new Error('Billing customer ownership unavailable')
    }
    return customer
  }

  async function checkout(accountId, plan, period, operationId) {
    if (!uuid.test(accountId || '') || !uuid.test(operationId || '') || !['base', 'ai'].includes(plan) ||
        !['monthly', 'annual'].includes(period)) throw new Error('Invalid checkout request')
    const claim = await rpc('saas_billing_claim_checkout', {
      p_account: accountId, p_operation: operationId, p_plan: plan, p_period: period,
    })
    if (!claim || typeof claim !== 'object') throw new Error('Checkout claim unavailable')
    if (claim.result !== 'claimed' && claim.result !== 'existing') {
      const error = new Error('Checkout unavailable')
      error.code = claim.result || 'unavailable'
      throw error
    }
    if (claim.result === 'existing') {
      const existing = await stripe.checkout.sessions.retrieve(claim.session_id)
      if (existing.livemode !== true || existing.customer !== claim.customer_id) throw new Error('Existing checkout ownership mismatch')
      if (existing.status === 'open' && existing.url) return { url: existing.url }
      if (existing.status === 'expired') {
        await rpc('saas_billing_close_checkout', {
          p_operation: operationId, p_session: existing.id, p_state: 'expired', p_provider_confirmed: true,
        })
      }
      const error = new Error('Checkout requires reconciliation')
      error.code = 'reconciliation_required'
      throw error
    }

    const { id: priceId } = await priceFor(plan, period)
    const stable = crypto.createHash('sha256').update(`${accountId}:${operationId}`).digest('hex')
    let customerId = claim.customer_id
    if (customerId) await customerOwnedBy(customerId, accountId)
    else {
      const customer = await stripe.customers.create({ metadata: { previcloud_account_id: accountId, pc_billing_mode: 'live' } }, {
        idempotencyKey: `pc-customer-${accountId}`,
      })
      if (!customer?.id || customer.livemode !== true || customer.metadata?.previcloud_account_id !== accountId ||
          customer.metadata?.pc_billing_mode !== 'live') throw new Error('Stripe customer creation unavailable')
      customerId = customer.id
    }
    const bound = await rpc('saas_billing_bind_customer', {
      p_account: accountId, p_operation: operationId, p_token: claim.lease_token, p_customer: customerId,
    })
    if (bound !== true) throw new Error('Stripe customer binding rejected')

    const session = await stripe.checkout.sessions.create({
      customer: customerId,
      mode: 'subscription',
      line_items: [{ price: priceId, quantity: 1 }],
      success_url: new URL('/dashboard/settings?billing=return', origin).href,
      cancel_url: new URL('/dashboard/settings?billing=cancelled', origin).href,
      subscription_data: { metadata: { previcloud_account_id: accountId, pc_billing_mode: 'live' } },
    }, { idempotencyKey: `pc-checkout-${stable}` })
    let sessionUrl
    try { sessionUrl = new URL(session.url) } catch { throw new Error('Unexpected Stripe Checkout response') }
    if (session.livemode !== true || session.customer !== customerId || !session.id ||
        sessionUrl.protocol !== 'https:' || sessionUrl.hostname !== 'checkout.stripe.com') {
      throw new Error('Unexpected Stripe Checkout response')
    }
    const saved = await rpc('saas_billing_save_checkout', {
      p_account: accountId, p_operation: operationId, p_token: claim.lease_token,
      p_session: session.id, p_expires: new Date(session.expires_at * 1000).toISOString(),
    })
    if (saved !== true) throw new Error('Checkout persistence rejected')
    return { url: session.url }
  }

  async function portal(accountId) {
    const customerId = await rpc('saas_billing_customer_for_account', { p_account: accountId })
    if (!customerId) throw new Error('Billing customer unavailable')
    await customerOwnedBy(customerId, accountId)
    const configuration = await stripe.billingPortal.configurations.retrieve(portalConfigurationId)
    if (!configuration || configuration.livemode !== true || configuration.active !== true ||
        configuration.features?.subscription_cancel?.enabled !== true ||
        configuration.features?.subscription_cancel?.mode !== 'at_period_end') {
      throw new Error('Stripe Portal must cancel subscriptions at period end')
    }
    const session = await stripe.billingPortal.sessions.create({
      customer: customerId,
      configuration: portalConfigurationId,
      return_url: new URL('/dashboard/settings', origin).href,
    })
    let portalUrl
    try { portalUrl = new URL(session.url) } catch { throw new Error('Billing portal unavailable') }
    if (portalUrl.protocol !== 'https:' || portalUrl.hostname !== 'billing.stripe.com') {
      throw new Error('Billing portal unavailable')
    }
    return { url: session.url }
  }
  return { checkout, portal }
}

module.exports = { createProductionBilling, safeOrigin }
