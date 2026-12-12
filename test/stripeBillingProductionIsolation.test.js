const test = require('node:test')
const assert = require('node:assert/strict')
const { processOneBillingEvent } = require('../server/utils/stripeBillingWorker')
const { createProductionTestBilling } = require('../server/utils/stripeBillingProductionTest')
const { readBillingTestConfig } = require('../server/utils/stripeBillingTest')
const { createSaasProductionRouter } = require('../server/routes/saasProduction')
const { startBillingWorkerLoop } = require('../server/utils/billingWorkerLoop')
const { verifyBillingSnapshot } = require('../server/utils/stripeBillingReconcile')

const account = '00000000-0000-4000-8000-000000000001'
const testEnv = {
  PC_ENVIRONMENT: 'production', PC_ENABLE_PRODUCTION_SAAS: 'true',
  PC_ENABLE_PRODUCTION_BILLING_TEST: 'true', PC_BILLING_PROVIDER: 'stripe-test',
  STRIPE_BILLING_TEST_SECRET_KEY: 'sk_test_fixture', STRIPE_BILLING_TEST_WEBHOOK_SECRET: 'whsec_fixture',
  STRIPE_BILLING_TEST_BASE_MONTHLY_PRICE_ID: 'price_testBase',
  STRIPE_BILLING_TEST_PRO_MONTHLY_PRICE_ID: 'price_testPro',
  STRIPE_BILLING_TEST_BASE_ANNUAL_PRICE_ID: 'price_testBaseYear',
  STRIPE_BILLING_TEST_PRO_ANNUAL_PRICE_ID: 'price_testProYear',
  PC_BILLING_RETURN_ORIGIN: 'https://previcloud.it',
}

test('production Test configuration requires isolated Test credentials and Price IDs', () => {
  const config = readBillingTestConfig(testEnv, { allowProduction: true })
  assert.equal(config.productionTest, true)
  assert.equal(config.prices.base_annual, 'price_testBaseYear')
  assert.throws(() => readBillingTestConfig({ ...testEnv, STRIPE_BILLING_SECRET_KEY: 'sk_live_fixture' }, { allowProduction: true }), /cannot share Live/)
  assert.throws(() => readBillingTestConfig({ ...testEnv, STRIPE_BILLING_TEST_PRO_ANNUAL_PRICE_ID: 'price_testBaseYear' }, { allowProduction: true }), /distinct Test Price IDs/)
  assert.throws(() => readBillingTestConfig({ ...testEnv, PC_ENABLE_PRODUCTION_SAAS_GATES: 'true' }, { allowProduction: false }), /environment is disabled/)
})

test('production Test checkout reads only Test RPCs and rejects a Live Price object', async () => {
  const calls = []
  const db = { rpc: async (name) => {
    calls.push(name)
    if (name === 'billing_test_claim') return { data: { result: 'claimed', lease_token: 'lease', customer_id: null } }
    if (name === 'billing_test_bind_customer' || name === 'billing_test_save_checkout') return { data: true }
    throw new Error('unexpected RPC '+name)
  } }
  const stripe = {
    prices: { retrieve: async () => ({ id:'price_testBase', livemode:false, active:true, currency:'eur', unit_amount:399, recurring:{interval:'month',interval_count:1} }) },
    customers: { create: async () => ({ id:'cus_test1', livemode:false, metadata:{previcloud_account_id:account,pc_billing_mode:'test'} }) },
    checkout: { sessions: { create: async () => ({ id:'cs_test1', livemode:false, customer:'cus_test1', url:'https://checkout.stripe.com/cs_test1', expires_at:2_000_000_000 }) } },
    billingPortal: { sessions: { create: async () => ({ url:'https://billing.stripe.com/test' }) } },
  }
  const billing = createProductionTestBilling({ stripe, supabase:db, returnOrigin:'https://previcloud.it', prices:{
    base:'price_testBase', ai:'price_testPro', base_annual:'price_testBaseYear', ai_annual:'price_testProYear',
  } })
  const result = await billing.checkout(account, 'base', 'monthly', '00000000-0000-4000-8000-000000000002')
  assert.match(result.url, /cs_test1$/)
  assert.deepEqual(calls, ['billing_test_claim','billing_test_bind_customer','billing_test_save_checkout'])
  assert.equal(calls.some((name) => name.startsWith('saas_billing_')), false)

  const livePriceStripe = { ...stripe, prices:{ retrieve:async()=>({id:'price_live',livemode:true,active:true,currency:'eur',unit_amount:399,recurring:{interval:'month',interval_count:1}}) } }
  const livePriceBilling = createProductionTestBilling({ stripe:livePriceStripe, supabase:db, returnOrigin:'https://previcloud.it', prices:{
    base:'price_testBase', ai:'price_testPro', base_annual:'price_testBaseYear', ai_annual:'price_testProYear',
  } })
  await assert.rejects(livePriceBilling.checkout(account,'base','monthly','00000000-0000-4000-8000-000000000003'),/Price does not match/)
})

