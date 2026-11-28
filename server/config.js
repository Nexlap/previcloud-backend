require('dotenv').config()
const Anthropic = require('@anthropic-ai/sdk')
const { createClient } = require('@supabase/supabase-js')
const { assertLocalTestConfiguration, isLocalTestEnvironment } = require('./utils/localTestSafety')

assertLocalTestConfiguration()

const aiPermitted = process.env.PC_ALLOW_PAID_AI_TESTS === 'true'
const anthropic = isLocalTestEnvironment() && !aiPermitted
  ? null
  : new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY })
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY)

module.exports = { anthropic, supabase }
