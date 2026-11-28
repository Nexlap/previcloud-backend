-- Phase 02.2. Apply as one transaction only to the isolated local stack.
CREATE TABLE previcloud_saas.legal_acceptances (
  account_id uuid REFERENCES auth.users(id) ON DELETE CASCADE,
  terms_version text NOT NULL,
  privacy_version text NOT NULL,
  accepted_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (account_id, terms_version, privacy_version)
);
ALTER TABLE previcloud_saas.legal_acceptances ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON previcloud_saas.legal_acceptances FROM PUBLIC, anon, authenticated, service_role;
REVOKE EXECUTE ON FUNCTION public.saas_start_trial(uuid) FROM service_role;

CREATE FUNCTION public.saas_accept_and_start_trial(p_account_id uuid, p_terms text, p_privacy text)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
BEGIN
  IF p_terms IS DISTINCT FROM 'local-terms-02.2-v1' OR p_privacy IS DISTINCT FROM 'local-privacy-02.2-v1' THEN
    RETURN 'legal_version_mismatch';
  END IF;
  PERFORM 1 FROM auth.users u
  WHERE u.id = p_account_id AND NOT u.is_anonymous
    AND ((u.raw_app_meta_data->>'provider' = 'email' AND u.email_confirmed_at IS NOT NULL)
      OR (u.raw_app_meta_data->>'provider' = 'phone' AND u.phone_confirmed_at IS NOT NULL))
  FOR UPDATE;
  IF NOT FOUND THEN RETURN 'unverified'; END IF;
  PERFORM 1 FROM public.profiles p WHERE p.id = p_account_id FOR KEY SHARE;
  IF NOT FOUND THEN RETURN 'profile_missing'; END IF;

  INSERT INTO previcloud_saas.legal_acceptances (account_id, terms_version, privacy_version)
  VALUES (p_account_id, p_terms, p_privacy)
  ON CONFLICT DO NOTHING;

  INSERT INTO previcloud_saas.trials (account_id, started_at, ends_at)
  VALUES (p_account_id, statement_timestamp(), statement_timestamp() + interval '336 hours')
  ON CONFLICT (account_id) DO NOTHING;
  RETURN 'ok';
END;
$$;

CREATE FUNCTION public.saas_trial_access(p_account_id uuid)
RETURNS TABLE(profile_exists boolean, started_at timestamptz, ends_at timestamptz, server_now timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $$
  SELECT EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = p_account_id),
    t.started_at, t.ends_at, statement_timestamp()
  FROM (VALUES (1)) AS anchor(n)
  LEFT JOIN previcloud_saas.trials t ON t.account_id = p_account_id
    AND EXISTS (
      SELECT 1 FROM previcloud_saas.legal_acceptances a WHERE a.account_id = t.account_id
        AND a.terms_version = 'local-terms-02.2-v1' AND a.privacy_version = 'local-privacy-02.2-v1'
    );
$$;

REVOKE ALL ON FUNCTION public.saas_accept_and_start_trial(uuid,text,text), public.saas_trial_access(uuid)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.saas_accept_and_start_trial(uuid,text,text), public.saas_trial_access(uuid)
  TO service_role;

CREATE FUNCTION public.saas_can_write()
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.saas_trial_access(auth.uid()) a
    WHERE a.profile_exists AND a.started_at <= a.server_now AND a.server_now < a.ends_at
  );
$$;
REVOKE ALL ON FUNCTION public.saas_can_write() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.saas_can_write() TO anon, authenticated;

DO $$
DECLARE name text;
BEGIN
  FOREACH name IN ARRAY ARRAY[
    'preventivi', 'clienti', 'servizi', 'abbonamenti', 'rate_abbonamento',
    'metodi_pagamento', 'preventivo_invii', 'preventivo_invii_eventi', 'prodotti_digitali', 'trascrizioni'
  ] LOOP
    EXECUTE format('CREATE POLICY saas_insert ON public.%I AS RESTRICTIVE FOR INSERT TO anon, authenticated WITH CHECK ((SELECT public.saas_can_write()))', name);
    EXECUTE format('CREATE POLICY saas_update ON public.%I AS RESTRICTIVE FOR UPDATE TO anon, authenticated USING ((SELECT public.saas_can_write())) WITH CHECK ((SELECT public.saas_can_write()))', name);
    EXECUTE format('CREATE POLICY saas_delete ON public.%I AS RESTRICTIVE FOR DELETE TO anon, authenticated USING ((SELECT public.saas_can_write()))', name);
    EXECUTE format('REVOKE TRUNCATE, TRIGGER ON public.%I FROM PUBLIC, anon, authenticated', name);
  END LOOP;
END;
$$;

CREATE POLICY saas_storage_insert ON storage.objects AS RESTRICTIVE FOR INSERT TO anon, authenticated
  WITH CHECK (bucket_id NOT IN ('preventivi-pdf', 'loghi') OR (SELECT public.saas_can_write()));
CREATE POLICY saas_storage_update ON storage.objects AS RESTRICTIVE FOR UPDATE TO anon, authenticated
  USING (bucket_id NOT IN ('preventivi-pdf', 'loghi') OR (SELECT public.saas_can_write()))
  WITH CHECK (bucket_id NOT IN ('preventivi-pdf', 'loghi') OR (SELECT public.saas_can_write()));
CREATE POLICY saas_storage_delete ON storage.objects AS RESTRICTIVE FOR DELETE TO anon, authenticated
  USING (bucket_id NOT IN ('preventivi-pdf', 'loghi') OR (SELECT public.saas_can_write()));
