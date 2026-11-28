const test = require('node:test')
const assert = require('node:assert/strict')
const {
  AUTHORIZED_EVENTS, parseArgs, stableUuid, verifyApprovedEvent,
} = require('../tools/stripe-billing-recover-test-event')

const eventId = 'evt_1UgaG6JopfsbaQZummSEoBWN'
const customer = 'cus_Vi0AB4mujqanOD'
const subscription = 'sub_1UgaG4JopfsbaQZuzkPmDVQS'

test('recovery defaults to dry-run and only accepts explicitly authorized event IDs', () => {
  assert.equal(parseArgs(['--event', eventId]).apply, false)
  assert.throws(() => parseArgs(['--event', 'evt_other']), /Usage/)
  assert.throws(() => parseArgs(['--event', eventId, '--surprise']), /Unsupported/)
})

test('recovery IDs are deterministic and distinct by purpose', () => {
  assert.equal(stableUuid(`recovery:${eventId}`), stableUuid(`recovery:${eventId}`))
  assert.notEqual(stableUuid(`recovery:${eventId}`), stableUuid(`operation:${eventId}`))
})

test('only the exact original non-live Stripe event and synthetic mapping are accepted', () => {
  const good = {
    id: eventId, type: AUTHORIZED_EVENTS.get(eventId), livemode: false, created: 1795828615,
    data: { object: { customer, subscription } },
  }
  assert.deepEqual(verifyApprovedEvent(good, eventId), { subscriptionId: subscription, customerId: customer })
  assert.throws(() => verifyApprovedEvent({ ...good, livemode: true }, eventId), /identity\/type\/livemode/)
  assert.throws(() => verifyApprovedEvent({ ...good, type: 'customer.created' }, eventId), /identity\/type\/livemode/)
  assert.throws(() => verifyApprovedEvent({ ...good, data: { object: { customer: 'cus_other', subscription } } }, eventId), /synthetic subscription\/customer/)
  assert.throws(() => verifyApprovedEvent({ ...good, data: { object: { customer, subscription: 'sub_other' } } }, eventId), /synthetic subscription\/customer/)
})

test('invoice events accept either Stripe subscription reference representation', () => {
  const invoiceEventId = 'evt_1UgaG6JopfsbaQZuTHkb4f19'
  const invoiceEvent = {
    id: invoiceEventId, type: AUTHORIZED_EVENTS.get(invoiceEventId), livemode: false, created: 1795828615,
    data: { object: { customer, parent: { subscription_details: { subscription } } } },
  }
  assert.equal(verifyApprovedEvent(invoiceEvent, invoiceEventId).subscriptionId, subscription)
})
