const { test } = require('node:test')
const assert = require('node:assert/strict')
const { verifyBillingSnapshot } = require('../server/utils/stripeBillingReconcile')

function fixture() {
  return {
    id: 'sub_example', livemode: false, customer: 'cus_example', status: 'active',
    latest_invoice: 'in_example', cancel_at_period_end: false,
    items: { data: [{ quantity: 1, current_period_start: 100, current_period_end: 200,
      price: { id: 'price_base', livemode: false, currency: 'eur', unit_amount: 399,
        recurring: { interval: 'month', interval_count: 1 } } }] },
  }
}
function inputs(subscription) {
  return {
    subscriptionId: 'sub_example', prices: { base: 'price_base', ai: 'price_ai' },
    lookupAccount: async (customer) => customer === 'cus_example' ? 'account-a' : null,
    provider: {
      retrieveSubscription: async () => subscription,
      retrieveInvoice: async () => ({ livemode: false, customer: 'cus_example', status: 'paid', paid: true, paid_out_of_band: false,
        parent: { subscription_details: { subscription: 'sub_example' } } }),
    },
  }
}

test('maps a verified provider subscription using the server-side Customer binding', async () => {
  const result = await verifyBillingSnapshot(inputs(fixture()))
  assert.equal(result.accountId, 'account-a')
  assert.equal(result.plan, 'base')
  assert.equal(result.status, 'active')
})

test('rejects foreign Customer, live mode, unknown price and unpaid invoice', async () => {
  for (const change of [
    (s) => { s.customer = 'cus_foreign' },
    (s) => { s.livemode = true },
    (s) => { s.items.data[0].price.id = 'price_unknown' },
  ]) {
    const s = fixture()
    change(s)
    await assert.rejects(() => verifyBillingSnapshot(inputs(s)))
  }
  const setup = inputs(fixture())
  setup.provider.retrieveInvoice = async () => ({ livemode: false, customer: 'cus_example', status: 'open', paid: false })
  await assert.rejects(() => verifyBillingSnapshot(setup), /unverified/)
})

test('rejects invoices marked paid out of band and incomplete payment evidence', async () => {
  const setup = inputs(fixture())
  setup.provider.retrieveInvoice = async () => ({ livemode: false, customer: 'cus_example', status: 'paid', paid: true,
    paid_out_of_band: true, parent: { subscription_details: { subscription: 'sub_example' } } })
  await assert.rejects(() => verifyBillingSnapshot(setup), /unverified/)
  setup.provider.retrieveInvoice = async () => ({ livemode: false, customer: 'cus_example', status: 'paid', paid: true,
    parent: { subscription_details: { subscription: 'sub_example' } } })
  await assert.rejects(() => verifyBillingSnapshot(setup), /unverified/)
})

test('preserves paid access until cancellation period ends and denies past-due state', async () => {
  const canceled = fixture()
  canceled.cancel_at_period_end = true
  assert.equal((await verifyBillingSnapshot(inputs(canceled))).status, 'canceled')
  const due = fixture()
  due.status = 'past_due'
  assert.equal((await verifyBillingSnapshot(inputs(due))).status, 'past_due')
})