test('Test worker processes only the isolated Test inbox and reconciliation RPCs', async () => {
  const calls = []
  const event = { id:'evt_test1', type:'customer.subscription.updated', livemode:false, created:1700000000,
    data:{object:{id:'sub_test1'}} }
  const provider = {
    retrieveEvent:async()=>event,
    retrieveSubscription:async()=>({id:'sub_test1',livemode:false,customer:'cus_test1',status:'active',latest_invoice:'in_test1',
      current_period_start:1699000000,current_period_end:1701592000,items:{data:[{price:{id:'price_testBase',livemode:false,currency:'eur',unit_amount:399,recurring:{interval:'month',interval_count:1}},quantity:1}]}}),
    retrieveInvoice:async()=>({id:'in_test1',livemode:false,customer:'cus_test1',status:'paid',paid:true,paid_out_of_band:false,
      subscription:'sub_test1',lines:{data:[{price:{id:'price_testBase'},quantity:1}]}}),
  }
  const supabase = { rpc:async(name)=>{
    calls.push(name)
    if(name==='billing_test_claim_event') return {data:[{event_id:event.id,event_type:event.type,lease_token:'lease',event_created:event.created}]}
    if(name==='billing_test_begin_reconcile') return {data:1}
    if(name==='billing_test_account_for_customer') return {data:account}
    if(name==='billing_test_apply_reconcile') return {data:'applied'}
    throw new Error('unexpected RPC '+name)
  } }
  const result=await processOneBillingEvent({supabase,provider,mode:'test',productionTestIsolation:true,prices:{base:'price_testBase',ai:'price_testPro'}})
  assert.equal(result,'applied')
  assert.deepEqual(calls,['billing_test_claim_event','billing_test_begin_reconcile','billing_test_account_for_customer','billing_test_apply_reconcile'])
  assert.equal(calls.some((name)=>name.startsWith('saas_billing_')),false)
})

test('Live event cannot enter a Test worker reconciliation path', async () => {
  const calls=[]
  const supabase={rpc:async(name)=>{ calls.push(name); if(name==='billing_test_claim_event') return {data:[{event_id:'evt_wrongmode',event_type:'invoice.paid',lease_token:'lease',event_created:1700000000}]}; if(name==='billing_test_mark_event_permanent') return {data:true}; throw new Error('unexpected RPC '+name) }}
  const provider={retrieveEvent:async()=>({id:'evt_wrongmode',type:'invoice.paid',livemode:true,created:1700000000})}
  const result=await processOneBillingEvent({supabase,provider,mode:'test',productionTestIsolation:true})
  assert.equal(result,'failed_permanent')
  assert.deepEqual(calls,['billing_test_claim_event','billing_test_mark_event_permanent'])
  assert.equal(calls.some((name)=>name.startsWith('saas_billing_')),false)
})

