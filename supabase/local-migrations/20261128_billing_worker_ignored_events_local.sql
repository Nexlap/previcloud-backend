-- Terminal handling for authenticated Stripe events unrelated to entitlements.
-- Local isolated stack only; no existing inbox row is deleted or rewritten.
BEGIN;

ALTER TABLE previcloud_saas.stripe_test_inbox
  DROP CONSTRAINT IF EXISTS stripe_test_inbox_state_check;
ALTER TABLE previcloud_saas.stripe_test_inbox
  ADD CONSTRAINT stripe_test_inbox_state_check
  CHECK (state IN ('pending','processing','completed','failed','ignored'));

CREATE OR REPLACE FUNCTION public.saas_billing_ignore_event(p_id text,p_token uuid,p_reason text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF p_reason IS DISTINCT FROM 'non_entitlement_event' THEN
    RAISE EXCEPTION 'invalid ignored event reason';
  END IF;
  UPDATE previcloud_saas.stripe_test_inbox
  SET state='ignored',lease_token=NULL,lease_until=NULL,last_error_code=p_reason,
      next_attempt_at='infinity'::timestamptz,updated_at=clock_timestamp()
  WHERE event_id=p_id AND event_type='customer.updated' AND state='processing'
    AND lease_token=p_token AND lease_until>clock_timestamp();
  RETURN FOUND;
END $$;
REVOKE ALL ON FUNCTION public.saas_billing_ignore_event(text,uuid,text)
  FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.saas_billing_ignore_event(text,uuid,text) TO service_role;

COMMIT;
