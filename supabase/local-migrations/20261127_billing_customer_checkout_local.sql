-- 02.3F: isolated test-only Customer and Checkout persistence.
CREATE TABLE previcloud_saas.stripe_test_customers (
  account_id uuid PRIMARY KEY REFERENCES auth.users(id),
  customer_id text UNIQUE,
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  CHECK (customer_id IS NULL OR customer_id ~ '^cus_[A-Za-z0-9]+$')
);
CREATE TABLE previcloud_saas.stripe_test_checkouts (
  operation_id uuid PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES auth.users(id),
  plan text NOT NULL REFERENCES previcloud_saas.plans(code),
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  lease_token uuid,
  lease_until timestamptz,
  session_id text UNIQUE,
  session_expires_at timestamptz,
  CHECK (session_id IS NULL OR session_id ~ '^cs_test_[A-Za-z0-9]+$')
);
CREATE UNIQUE INDEX stripe_test_checkout_one_pending ON previcloud_saas.stripe_test_checkouts(account_id)
 WHERE session_id IS NULL;
ALTER TABLE previcloud_saas.stripe_test_customers ENABLE ROW LEVEL SECURITY;
ALTER TABLE previcloud_saas.stripe_test_checkouts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON previcloud_saas.stripe_test_customers, previcloud_saas.stripe_test_checkouts FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION public.billing_test_claim(p_account uuid,p_operation uuid,p_plan text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE c previcloud_saas.stripe_test_customers%ROWTYPE;
 a previcloud_saas.stripe_test_checkouts%ROWTYPE; tok uuid:=gen_random_uuid();
BEGIN
 IF p_account IS NULL OR p_operation IS NULL OR p_plan NOT IN ('base','ai') THEN RETURN jsonb_build_object('result','invalid'); END IF;
 PERFORM pg_advisory_xact_lock(24001,hashtext(p_account::text));
 PERFORM 1 FROM auth.users WHERE id=p_account FOR KEY SHARE;
 IF NOT FOUND THEN RETURN jsonb_build_object('result','not_found'); END IF;
 IF EXISTS (SELECT 1 FROM previcloud_saas.contracts WHERE account_id=p_account AND status IN ('active','canceled','past_due') AND period_end>statement_timestamp())
 THEN RETURN jsonb_build_object('result','active_contract'); END IF;
 INSERT INTO previcloud_saas.stripe_test_customers(account_id) VALUES(p_account) ON CONFLICT DO NOTHING;
 SELECT * INTO c FROM previcloud_saas.stripe_test_customers WHERE account_id=p_account;
 SELECT * INTO a FROM previcloud_saas.stripe_test_checkouts WHERE operation_id=p_operation;
 IF FOUND AND (a.account_id<>p_account OR a.plan<>p_plan) THEN RETURN jsonb_build_object('result','conflict'); END IF;
 IF NOT FOUND THEN
   IF EXISTS (SELECT 1 FROM previcloud_saas.stripe_test_checkouts WHERE account_id=p_account AND
      (session_id IS NULL OR session_expires_at IS NULL OR session_expires_at>statement_timestamp()))
   THEN RETURN jsonb_build_object('result','checkout_exists'); END IF;
   INSERT INTO previcloud_saas.stripe_test_checkouts(operation_id,account_id,plan) VALUES(p_operation,p_account,p_plan) RETURNING * INTO a;
 END IF;
 IF a.session_id IS NOT NULL THEN RETURN jsonb_build_object('result','existing','session_id',a.session_id,'customer_id',c.customer_id); END IF;
 IF a.created_at < statement_timestamp()-interval '23 hours' OR (c.customer_id IS NULL AND c.created_at < statement_timestamp()-interval '23 hours')
 THEN RETURN jsonb_build_object('result','reconciliation_required'); END IF;
 IF a.lease_until>statement_timestamp() THEN RETURN jsonb_build_object('result','busy'); END IF;
 UPDATE previcloud_saas.stripe_test_checkouts SET lease_token=tok,lease_until=statement_timestamp()+interval '2 minutes' WHERE operation_id=p_operation;
 RETURN jsonb_build_object('result','claimed','lease_token',tok,'customer_id',c.customer_id,
   'customer_key','pc-test-customer-'||p_account::text,'checkout_key','pc-test-checkout-'||p_operation::text);
END $$;

CREATE FUNCTION public.billing_test_bind_customer(p_account uuid,p_operation uuid,p_token uuid,p_customer text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
 PERFORM pg_advisory_xact_lock(24001,hashtext(p_account::text));
 IF p_customer !~ '^cus_[A-Za-z0-9]+$' OR NOT EXISTS(SELECT 1 FROM previcloud_saas.stripe_test_checkouts
  WHERE operation_id=p_operation AND account_id=p_account AND lease_token=p_token AND lease_until>statement_timestamp()) THEN RETURN false; END IF;
 UPDATE previcloud_saas.stripe_test_customers SET customer_id=p_customer
  WHERE account_id=p_account AND (customer_id IS NULL OR customer_id=p_customer);
 RETURN FOUND;
END $$;

CREATE FUNCTION public.billing_test_save_checkout(p_account uuid,p_operation uuid,p_token uuid,p_session text,p_expires timestamptz)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
 IF p_session !~ '^cs_test_[A-Za-z0-9]+$' OR p_expires IS NULL OR p_expires<=statement_timestamp() OR NOT isfinite(p_expires)
 THEN RETURN false; END IF;
 UPDATE previcloud_saas.stripe_test_checkouts SET session_id=p_session,session_expires_at=p_expires,lease_token=NULL,lease_until=NULL
 WHERE operation_id=p_operation AND account_id=p_account AND lease_token=p_token AND lease_until>statement_timestamp() AND session_id IS NULL;
 RETURN FOUND;
END $$;

CREATE FUNCTION public.billing_test_customer(p_account uuid)
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
 SELECT customer_id FROM previcloud_saas.stripe_test_customers WHERE account_id=p_account;
$$;
REVOKE ALL ON FUNCTION public.billing_test_claim(uuid,uuid,text),public.billing_test_bind_customer(uuid,uuid,uuid,text),
 public.billing_test_save_checkout(uuid,uuid,uuid,text,timestamptz),public.billing_test_customer(uuid)
 FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.billing_test_claim(uuid,uuid,text),public.billing_test_bind_customer(uuid,uuid,uuid,text),
 public.billing_test_save_checkout(uuid,uuid,uuid,text,timestamptz),public.billing_test_customer(uuid) TO service_role;
