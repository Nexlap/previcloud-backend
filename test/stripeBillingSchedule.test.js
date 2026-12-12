const { test } = require('node:test')
const assert = require('node:assert/strict')
const { getUpcomingPlanChange } = require('../server/utils/stripeBillingSchedule')

const prices = { base: 'price_base', ai: 'price_ai' }
const schedule = {
  id: 'sub_sched_test', status: 'active', subscription: 'sub_test',
  current_phase: { start_date: 100, end_date: 200 },
  phases: [
    { start_date: 100, end_date: 200, items: [{ price: 'price_ai', quantity: 1 }] },
    { start_date: 200, end_date: 201, items: [{ price: 'price_base', quantity: 1 }] },
  ],
}

test('reports a verified next phase and exact effective timestamp', () => {
  assert.deepEqual(getUpcomingPlanChange({ schedule, subscriptionId: 'sub_test', currentPlan: 'ai', prices }), {
    plan: 'base', effectiveAt: new Date(200_000).toISOString(),
  })
})

test('does not report absent, stale, mismatched or unknown schedule phases', () => {
  assert.equal(getUpcomingPlanChange({ schedule: null, subscriptionId: 'sub_test', currentPlan: 'ai', prices }), null)
  assert.equal(getUpcomingPlanChange({ schedule, subscriptionId: 'sub_other', currentPlan: 'ai', prices }), null)
  assert.equal(getUpcomingPlanChange({ schedule: { ...schedule, status: 'released' }, subscriptionId: 'sub_test', currentPlan: 'ai', prices }), null)
  assert.equal(getUpcomingPlanChange({ schedule: { ...schedule, phases: [schedule.phases[0], { ...schedule.phases[1], items: [{ price: 'price_unknown', quantity: 1 }] }] }, subscriptionId: 'sub_test', currentPlan: 'ai', prices }), null)
  assert.equal(getUpcomingPlanChange({ schedule, subscriptionId: 'sub_test', currentPlan: 'base', prices }), null)
})

test('does not infer a simple change from a multi-item or multi-quantity phase', () => {
  const multiItem = { ...schedule, phases: [schedule.phases[0], { ...schedule.phases[1], items: [{ price: 'price_base', quantity: 1 }, { price: 'price_ai', quantity: 1 }] }] }
  const multiQuantity = { ...schedule, phases: [schedule.phases[0], { ...schedule.phases[1], items: [{ price: 'price_base', quantity: 2 }] }] }
  assert.equal(getUpcomingPlanChange({ schedule: multiItem, subscriptionId: 'sub_test', currentPlan: 'ai', prices }), null)
  assert.equal(getUpcomingPlanChange({ schedule: multiQuantity, subscriptionId: 'sub_test', currentPlan: 'ai', prices }), null)
})
