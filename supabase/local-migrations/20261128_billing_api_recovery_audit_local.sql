-- Local-only audit support for explicitly authorized Stripe test API recovery.
-- Existing inbox rows keep NULL provenance: their origin cannot be inferred.
BEGIN;

ALTER TABLE previcloud_saas.stripe_test_inbox
  ADD COLUMN IF NOT EXISTS ingest_source text
    CHECK (ingest_source IS NULL OR ingest_source IN ('webhook','api_recovery')),
  ADD COLUMN IF NOT EXISTS recovery_id uuid UNIQUE;

ALTER TABLE previcloud_saas.stripe_test_reconciliation_audit
  ADD COLUMN IF NOT EXISTS ingest_source text
    CHECK (ingest_source IS NULL OR ingest_source IN ('webhook','api_recovery')),
  ADD COLUMN IF NOT EXISTS recovery_id uuid;

CREATE TABLE IF NOT EXISTS previcloud_saas.stripe_test_api_recovery_audit (
  recovery_id uuid PRIMARY KEY,
  event_id text NOT NULL UNIQUE REFERENCES previcloud_saas.stripe_test_inbox(event_id),
  operation_id uuid NOT NULL UNIQUE,
  account_id uuid NOT NULL REFERENCES auth.users(id),
  customer_id text NOT NULL CHECK (customer_id ~ '^cus_[A-Za-z0-9]+$'),
  subscription_id text NOT NULL CHECK (subscription_id ~ '^sub_[A-Za-z0-9]+$'),
  invoice_id text NOT NULL CHECK (invoice_id ~ '^in_[A-Za-z0-9]+$'),
  event_type text NOT NULL CHECK (length(event_type) BETWEEN 1 AND 200),
  outcome text NOT NULL CHECK (outcome IN ('queued','completed','failed')),
  reason_code text,
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT statement_timestamp()
);
ALTER TABLE previcloud_saas.stripe_test_api_recovery_audit ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON previcloud_saas.stripe_test_api_recovery_audit FROM PUBLIC,anon,authenticated,service_role;

CREATE OR REPLACE FUNCTION public.saas_store_stripe_test_event(p_id text, p_type text, p_created bigint)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE existing previcloud_saas.stripe_test_inbox%ROWTYPE;
BEGIN
  IF p_id IS NULL OR p_id !~ '^evt_[A-Za-z0-9]+$'
     OR p_type IS NULL OR length(p_type) NOT BETWEEN 1 AND 200
     OR p_created IS NULL OR p_created <= 0 THEN RETURN 'invalid'; END IF;
  INSERT INTO previcloud_saas.stripe_test_inbox(event_id,event_type,event_created,ingest_source)
  VALUES(p_id,p_type,p_created,'webhook') ON CONFLICT DO NOTHING;
  IF FOUND THEN RETURN 'stored'; END IF;
  SELECT * INTO existing FROM previcloud_saas.stripe_test_inbox WHERE event_id=p_id;
  IF existing.event_type=p_type AND existing.event_created=p_created
     AND (existing.ingest_source IS NULL OR existing.ingest_source IN ('webhook','api_recovery')) THEN RETURN 'duplicate'; END IF;
  RETURN 'conflict';
END $$;
REVOKE ALL ON FUNCTION public.saas_store_stripe_test_event(text,text,bigint)
  FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.saas_store_stripe_test_event(text,text,bigint) TO service_role;

