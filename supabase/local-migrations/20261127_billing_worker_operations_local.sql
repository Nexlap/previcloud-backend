-- Additive local-only operator controls for permanently invalid/unmapped events.
-- Apply after 20261127_billing_worker_lease_local.sql.
CREATE FUNCTION public.saas_billing_mark_event_permanent(p_id text, p_token uuid, p_error text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF p_error IS DISTINCT FROM 'unverified' AND p_error IS DISTINCT FROM 'unmapped' THEN
    RAISE EXCEPTION 'invalid permanent diagnostic code';
  END IF;
  UPDATE previcloud_saas.stripe_test_inbox
  SET state='failed', lease_token=NULL, lease_until=NULL,
      last_error_code=p_error, next_attempt_at='infinity', updated_at=clock_timestamp()
  WHERE event_id=p_id AND state='processing' AND lease_token=p_token
    AND lease_until>clock_timestamp();
  RETURN FOUND;
END $$;

CREATE FUNCTION public.saas_billing_requeue_event(p_id text, p_expected_error text, p_ack text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF (p_expected_error IS DISTINCT FROM 'unverified' AND p_expected_error IS DISTINCT FROM 'unmapped')
     OR p_ack IS DISTINCT FROM 'operator-reviewed' THEN
    RAISE EXCEPTION 'operator review confirmation required';
  END IF;
  UPDATE previcloud_saas.stripe_test_inbox
  SET state='pending', next_attempt_at=clock_timestamp(), updated_at=clock_timestamp()
  WHERE event_id=p_id AND state='failed' AND last_error_code=p_expected_error
    AND next_attempt_at='infinity'::timestamptz;
  RETURN FOUND;
END $$;

CREATE FUNCTION public.saas_billing_event_status(p_id text)
RETURNS TABLE(event_id text,state text,attempts integer,last_error_code text,next_attempt_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT i.event_id,i.state,i.attempts,i.last_error_code,i.next_attempt_at
  FROM previcloud_saas.stripe_test_inbox i WHERE i.event_id=p_id;
$$;

REVOKE ALL ON FUNCTION public.saas_billing_mark_event_permanent(text,uuid,text),
  public.saas_billing_requeue_event(text,text,text), public.saas_billing_event_status(text)
  FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.saas_billing_mark_event_permanent(text,uuid,text),
  public.saas_billing_requeue_event(text,text,text), public.saas_billing_event_status(text)
  TO service_role;
