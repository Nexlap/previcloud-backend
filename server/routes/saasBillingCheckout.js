const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const promoCode = /^[A-Z0-9][A-Z0-9_-]{2,31}$/

function mountSaasBillingCheckout(router, { verifyUser, billingService }) {
  router.post('/api/saas/billing/checkout', async (req, res) => {
    try {
      const user = await verifyUser(req, res)
      if (!user) return
      const body = req.body || {}
      const period = body.billingPeriod || 'monthly'
      const promo = body.promoCode == null ? null : body.promoCode
      const useReferralCredit = body.useReferralCredit === true
      if (!billingService || Object.keys(body).some((key) => !['plan', 'operationId', 'billingPeriod', 'promoCode', 'useReferralCredit'].includes(key)) ||
          (promo != null && (typeof promo !== 'string' || !promoCode.test(promo.trim().toUpperCase()) || billingService.acceptsPromotions !== true)) ||
          (body.useReferralCredit != null && (typeof body.useReferralCredit !== 'boolean' || (useReferralCredit && billingService.acceptsReferralCredits !== true))) ||
          (useReferralCredit && promo != null) || !['base', 'ai'].includes(body.plan) ||
          !['monthly', 'annual'].includes(period) || !uuid.test(body.operationId || '')) {
        return res.status(billingService ? 400 : 503).json({ code: billingService ? 'INVALID_CHECKOUT' : 'BILLING_UNAVAILABLE' })
      }
      const result = await billingService.checkout(user.id, body.plan, period, body.operationId,
        promo == null ? null : promo.trim().toUpperCase(), useReferralCredit)
      return res.json(result)
    } catch (error) {
      if (['busy', 'conflict', 'checkout_exists', 'active_contract', 'reconciliation_required', 'price_unconfigured', 'operation_closed'].includes(error.code)) {
        return res.status(409).json({ code: error.code })
      }
      return res.status(503).json({ code: 'BILLING_UNAVAILABLE' })
    }
  })
  return router
}

module.exports = { mountSaasBillingCheckout }
