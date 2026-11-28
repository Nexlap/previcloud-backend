-- Add conflict/invalid as permanent, operator-reviewable Billing diagnostics.
-- Apply after 20261127_billing_worker_operations_local.sql, local stack only.
CREATE OR REPLACE FUNCTION public.saas_billing_mark_event_permanent(p_id text, p_token uuid, p_error text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF p_error NOT IN ('unverified','unmapped','conflict','invalid') OR p_error IS NULL THEN
    RAISE EXCEPTION 'invalid permanent diagnostic code';
  END IF;
  UPDATE previcloud_saas.stripe_test_inbox
  SET state='failed', lease_token=NULL, lease_until=NULL,
      last_error_code=p_error, next_attempt_at='infinity', updated_at=clock_timestamp()
  WHERE event_id=p_id AND state='processing' AND lease_token=p_token
    AND lease_until>clock_timestamp();
  RETURN FOUND;
END $$;

CREATE OR REPLACE FUNCTION public.saas_billing_requeue_event(p_id text, p_expected_error text, p_ack text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF p_expected_error NOT IN ('unverified','unmapped','conflict','invalid') OR p_expected_error IS NULL
     OR p_ack IS DISTINCT FROM 'operator-reviewed' THEN
    RAISE EXCEPTION 'operator review confirmation required';
  END IF;
  UPDATE previcloud_saas.stripe_test_inbox
  SET state='pending', next_attempt_at=clock_timestamp(), updated_at=clock_timestamp()
  WHERE event_id=p_id AND state='failed' AND last_error_code=p_expected_error
    AND next_attempt_at='infinity'::timestamptz;
  RETURN FOUND;
END $$;
