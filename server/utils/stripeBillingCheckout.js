// This service requires a persistent store implementing the operations below.
// It is not mounted until that store and provider reconciliation are available.
function createBillingCheckout({ stripe, store, prices, returnOrigin }) {
  const origin = new URL(returnOrigin)
  if (origin.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname) ||
      origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) {
    throw new Error('Billing test return origin must be loopback')
  }
  if (!prices || !/^price_[A-Za-z0-9]+$/.test(prices.base || '') ||
      !/^price_[A-Za-z0-9]+$/.test(prices.ai || '') || prices.base === prices.ai) {
    throw new Error('Invalid Billing test prices')
  }

  async function checkout(accountId, plan, operationId) {
    if (!Object.hasOwn(prices, plan) || !/^[0-9a-f-]{36}$/i.test(operationId || '')) {
      throw new Error('Invalid checkout request')
    }
    const price = await stripe.prices.retrieve(prices[plan])
    if (price.livemode !== false || !price.active || price.currency !== 'eur' ||
        price.unit_amount !== (plan === 'base' ? 399 : 999) ||
        price.recurring?.interval !== 'month' || price.recurring?.interval_count !== 1) {
      throw new Error('Billing test price does not match catalog')
    }
    // The store must serialize per account and bind operationId to the plan.
    // It must reject conflicting attempts and existing active contracts.
    return store.withCheckoutLock(accountId, operationId, plan, async (attempt) => {
      if (attempt.sessionId) {
        const previous = await stripe.checkout.sessions.retrieve(attempt.sessionId)
        if (previous.livemode !== false || previous.customer !== attempt.customerId || previous.status !== 'open' || !previous.url) throw new Error('Checkout expired or completed')
        return { url: previous.url }
      }
      const customer = attempt.customerId ? await stripe.customers.retrieve(attempt.customerId) : await stripe.customers.create(
        { metadata: { previcloud_account_id: accountId } },
        { idempotencyKey: attempt.customerKey },
      )
      if (customer.deleted || customer.livemode !== false || customer.metadata?.previcloud_account_id !== accountId) {
        throw new Error('Unexpected Stripe customer ownership')
      }
      await store.bindCustomer(accountId, operationId, attempt.leaseToken, customer.id)
      const session = await stripe.checkout.sessions.create({
        customer: customer.id,
        mode: 'subscription',
        line_items: [{ price: prices[plan], quantity: 1 }],
        success_url: new URL('/dashboard/settings?billing=return', origin).href,
        cancel_url: new URL('/dashboard/settings?billing=cancelled', origin).href,
      }, { idempotencyKey: attempt.checkoutKey })
      if (session.livemode !== false || !session.id || !session.url) throw new Error('Unexpected checkout response')
      await store.saveCheckout(accountId, operationId, attempt.leaseToken, session.id, session.expires_at)
      return { url: session.url }
    })
  }

  async function portal(accountId) {
    const customerId = await store.customerForAccount(accountId)
    if (!customerId) throw new Error('Billing customer unavailable')
    const customer = await stripe.customers.retrieve(customerId)
    const owner = customer.metadata?.previcloud_account_id ?? customer.metadata?.pc_local_account
    if (customer.deleted || customer.livemode !== false || owner !== accountId) throw new Error('Billing customer unavailable')
    const session = await stripe.billingPortal.sessions.create({
      customer: customerId,
      return_url: new URL('/dashboard/settings', origin).href,
    })
    if (!session.url) throw new Error('Billing portal unavailable')
    return { url: session.url }
  }
  return { checkout, portal }
}

module.exports = { createBillingCheckout }
