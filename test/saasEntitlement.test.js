const { test } = require('node:test')
const assert = require('node:assert/strict')
const { resolveEntitlement, requireEntitlement } = require('../server/utils/saasEntitlement')

const start = Date.parse('2026-11-01T10:00:00Z')
const end = Date.parse('2026-11-15T10:00:00Z')
const trial = { startedAt: start, endsAt: end }

test('trial UTC attivo e scadenza esatta nella stessa sessione', () => {
  assert.deepEqual(resolveEntitlement({ trial, now: start }), {
    status: 'trialing', plan: null, write: true, ai: true,
  })
  assert.equal(resolveEntitlement({ trial, now: end - 1 }).write, true)
  assert.deepEqual(resolveEntitlement({ trial, now: end }), {
    status: 'expired', plan: null, write: false, ai: false,
  })
})

test('simulazione proiezioni verificate: rinnovo, riattivazione, upgrade e downgrade', () => {
  const state = (plan, status, paidThrough, now) =>
    resolveEntitlement({ subscription: { plan, status, paidThrough }, now })
  assert.equal(state('base', 'active', end, end).status, 'expired')
  assert.equal(state('base', 'active', end + 1000, end).write, true)
  assert.equal(state('ai', 'active', end + 1000, end).ai, true)
  assert.equal(state('base', 'active', end + 1000, end).ai, false)
  assert.equal(state('base', 'canceled', end + 1000, end).write, true)
  assert.equal(state('base', 'canceled', end + 1000, end + 1000).write, false)
})

test('simulazione mancato pagamento, stato revocato e dati non verificabili', () => {
  for (const status of ['past_due', 'revoked', 'expired', 'invalid']) {
    const access = resolveEntitlement({
      trial, subscription: { plan: 'ai', status, paidThrough: end }, now: start,
    })
    assert.equal(access.write, false)
    assert.equal(access.ai, false)
  }
  assert.equal(resolveEntitlement({ trial, now: NaN }).status, 'unknown')
  assert.equal(resolveEntitlement({ trial: { ...trial, endsAt: null }, now: start }).status, 'unknown')
})

test('grace period di 72 ore: Base e AI secondo la policy, poi scadenza senza webhook', () => {
  const hour = 60 * 60 * 1000
  const firstPaidAt = start - 30 * 24 * hour
  const graceStartedAt = start
  const graceEndsAt = graceStartedAt + 72 * hour
  const subscription = (plan) => ({
    plan, status: 'past_due', paidThrough: graceEndsAt + 30 * 24 * hour,
    firstPaidAt, graceStartedAt, graceEndsAt,
  })

  for (const elapsedHours of [0, 24, 48, 71]) {
    const base = resolveEntitlement({ subscription: subscription('base'), now: start + elapsedHours * hour })
    assert.deepEqual(base, { status: 'payment_grace', plan: 'base', write: true, ai: false })
    const ai = resolveEntitlement({ subscription: subscription('ai'), now: start + elapsedHours * hour })
    assert.deepEqual(ai, { status: 'payment_grace', plan: 'ai', write: true, ai: false })
  }

  for (const elapsedHours of [72, 73]) {
    for (const plan of ['base', 'ai']) {
      assert.deepEqual(resolveEntitlement({ subscription: subscription(plan), now: start + elapsedHours * hour }), {
        status: 'expired', plan: null, write: false, ai: false,
      })
    }
  }
})

test('primo pagamento fallito senza pagamento precedente non ottiene grace; pagamento recuperato ripristina AI', () => {
  const hour = 60 * 60 * 1000
  const grace = {
    plan: 'ai', status: 'past_due', paidThrough: end,
    firstPaidAt: NaN, graceStartedAt: start, graceEndsAt: start + 72 * hour,
  }
  assert.deepEqual(resolveEntitlement({ subscription: grace, now: start + hour }), {
    status: 'past_due', plan: null, write: false, ai: false,
  })

  assert.deepEqual(resolveEntitlement({
    subscription: { plan: 'ai', status: 'active', paidThrough: end + hour }, now: start,
  }), { status: 'active', plan: 'ai', write: true, ai: true })
})

test('il gate usa solo l’identità verificata e distingue diniego da indisponibilità', async () => {
  let loadedId
  let nextCalls = 0
  const req = { body: { accountId: 'untrusted', plan: 'ai', status: 'active' } }
  const res = {
    status(code) { this.code = code; return this },
    json(body) { this.body = body; return this },
  }
  const run = (capability, loadEntitlement) => requireEntitlement({
    capability, loadEntitlement,
    verifyUser: async () => ({ id: 'verified-account' }),
  })(req, res, () => { nextCalls++ })

  await run('ai', async (id) => {
    loadedId = id
    return resolveEntitlement({
      subscription: { plan: 'base', status: 'active', paidThrough: end }, now: start,
    })
  })
  assert.equal(loadedId, 'verified-account')
  assert.equal(res.code, 403)
  await run('write', async () => resolveEntitlement({ now: start }))
  assert.equal(res.code, 403)
  await run('write', async () => { throw new Error('storage unavailable') })
  assert.equal(res.code, 503)
  assert.equal(nextCalls, 0)
  await run('ai', async () => resolveEntitlement({ trial, now: start }))
  assert.equal(nextCalls, 1)
})
