-- PreviCloud 1.0: fixed 72-hour recovery window for a previously paid contract.
-- Local isolated stack only; never applied automatically by Supabase CLI.
ALTER TABLE previcloud_saas.contracts
  ADD COLUMN first_paid_at timestamptz,
  ADD COLUMN payment_grace_started_at timestamptz,
  ADD COLUMN payment_grace_ends_at timestamptz;

-- Initial local bootstrap marker for active/canceled Stripe rows. The exact
-- historical payment timestamp is unknown; period_start is only an eligibility
-- marker. The following additive mock-history migration removes this marker
-- from contracts represented only by simulated_provider_events.
UPDATE previcloud_saas.contracts
SET first_paid_at = period_start
WHERE provider = 'stripe' AND status IN ('active', 'canceled') AND first_paid_at IS NULL;

ALTER TABLE previcloud_saas.contracts
  ADD CONSTRAINT saas_contract_grace_pair_ck
    CHECK ((payment_grace_started_at IS NULL) = (payment_grace_ends_at IS NULL)),
  ADD CONSTRAINT saas_contract_grace_duration_ck
    CHECK (payment_grace_started_at IS NULL OR
      payment_grace_ends_at = payment_grace_started_at + interval '72 hours');

COMMENT ON COLUMN previcloud_saas.contracts.first_paid_at IS
  'Non-null only after a provider snapshot verified at least one successful payment.';
COMMENT ON COLUMN previcloud_saas.contracts.payment_grace_started_at IS
  'Immutable start of the current 72-hour past_due window; retries do not move it.';
COMMENT ON COLUMN previcloud_saas.contracts.payment_grace_ends_at IS
  'Fixed end of the current 72-hour past_due window; effective access checks this on every request.';


