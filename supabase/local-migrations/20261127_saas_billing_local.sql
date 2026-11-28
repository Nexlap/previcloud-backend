-- Phase 02.3. Local simulation only. Apply after 02.2 in one transaction.
CREATE TABLE previcloud_saas.plans (
  code text PRIMARY KEY,
  monthly_cents integer NOT NULL CHECK (monthly_cents > 0),
  currency text NOT NULL,
  ai boolean NOT NULL
);
INSERT INTO previcloud_saas.plans VALUES ('base', 499, 'EUR', false), ('ai', 999, 'EUR', true);

CREATE TABLE previcloud_saas.contracts (
  provider text NOT NULL CHECK (provider IN ('stripe','apple','google')),
  external_id text NOT NULL,
  account_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  plan text NOT NULL REFERENCES previcloud_saas.plans(code),
  status text NOT NULL CHECK (status IN ('active','canceled','past_due','expired','revoked')),
  period_start timestamptz NOT NULL CHECK (isfinite(period_start)),
  period_end timestamptz NOT NULL CHECK (isfinite(period_end)),
  revision bigint NOT NULL CHECK (revision > 0),
  PRIMARY KEY (provider, external_id),
  CHECK (period_start < period_end)
);
CREATE INDEX saas_contract_account ON previcloud_saas.contracts(account_id);

-- The only ingest in this phase is synthetic. No live or verified payment can be recorded here.
CREATE TABLE previcloud_saas.simulated_provider_events (
  provider text NOT NULL,
  event_id text NOT NULL,
  account_id uuid NOT NULL,
  snapshot jsonb NOT NULL,
  payment_status text NOT NULL CHECK (payment_status IN ('none','paid','failed','refunded')),
  outcome text NOT NULL CHECK (outcome IN ('applied','stale','conflict')),
  recorded_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (provider, event_id)
);
CREATE INDEX saas_event_account ON previcloud_saas.simulated_provider_events(account_id, recorded_at DESC);

CREATE TABLE previcloud_saas.grants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  plan text NOT NULL REFERENCES previcloud_saas.plans(code),
  kind text NOT NULL CHECK (kind IN ('manual','promotion','extension')),
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  ends_at timestamptz NOT NULL CHECK (isfinite(ends_at)),
  revoked_at timestamptz,
  CHECK (created_at < ends_at)
);
CREATE INDEX saas_grant_account ON previcloud_saas.grants(account_id, ends_at);

-- Retention policy for admin history and retired account UUIDs must be set before release.
CREATE TABLE previcloud_saas.admin_audit (
  operation_id uuid PRIMARY KEY,
  actor_id uuid NOT NULL,
  account_id uuid NOT NULL,
  action text NOT NULL CHECK (action IN ('grant','revoke')),
  grant_id uuid NOT NULL,
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 300),
  request jsonb NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT statement_timestamp()
);
CREATE INDEX saas_audit_account ON previcloud_saas.admin_audit(account_id, recorded_at DESC);

ALTER TABLE previcloud_saas.plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE previcloud_saas.contracts ENABLE ROW LEVEL SECURITY;
ALTER TABLE previcloud_saas.simulated_provider_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE previcloud_saas.grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE previcloud_saas.admin_audit ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON previcloud_saas.plans, previcloud_saas.contracts,
  previcloud_saas.simulated_provider_events, previcloud_saas.grants, previcloud_saas.admin_audit
  FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.saas_apply_simulated_event(
  p_provider text, p_event text, p_account uuid, p_contract text, p_revision bigint,
  p_plan text, p_status text, p_start timestamptz, p_end timestamptz, p_payment text
) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  payload jsonb := jsonb_build_array(p_contract,p_revision,p_plan,p_status,extract(epoch FROM p_start),extract(epoch FROM p_end),p_payment);
  existing previcloud_saas.simulated_provider_events%ROWTYPE;
  contract previcloud_saas.contracts%ROWTYPE;
  result text := 'applied';