test('Test snapshots reject Live subscription, Price, and invoice objects', async () => {
  const liveSubscription={id:'sub_live',livemode:true,customer:'cus_live',status:'active',latest_invoice:'in_live',
    current_period_start:1699000000,current_period_end:1701592000,
    items:{data:[{quantity:1,price:{id:'price_testBase',livemode:false,currency:'eur',unit_amount:399,recurring:{interval:'month',interval_count:1}}}]}}
  const provider={retrieveSubscription:async()=>liveSubscription,retrieveInvoice:async()=>({livemode:false})}
  await assert.rejects(verifyBillingSnapshot({provider,lookupAccount:async()=>account,subscriptionId:liveSubscription.id,
    mode:'test',prices:{base:'price_testBase'}}),/unverified/)
  const testSubscription={...liveSubscription,id:'sub_test',livemode:false,customer:'cus_test',latest_invoice:'in_test',
    items:{data:[{quantity:1,price:{id:'price_liveBase',livemode:true,currency:'eur',unit_amount:399,recurring:{interval:'month',interval_count:1}}}]}}
  const testProvider={retrieveSubscription:async()=>testSubscription,retrieveInvoice:async()=>({id:'in_test',livemode:true,
    customer:'cus_test',status:'paid',paid:true,paid_out_of_band:false,subscription:'sub_test',lines:{data:[{price:{id:'price_liveBase'},quantity:1}]}})}
  await assert.rejects(verifyBillingSnapshot({provider:testProvider,lookupAccount:async()=>account,subscriptionId:'sub_test',
    mode:'test',prices:{base:'price_liveBase'}}),/unverified/)
  const testPriceSubscription={...testSubscription,items:{data:[{quantity:1,price:{id:'price_testBase',livemode:false,
    currency:'eur',unit_amount:399,recurring:{interval:'month',interval_count:1}}}]}}
  const liveInvoiceProvider={retrieveSubscription:async()=>testPriceSubscription,retrieveInvoice:async()=>({id:'in_test',livemode:true,
    customer:'cus_test',status:'paid',paid:true,paid_out_of_band:false,subscription:'sub_test'})}
  await assert.rejects(verifyBillingSnapshot({provider:liveInvoiceProvider,lookupAccount:async()=>account,subscriptionId:'sub_test',
    mode:'test',requireInvoicePriceLine:true,prices:{base:'price_testBase'}}),/unverified/)
})

test('SaaS write gate defaults off and requires an explicit rollout cohort', async () => {
  let entitlementReads=0
  const db={rpc(name){if(name==='saas_effective_access')entitlementReads++;const value={
    profile_exists:true,status:'inactive',can_write:false,can_ai:false,
  };const result={data:value,error:null,single(){return result},then(resolve,reject){return Promise.resolve({data:value,error:null}).then(resolve,reject)}};return result}}
  const cohort='00000000-0000-4000-8000-000000000099'
  const open=createSaasProductionRouter({db,verifyUser:async()=>({id:account}),env:{}})
  let nextCalled=false
  await open.guard('write')({}, {}, ()=>{nextCalled=true})
  assert.equal(nextCalled,true); assert.equal(entitlementReads,0)
  assert.throws(()=>createSaasProductionRouter({db,env:{PC_ENABLE_PRODUCTION_SAAS_GATES:'true'}}),/explicit UUID account cohort/)
  const selected=createSaasProductionRouter({db,verifyUser:async()=>({id:cohort}),env:{
    PC_ENABLE_PRODUCTION_SAAS_GATES:'true',PC_SAAS_GATE_ACCOUNT_IDS:cohort,
  }})
  let status
  await selected.guard('write')({}, {status(code){status=code;return this},json(){return this}}, ()=>{})
  assert.equal(status,403); assert.equal(entitlementReads,1)
})

test('integrated Billing Test worker uses a database lease and releases it on shutdown', async () => {
  const calls=[]
  const supabase={rpc:async(name)=>{
    calls.push(name)
    if(name==='billing_test_worker_acquire')return {data:true,error:null}
    if(name==='billing_test_claim_event')return {data:[],error:null}
    if(name==='billing_test_worker_release')return {data:true,error:null}
    throw new Error('unexpected RPC '+name)
  }}
  const worker=startBillingWorkerLoop({supabase,provider:{},prices:{},logger:{info(){},error(){}},idleMinMs:5,idleMaxMs:5})
  await new Promise(resolve=>setTimeout(resolve,20))
  await worker.stop()
  assert.ok(calls.includes('billing_test_worker_acquire'))
  assert.ok(calls.includes('billing_test_claim_event'))
  assert.equal(calls.at(-1),'billing_test_worker_release')
})
