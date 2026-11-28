CREATE FUNCTION public.saas_billing_claim_test_event(p_event text)
RETURNS TABLE(event_id text, lease_token uuid, event_type text, attempts integer)
LANGUAGE sql SECURITY DEFINER SET search_path='' AS $$
 UPDATE previcloud_saas.stripe_test_inbox i
 SET state='processing',lease_token=gen_random_uuid(),lease_until=statement_timestamp()+interval '2 minutes',
 attempts=i.attempts+1,updated_at=statement_timestamp()
 WHERE i.event_id=(SELECT q.event_id FROM previcloud_saas.stripe_test_inbox q
 WHERE q.event_id=p_event AND ((q.state IN ('pending','failed') AND q.next_attempt_at<=statement_timestamp())
 OR (q.state='processing' AND q.lease_until<statement_timestamp())) FOR UPDATE SKIP LOCKED)
 RETURNING i.event_id,i.lease_token,i.event_type,i.attempts;
$$;
REVOKE ALL ON FUNCTION public.saas_billing_claim_test_event(text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.saas_billing_claim_test_event(text) TO service_role;
