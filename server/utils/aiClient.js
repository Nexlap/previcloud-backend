const { anthropic } = require('../config')
const { assertExternalServiceAllowed } = require('./localTestSafety')

async function creaMessaggioClaude(params) {
  assertExternalServiceAllowed('ai')
  const inizio = Date.now()
  const response = await anthropic.messages.create({
    model: 'claude-sonnet-4-6',
    ...params
  })

  return { response, latenzaMs: Date.now() - inizio }
}

module.exports = { creaMessaggioClaude }