BEGIN
  IF p_event IS NULL OR length(p_event) NOT BETWEEN 1 AND 150 OR p_contract IS NULL OR
      length(p_contract) NOT BETWEEN 1 AND 150 OR p_provider IS NULL OR
      p_provider NOT IN ('stripe','apple','google') OR p_revision IS NULL OR p_revision <= 0 OR
      p_start IS NULL OR p_end IS NULL OR NOT isfinite(p_start) OR NOT isfinite(p_end) OR p_start >= p_end OR
      p_status IS NULL OR p_status NOT IN ('active','canceled','past_due','expired','revoked') OR
      p_payment IS NULL OR p_payment NOT IN ('none','paid','failed','refunded') OR
      NOT EXISTS (SELECT 1 FROM previcloud_saas.plans WHERE code = p_plan) THEN
    RETURN 'invalid';
  END IF;
  -- Serialize delivery by event, then contract, including races across distinct accounts.
  PERFORM pg_advisory_xact_lock(23031, hashtext(p_provider || ':' || p_event));
  SELECT * INTO existing FROM previcloud_saas.simulated_provider_events
    WHERE provider = p_provider AND event_id = p_event;
  IF FOUND THEN
    RETURN CASE WHEN existing.account_id = p_account AND existing.snapshot = payload
      THEN 'duplicate' ELSE 'conflict' END;
  END IF;

  PERFORM pg_advisory_xact_lock(23032, hashtext(p_provider || ':' || p_contract));
  PERFORM 1 FROM auth.users WHERE id = p_account FOR KEY SHARE;
  IF NOT FOUND THEN RETURN 'account_missing'; END IF;
  SELECT * INTO contract FROM previcloud_saas.contracts WHERE provider = p_provider AND external_id = p_contract;
  IF FOUND THEN
    IF contract.account_id <> p_account THEN result := 'conflict';
    ELSIF contract.revision > p_revision THEN result := 'stale';
    ELSIF contract.revision = p_revision THEN
      result := CASE WHEN (contract.plan, contract.status, contract.period_start, contract.period_end)
        IS NOT DISTINCT FROM (p_plan,p_status,p_start,p_end) THEN 'stale' ELSE 'conflict' END;
    END IF;
  END IF;

  IF result = 'applied' THEN
    INSERT INTO previcloud_saas.contracts VALUES (p_provider,p_contract,p_account,p_plan,p_status,p_start,p_end,p_revision)
    ON CONFLICT (provider,external_id) DO UPDATE SET plan=EXCLUDED.plan, status=EXCLUDED.status,
      period_start=EXCLUDED.period_start, period_end=EXCLUDED.period_end, revision=EXCLUDED.revision;
  END IF;
  INSERT INTO previcloud_saas.simulated_provider_events(provider,event_id,account_id,snapshot,payment_status,outcome)
    VALUES (p_provider,p_event,p_account,payload,p_payment,result);
  RETURN result;
END;
$$;

