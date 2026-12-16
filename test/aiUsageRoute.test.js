const { test } = require('node:test')
const assert = require('node:assert/strict')
const express = require('express')
const { createAiUsageRouter } = require('../server/routes/aiUsage')

async function withServer(router, fn) {
  const app = express(); app.use(router)
  const server = app.listen(0,'127.0.0.1')
  await new Promise(resolve=>server.once('listening',resolve))
  try { return await fn(`http://127.0.0.1:${server.address().port}`) }
  finally { await new Promise((resolve,reject)=>server.close(e=>e?reject(e):resolve())) }
}

function profileDb(admin) {
  return {
    rpc: async () => ({ data: { available: true, requests: 0 }, error: null }),
    from: table => ({ select: () => ({ eq: (_field,id) => ({ maybeSingle: async () => ({ data: table==='profiles' && id==='admin-id' && admin ? { is_admin: true } : { is_admin: false }, error: null }) }) }) }),
  }
}

test('AI usage admin snapshot rejects authenticated non-admins server-side', async () => {
  const router = createAiUsageRouter({ db: profileDb(false), verifyUser: async () => ({ id: 'user-id' }) })
  await withServer(router, async base => {
    const response = await fetch(`${base}/api/saas/admin/ai`)
    assert.equal(response.status,403)
    assert.deepEqual(await response.json(),{code:'ADMIN_REQUIRED'})
  })
})

test('AI usage admin snapshot uses the protected admin RPC after profile authorization', async () => {
  const calls=[]
  const db=profileDb(true); db.rpc=async(name,args)=>{calls.push([name,args]);return {data:{available:true,requests:12,estimatedCostUsdMicros:45000},error:null}}
  const router=createAiUsageRouter({db,verifyUser:async()=>({id:'admin-id'})})
  await withServer(router, async base=>{
    const response=await fetch(`${base}/api/saas/admin/ai`)
    assert.equal(response.status,200)
    const body=await response.json()
    assert.equal(body.requests,12)
    assert.equal(calls[0][0],'saas_ai_admin_snapshot')
    assert.equal(calls[0][1].p_actor,'admin-id')
  })
})

test('account usage never returns another user identifier and requires auth', async () => {
  process.env.PC_AI_METERING_ENABLED='true'
  const router=createAiUsageRouter({db:profileDb(false),verifyUser:async()=>({id:'user-id'})})
  await withServer(router,async base=>{
    const response=await fetch(`${base}/api/ai/usage`)
    assert.equal(response.status,200)
    const body=await response.json()
    assert.equal(body.requests,0)
    assert.equal(JSON.stringify(body).includes('other-user'),false)
  })
  delete process.env.PC_AI_METERING_ENABLED
})

test('administrator can edit the trial audio limit and an account-specific cap through protected RPCs', async () => {
  const calls=[]
  const db=profileDb(true)
  db.rpc=async(name,args)=>{calls.push({name,args});return {data:'ok',error:null}}
  const router=createAiUsageRouter({db,verifyUser:async()=>({id:'admin-id'})})
  await withServer(router,async base=>{
    const policy=await fetch(`${base}/api/saas/admin/ai/policy`,{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({
      plan:'trial',enabled:true,enforcementEnabled:false,hardDisabled:false,monthlyRequests:25,monthlyAudioSeconds:900,
      monthlyCostUsd:0.5,trialTotalRequests:25,trialTotalAudioSeconds:900,trialTotalCostUsd:0.5,globalCostUsd:null,
    })})
    assert.equal(policy.status,200)
    const account=await fetch(`${base}/api/saas/admin/ai/accounts/00000000-0000-4000-8000-000000000001`,{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({
      suspended:false,limitsOverrideEnabled:true,monthlyRequests:50,monthlyAudioSeconds:1800,monthlyCostUsd:1.25,
      trialTotalRequests:null,trialTotalAudioSeconds:null,trialTotalCostUsd:null,
    })})
    assert.equal(account.status,200)
  })
  assert.equal(calls[0].name,'saas_ai_admin_set_policy')
  assert.equal(calls[0].args.p_trial_audio,900)
  assert.equal(calls[0].args.p_trial_cost,500000)
  assert.equal(calls[1].name,'saas_ai_admin_set_account')
  assert.equal(calls[1].args.p_override_enabled,true)
  assert.equal(calls[1].args.p_monthly_cost,1250000)
})
