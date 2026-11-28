-- Apply after 20261127_stripe_billing_inbox_local.sql in the isolated stack.
ALTER TABLE previcloud_saas.stripe_test_inbox ADD COLUMN lease_token uuid;
ALTER TABLE previcloud_saas.stripe_test_inbox ADD COLUMN next_attempt_at timestamptz NOT NULL DEFAULT statement_timestamp();
CREATE INDEX stripe_test_inbox_due ON previcloud_saas.stripe_test_inbox (next_attempt_at, received_at)
  WHERE state IN ('pending', 'failed', 'processing');

CREATE FUNCTION public.saas_billing_claim_event()
RETURNS TABLE(event_id text, lease_token uuid, event_type text, attempts integer)
LANGUAGE sql SECURITY DEFINER SET search_path = ''
AS $$
  UPDATE previcloud_saas.stripe_test_inbox i
  SET state='processing', lease_token=gen_random_uuid(),
      lease_until=statement_timestamp() + interval '2 minutes',
      attempts=i.attempts+1, updated_at=statement_timestamp()
  WHERE i.event_id = (
    SELECT q.event_id FROM previcloud_saas.stripe_test_inbox q
    WHERE (q.state IN ('pending','failed') AND q.next_attempt_at <= statement_timestamp())
       OR (q.state='processing' AND q.lease_until < statement_timestamp())
    ORDER BY q.received_at, q.event_id FOR UPDATE SKIP LOCKED LIMIT 1
  )
  RETURNING i.event_id, i.lease_token, i.event_type, i.attempts;
$$;

CREATE FUNCTION public.saas_billing_fail_event(p_id text, p_token uuid, p_error text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
BEGIN
  IF p_error NOT IN ('provider_unavailable','unverified','unmapped','processing_error') THEN
    RAISE EXCEPTION 'invalid diagnostic code';
  END IF;
  UPDATE previcloud_saas.stripe_test_inbox
  SET state='failed', lease_token=NULL, lease_until=NULL, last_error_code=p_error,
      next_attempt_at=statement_timestamp() + make_interval(secs => LEAST(3600, 5 * power(2, LEAST(attempts, 9)))::integer),
      updated_at=statement_timestamp()
  WHERE event_id=p_id AND state='processing' AND lease_token=p_token AND lease_until > statement_timestamp();
  RETURN FOUND;
END;
$$;
REVOKE ALL ON FUNCTION public.saas_billing_claim_event(), public.saas_billing_fail_event(text,uuid,text)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.saas_billing_claim_event(), public.saas_billing_fail_event(text,uuid,text)
  TO service_role;
