-- Phase 02.1. Apply explicitly to the isolated local database.
CREATE SCHEMA previcloud_saas;
REVOKE ALL ON SCHEMA previcloud_saas FROM PUBLIC, anon, authenticated, service_role;

CREATE TABLE previcloud_saas.trials (
  account_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  started_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  CHECK (ends_at - started_at = interval '336 hours')
);

CREATE TABLE previcloud_saas.referral_codes (
  account_id uuid PRIMARY KEY REFERENCES auth.users(id),
  code_hash text NOT NULL UNIQUE CHECK (code_hash ~ '^[0-9a-f]{64}$')
);

CREATE TABLE previcloud_saas.referral_attributions (
  referred_id uuid PRIMARY KEY REFERENCES auth.users(id),
  referrer_id uuid NOT NULL REFERENCES previcloud_saas.referral_codes(account_id),
  attributed_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  CHECK (referred_id <> referrer_id)
);

-- Initial storage only. A later trusted writer must enforce cleared payment,
-- maturity, the rolling cap, account locking and the available credit balance.
CREATE TABLE previcloud_saas.referral_credits (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  referred_id uuid NOT NULL REFERENCES previcloud_saas.referral_attributions(referred_id),
  operation_key text NOT NULL UNIQUE CHECK (length(operation_key) BETWEEN 1 AND 250),
  kind text NOT NULL CHECK (kind IN ('award', 'redemption', 'reversal')),
  cents integer NOT NULL CHECK (cents BETWEEN 1 AND 300),
  recorded_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  CHECK (kind <> 'award' OR cents = 300)
);
CREATE UNIQUE INDEX referral_one_award ON previcloud_saas.referral_credits (referred_id) WHERE kind = 'award';

ALTER TABLE previcloud_saas.trials ENABLE ROW LEVEL SECURITY;
ALTER TABLE previcloud_saas.referral_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE previcloud_saas.referral_attributions ENABLE ROW LEVEL SECURITY;
ALTER TABLE previcloud_saas.referral_credits ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON ALL TABLES IN SCHEMA previcloud_saas FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA previcloud_saas FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.saas_start_trial(p_account_id uuid)
RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = ''
AS $$
  INSERT INTO previcloud_saas.trials (account_id, started_at, ends_at)
  VALUES (p_account_id, statement_timestamp(), statement_timestamp() + interval '336 hours')
  ON CONFLICT (account_id) DO NOTHING;
$$;

CREATE FUNCTION public.saas_read_trial(p_account_id uuid)
RETURNS TABLE(started_at timestamptz, ends_at timestamptz, server_now timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $$
  SELECT t.started_at, t.ends_at, statement_timestamp()
  FROM (VALUES (1)) AS anchor(n)
  LEFT JOIN previcloud_saas.trials t ON t.account_id = p_account_id;
$$;

REVOKE ALL ON FUNCTION public.saas_start_trial(uuid), public.saas_read_trial(uuid)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.saas_start_trial(uuid), public.saas_read_trial(uuid) TO service_role;
