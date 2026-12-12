'use strict'

const RETRYABLE_STAGES = new Set(['requested', 'storage_pending', 'database_pending', 'auth_pending'])
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

function firstRow(data) { return Array.isArray(data) ? data[0] || null : data || null }

function createAccountDeletionWorkflow({ db, stripe, storage, auth, stripeCancellationPolicy = null }) {
  if (!db?.rpc || !storage?.from || !auth?.admin) throw new Error('Account deletion dependencies unavailable')

  async function rpc(name, args) {
    const result = await db.rpc(name, args)
    if (result?.error) {
      const error = new Error(`Account deletion store unavailable: ${name}`)
      error.cause = result.error
      throw error
    }
    return result?.data
  }

  async function request(accountId) {
    if (!UUID.test(accountId || '')) throw new Error('Invalid account id')
    const row = firstRow(await rpc('saas_account_deletion_request', { p_account: accountId }))
    if (!row?.request_id || !row?.status) throw new Error('Account deletion request was not persisted')
    return { requestId: row.request_id, status: row.status, existing: row.existing === true }
  }

  async function listFiles(bucket, accountId) {
    const files = []
    async function walk(prefix, depth = 0) {
      if (depth > 32) throw new Error('Storage folder nesting limit exceeded')
      let offset = 0
      while (true) {
        const { data, error } = await storage.from(bucket).list(prefix, { limit: 1000, offset })
        if (error || !Array.isArray(data)) throw new Error(`Storage listing failed: ${bucket}`)
        for (const item of data) {
          const key = prefix ? `${prefix}/${item.name}` : item.name
          if (item.id) files.push(key)
          else await walk(key, depth + 1)
        }
        if (data.length < 1000) break
        offset += data.length
      }
    }
    await walk(accountId)
    return files
  }

  async function cleanupStorage(accountId) {
    const buckets = ['preventivi-pdf', 'loghi']
    const allFiles = []
    for (const bucket of buckets) allFiles.push({ bucket, files: await listFiles(bucket, accountId) })
    for (const { bucket, files } of allFiles) {
      for (let offset = 0; offset < files.length; offset += 100) {
        const { error } = await storage.from(bucket).remove(files.slice(offset, offset + 100))
        if (error) throw new Error(`Storage removal failed: ${bucket}`)
      }
    }
  }

  async function expireCheckouts(checkouts, requestId) {
    for (const checkout of checkouts || []) {
      if (!checkout.session_id || checkout.state !== 'open') continue
      if (!stripe?.checkout?.sessions) throw new Error('Stripe Checkout client unavailable')
      const session = await stripe.checkout.sessions.retrieve(checkout.session_id)
      if (session.status === 'open') {
        await stripe.checkout.sessions.expire(session.id, {}, {
          idempotencyKey: `pc-account-delete-${requestId}-checkout-${session.id}`,
        })
      }
    }
  }

  async function cancelSubscriptions(customerId, knownSubscriptionIds, requestId, policy) {
    const subscriptions = new Map()
    for (const id of knownSubscriptionIds || []) if (id) subscriptions.set(id, null)
    if (customerId) {
      if (!stripe?.subscriptions) throw new Error('Stripe subscription client unavailable')
      let startingAfter
      for (let page = 0; page < 100; page++) {
        const result = await stripe.subscriptions.list({ customer: customerId, status: 'all', limit: 100, ...(startingAfter ? { starting_after: startingAfter } : {}) })
        for (const subscription of result.data || []) {
          if (subscription.customer === customerId) subscriptions.set(subscription.id, subscription)
        }
        if (!result.has_more) break
        startingAfter = result.data?.at(-1)?.id
        if (!startingAfter) throw new Error('Invalid Stripe subscription page')
        if (page === 99) throw new Error('Stripe subscription pagination limit exceeded')
      }
    }
    for (const id of subscriptions.keys()) {
      if (!subscriptions.get(id)) {
        const subscription = await stripe.subscriptions.retrieve(id)
        if (customerId && subscription.customer !== customerId) throw new Error('Stripe subscription ownership mismatch')
        subscriptions.set(id, subscription)
      }
    }

    const active = [...subscriptions.values()].filter(item => item && !['canceled', 'incomplete_expired'].includes(item.status))
    if (active.length && policy !== 'cancel_immediately') return { approvalRequired: true, activeSubscriptions: active.length }
    for (const subscription of active) {
      if (!stripe?.subscriptions?.cancel) throw new Error('Stripe cancellation client unavailable')
      await stripe.subscriptions.cancel(subscription.id, {}, {
        idempotencyKey: `pc-account-delete-${requestId}-subscription-${subscription.id}`,
      })
    }
    return { approvalRequired: false, activeSubscriptions: active.length }
  }

  async function advance(job, stage) {
    const data = await rpc('saas_account_deletion_advance', {
      p_request: job.request_id, p_lease: job.lease_token, p_stage: stage,
    })
    if (data !== true) throw new Error('Account deletion lease was lost')
  }

  async function release(job, errorCode = 'retryable_error') {
    const seconds = Math.min(3600, 15 * (2 ** Math.min(Number(job.attempts) || 0, 8)))
    await rpc('saas_account_deletion_release', {
      p_request: job.request_id, p_lease: job.lease_token,
      p_error: errorCode, p_retry_seconds: seconds,
    })
    return { status: 'retrying', requestId: job.request_id, retryInSeconds: seconds }
  }

  async function processRequest(requestId) {
    const job = firstRow(await rpc('saas_account_deletion_claim', { p_request: requestId }))
    if (!job) return { status: 'not_claimed', requestId }
    return processClaimed(job)
  }

  async function processClaimed(job) {
    if (!job.request_id || !job.account_id || !job.lease_token || !RETRYABLE_STAGES.has(job.status)) {
      throw new Error('Invalid account deletion work item')
    }
    try {
      if (job.status === 'requested') {
        const context = firstRow(await rpc('saas_account_deletion_billing_context', {
          p_request: job.request_id, p_lease: job.lease_token,
        }))
        if (!context) throw new Error('Billing context unavailable')
        await expireCheckouts(context.checkouts, job.request_id)
        const stripeResult = await cancelSubscriptions(context.customer_id,
          context.subscription_ids || [], job.request_id, job.cancel_mode || stripeCancellationPolicy)
        if (stripeResult.approvalRequired) {
          const data = await rpc('saas_account_deletion_block', {
            p_request: job.request_id, p_lease: job.lease_token,
            p_error: 'stripe_cancellation_policy_required',
          })
          if (data !== true) throw new Error('Could not block deletion for policy review')
          return { status: 'blocked', code: 'stripe_cancellation_policy_required', requestId: job.request_id }
        }
        await advance(job, 'storage_pending')
      }

      if (job.status === 'requested' || job.status === 'storage_pending') {
        await cleanupStorage(job.account_id)
        await advance(job, 'database_pending')
      }

      if (job.status !== 'auth_pending') {
        const cleaned = await rpc('saas_account_deletion_cleanup', {
          p_request: job.request_id, p_lease: job.lease_token,
        })
        if (cleaned !== true) throw new Error('Database cleanup was not confirmed')
      }

      const { error: authError } = await auth.admin.deleteUser(job.account_id)
      if (authError && authError.status !== 404 && authError.code !== 'user_not_found') throw new Error('Auth user deletion failed')
      const finished = await rpc('saas_account_deletion_finish', {
        p_request: job.request_id, p_lease: job.lease_token,
      })
      if (finished !== true) throw new Error('Account deletion completion was not recorded')
      return { status: 'complete', requestId: job.request_id }
    } catch (error) {
      console.error('[account-deletion-worker]', error.message)
      return release(job)
    }
  }

  async function processNext() {
    const job = firstRow(await rpc('saas_account_deletion_claim', { p_request: null }))
    if (!job) return { status: 'idle' }
    return processClaimed(job)
  }

  return { request, processRequest, processNext }
}

module.exports = { createAccountDeletionWorkflow }
