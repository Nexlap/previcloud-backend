const test = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const express = require('express')
const cors = require('cors')
const { createSaasGrowthRouter } = require('../server/routes/saasGrowth')
const { createCorsOptions } = require('../server/corsPolicy')

const userId = '00000000-0000-4000-8000-000000000001'
function send(url, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(url)
    const request = http.request({ hostname: target.hostname, port: target.port, path: target.pathname + target.search, method, headers }, (response) => {
      let payload = ''
      response.setEncoding('utf8'); response.on('data', (chunk) => { payload += chunk })
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, json: () => payload ? JSON.parse(payload) : {} }))
    })
    request.on('error', reject)
    if (body) request.write(body)
    request.end()
  })
}
async function requestServer({ db, verifyUser, isAdmin, stripeTestClientFactory }, run) {
  const app = express(); app.use(express.json()); app.use(createSaasGrowthRouter({ db, verifyUser, isAdmin, stripeTestClientFactory, publicOrigin: 'https://previcloud.it' }))
  const server = http.createServer(app)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try { await run(`http://127.0.0.1:${server.address().port}`) } finally { await new Promise((resolve) => server.close(resolve)) }
}

test('signup referral claim hashes identity and returns only an opaque token', async () => {
  let args
  const db = { rpc: async (_name, value) => { args = value; return { data: 'prepared', error: null } } }
  await requestServer({ db, verifyUser: async () => null }, async (base) => {
    const response = await send(`${base}/api/saas/referrals/signup-claim`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: ' New.User@Example.com ', code: 'A1B2C3D4E5F60708' }) })
    assert.equal(response.status, 200)
    const result = response.json()
    assert.match(result.claimToken, /^[A-Za-z0-9_-]{40,}$/)
    assert.equal(JSON.stringify(result).includes('new.user@example.com'), false)
    assert.equal(args.p_email, 'new.user@example.com')
    assert.match(args.p_email_hash, /^[a-f0-9]{64}$/)
    assert.match(args.p_token_hash, /^[a-f0-9]{64}$/)
    assert.notEqual(args.p_token_hash, result.claimToken)
  })
})

test('admin promo API denies ordinary accounts before calling administrative RPCs', async () => {
  let rpcCount = 0
  const db = {
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { is_admin: false }, error: null }) }) }) }),
    rpc: async () => { rpcCount++; return { data: [], error: null } },
  }
  await requestServer({ db, verifyUser: async () => ({ id: userId }) }, async (base) => {
    const response = await send(`${base}/api/saas/admin/promotions`, { headers: { authorization: 'Bearer fixture' } })
    assert.equal(response.status, 403)
    assert.equal(response.json().code, 'ADMIN_REQUIRED')
    assert.equal(rpcCount, 0)
  })
})

test('the control-center dashboard denies non-admin users before reading admin RPCs', async () => {
  let rpcCount = 0
  const db = {
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { is_admin: false }, error: null }) }) }) }),
    rpc: async () => { rpcCount++; return { data: {}, error: null } },
  }
  await requestServer({ db, verifyUser: async () => ({ id: userId }) }, async (base) => {
    const response = await send(`${base}/api/saas/admin/dashboard`, { headers: { authorization: 'Bearer fixture' } })
    assert.equal(response.status, 403)
    assert.equal(response.json().code, 'ADMIN_REQUIRED')
    assert.equal(rpcCount, 0)
  })
})

test('admin promotion creation validates server input and maps Pro to database ai', async () => {
  let args
  const db = {
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { is_admin: true }, error: null }) }) }) }),
    rpc: async (name, value) => { assert.equal(name, 'saas_admin_promo_create'); args = value; return { data: { result: 'created', id: '00000000-0000-4000-8000-000000000002' }, error: null } },
  }
  await requestServer({ db, verifyUser: async () => ({ id: userId }) }, async (base) => {
    const response = await send(`${base}/api/saas/admin/promotions`, { method: 'POST', headers: { authorization: 'Bearer fixture', 'content-type': 'application/json' },
      body: JSON.stringify({ code: 'promo_2026', discountKind: 'percent', discountValue: 20, plans: ['base', 'pro'], periods: ['monthly', 'annual'], duration: 'once', perUserLimit: 1 }) })
    assert.equal(response.status, 201)
    assert.deepEqual(args.p_plans, ['base', 'ai'])
    assert.deepEqual(args.p_periods, ['monthly', 'annual'])
    assert.equal(args.p_discount_value, 20)
    assert.equal(args.p_duration, 'once')
  })
})

test('only an authenticated administrator can activate a promotion through the backend RPC', async () => {
  let call
  const db = {
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { is_admin: true }, error: null }) }) }) }),
    rpc: async (name, args) => { call = { name, args }; return { data: 'ok', error: null } },
  }
  await requestServer({ db, verifyUser: async () => ({ id: userId }) }, async (base) => {
    const response = await send(`${base}/api/saas/admin/promotions/00000000-0000-4000-8000-000000000002/status`, {
      method: 'PATCH', headers: { authorization: 'Bearer fixture', 'content-type': 'application/json' }, body: JSON.stringify({ status: 'active' }),
    })
    assert.equal(response.status, 200)
    assert.equal(call.name, 'saas_admin_promo_set_status')
    assert.equal(call.args.p_actor, userId)
    assert.equal(call.args.p_status, 'active')
  })
})

