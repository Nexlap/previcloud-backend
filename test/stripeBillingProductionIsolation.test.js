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
  STRIPE_BILLING_TEST_PORTAL_CONFIGURATION_ID: 'bpc_testFixture',
  PC_BILLING_TEST_ACCOUNT_IDS: account,
  PC_BILLING_RETURN_ORIGIN: 'https://previcloud.it',
}

test('production Test configuration requires isolated Test credentials and Price IDs', () => {
  const config = readBillingTestConfig(testEnv, { allowProduction: true })
  assert.equal(config.productionTest, true)
  assert.deepEqual(config.accountIds, [account])
  assert.equal(config.prices.base_annual, 'price_testBaseYear')
  assert.throws(() => readBillingTestConfig({ ...testEnv, STRIPE_BILLING_SECRET_KEY: 'sk_live_fixture' }, { allowProduction: true }), /cannot share Live/)
  assert.throws(() => readBillingTestConfig({ ...testEnv, STRIPE_BILLING_TEST_PRO_ANNUAL_PRICE_ID: 'price_testBaseYear' }, { allowProduction: true }), /distinct Test Price IDs/)
  assert.throws(() => readBillingTestConfig({ ...testEnv, PC_BILLING_TEST_ACCOUNT_IDS: '' }, { allowProduction: true }), /explicit UUID account allowlist/)
  assert.throws(() => readBillingTestConfig({ ...testEnv, PC_BILLING_TEST_ACCOUNT_IDS: 'not-a-uuid' }, { allowProduction: true }), /explicit UUID account allowlist/)
  assert.throws(() => readBillingTestConfig({ ...testEnv, PC_ENABLE_PRODUCTION_SAAS_GATES: 'true' }, { allowProduction: false }), /environment is disabled/)
  const yearlyAliases = readBillingTestConfig({
    ...testEnv,
    STRIPE_BILLING_TEST_BASE_ANNUAL_PRICE_ID: undefined,
    STRIPE_BILLING_TEST_PRO_ANNUAL_PRICE_ID: undefined,
    STRIPE_BILLING_TEST_BASE_YEARLY_PRICE_ID: 'price_testBaseYear',
    STRIPE_BILLING_TEST_PRO_YEARLY_PRICE_ID: 'price_testProYear',
  }, { allowProduction: true })
  assert.equal(yearlyAliases.prices.base_annual, 'price_testBaseYear')
  assert.equal(yearlyAliases.prices.ai_annual, 'price_testProYear')
  assert.throws(() => readBillingTestConfig({ ...testEnv,
    STRIPE_BILLING_TEST_BASE_YEARLY_PRICE_ID: 'price_testBaseYearDifferent',
  }, { allowProduction: true }), /Conflicting annual and yearly/)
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
  const billing = createProductionTestBilling({ stripe, supabase:db, returnOrigin:'https://previcloud.it', portalConfigurationId:'bpc_testFixture', prices:{
    base:'price_testBase', ai:'price_testPro', base_annual:'price_testBaseYear', ai_annual:'price_testProYear',
  } })
  const result = await billing.checkout(account, 'base', 'monthly', '00000000-0000-4000-8000-000000000002')
  assert.match(result.url, /cs_test1$/)
  assert.deepEqual(calls, ['billing_test_claim','billing_test_bind_customer','billing_test_save_checkout'])
  assert.equal(calls.some((name) => name.startsWith('saas_billing_')), false)

  const livePriceStripe = { ...stripe, prices:{ retrieve:async()=>({id:'price_live',livemode:true,active:true,currency:'eur',unit_amount:399,recurring:{interval:'month',interval_count:1}}) } }
  const livePriceBilling = createProductionTestBilling({ stripe:livePriceStripe, supabase:db, returnOrigin:'https://previcloud.it', portalConfigurationId:'bpc_testFixture', prices:{
    base:'price_testBase', ai:'price_testPro', base_annual:'price_testBaseYear', ai_annual:'price_testProYear',
  } })
  await assert.rejects(livePriceBilling.checkout(account,'base','monthly','00000000-0000-4000-8000-000000000003'),/Price does not match/)
})