CREATE FUNCTION public.saas_effective_access(p_account uuid)
RETURNS TABLE(profile_exists boolean, status text, plan text, source text, can_write boolean, can_ai boolean,
  trial_ends_at timestamptz, access_ends_at timestamptz, server_now timestamptz, conflicting_contracts boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $$
  WITH trial AS (SELECT * FROM public.saas_trial_access(p_account)),
  paid AS (
    SELECT c.plan, c.status, c.period_end, p.ai, count(*) OVER () > 1 AS conflict
    FROM previcloud_saas.contracts c JOIN previcloud_saas.plans p ON p.code = c.plan
    WHERE c.account_id = p_account AND c.status IN ('active','canceled')
      AND c.period_start <= statement_timestamp() AND statement_timestamp() < c.period_end
    ORDER BY p.ai DESC, c.period_end DESC, c.provider, c.external_id LIMIT 1
  ), concession AS (
    SELECT g.plan, g.ends_at, p.ai FROM previcloud_saas.grants g JOIN previcloud_saas.plans p ON p.code = g.plan
    WHERE g.account_id = p_account AND g.revoked_at IS NULL AND statement_timestamp() < g.ends_at
    ORDER BY p.ai DESC, g.ends_at DESC, g.id LIMIT 1
  ), effective AS (
    SELECT trial.*, paid.plan AS paid_plan, paid.status AS paid_status, paid.period_end, paid.ai AS paid_ai,
      concession.plan AS grant_plan, concession.ends_at AS grant_end, concession.ai AS grant_ai, paid.conflict,
      COALESCE(trial.started_at <= trial.server_now AND trial.server_now < trial.ends_at, false) AS trial_active
    FROM trial LEFT JOIN paid ON true LEFT JOIN concession ON true
  )
  SELECT e.profile_exists,
    CASE WHEN NOT e.profile_exists THEN 'unknown'
         WHEN e.paid_plan IS NOT NULL THEN e.paid_status WHEN e.grant_plan IS NOT NULL THEN 'active'
         WHEN e.trial_active THEN 'trialing'
         WHEN EXISTS (SELECT 1 FROM previcloud_saas.contracts c WHERE c.account_id=p_account AND c.status='past_due') THEN 'past_due'
         WHEN e.ends_at IS NOT NULL
           OR EXISTS (SELECT 1 FROM previcloud_saas.contracts c WHERE c.account_id=p_account)
           OR EXISTS (SELECT 1 FROM previcloud_saas.grants g WHERE g.account_id=p_account) THEN 'expired' ELSE 'inactive' END,
    CASE WHEN e.profile_exists THEN COALESCE(e.paid_plan,e.grant_plan) END,
    CASE WHEN e.profile_exists THEN CASE WHEN e.paid_plan IS NOT NULL THEN 'simulated_subscription'
      WHEN e.grant_plan IS NOT NULL THEN 'admin_grant' WHEN e.trial_active THEN 'trial' ELSE 'none' END ELSE 'none' END,
    e.profile_exists AND (e.paid_plan IS NOT NULL OR e.grant_plan IS NOT NULL OR e.trial_active),
    e.profile_exists AND COALESCE(e.paid_ai,e.grant_ai,e.trial_active),
    e.ends_at,
    CASE WHEN e.profile_exists THEN COALESCE(e.period_end,e.grant_end,CASE WHEN e.trial_active THEN e.ends_at END) END,
    e.server_now, COALESCE(e.conflict,false)
  FROM effective e;
$$;

CREATE OR REPLACE FUNCTION public.saas_can_write()
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $$
  SELECT COALESCE((SELECT can_write FROM public.saas_effective_access(auth.uid())), false);
$$;

CREATE FUNCTION previcloud_saas.check_admin(p_actor uuid)
RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path = ''
AS $$
  SELECT COALESCE((SELECT p.is_admin FROM public.profiles p
    WHERE p.id=p_actor FOR SHARE),false);
$$;

CREATE FUNCTION public.saas_admin_inspect(p_actor uuid,p_account uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
BEGIN
  IF NOT previcloud_saas.check_admin(p_actor) THEN RETURN jsonb_build_object('result','forbidden'); END IF;
  IF NOT EXISTS (SELECT 1 FROM public.profiles WHERE id=p_account) THEN RETURN jsonb_build_object('result','not_found'); END IF;
  RETURN jsonb_build_object('result','ok',
    'entitlement',(SELECT to_jsonb(a) FROM public.saas_effective_access(p_account) a),
    'contracts',(SELECT COALESCE(jsonb_agg(x),'[]') FROM (
      SELECT provider,external_id,plan,status,period_start,period_end,revision FROM previcloud_saas.contracts
      WHERE account_id=p_account ORDER BY period_end DESC LIMIT 30) x),
    'grants',(SELECT COALESCE(jsonb_agg(x),'[]') FROM (
      SELECT id,plan,kind,created_at,ends_at,revoked_at FROM previcloud_saas.grants
      WHERE account_id=p_account ORDER BY created_at DESC LIMIT 30) x),
    'audit',(SELECT COALESCE(jsonb_agg(x),'[]') FROM (
      SELECT actor_id,action,grant_id,reason,recorded_at FROM previcloud_saas.admin_audit
      WHERE account_id=p_account ORDER BY recorded_at DESC LIMIT 50) x),
    'trial',(SELECT to_jsonb(t) - 'profile_exists' - 'server_now' FROM public.saas_trial_access(p_account) t),
    'verifiedPayments','[]'::jsonb,
    'simulatedPayments',(SELECT COALESCE(jsonb_agg(x),'[]') FROM (
      SELECT provider,event_id,payment_status,outcome,recorded_at FROM previcloud_saas.simulated_provider_events
      WHERE account_id=p_account AND payment_status <> 'none' ORDER BY recorded_at DESC LIMIT 30) x));
END;
$$;

CREATE FUNCTION public.saas_admin_change(p_actor uuid,p_account uuid,p_operation uuid,p_action text,p_reason text,
  p_plan text DEFAULT NULL,p_kind text DEFAULT NULL,p_ends_at timestamptz DEFAULT NULL,p_grant uuid DEFAULT NULL)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  payload jsonb := jsonb_build_array(p_plan,p_kind,extract(epoch FROM p_ends_at),p_grant);
  previous previcloud_saas.admin_audit%ROWTYPE;
  affected uuid;
BEGIN
  IF NOT previcloud_saas.check_admin(p_actor) THEN RETURN 'forbidden'; END IF;
  IF p_operation IS NULL OR p_action IS NULL OR p_action NOT IN ('grant','revoke') OR
      p_reason IS NULL OR length(btrim(p_reason)) NOT BETWEEN 1 AND 300 THEN RETURN 'invalid'; END IF;
  PERFORM pg_advisory_xact_lock(23033,hashtext(p_operation::text));
  SELECT * INTO previous FROM previcloud_saas.admin_audit WHERE operation_id=p_operation;
  IF FOUND THEN
    RETURN CASE WHEN (previous.actor_id,previous.account_id,previous.action,previous.reason,previous.request)
      IS NOT DISTINCT FROM (p_actor,p_account,p_action,btrim(p_reason),payload) THEN 'duplicate' ELSE 'conflict' END;
  END IF;
  PERFORM 1 FROM auth.users WHERE id=p_account FOR KEY SHARE;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;
  IF p_action = 'grant' THEN
    IF p_grant IS NOT NULL OR p_ends_at IS NULL OR NOT isfinite(p_ends_at) OR p_ends_at <= statement_timestamp() OR
       p_kind IS NULL OR p_kind NOT IN ('manual','promotion','extension') OR
       NOT EXISTS (SELECT 1 FROM previcloud_saas.plans WHERE code=p_plan) THEN RETURN 'invalid'; END IF;
    INSERT INTO previcloud_saas.grants(account_id,plan,kind,ends_at) VALUES (p_account,p_plan,p_kind,p_ends_at)
      RETURNING id INTO affected;
  ELSE
    IF p_grant IS NULL OR p_ends_at IS NOT NULL OR p_plan IS NOT NULL OR p_kind IS NOT NULL THEN RETURN 'invalid'; END IF;
    UPDATE previcloud_saas.grants SET revoked_at=statement_timestamp()
      WHERE id=p_grant AND account_id=p_account AND revoked_at IS NULL RETURNING id INTO affected;
    IF NOT FOUND THEN RETURN 'not_found'; END IF;
  END IF;
  INSERT INTO previcloud_saas.admin_audit(operation_id,actor_id,account_id,action,grant_id,reason,request)
    VALUES (p_operation,p_actor,p_account,p_action,affected,btrim(p_reason),payload);
  RETURN 'ok';
END;
$$;

REVOKE ALL ON FUNCTION previcloud_saas.check_admin(uuid) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.saas_apply_simulated_event(text,text,uuid,text,bigint,text,text,timestamptz,timestamptz,text),
  public.saas_effective_access(uuid), public.saas_admin_inspect(uuid,uuid),
  public.saas_admin_change(uuid,uuid,uuid,text,text,text,text,timestamptz,uuid)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.saas_apply_simulated_event(text,text,uuid,text,bigint,text,text,timestamptz,timestamptz,text),
  public.saas_effective_access(uuid), public.saas_admin_inspect(uuid,uuid),
  public.saas_admin_change(uuid,uuid,uuid,text,text,text,text,timestamptz,uuid)
  TO service_role;