test('production CORS preflight allows the admin PATCH request from previcloud.it', async () => {
  const app = express()
  app.use(cors(createCorsOptions(() => false)))
  const server = http.createServer(app)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const response = await send(`http://127.0.0.1:${server.address().port}/api/saas/admin/promotions/00000000-0000-4000-8000-000000000002/status`, {
      method: 'OPTIONS', headers: {
        Origin: 'https://previcloud.it',
        'Access-Control-Request-Method': 'PATCH',
        'Access-Control-Request-Headers': 'authorization,content-type,idempotency-key',
      },
    })
    assert.equal(response.status, 204)
    assert.equal(response.headers['access-control-allow-origin'], 'https://previcloud.it')
    assert.match(response.headers['access-control-allow-methods'], /PATCH/)
    assert.match(response.headers['access-control-allow-headers'], /authorization/i)
    assert.match(response.headers['access-control-allow-headers'], /content-type/i)
    assert.match(response.headers['access-control-allow-headers'], /idempotency-key/i)
  } finally { await new Promise((resolve) => server.close(resolve)) }
})

test('administrator promotion lifecycle supports create, activate, disable and terminal revoke without Billing flags', async () => {
  const calls = []
  const db = {
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { is_admin: true }, error: null }) }) }) }),
    rpc: async (name, args) => {
      calls.push({ name, args })
      return { data: name === 'saas_admin_promo_create' ? { result: 'created', id: '00000000-0000-4000-8000-000000000002' } : 'ok', error: null }
    },
  }
  const previous = {
    PC_ENVIRONMENT: process.env.PC_ENVIRONMENT,
    PC_ENABLE_PRODUCTION_SAAS: process.env.PC_ENABLE_PRODUCTION_SAAS,
    PC_ENABLE_PRODUCTION_STRIPE_BILLING: process.env.PC_ENABLE_PRODUCTION_STRIPE_BILLING,
    PC_ENABLE_PRODUCTION_BILLING_TEST: process.env.PC_ENABLE_PRODUCTION_BILLING_TEST,
    PC_ENABLE_BILLING_TEST_WORKER: process.env.PC_ENABLE_BILLING_TEST_WORKER,
    PC_ENABLE_PRODUCTION_SAAS_GATES: process.env.PC_ENABLE_PRODUCTION_SAAS_GATES,
  }
  process.env.PC_ENVIRONMENT = 'production'
  process.env.PC_ENABLE_PRODUCTION_SAAS = 'true'
  delete process.env.PC_ENABLE_PRODUCTION_STRIPE_BILLING
  delete process.env.PC_ENABLE_PRODUCTION_BILLING_TEST
  delete process.env.PC_ENABLE_BILLING_TEST_WORKER
  delete process.env.PC_ENABLE_PRODUCTION_SAAS_GATES
  try {
    await requestServer({ db, verifyUser: async () => ({ id: userId }) }, async (base) => {
      const create = await send(`${base}/api/saas/admin/promotions`, { method: 'POST', headers: { authorization: 'Bearer fixture', 'content-type': 'application/json' },
        body: JSON.stringify({ code: 'PROMO_FIX', discountKind: 'fixed', discountValue: 500, plans: ['base'], periods: ['annual'], duration: 'once', perUserLimit: 1 }) })
      assert.equal(create.status, 201)
      for (const status of ['active', 'disabled', 'revoked']) {
        const response = await send(`${base}/api/saas/admin/promotions/00000000-0000-4000-8000-000000000002/status`, {
          method: 'PATCH', headers: { authorization: 'Bearer fixture', 'content-type': 'application/json' }, body: JSON.stringify({ status }),
        })
        assert.equal(response.status, 200, `${status} must work with Billing flags disabled`)
      }
    })
    assert.deepEqual(calls.map((call) => call.name), ['saas_admin_promo_create', 'saas_admin_promo_set_status', 'saas_admin_promo_set_status', 'saas_admin_promo_set_status'])
    assert.deepEqual(calls.slice(1).map((call) => call.args.p_status), ['active', 'disabled', 'revoked'])
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value
    }
  }
})