test('Test Portal requires period-end cancellation and all four allowed plan prices', async () => {
  const allowedPrices = ['price_testBase', 'price_testBaseYear', 'price_testPro', 'price_testProYear']
  const configuration = {
    livemode: false, active: true,
    features: {
      subscription_cancel: { enabled: true, mode: 'at_period_end' },
      subscription_update: { enabled: true, default_allowed_updates: ['price'], products: [
        { product: 'prod_testBase', prices: ['price_testBase', 'price_testBaseYear'] },
        { product: 'prod_testPro', prices: ['price_testPro', 'price_testProYear'] },
      ] },
    },
  }
  const stripe = {
    customers: { retrieve: async () => ({ id: 'cus_testPortal', livemode: false, metadata: { previcloud_account_id: account, pc_billing_mode: 'test' } }) },
    billingPortal: {
      configurations: { retrieve: async (_id, options) => {
        assert.deepEqual(options, { expand: ['features.subscription_update.products'] })
        return configuration
      } },
      sessions: { create: async () => ({ url: 'https://billing.stripe.com/test' }) },
    },
  }
  const supabase = { rpc: async () => ({ data: 'cus_testPortal', error: null }) }
  const billing = createProductionTestBilling({ stripe, supabase, returnOrigin: 'https://previcloud.it',
    portalConfigurationId: 'bpc_testFixture', prices: { base: allowedPrices[0], base_annual: allowedPrices[1], ai: allowedPrices[2], ai_annual: allowedPrices[3] } })
  assert.equal((await billing.portal(account)).url, 'https://billing.stripe.com/test')
  const incomplete = createProductionTestBilling({ stripe: { ...stripe, billingPortal: {
    ...stripe.billingPortal,
    configurations: { retrieve: async () => ({ ...configuration, features: { ...configuration.features,
      subscription_update: { ...configuration.features.subscription_update, products: [{ product: 'prod_testBase', prices: ['price_testBase'] }] } } }) },
  } }, supabase, returnOrigin: 'https://previcloud.it', portalConfigurationId: 'bpc_testFixture',
  prices: { base: allowedPrices[0], base_annual: allowedPrices[1], ai: allowedPrices[2], ai_annual: allowedPrices[3] } })
  await assert.rejects(incomplete.portal(account), /all plan prices/)
})

test('Test promo creates one server coupon and attaches exactly one Stripe Checkout discount', async () => {
  const calls = []
  let checkoutParams
  const op = '00000000-0000-4000-8000-000000000022'
  const db = { rpc: async (name) => {
    calls.push(name)
    if (name === 'billing_test_claim') return { data: { result: 'claimed', lease_token: 'lease', customer_id: null } }
    if (name === 'billing_test_reserve_promo') return { data: { result: 'reserved', promo_id: '00000000-0000-4000-8000-000000000044', discount_kind: 'percent', discount_value: 20, duration: 'once', duration_months: null, coupon_id: null } }
    if (name === 'billing_test_bind_customer' || name === 'billing_test_save_checkout' || name === 'billing_test_store_promo_coupon' || name === 'billing_test_save_promo_checkout') return { data: true }
    throw new Error('unexpected RPC '+name)
  } }
  const stripe = {
    prices: { retrieve: async () => ({ id:'price_testBase', livemode:false, active:true, currency:'eur', unit_amount:399, recurring:{interval:'month',interval_count:1} }) },
    customers: { create: async () => ({ id:'cus_test1', livemode:false, metadata:{previcloud_account_id:account,pc_billing_mode:'test'} }) },
    coupons: { create: async (params) => ({ id:'coupon_test20', livemode:false, metadata:params.metadata }) },
    checkout: { sessions: { create: async (params) => { checkoutParams=params; return { id:'cs_testpromo', livemode:false, customer:'cus_test1', url:'https://checkout.stripe.com/cs_testpromo', expires_at:2_000_000_000 } } } },
  }
  const billing = createProductionTestBilling({ stripe, supabase:db, returnOrigin:'https://previcloud.it', portalConfigurationId:'bpc_testFixture', prices:{
    base:'price_testBase', ai:'price_testPro', base_annual:'price_testBaseYear', ai_annual:'price_testProYear',
  } })
  const result = await billing.checkout(account, 'base', 'monthly', op, 'PROMO20')
  assert.match(result.url, /cs_testpromo$/)
  assert.deepEqual(checkoutParams.discounts, [{ coupon: 'coupon_test20' }])
  assert.equal(checkoutParams.allow_promotion_codes, undefined)
  assert.equal(checkoutParams.subscription_data.metadata.pc_checkout_operation_id, op)
  assert.ok(calls.includes('billing_test_reserve_promo'))
  assert.ok(calls.includes('billing_test_save_promo_checkout'))
})

