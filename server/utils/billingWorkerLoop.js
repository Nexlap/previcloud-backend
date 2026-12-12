const crypto = require('node:crypto')
const { processOneBillingEvent } = require('./stripeBillingWorker')

function startBillingWorkerLoop({ supabase, provider, prices, logger = console, idleMinMs = 1000, idleMaxMs = 30000 }) {
  const owner = crypto.randomUUID()
  let stopping = false
  let timer
  let wake
  let active
  let stoppingPromise
  let idleMs = idleMinMs
  const wait = (ms) => new Promise((resolve) => {
    wake = resolve
    timer = setTimeout(() => { wake = null; resolve() }, ms)
  })

  async function run() {
    while (!stopping) {
      try {
        const { data: acquired, error } = await supabase.rpc('billing_test_worker_acquire', {
          p_owner: owner, p_lease_seconds: 90,
        })
        if (error) throw new Error('worker lease unavailable')
        if (acquired !== true) {
          await wait(idleMs)
          idleMs = Math.min(idleMaxMs, idleMs * 2)
          continue
        }
        const result = await processOneBillingEvent({
          supabase, provider, prices, mode: 'test', productionTestIsolation: true,
        })
        if (result === 'idle') {
          await wait(idleMs)
          idleMs = Math.min(idleMaxMs, idleMs * 2)
        } else {
          logger.info(`Billing Test worker processed: ${result}`)
          idleMs = idleMinMs
        }
      } catch {
        logger.error('Billing Test worker cycle failed; retry scheduled')
        await wait(idleMs)
        idleMs = Math.min(idleMaxMs, idleMs * 2)
      }
    }
  }

  active = run()
  return {
    async stop() {
      if (stoppingPromise) return stoppingPromise
      stopping = true
      clearTimeout(timer)
      wake?.()
      stoppingPromise = (async () => {
        await active
        try { await supabase.rpc('billing_test_worker_release', { p_owner: owner }) } catch {}
      })()
      return stoppingPromise
    },
  }
}

module.exports = { startBillingWorkerLoop }
