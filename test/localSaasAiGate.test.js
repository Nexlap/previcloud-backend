const { test } = require('node:test')
const assert = require('node:assert/strict')
const { blockLocalAiWithoutEntitlement } = require('../server/utils/localSaasAiGate')

function response() {
  return {
    statusCode: null,
    body: null,
    status(code) { this.statusCode = code; return this },
    json(body) { this.body = body; return this },
  }
}

function storeWith(data, error = null) {
  return { rpc: (name, args) => {
    assert.equal(name, 'saas_effective_access')
    assert.deepEqual(args, { p_account: 'synthetic-account' })
    return { data, error, single: async () => ({ data, error }) }
  } }
}

test('local SaaS denies AI when canonical capability is false', async () => {
  const res = response()
  const blocked = await blockLocalAiWithoutEntitlement({
    supabase: storeWith({ profile_exists: true, status: 'active', plan: 'base', can_ai: false }),
    accountId: 'synthetic-account', res,
    env: { PC_ENVIRONMENT: 'local-test', PC_ENABLE_LOCAL_SAAS: 'true' },
  })
  assert.equal(blocked, true)
  assert.equal(res.statusCode, 403)
  assert.equal(res.body.code, 'ENTITLEMENT_REQUIRED')
})

test('local SaaS allows AI only when backend capability is true', async () => {
  const res = response()
  const blocked = await blockLocalAiWithoutEntitlement({
    supabase: storeWith({ profile_exists: true, status: 'active', plan: 'ai', can_ai: true }),
    accountId: 'synthetic-account', res,
    env: { PC_ENVIRONMENT: 'local-test', PC_ENABLE_LOCAL_SAAS: 'true' },
  })
  assert.equal(blocked, false)
  assert.equal(res.statusCode, null)
})

test('local SaaS fails closed when entitlement cannot be verified', async () => {
  const res = response()
  const blocked = await blockLocalAiWithoutEntitlement({
    supabase: storeWith(null, new Error('unavailable')),
    accountId: 'synthetic-account', res,
    env: { PC_ENVIRONMENT: 'local-test', PC_ENABLE_LOCAL_SAAS: 'true' },
  })
  assert.equal(blocked, true)
  assert.equal(res.statusCode, 503)
  assert.equal(res.body.code, 'ENTITLEMENT_UNAVAILABLE')
})

test('the test gate is inactive outside local SaaS mode', async () => {
  const res = response()
  const blocked = await blockLocalAiWithoutEntitlement({
    supabase: { rpc() { throw new Error('must not be queried') } },
    accountId: 'synthetic-account', res,
    env: { PC_ENVIRONMENT: 'production', PC_ENABLE_LOCAL_SAAS: 'false' },
  })
  assert.equal(blocked, false)
  assert.equal(res.statusCode, null)
})
