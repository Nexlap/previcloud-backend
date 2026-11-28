function createBillingStore(supabase) {
  async function rpc(name, args) {
    const { data, error } = await supabase.rpc(name, args)
    if (error) throw new Error('Billing store unavailable')
    return data
  }
  return {
    async withCheckoutLock(accountId, operationId, plan, run) {
      const claim = await rpc('billing_test_claim', { p_account: accountId, p_operation: operationId, p_plan: plan })
      if (claim?.result === 'existing') return run({ sessionId: claim.session_id, customerId: claim.customer_id })
      if (claim?.result !== 'claimed') {
        const error = new Error('Checkout unavailable')
        error.code = claim?.result || 'unavailable'
        throw error
      }
      return run({ customerId: claim.customer_id, leaseToken: claim.lease_token,
        customerKey: claim.customer_key, checkoutKey: claim.checkout_key })
    },
    async bindCustomer(accountId, operationId, token, customerId) {
      const result = await rpc('billing_test_bind_customer', { p_account: accountId, p_operation: operationId, p_token: token, p_customer: customerId })
      if (result !== true) throw new Error('Customer binding rejected')
    },
    async saveCheckout(accountId, operationId, token, sessionId, expiresAt) {
      if (!Number.isFinite(expiresAt)) throw new Error('Checkout expiration unavailable')
      const result = await rpc('billing_test_save_checkout', {
        p_account: accountId, p_operation: operationId, p_token: token, p_session: sessionId,
        p_expires: new Date(expiresAt * 1000).toISOString(),
      })
      if (result !== true) throw new Error('Checkout storage rejected')
    },
    customerForAccount(accountId) {
      return rpc('billing_test_customer', { p_account: accountId })
    },
  }
}

module.exports = { createBillingStore }
