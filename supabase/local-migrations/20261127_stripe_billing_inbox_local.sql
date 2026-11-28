-- Billing test inbox. Event identifiers permit a future worker to retrieve
-- Stripe's signed event again without storing client payloads or secrets.
CREATE TABLE previcloud_saas.stripe_test_inbox (
  event_id text PRIMARY KEY CHECK (event_id ~ '^evt_[A-Za-z0-9]+$'),
  event_type text NOT NULL CHECK (length(event_type) BETWEEN 1 AND 200),
  event_created bigint NOT NULL CHECK (event_created > 0),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','processing','completed','failed')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  lease_until timestamptz,
  last_error_code text,
  received_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT statement_timestamp()
);
ALTER TABLE previcloud_saas.stripe_test_inbox ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON previcloud_saas.stripe_test_inbox FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.saas_store_stripe_test_event(p_id text, p_type text, p_created bigint)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE existing previcloud_saas.stripe_test_inbox%ROWTYPE;
BEGIN
  IF p_id IS NULL OR p_id !~ '^evt_[A-Za-z0-9]+$'
      OR p_type IS NULL OR length(p_type) NOT BETWEEN 1 AND 200
      OR p_created IS NULL OR p_created <= 0 THEN
    RETURN 'invalid';
  END IF;
  INSERT INTO previcloud_saas.stripe_test_inbox (event_id,event_type,event_created)
    VALUES (p_id,p_type,p_created) ON CONFLICT DO NOTHING;
  IF FOUND THEN RETURN 'stored'; END IF;
  SELECT * INTO existing FROM previcloud_saas.stripe_test_inbox WHERE event_id=p_id;
  IF existing.event_type = p_type AND existing.event_created = p_created THEN RETURN 'duplicate'; END IF;
  RETURN 'conflict';
END;
$$;
REVOKE ALL ON FUNCTION public.saas_store_stripe_test_event(text,text,bigint)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.saas_store_stripe_test_event(text,text,bigint) TO service_role;
