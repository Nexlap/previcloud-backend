const test = require('node:test')
const assert = require('node:assert/strict')
const {
  assertExternalServiceAllowed,
  assertLocalTestConfiguration,
  assertLocalTestSupabaseTarget,
  assertTestStripeKey,
} = require('../server/utils/localTestSafety')

test('local-test accepts only a loopback Supabase URL', () => {
  assert.doesNotThrow(() => assertLocalTestConfiguration({
    PC_ENVIRONMENT: 'local-test',
    SUPABASE_URL: 'http://127.0.0.1:54321',
    STRIPE_SECRET_KEY: 'sk_test_placeholder',
  }))

  assert.throws(
    () => assertLocalTestSupabaseTarget('https://example.supabase.co', { PC_ENVIRONMENT: 'local-test' }),
    /non locale/,
  )
})

test('local-test rejects live Stripe keys and accepts test prefixes', () => {
  assert.throws(
    () => assertTestStripeKey('sk_live_placeholder', { PC_ENVIRONMENT: 'local-test' }),
    /modalità test/,
  )
  assert.doesNotThrow(() => assertTestStripeKey('sk_test_placeholder', { PC_ENVIRONMENT: 'local-test' }))
  assert.doesNotThrow(() => assertTestStripeKey('sk_live_placeholder', { PC_ENVIRONMENT: 'production' }))
})

test('local-test blocks paid services unless AI is explicitly authorized', () => {
  for (const service of ['email', 'push', 'cron']) {
    assert.throws(
      () => assertExternalServiceAllowed(service, { PC_ENVIRONMENT: 'local-test' }),
      /disabilitato in local-test/,
    )
  }
  assert.throws(
    () => assertExternalServiceAllowed('ai', { PC_ENVIRONMENT: 'local-test' }),
    /disabilitato in local-test/,
  )
  assert.doesNotThrow(() => assertExternalServiceAllowed('ai', {
    PC_ENVIRONMENT: 'local-test',
    PC_ALLOW_PAID_AI_TESTS: 'true',
  }))
  assert.doesNotThrow(() => assertExternalServiceAllowed('email', { PC_ENVIRONMENT: 'production' }))
})