-- Replace the effective access projection without changing its public return
-- shape, so Express and the existing RLS helper continue to share one gate.
CREATE OR REPLACE FUNCTION public.saas_effective_access(p_account uuid)
RETURNS TABLE(profile_exists boolean, status text, plan text, source text, can_write boolean, can_ai boolean,
  trial_ends_at timestamptz, access_ends_at timestamptz, server_now timestamptz, conflicting_contracts boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $$
  WITH trial AS (SELECT * FROM public.saas_trial_access(p_account)),
  paid AS (
    SELECT c.plan, c.status, c.period_end, p.ai,
      c.payment_grace_started_at, c.payment_grace_ends_at,
      (c.status = 'past_due' AND c.first_paid_at IS NOT NULL
        AND c.payment_grace_started_at <= statement_timestamp()
        AND statement_timestamp() < c.payment_grace_ends_at) AS grace_active,
      count(*) OVER () > 1 AS conflict
    FROM previcloud_saas.contracts c JOIN previcloud_saas.plans p ON p.code = c.plan
    WHERE c.account_id = p_account AND (
      (c.status IN ('active','canceled') AND c.period_start <= statement_timestamp()
        AND statement_timestamp() < c.period_end)
      OR (c.status = 'past_due' AND c.first_paid_at IS NOT NULL
        AND c.payment_grace_started_at <= statement_timestamp()
        AND statement_timestamp() < c.payment_grace_ends_at)
    )
    ORDER BY p.ai DESC, c.period_end DESC, c.provider, c.external_id LIMIT 1
  ), concession AS (
    SELECT g.plan, g.ends_at, p.ai FROM previcloud_saas.grants g JOIN previcloud_saas.plans p ON p.code = g.plan
    WHERE g.account_id = p_account AND g.revoked_at IS NULL AND statement_timestamp() < g.ends_at
    ORDER BY p.ai DESC, g.ends_at DESC, g.id LIMIT 1
  ), effective AS (
    SELECT trial.*, paid.plan AS paid_plan, paid.status AS paid_status, paid.period_end,
      paid.ai AS paid_ai, paid.grace_active, paid.payment_grace_ends_at,
      concession.plan AS grant_plan, concession.ends_at AS grant_end, concession.ai AS grant_ai, paid.conflict,
      COALESCE(trial.started_at <= trial.server_now AND trial.server_now < trial.ends_at, false) AS trial_active
    FROM trial LEFT JOIN paid ON true LEFT JOIN concession ON true
  )
  SELECT e.profile_exists,
    CASE WHEN NOT e.profile_exists THEN 'unknown'
         WHEN e.paid_plan IS NOT NULL AND e.grace_active THEN 'payment_grace'
         WHEN e.paid_plan IS NOT NULL THEN e.paid_status
         WHEN e.grant_plan IS NOT NULL THEN 'active'
         WHEN e.trial_active THEN 'trialing'
         WHEN EXISTS (SELECT 1 FROM previcloud_saas.contracts c WHERE c.account_id=p_account
           AND c.status='past_due' AND (c.first_paid_at IS NULL OR c.payment_grace_ends_at IS NULL
             OR statement_timestamp() < c.payment_grace_started_at)) THEN 'past_due'
         WHEN e.ends_at IS NOT NULL
           OR EXISTS (SELECT 1 FROM previcloud_saas.contracts c WHERE c.account_id=p_account)
           OR EXISTS (SELECT 1 FROM previcloud_saas.grants g WHERE g.account_id=p_account) THEN 'expired'
         ELSE 'inactive' END,
    CASE WHEN e.profile_exists THEN COALESCE(e.paid_plan,e.grant_plan) END,
    CASE WHEN e.profile_exists THEN CASE WHEN e.paid_plan IS NOT NULL THEN 'simulated_subscription'
      WHEN e.grant_plan IS NOT NULL THEN 'admin_grant' WHEN e.trial_active THEN 'trial' ELSE 'none' END ELSE 'none' END,
    e.profile_exists AND (e.paid_plan IS NOT NULL OR e.grant_plan IS NOT NULL OR e.trial_active),
    e.profile_exists AND CASE WHEN e.paid_plan IS NOT NULL THEN (e.paid_ai AND NOT e.grace_active)
      ELSE COALESCE(e.grant_ai,e.trial_active,false) END,
    e.ends_at,
    CASE WHEN e.profile_exists THEN COALESCE(
      CASE WHEN e.grace_active THEN e.payment_grace_ends_at END,
      e.period_end,e.grant_end,CASE WHEN e.trial_active THEN e.ends_at END) END,
    e.server_now, COALESCE(e.conflict,false)
  FROM effective e;
$$;

-- New RPC signature carries the server-retrieved Stripe event timestamp.
-- The old signature is revoked from service_role so callers cannot bypass
-- grace bookkeeping; existing non-Billing callers are unaffected.
CREATE OR REPLACE FUNCTION public.billing_test_apply_reconcile(
 p_event text,p_token uuid,p_subscription text,p_customer text,p_generation bigint,
 p_plan text,p_status text,p_start timestamptz,p_end timestamptz,p_payment text,p_event_created timestamptz
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE account uuid; old_account uuid; generation_now bigint; stored jsonb;
 snapshot jsonb:=jsonb_build_array(p_subscription,p_customer,p_generation,p_plan,p_status,
   extract(epoch from p_start),extract(epoch from p_end),p_payment,extract(epoch from p_event_created));
BEGIN
 PERFORM 1 FROM previcloud_saas.stripe_test_inbox WHERE event_id=p_event FOR UPDATE;
 IF NOT FOUND THEN RETURN 'lease_lost'; END IF;
 SELECT a.snapshot INTO stored FROM previcloud_saas.stripe_test_reconciliation_audit a WHERE a.event_id=p_event;
 IF FOUND THEN RETURN CASE WHEN stored=snapshot THEN 'duplicate' ELSE 'conflict' END; END IF;
 PERFORM 1 FROM previcloud_saas.stripe_test_inbox
 WHERE event_id=p_event AND state='processing' AND lease_token=p_token AND lease_until>clock_timestamp();
 IF NOT FOUND THEN RETURN 'lease_lost'; END IF;
 SELECT generation INTO generation_now FROM previcloud_saas.stripe_test_reconciliation
 WHERE subscription_id=p_subscription AND customer_id=p_customer FOR UPDATE;
 IF NOT FOUND OR generation_now<>p_generation THEN RETURN 'stale'; END IF;
 SELECT account_id INTO account FROM previcloud_saas.stripe_test_customers WHERE customer_id=p_customer;
 IF account IS NULL THEN RETURN 'unmapped'; END IF;
 IF p_plan IS NULL OR p_plan NOT IN ('base','ai') OR p_status IS NULL
   OR p_status NOT IN ('active','canceled','past_due','expired','revoked')
   OR p_start IS NULL OR p_end IS NULL OR NOT isfinite(p_start) OR NOT isfinite(p_end) OR p_start>=p_end
   OR p_event_created IS NULL OR NOT isfinite(p_event_created) OR p_event_created>clock_timestamp()+interval '5 minutes'
   OR p_payment IS NULL OR p_payment NOT IN ('paid','unpaid')
   OR (p_status IN ('active','canceled') AND p_payment<>'paid') THEN RETURN 'invalid'; END IF;
 SELECT account_id INTO old_account FROM previcloud_saas.contracts
   WHERE provider='stripe' AND external_id=p_subscription FOR UPDATE;
 IF FOUND AND old_account<>account THEN RETURN 'conflict'; END IF;

 INSERT INTO previcloud_saas.contracts(provider,external_id,account_id,plan,status,period_start,period_end,revision,
   first_paid_at,payment_grace_started_at,payment_grace_ends_at)
 VALUES('stripe',p_subscription,account,p_plan,p_status,p_start,p_end,p_generation,
   CASE WHEN p_payment='paid' AND p_status IN ('active','canceled') THEN statement_timestamp() END,
   NULL,NULL)
 ON CONFLICT(provider,external_id) DO UPDATE SET
   plan=EXCLUDED.plan,status=EXCLUDED.status,period_start=EXCLUDED.period_start,
   period_end=EXCLUDED.period_end,revision=EXCLUDED.revision,
   first_paid_at=COALESCE(previcloud_saas.contracts.first_paid_at,EXCLUDED.first_paid_at),
   payment_grace_started_at=CASE
     WHEN EXCLUDED.status='past_due' AND previcloud_saas.contracts.first_paid_at IS NOT NULL
       THEN COALESCE(previcloud_saas.contracts.payment_grace_started_at,p_event_created)
     WHEN EXCLUDED.status IN ('active','canceled') AND p_payment='paid' THEN NULL
     ELSE previcloud_saas.contracts.payment_grace_started_at END,
   payment_grace_ends_at=CASE
     WHEN EXCLUDED.status='past_due' AND previcloud_saas.contracts.first_paid_at IS NOT NULL
       THEN COALESCE(previcloud_saas.contracts.payment_grace_ends_at,p_event_created+interval '72 hours')
     WHEN EXCLUDED.status IN ('active','canceled') AND p_payment='paid' THEN NULL
     ELSE previcloud_saas.contracts.payment_grace_ends_at END;

 INSERT INTO previcloud_saas.stripe_test_reconciliation_audit(event_id,subscription_id,account_id,generation,snapshot)
 VALUES(p_event,p_subscription,account,p_generation,snapshot);
 UPDATE previcloud_saas.stripe_test_inbox SET state='completed',lease_token=NULL,lease_until=NULL,last_error_code=NULL,updated_at=clock_timestamp()
 WHERE event_id=p_event;
 RETURN 'applied';
END $$;

REVOKE ALL ON FUNCTION public.billing_test_apply_reconcile(text,uuid,text,text,bigint,text,text,timestamptz,timestamptz,text,timestamptz)
  FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.billing_test_apply_reconcile(text,uuid,text,text,bigint,text,text,timestamptz,timestamptz,text,timestamptz)
  TO service_role;
REVOKE EXECUTE ON FUNCTION public.billing_test_apply_reconcile(text,uuid,text,text,bigint,text,text,timestamptz,timestamptz,text)
  FROM service_role;