test('Test subscription cancellation uses only a test Stripe resource and records the action idempotently', async () => {
  const oldFlag = process.env.PC_ENABLE_PRODUCTION_BILLING_TEST
  const oldKey = process.env.STRIPE_BILLING_TEST_SECRET_KEY
  process.env.PC_ENABLE_PRODUCTION_BILLING_TEST = 'true'
  process.env.STRIPE_BILLING_TEST_SECRET_KEY = 'sk_test_fixture'
  const calls = []
  const db = {
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { is_admin: true }, error: null }) }) }) }),
    rpc: async (name, args) => {
      calls.push({ name, args })
      if (name === 'saas_admin_begin_test_subscription_action') return { data: { result: 'ready', account_id: userId, customer_id: 'cus_fixture', period_end: '2027-01-01T00:00:00Z' }, error: null }
      if (name === 'saas_admin_complete_test_subscription_action') return { data: 'ok', error: null }
      throw new Error('unexpected RPC')
    },
  }
  const stripeCalls = []
  try {
    await requestServer({ db, verifyUser: async () => ({ id: userId }), isAdmin: async () => true,
      stripeTestClientFactory: async (key) => {
        assert.match(key, /^sk_test_/)
        return { subscriptions: {
          retrieve: async (id) => { stripeCalls.push(['retrieve', id]); return { id, customer: 'cus_fixture', livemode: false, status: 'active', current_period_end: 1800000000 } },
          update: async (id, value, options) => { stripeCalls.push(['update', id, value, options]); return { id, customer: 'cus_fixture', livemode: false, cancel_at_period_end: value.cancel_at_period_end, current_period_end: 1800000000 } },
        } }
      } }, async (base) => {
      const response = await send(`${base}/api/saas/admin/subscriptions/sub_fixture/test-cancellation`, {
        method: 'POST', headers: { authorization: 'Bearer fixture', 'content-type': 'application/json' },
        body: JSON.stringify({ operationId: '00000000-0000-4000-8000-000000000003', cancelAtPeriodEnd: true, reason: 'richiesta amministrativa verificata' }),
      })
      assert.equal(response.status, 200)
      assert.equal(response.json().cancelAtPeriodEnd, true)
      assert.deepEqual(stripeCalls.map((call) => call[0]), ['retrieve','update'])
      assert.equal(stripeCalls[1][3].idempotencyKey, 'pc-admin-cancel-00000000-0000-4000-8000-000000000003')
      assert.deepEqual(calls.map((call) => call.name), ['saas_admin_begin_test_subscription_action','saas_admin_complete_test_subscription_action'])
    })
  } finally {
    if (oldFlag === undefined) delete process.env.PC_ENABLE_PRODUCTION_BILLING_TEST; else process.env.PC_ENABLE_PRODUCTION_BILLING_TEST = oldFlag
    if (oldKey === undefined) delete process.env.STRIPE_BILLING_TEST_SECRET_KEY; else process.env.STRIPE_BILLING_TEST_SECRET_KEY = oldKey
  }
})

test('Test subscription cancellation rejects a Live Stripe object without updating it', async () => {
  const oldFlag = process.env.PC_ENABLE_PRODUCTION_BILLING_TEST
  const oldKey = process.env.STRIPE_BILLING_TEST_SECRET_KEY
  process.env.PC_ENABLE_PRODUCTION_BILLING_TEST = 'true'
  process.env.STRIPE_BILLING_TEST_SECRET_KEY = 'sk_test_fixture'
  let updateCount = 0
  const db = {
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { is_admin: true }, error: null }) }) }) }),
    rpc: async (name) => ({ data: name === 'saas_admin_begin_test_subscription_action'
      ? { result: 'ready', account_id: userId, customer_id: 'cus_fixture', period_end: '2027-01-01T00:00:00Z' } : 'ok', error: null }),
  }
  try {
    await requestServer({ db, verifyUser: async () => ({ id: userId }), isAdmin: async () => true,
      stripeTestClientFactory: async () => ({ subscriptions: {
        retrieve: async (id) => ({ id, customer: 'cus_fixture', livemode: true, status: 'active' }),
        update: async () => { updateCount++; throw new Error('must not update') },
      } }) }, async (base) => {
      const response = await send(`${base}/api/saas/admin/subscriptions/sub_fixture/test-cancellation`, {
        method: 'POST', headers: { authorization: 'Bearer fixture', 'content-type': 'application/json' },
        body: JSON.stringify({ operationId: '00000000-0000-4000-8000-000000000004', cancelAtPeriodEnd: true, reason: 'test' }),
      })
      assert.equal(response.status, 409)
      assert.equal(response.json().code, 'STRIPE_TEST_SUBSCRIPTION_IDENTITY_MISMATCH')
      assert.equal(updateCount, 0)
    })
  } finally {
    if (oldFlag === undefined) delete process.env.PC_ENABLE_PRODUCTION_BILLING_TEST; else process.env.PC_ENABLE_PRODUCTION_BILLING_TEST = oldFlag
    if (oldKey === undefined) delete process.env.STRIPE_BILLING_TEST_SECRET_KEY; else process.env.STRIPE_BILLING_TEST_SECRET_KEY = oldKey
  }
})

test('the approved referral award rule cannot be changed through the administrator API', async () => {
  let rpcCount = 0
  const db = {
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { is_admin: true }, error: null }) }) }) }),
    rpc: async () => { rpcCount++; return { data: null, error: null } },
  }
  await requestServer({ db, verifyUser: async () => ({ id: userId }) }, async (base) => {
    const response = await send(`${base}/api/saas/admin/referrals/reward-config`, {
      method: 'PUT', headers: { authorization: 'Bearer fixture', 'content-type': 'application/json' }, body: JSON.stringify({ value: 500 }),
    })
    assert.equal(response.status, 404)
    assert.equal(rpcCount, 0)
  })
})