CREATE OR REPLACE FUNCTION public.billing_test_store_recovery_event(
  p_event text,p_type text,p_created bigint,p_account uuid,p_customer text,
  p_subscription text,p_invoice text,p_recovery uuid,p_operation uuid,p_ack text
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE stored previcloud_saas.stripe_test_api_recovery_audit%ROWTYPE;
BEGIN
  IF p_ack IS DISTINCT FROM 'authorized-local-test-recovery'
     OR p_event IS NULL OR p_event !~ '^evt_[A-Za-z0-9]+$'
     OR p_type IS NULL OR length(p_type) NOT BETWEEN 1 AND 200
     OR p_created IS NULL OR p_created<=0
     OR p_account IS NULL OR p_customer IS NULL OR p_customer !~ '^cus_[A-Za-z0-9]+$'
     OR p_subscription IS NULL OR p_subscription !~ '^sub_[A-Za-z0-9]+$'
     OR p_invoice IS NULL OR p_invoice !~ '^in_[A-Za-z0-9]+$'
     OR p_recovery IS NULL OR p_operation IS NULL THEN RETURN 'invalid'; END IF;
  IF NOT EXISTS (SELECT 1 FROM previcloud_saas.stripe_test_customers
                 WHERE account_id=p_account AND customer_id=p_customer) THEN RETURN 'unmapped'; END IF;
  INSERT INTO previcloud_saas.stripe_test_inbox(event_id,event_type,event_created,ingest_source,recovery_id)
  VALUES(p_event,p_type,p_created,'api_recovery',p_recovery) ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN
    SELECT * INTO stored FROM previcloud_saas.stripe_test_api_recovery_audit WHERE event_id=p_event;
    IF FOUND AND stored.account_id=p_account AND stored.customer_id=p_customer
       AND stored.subscription_id=p_subscription AND stored.invoice_id=p_invoice
       AND stored.event_type=p_type THEN RETURN 'duplicate'; END IF;
    RETURN 'conflict';
  END IF;
  INSERT INTO previcloud_saas.stripe_test_api_recovery_audit(
    recovery_id,event_id,operation_id,account_id,customer_id,subscription_id,invoice_id,event_type,outcome
  ) VALUES(p_recovery,p_event,p_operation,p_account,p_customer,p_subscription,p_invoice,p_type,'queued');
  RETURN 'stored';
END $$;
REVOKE ALL ON FUNCTION public.billing_test_store_recovery_event(text,text,bigint,uuid,text,text,text,uuid,uuid,text)
  FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.billing_test_store_recovery_event(text,text,bigint,uuid,text,text,text,uuid,uuid,text)
  TO service_role;

CREATE OR REPLACE FUNCTION public.billing_test_sync_recovery_audit()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF NEW.state='completed' THEN
    UPDATE previcloud_saas.stripe_test_api_recovery_audit
      SET outcome='completed',reason_code=NULL,updated_at=clock_timestamp()
      WHERE event_id=NEW.event_id;
  ELSIF NEW.state='failed' THEN
    UPDATE previcloud_saas.stripe_test_api_recovery_audit
      SET outcome='failed',reason_code=NEW.last_error_code,updated_at=clock_timestamp()
      WHERE event_id=NEW.event_id;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS billing_test_sync_recovery_audit ON previcloud_saas.stripe_test_inbox;
CREATE TRIGGER billing_test_sync_recovery_audit
AFTER UPDATE OF state ON previcloud_saas.stripe_test_inbox
FOR EACH ROW EXECUTE FUNCTION public.billing_test_sync_recovery_audit();

CREATE OR REPLACE FUNCTION public.billing_test_set_reconciliation_provenance()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  SELECT i.ingest_source,i.recovery_id INTO NEW.ingest_source,NEW.recovery_id
  FROM previcloud_saas.stripe_test_inbox i WHERE i.event_id=NEW.event_id;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS billing_test_set_reconciliation_provenance ON previcloud_saas.stripe_test_reconciliation_audit;
CREATE TRIGGER billing_test_set_reconciliation_provenance
BEFORE INSERT ON previcloud_saas.stripe_test_reconciliation_audit
FOR EACH ROW EXECUTE FUNCTION public.billing_test_set_reconciliation_provenance();

REVOKE ALL ON FUNCTION public.billing_test_sync_recovery_audit(),public.billing_test_set_reconciliation_provenance()
  FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
