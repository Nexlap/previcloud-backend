const test = require('node:test')
const assert = require('node:assert/strict')
const express = require('express')
const { once } = require('node:events')
const { createSaasProductionRouter } = require('../server/routes/saasProduction')

const userId = 'c0a80135-1111-4111-8111-111111111111'
const professionalText = 'Dichiaro che utilizzo PreviCloud esclusivamente per finalità inerenti alla mia attività professionale, imprenditoriale, commerciale o artigianale e che non lo utilizzo per scopi personali o estranei a tale attività.'

async function makeServer({ professionalData = { version: 'pc-professional-use-it-1.0-v1', statement: professionalText } } = {}) {
  const calls = []
  const db = { rpc: (name, args) => {
    calls.push({ name, args })
    if (name === 'saas_active_legal_version') return Promise.resolve({ data: { terms_version: 'terms-1', privacy_version: 'privacy-1',
      terms_url: 'https://previcloud.it/legal/terms.html', privacy_url: 'https://previcloud.it/legal/privacy.html' } })
    if (name === 'saas_active_professional_use_declaration') return Promise.resolve({ data: professionalData })
    if (name === 'saas_accept_b2b_and_start_trial') return Promise.resolve({ data: 'ok' })
    if (name === 'saas_effective_access') return { single: async () => ({ data: { profile_exists: true,
      status: 'inactive', plan: null, source: 'none', can_write: false, can_ai: false,
      conflicting_contracts: false, trial_ends_at: null, access_ends_at: null } }) }
    throw new Error(`unexpected RPC ${name}`)
  } }
  const app = express()
  app.use(express.json())
  app.use(createSaasProductionRouter({ db, verifyUser: async () => ({ id: userId }), env: {} }).router)
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  const base = `http://127.0.0.1:${address.port}`
  return { calls, base, close: () => new Promise((resolve) => server.close(resolve)) }
}

test('production trial requires a separate B2B checkbox and version', async () => {
  const instance = await makeServer()
  try {
    const legal = await (await fetch(`${instance.base}/api/saas/legal`)).json()
    assert.equal(legal.professionalUseVersion, 'pc-professional-use-it-1.0-v1')
    assert.equal(legal.professionalUseText, professionalText)
    const response = await fetch(`${instance.base}/api/saas/trial`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ termsVersion: 'terms-1', privacyVersion: 'privacy-1', acceptTerms: true, acceptPrivacy: true }) })
    assert.equal(response.status, 400)
    assert.equal(instance.calls.some((call) => call.name === 'saas_accept_b2b_and_start_trial'), false)
  } finally { await instance.close() }
})

test('production trial forwards separate professional declaration to atomic RPC', async () => {
  const instance = await makeServer()
  try {
    const response = await fetch(`${instance.base}/api/saas/trial`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ termsVersion: 'terms-1', privacyVersion: 'privacy-1',
        professionalUseVersion: 'pc-professional-use-it-1.0-v1', acceptTerms: true, acceptPrivacy: true,
        acceptProfessionalUse: true }) })
    assert.equal(response.status, 200)
    const call = instance.calls.find((entry) => entry.name === 'saas_accept_b2b_and_start_trial')
    assert.deepEqual(call.args, { p_account_id: userId, p_terms: 'terms-1', p_privacy: 'privacy-1',
      p_professional_version: 'pc-professional-use-it-1.0-v1' })
  } finally { await instance.close() }
})

test('production trial stays blocked while no professional declaration is active', async () => {
  const instance = await makeServer({ professionalData: null })
  try {
    const legal = await fetch(`${instance.base}/api/saas/legal`)
    assert.equal(legal.status, 503)
    assert.deepEqual(await legal.json(), { code: 'LEGAL_VERSION_UNAVAILABLE' })

    const trial = await fetch(`${instance.base}/api/saas/trial`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ termsVersion: 'terms-1', privacyVersion: 'privacy-1',
        professionalUseVersion: 'pc-professional-use-it-1.0-v1', acceptTerms: true, acceptPrivacy: true,
        acceptProfessionalUse: true }) })
    assert.equal(trial.status, 400)
    assert.deepEqual(await trial.json(), { code: 'LEGAL_ACCEPTANCE_REQUIRED' })
    assert.equal(instance.calls.some((call) => call.name === 'saas_accept_b2b_and_start_trial'), false)
  } finally { await instance.close() }
})