test('idempotent Test promo retry reuses only the same checkout coupon', async () => {
  const calls = []
  const db = { rpc: async (name) => {
    calls.push(name)
    if (name === 'billing_test_claim') return { data: { result:'existing', session_id:'cs_test_existing', customer_id:'cus_test1' } }
    if (name === 'billing_test_reserve_promo') return { data: { result:'existing', promo_id:'00000000-0000-4000-8000-000000000044', coupon_id:'coupon_test20' } }
    throw new Error(`unexpected RPC ${name}`)
  } }
  const stripe = {
    prices:{ retrieve:async()=>({id:'price_testBase',livemode:false,active:true,currency:'eur',unit_amount:399,recurring:{interval:'month',interval_count:1}}) },
    checkout:{ sessions:{ retrieve:async()=>({id:'cs_test_existing',livemode:false,customer:'cus_test1',status:'open',url:'https://checkout.stripe.com/cs_test_existing',discounts:[{coupon:'coupon_test20'}]}) } },
  }
  const billing=createProductionTestBilling({stripe,supabase:db,returnOrigin:'https://previcloud.it',portalConfigurationId:'bpc_testFixture',prices:{
    base:'price_testBase',ai:'price_testPro',base_annual:'price_testBaseYear',ai_annual:'price_testProYear',
  }})
  const result=await billing.checkout(account,'base','monthly','00000000-0000-4000-8000-000000000023','PROMO20')
  assert.equal(result.url,'https://checkout.stripe.com/cs_test_existing')
  assert.deepEqual(calls,['billing_test_claim','billing_test_reserve_promo'])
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
    if(name==='billing_test_apply_reconcile_v2') return {data:'applied'}
    throw new Error('unexpected RPC '+name)
  } }
  const result=await processOneBillingEvent({supabase,provider,mode:'test',productionTestIsolation:true,prices:{base:'price_testBase',ai:'price_testPro'}})
  assert.equal(result,'applied')
  assert.deepEqual(calls,['billing_test_claim_event','billing_test_begin_reconcile','billing_test_account_for_customer','billing_test_apply_reconcile_v2'])
  assert.equal(calls.some((name)=>name.startsWith('saas_billing_')),false)
})

test('verified Test payment failure updates promo state only after inbox reconciliation', async () => {
  const calls = []
  const event = { id: 'evt_test_failed', type: 'invoice.payment_failed', livemode: false, created: 1700000100,
    api_version: '2026-05-27.dahlia',
    data: { object: { id: 'in_testfailed', parent: { subscription_details: { subscription: 'sub_testfailed' } } } } }
  const subscription = { id: 'sub_testfailed', livemode: false, customer: 'cus_test1', status: 'past_due', latest_invoice: 'in_testfailed',
    current_period_start: 1699000000, current_period_end: 1701592000,
    items: { data: [{ quantity: 1, price: { id:'price_testBase', livemode:false, currency:'eur', unit_amount:399, recurring:{interval:'month',interval_count:1} } }] } }
  const provider = { retrieveEvent: async () => event, retrieveSubscription: async () => subscription,
    retrieveInvoice: async () => ({ id:'in_testfailed', livemode:false, customer:'cus_test1', status:'open', paid:false, subscription:'sub_testfailed' }) }
  const supabase = { rpc: async (name) => {
    calls.push(name)
    if (name === 'billing_test_claim_event') return { data:[{event_id:event.id,event_type:event.type,lease_token:'lease',event_created:event.created}] }
    if (name === 'billing_test_begin_reconcile') return { data:1 }
    if (name === 'billing_test_account_for_customer') return { data:account }
    if (name === 'billing_test_apply_reconcile_v2') return { data:'applied' }
    if (name === 'billing_test_mark_promo_payment_failed') return { data:true }
    throw new Error(`unexpected RPC ${name}`)
  } }
  assert.equal(await processOneBillingEvent({supabase,provider,mode:'test',productionTestIsolation:true,prices:{base:'price_testBase',ai:'price_testPro'}}),'applied')
  assert.deepEqual(calls,['billing_test_claim_event','billing_test_begin_reconcile','billing_test_account_for_customer','billing_test_apply_reconcile_v2','billing_test_mark_promo_payment_failed'])
})

test('Test refunds require retrieved charge and invoice from the same subscription before audit', async () => {
  const calls = []
  const event = { id:'evt_test_refund', type:'charge.refunded', livemode:false, created:1700000200,
    data:{object:{id:'ch_testRefund'}} }
  const provider = {
    retrieveEvent:async()=>event,
    retrieveCharge:async()=>({id:'ch_testRefund',livemode:false,refunded:true,amount:399,amount_refunded:399,customer:'cus_test1',invoice:'in_testRefund'}),
    retrieveInvoice:async()=>({id:'in_testRefund',livemode:false,customer:'cus_test1',status:'paid',paid:true,paid_out_of_band:false,subscription:'sub_testRefund'}),
  }
  const supabase = { rpc:async(name,args)=>{ calls.push([name,args]); if(name==='billing_test_claim_event')return {data:[{event_id:event.id,event_type:event.type,lease_token:'lease',event_created:event.created}]}; if(name==='billing_test_record_verified_refund')return {data:'applied'}; throw new Error(`unexpected RPC ${name}`) } }
  assert.equal(await processOneBillingEvent({supabase,provider,mode:'test',productionTestIsolation:true}),'applied')
  assert.equal(calls.length,2)
  assert.equal(calls[1][0],'billing_test_record_verified_refund')
  assert.equal(calls[1][1].p_full,true)
  assert.equal(calls[1][1].p_subscription,'sub_testRefund')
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
