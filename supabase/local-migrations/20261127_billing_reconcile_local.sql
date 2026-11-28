-- Local-only reconciliation. Generation is issued before the provider read.
CREATE TABLE previcloud_saas.stripe_test_reconciliation (
 subscription_id text PRIMARY KEY CHECK (subscription_id ~ '^sub_[A-Za-z0-9]+$'),
 customer_id text NOT NULL,
 generation bigint NOT NULL CHECK(generation > 0),
 updated_at timestamptz NOT NULL DEFAULT statement_timestamp()
);
CREATE TABLE previcloud_saas.stripe_test_reconciliation_audit (
 event_id text PRIMARY KEY REFERENCES previcloud_saas.stripe_test_inbox(event_id),
 subscription_id text NOT NULL,
 account_id uuid NOT NULL,
 generation bigint NOT NULL,
 snapshot jsonb NOT NULL,
 applied_at timestamptz NOT NULL DEFAULT statement_timestamp()
);
ALTER TABLE previcloud_saas.stripe_test_reconciliation ENABLE ROW LEVEL SECURITY;
ALTER TABLE previcloud_saas.stripe_test_reconciliation_audit ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON previcloud_saas.stripe_test_reconciliation,previcloud_saas.stripe_test_reconciliation_audit FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION public.billing_test_account_for_customer(p_customer text)
RETURNS uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
 SELECT account_id FROM previcloud_saas.stripe_test_customers WHERE customer_id=p_customer;
$$;

CREATE FUNCTION public.billing_test_begin_reconcile(p_event text,p_token uuid,p_subscription text,p_customer text)
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE result bigint;
BEGIN
 IF p_subscription IS NULL OR p_subscription !~ '^sub_[A-Za-z0-9]+$' OR p_customer IS NULL OR p_customer !~ '^cus_[A-Za-z0-9]+$'
 THEN RAISE EXCEPTION 'invalid provider identifiers'; END IF;
 PERFORM 1 FROM previcloud_saas.stripe_test_inbox
 WHERE event_id=p_event AND state='processing' AND lease_token=p_token AND lease_until>clock_timestamp() FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'lease unavailable'; END IF;
 IF NOT EXISTS(SELECT 1 FROM previcloud_saas.stripe_test_customers WHERE customer_id=p_customer)
 THEN RAISE EXCEPTION 'customer unmapped'; END IF;
 INSERT INTO previcloud_saas.stripe_test_reconciliation(subscription_id,customer_id,generation)
 VALUES(p_subscription,p_customer,1)
 ON CONFLICT(subscription_id) DO UPDATE SET generation=previcloud_saas.stripe_test_reconciliation.generation+1,updated_at=clock_timestamp()
 WHERE previcloud_saas.stripe_test_reconciliation.customer_id=EXCLUDED.customer_id
 RETURNING generation INTO result;
 IF result IS NULL THEN RAISE EXCEPTION 'customer conflict'; END IF;
 RETURN result;
END $$;

CREATE OR REPLACE FUNCTION public.billing_test_apply_reconcile(
 p_event text,p_token uuid,p_subscription text,p_customer text,p_generation bigint,
 p_plan text,p_status text,p_start timestamptz,p_end timestamptz,p_payment text
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE account uuid; old_account uuid; generation_now bigint; stored jsonb;
 snapshot jsonb:=jsonb_build_array(p_subscription,p_customer,p_generation,p_plan,p_status,extract(epoch from p_start),extract(epoch from p_end),p_payment);
BEGIN
 -- Lock before checking the audit: a competing writer may commit while waiting.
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
 IF p_plan IS NULL OR p_plan NOT IN ('base','ai') OR p_status IS NULL OR p_status NOT IN ('active','canceled','past_due','expired','revoked')
 OR p_start IS NULL OR p_end IS NULL OR NOT isfinite(p_start) OR NOT isfinite(p_end) OR p_start>=p_end
 OR p_payment IS NULL OR p_payment NOT IN ('paid','unpaid')
 OR (p_status IN ('active','canceled') AND p_payment<>'paid') THEN RETURN 'invalid'; END IF;
 SELECT account_id INTO old_account FROM previcloud_saas.contracts WHERE provider='stripe' AND external_id=p_subscription FOR UPDATE;
 IF FOUND AND old_account<>account THEN RETURN 'conflict'; END IF;
 INSERT INTO previcloud_saas.contracts(provider,external_id,account_id,plan,status,period_start,period_end,revision)
 VALUES('stripe',p_subscription,account,p_plan,p_status,p_start,p_end,p_generation)
 ON CONFLICT(provider,external_id) DO UPDATE SET plan=EXCLUDED.plan,status=EXCLUDED.status,
 period_start=EXCLUDED.period_start,period_end=EXCLUDED.period_end,revision=EXCLUDED.revision;
 INSERT INTO previcloud_saas.stripe_test_reconciliation_audit(event_id,subscription_id,account_id,generation,snapshot)
 VALUES(p_event,p_subscription,account,p_generation,snapshot);
 UPDATE previcloud_saas.stripe_test_inbox SET state='completed',lease_token=NULL,lease_until=NULL,last_error_code=NULL,updated_at=clock_timestamp()
 WHERE event_id=p_event;
 RETURN 'applied';
END $$;
REVOKE ALL ON FUNCTION public.billing_test_account_for_customer(text),public.billing_test_begin_reconcile(text,uuid,text,text),
 public.billing_test_apply_reconcile(text,uuid,text,text,bigint,text,text,timestamptz,timestamptz,text)
 FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.billing_test_account_for_customer(text),public.billing_test_begin_reconcile(text,uuid,text,text),
 public.billing_test_apply_reconcile(text,uuid,text,text,bigint,text,text,timestamptz,timestamptz,text) TO service_role;
