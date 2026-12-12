const test = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const path = require('node:path')

const routePath = path.join(__dirname, '..', 'server', 'routes', 'account.js')
const configPath = path.join(__dirname, '..', 'server', 'config.js')
const authPath = path.join(__dirname, '..', 'server', 'middleware', 'auth.js')
const accountId = '11111111-1111-4111-8111-111111111111'

async function startRoute(options = {}) {
  const calls = []
  let state = 'requested'
  const supabase = {
    rpc: async (name, args) => {
      calls.push(['rpc', name, args])
      if (options.rpcError === name) return { data: null, error: { message: 'RPC unavailable' } }
      if (name === 'saas_account_deletion_request') return { data: [{ request_id: '22222222-2222-4222-8222-222222222222', status: state }], error: null }
      if (name === 'saas_account_deletion_claim') {
        if (state === 'complete' || state === 'blocked') return { data: [], error: null }
        return { data: [{ request_id: args.p_request, account_id: accountId, status: state, attempts: 1,
          lease_token: '33333333-3333-4333-8333-333333333333', cancel_mode: null }], error: null }
      }
      if (name === 'saas_account_deletion_billing_context') return { data: [{ customer_id: null, subscription_ids: [], checkouts: [] }], error: null }
      if (name === 'saas_account_deletion_advance') { state = args.p_stage; return { data: true, error: null } }
      if (name === 'saas_account_deletion_cleanup') { state = 'auth_pending'; return { data: true, error: null } }
      if (name === 'saas_account_deletion_finish') { state = 'complete'; return { data: true, error: null } }
      if (name === 'saas_account_deletion_release') return { data: true, error: null }
      return { data: false, error: null }
    },
    storage: { from: bucket => ({
      list: async prefix => {
        calls.push(['storage-list', bucket, prefix])
        if (options.storageListError === bucket) return { data: null, error: { message: 'Storage unavailable' } }
        if (options.storageRemoveError === bucket) return { data: [{ id: 'object-id', name: 'file.pdf' }], error: null }
        return { data: [], error: null }
      },
      remove: async files => {
        calls.push(['storage-remove', bucket, files])
        if (options.storageRemoveError === bucket) return { error: { message: 'Storage remove failed' } }
        return { error: null }
      },
    }) },
    auth: { admin: { deleteUser: async id => { calls.push(['auth-delete', id]); return { error: null } } } },
  }
  require.cache[configPath] = { id: configPath, filename: configPath, loaded: true, exports: { supabase } }
  require.cache[authPath] = { id: authPath, filename: authPath, loaded: true, exports: async () => ({ id: accountId }) }
  delete require.cache[routePath]
  const app = require('express')()
  app.use(require(routePath))
  const server = http.createServer(app)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  return {
    calls,
    close: () => new Promise((resolve, reject) => server.close(error => {
      delete require.cache[routePath]
      delete require.cache[configPath]
      delete require.cache[authPath]
      if (error) reject(error)
      else resolve()
    })),
    request: async () => {
      const response = await fetch(`http://127.0.0.1:${port}/api/elimina-account`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ confirm: 'ELIMINA' }),
      })
      return { status: response.status, body: await response.json() }
    },
  }
}

test('existing clients receive success only after saga completion', async () => {
  const app = await startRoute()
  try {
    const result = await app.request()
    assert.equal(result.status, 200)
    assert.equal(result.body.success, true)
    assert.equal(result.body.status, 'complete')
    assert.ok(app.calls.some(call => call[1] === 'saas_account_deletion_request'))
    assert.ok(app.calls.some(call => call[1] === 'saas_account_deletion_cleanup'))
    assert.ok(app.calls.some(call => call[0] === 'auth-delete' && call[1] === accountId))
  } finally { await app.close() }
})

test('Storage failures leave a persistent retry result and never report account deletion complete', async t => {
  for (const options of [{ storageListError: 'preventivi-pdf' }, { storageRemoveError: 'preventivi-pdf' }]) {
    await t.test(JSON.stringify(options), async () => {
      const app = await startRoute(options)
      try {
        const result = await app.request()
        assert.equal(result.status, 503)
        assert.equal(result.body.success, false)
        assert.equal(result.body.code, 'deletion_retry_scheduled')
        assert.equal(app.calls.some(call => call[1] === 'saas_account_deletion_cleanup' || call[0] === 'auth-delete'), false)
      } finally { await app.close() }
    })
  }
})

test('unavailable database workflow fails without Storage or Auth side effects', async () => {
  const app = await startRoute({ rpcError: 'saas_account_deletion_request' })
  try {
    const result = await app.request()
    assert.equal(result.status, 500)
    assert.equal(app.calls.some(call => call[0].startsWith('storage-') || call[0] === 'auth-delete'), false)
  } finally { await app.close() }
})
