const test = require('node:test')
const assert = require('node:assert/strict')
const { createAccountDeletionWorkflow } = require('../server/utils/accountDeletionWorkflow')

const accountId = '11111111-1111-4111-8111-111111111111'
const requestId = '22222222-2222-4222-8222-222222222222'

function fixture({ activeSubscription = false, storageRemoveFails = false, authFailsOnce = false, mode = null } = {}) {
  const calls = []
  let state = 'requested'
  let leaseNumber = 0
  let cancelled = false
  let authDeleteCount = 0
  let storageFailuresRemaining = storageRemoveFails ? 1 : 0
  const subscription = { id: 'sub_test_123', customer: 'cus_test_123', status: activeSubscription && !cancelled ? 'active' : 'canceled' }
  const db = { rpc: async (name, args) => {
    calls.push(['rpc', name, args])
    if (name === 'saas_account_deletion_request') return { data: [{ request_id: requestId, status: state, existing: true }], error: null }
    if (name === 'saas_account_deletion_claim') {
      if (state === 'blocked' || state === 'complete') return { data: [], error: null }
      return { data: [{ request_id: requestId, account_id: accountId, status: state, attempts: ++leaseNumber,
        lease_token: `lease-${leaseNumber}`, cancel_mode: null }], error: null }
    }
    if (name === 'saas_account_deletion_billing_context') return { data: [{
      customer_id: activeSubscription ? 'cus_test_123' : null,
      subscription_ids: activeSubscription ? ['sub_test_123'] : [],
      checkouts: [{ session_id: 'cs_test_123', state: 'open' }],
    }], error: null }
    if (name === 'saas_account_deletion_advance') { state = args.p_stage; return { data: true, error: null } }
    if (name === 'saas_account_deletion_block') { state = 'blocked'; return { data: true, error: null } }
    if (name === 'saas_account_deletion_release') return { data: true, error: null }
    if (name === 'saas_account_deletion_cleanup') {
      if (state !== 'database_pending') return { data: false, error: null }
      calls.push(['cleanup-db'])
      state = 'auth_pending'
      return { data: true, error: null }
    }
    if (name === 'saas_account_deletion_finish') { state = 'complete'; return { data: true, error: null } }
    return { data: false, error: null }
  } }
  const storage = { from: bucket => ({
    list: async prefix => ({ data: storageRemoveFails ? [{ id: 'object-id', name: 'file.pdf' }] : [], error: null }),
    remove: async files => {
      calls.push(['storage-remove', bucket, files])
      if (storageFailuresRemaining > 0) {
        storageFailuresRemaining--
        return { error: { message: 'transient Storage outage' } }
      }
      return { error: null }
    },
  }) }
  const stripe = {
    checkout: { sessions: {
      retrieve: async id => ({ id, status: 'open' }),
      expire: async (id, params, options) => { calls.push(['expire', id, options.idempotencyKey]); return { id, status: 'expired' } },
    } },
    subscriptions: {
      list: async () => ({ data: [subscription], has_more: false }),
      retrieve: async id => ({ ...subscription, id }),
      cancel: async (id, params, options) => {
        calls.push(['cancel', id, options.idempotencyKey])
        cancelled = true
        subscription.status = 'canceled'
        return subscription
      },
    },
  }
  const auth = { admin: { deleteUser: async () => {
    authDeleteCount++
    if (authFailsOnce && authDeleteCount === 1) return { error: { message: 'temporary Auth error', status: 503 } }
    calls.push(['auth-delete'])
    return { error: null }
  } } }
  const workflow = createAccountDeletionWorkflow({ db, stripe, storage, auth, stripeCancellationPolicy: mode })
  return { workflow, calls, state: () => state }
}

test('active Stripe subscription blocks pending deletion until an explicit cancellation policy exists', async () => {
  const f = fixture({ activeSubscription: true })
  await f.workflow.request(accountId)
  const result = await f.workflow.processRequest(requestId)
  assert.equal(result.status, 'blocked')
  assert.equal(result.code, 'stripe_cancellation_policy_required')
  assert.equal(f.state(), 'blocked')
  assert.equal(f.calls.some(call => call[0] === 'cancel' || call[0] === 'storage-remove' || call[0] === 'cleanup-db'), false)
})

test('approved Stripe cancellation is idempotent and a Storage retry resumes the recorded stage', async () => {
  const f = fixture({ activeSubscription: true, storageRemoveFails: true, mode: 'cancel_immediately' })
  const firstRequest = await f.workflow.request(accountId)
  const duplicateRequest = await f.workflow.request(accountId)
  assert.equal(firstRequest.requestId, duplicateRequest.requestId)
  const first = await f.workflow.processRequest(requestId)
  assert.equal(first.status, 'retrying')
  assert.equal(f.state(), 'storage_pending')
  assert.equal(f.calls.filter(call => call[0] === 'cancel').length, 1)

  const second = await f.workflow.processRequest(requestId)
  assert.equal(second.status, 'complete')
  assert.equal(f.state(), 'complete')
  assert.equal(f.calls.filter(call => call[0] === 'cancel').length, 1)
  assert.equal(f.calls.filter(call => call[0] === 'cleanup-db').length, 1)
  assert.equal(f.calls.filter(call => call[0] === 'auth-delete').length, 1)
})

test('Auth failure retries only the Auth stage after database cleanup has committed', async () => {
  const f = fixture({ authFailsOnce: true })
  await f.workflow.request(accountId)
  const first = await f.workflow.processRequest(requestId)
  assert.equal(first.status, 'retrying')
  assert.equal(f.state(), 'auth_pending')
  const second = await f.workflow.processRequest(requestId)
  assert.equal(second.status, 'complete')
  assert.equal(f.calls.filter(call => call[0] === 'cleanup-db').length, 1)
  assert.equal(f.calls.filter(call => call[0] === 'auth-delete').length, 1)
})
