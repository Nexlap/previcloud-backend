const crypto = require('node:crypto')
const { safeOrigin } = require('./stripeBillingProduction')

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

function createProductionTestBilling({ stripe, supabase, returnOrigin, prices, portalConfigurationId }) {
  const origin = safeOrigin(returnOrigin)
  if (!/^bpc_[A-Za-z0-9]+$/.test(portalConfigurationId || '')) throw new Error('Stripe Test Portal configuration unavailable')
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
  async function checkout(accountId, plan, period, operationId, promoCode = null, useReferralCredit = false) {
    if (!uuid.test(accountId || '') || !uuid.test(operationId || '') || !['base', 'ai'].includes(plan) ||
        !['monthly', 'annual'].includes(period) || typeof useReferralCredit !== 'boolean' || (promoCode && useReferralCredit)) throw new Error('Invalid Test checkout request')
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
      let promo = null
      if (promoCode != null) {
        if (typeof promoCode !== 'string' || !/^[A-Z0-9][A-Z0-9_-]{2,31}$/.test(promoCode)) throw new Error('Invalid Test promotion')
        promo = await rpc('billing_test_reserve_promo', { p_account: accountId, p_operation: operationId, p_code: promoCode, p_plan: plan, p_period: period })
        if (!promo || promo.result !== 'existing') { const error = new Error('Test checkout promotion conflict'); error.code = 'conflict'; throw error }
      }
      let credit = null
      if (useReferralCredit) {
        credit = await rpc('billing_test_reserve_referral_credit', { p_account: accountId, p_operation: operationId, p_limit: cents(plan, period) })
        if (!credit || credit.result !== 'existing') { const error = new Error('Test referral credit checkout conflict'); error.code = 'conflict'; throw error }
      }
      const coupon = existing.discounts?.[0]?.coupon
      const promoCoupon = existing.discounts?.[0]?.promotion_code?.coupon
      const existingCoupon = (typeof coupon === 'string' ? coupon : coupon?.id) ||
        (typeof promoCoupon === 'string' ? promoCoupon : promoCoupon?.id) || null
      if ((promo && existingCoupon !== promo.coupon_id) || (credit && existingCoupon !== credit.coupon_id) || (!promo && !credit && existingCoupon)) {
        if (promo?.result === 'reserved') await rpc('billing_test_release_promo', { p_account: accountId, p_operation: operationId }).catch(() => {})
        const error = new Error('Test checkout promotion conflict')
        error.code = 'conflict'
        throw error
      }
      if (existing.status === 'open' && existing.url) return { url: existing.url }
      const error = new Error('Test checkout requires reconciliation')
      error.code = 'reconciliation_required'
      throw error
    }
    let promo = null
    let credit = null
    let creditCouponId = null
    if (promoCode != null) {
      if (typeof promoCode !== 'string' || !/^[A-Z0-9][A-Z0-9_-]{2,31}$/.test(promoCode)) {
        await rpc('billing_test_abort_promo_checkout', { p_account: accountId, p_operation: operationId, p_lease: claim.lease_token })
        throw new Error('Invalid Test promotion')
      }
      promo = await rpc('billing_test_reserve_promo', {
        p_account: accountId, p_operation: operationId, p_code: promoCode, p_plan: plan, p_period: period,
      })
      if (!promo || !['reserved', 'existing'].includes(promo.result)) {
        await rpc('billing_test_abort_promo_checkout', { p_account: accountId, p_operation: operationId, p_lease: claim.lease_token })
        const error = new Error('Stripe Test promotion unavailable')
        error.code = promo?.result || 'promo_unavailable'
        throw error
      }
    }
    if (useReferralCredit) {
      credit = await rpc('billing_test_reserve_referral_credit', {
        p_account: accountId, p_operation: operationId, p_limit: cents(plan, period),
      })
      if (!credit || !['reserved', 'existing'].includes(credit.result) || !Number.isSafeInteger(credit.amount_cents) ||
          credit.amount_cents < 1 || credit.amount_cents > cents(plan, period)) {
        if (promo) await rpc('billing_test_release_promo', { p_account: accountId, p_operation: operationId }).catch(() => {})
        await rpc('billing_test_abort_promo_checkout', { p_account: accountId, p_operation: operationId, p_lease: claim.lease_token })
        const error = new Error('Stripe Test referral credit unavailable')
        error.code = credit?.result || 'credit_unavailable'
        throw error
      }
      if (credit.result === 'existing' && credit.session_id) {
        await rpc('billing_test_abort_promo_checkout', { p_account: accountId, p_operation: operationId, p_lease: claim.lease_token })
        const error = new Error('Stripe Test credit checkout requires reconciliation')
        error.code = 'reconciliation_required'
        throw error
      }
    }

    let stripeSessionCreateAttempted = false
    try {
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
    let couponId = null
    if (credit) {
      creditCouponId = credit.coupon_id || null
      if (!creditCouponId) {
        const stableCredit = crypto.createHash('sha256').update(`${accountId}:${operationId}:${credit.amount_cents}`).digest('hex')
        const coupon = await stripe.coupons.create({
          name: 'PreviCloud Test referral credit', duration: 'once', amount_off: credit.amount_cents, currency: 'eur',
          metadata: { pc_referral_credit_operation_id: operationId, pc_billing_mode: 'test' },
        }, { idempotencyKey: `pc-test-referral-credit-${stableCredit}` })
        if (!coupon?.id || coupon.livemode !== false || coupon.amount_off !== credit.amount_cents ||
            coupon.currency !== 'eur' || coupon.metadata?.pc_referral_credit_operation_id !== operationId || coupon.metadata?.pc_billing_mode !== 'test') {
          throw new Error('Stripe Test referral credit creation unavailable')
        }
        creditCouponId = coupon.id
        if (await rpc('billing_test_store_referral_credit_coupon', { p_account: accountId, p_operation: operationId, p_coupon: creditCouponId }) !== true) {
          throw new Error('Stripe Test referral credit persistence rejected')
        }
      }
    }
    if (promo) {
      couponId = promo.coupon_id || null
      if (!couponId) {
        const stablePromo = crypto.createHash('sha256').update(`${promo.promo_id}:${promo.discount_kind}:${promo.discount_value}:${promo.duration}:${promo.duration_months || ''}`).digest('hex')
        const couponArgs = {
          name: `PreviCloud Test ${promoCode}`,
          duration: promo.duration,
          ...(promo.discount_kind === 'percent' ? { percent_off: promo.discount_value } : { amount_off: promo.discount_value, currency: 'eur' }),
          ...(promo.duration === 'repeating' ? { duration_in_months: promo.duration_months } : {}),
          metadata: { pc_promo_id: promo.promo_id, pc_billing_mode: 'test' },
        }
        const coupon = await stripe.coupons.create(couponArgs, { idempotencyKey: `pc-test-promo-${stablePromo}` })
        if (!coupon?.id || coupon.livemode !== false || coupon.metadata?.pc_promo_id !== promo.promo_id || coupon.metadata?.pc_billing_mode !== 'test') {
          throw new Error('Stripe Test promotion creation unavailable')
        }
        couponId = coupon.id
        if (await rpc('billing_test_store_promo_coupon', { p_account: accountId, p_operation: operationId, p_coupon: couponId }) !== true) {
          throw new Error('Stripe Test promotion persistence rejected')
        }
      }
    }
    stripeSessionCreateAttempted = true
    const session = await stripe.checkout.sessions.create({
      customer: customerId,
      mode: 'subscription',
      line_items: [{ price: priceId(plan, period), quantity: 1 }],
      success_url: new URL('/dashboard/settings?billing=return', origin).href,
      cancel_url: new URL('/dashboard/settings?billing=cancelled', origin).href,
      ...((couponId || creditCouponId) ? { discounts: [{ coupon: couponId || creditCouponId }] } : {}),
      subscription_data: { metadata: { previcloud_account_id: accountId, pc_billing_mode: 'test', pc_checkout_operation_id: operationId } },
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
    if (promo && await rpc('billing_test_save_promo_checkout', { p_account: accountId, p_operation: operationId, p_session: session.id }) !== true) {
      throw new Error('Stripe Test promotion checkout persistence rejected')
    }
    if (credit && await rpc('billing_test_save_referral_credit_checkout', { p_account: accountId, p_operation: operationId,
      p_session: session.id, p_expires: new Date(session.expires_at * 1000).toISOString() }) !== true) {
      throw new Error('Stripe Test referral credit checkout persistence rejected')
    }
    return { url: session.url }
    } catch (error) {
      if (!stripeSessionCreateAttempted) {
        if (credit) await rpc('billing_test_release_referral_credit', { p_account: accountId, p_operation: operationId }).catch(() => {})
        if (promo) await rpc('billing_test_release_promo', { p_account: accountId, p_operation: operationId }).catch(() => {})
        await rpc('billing_test_abort_promo_checkout', { p_account: accountId, p_operation: operationId, p_lease: claim.lease_token }).catch(() => {})
      }
      throw error
    }
  }
  async function portal(accountId) {
    const customerId = await rpc('billing_test_customer', { p_account: accountId })
    if (!customerId) throw new Error('Stripe Test customer unavailable')
    await ownedCustomer(customerId, accountId)
    const configuration = await stripe.billingPortal.configurations.retrieve(portalConfigurationId, {
      expand: ['features.subscription_update.products'],
    })
    const subscriptionUpdate = configuration?.features?.subscription_update
    const portalPriceIds = (subscriptionUpdate?.products || []).flatMap((product) => product?.prices || [])
      .map((price) => typeof price === 'string' ? price : price?.id)
    if (!configuration || configuration.livemode !== false || configuration.active !== true ||
        configuration.features?.subscription_cancel?.enabled !== true ||
        configuration.features?.subscription_cancel?.mode !== 'at_period_end' ||
        subscriptionUpdate?.enabled !== true || !subscriptionUpdate.default_allowed_updates?.includes('price') ||
        Object.values(prices).some((priceId) => !portalPriceIds.includes(priceId))) {
      throw new Error('Stripe Test Portal must allow all plan prices and cancel subscriptions at period end')
    }
    const session = await stripe.billingPortal.sessions.create({
      customer: customerId, configuration: portalConfigurationId,
      return_url: new URL('/dashboard/settings', origin).href,
    })
    let portalUrl
    try { portalUrl = new URL(session.url) } catch { throw new Error('Stripe Test portal unavailable') }
    if (portalUrl.protocol !== 'https:' || portalUrl.hostname !== 'billing.stripe.com') {
      throw new Error('Stripe Test portal unavailable')
    }
    return { url: session.url }
  }
  return { checkout, portal, acceptsPromotions: true, acceptsReferralCredits: true }
}

module.exports = { createProductionTestBilling }
