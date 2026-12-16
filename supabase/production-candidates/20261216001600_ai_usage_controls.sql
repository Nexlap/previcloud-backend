-- W31 additive candidate: private AI metering, policy, account controls and admin RPCs.
-- Review and apply only after explicit production authorization.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';

DO $precheck$
BEGIN
  IF to_regnamespace('previcloud_saas') IS NULL
     OR to_regclass('previcloud_saas.plans') IS NULL
     OR to_regprocedure('public.saas_effective_access(uuid)') IS NULL
     OR to_regclass('public.profiles') IS NULL
     OR to_regclass('public.ai_usage') IS NULL
     OR to_regclass('auth.users') IS NULL THEN
    RAISE EXCEPTION 'W31 AI migration requires SaaS migrations 001-015 and Supabase Auth';
  END IF;
  IF to_regclass('previcloud_saas.ai_usage_requests') IS NOT NULL
     OR to_regclass('previcloud_saas.ai_plan_limits') IS NOT NULL
     OR to_regprocedure('public.saas_ai_reserve(uuid,uuid,text,text,text,bigint,bigint,bigint)') IS NOT NULL THEN
    RAISE EXCEPTION 'W31 AI objects already exist; inspect drift before continuing';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='service_role') THEN
    RAISE EXCEPTION 'W31 AI migration requires service_role';
  END IF;
END;
$precheck$;

CREATE TABLE previcloud_saas.ai_control_settings (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  enforcement_enabled boolean NOT NULL DEFAULT false,
  hard_disabled boolean NOT NULL DEFAULT false,
  monthly_global_cost_cap_usd_micros bigint CHECK (monthly_global_cost_cap_usd_micros IS NULL OR monthly_global_cost_cap_usd_micros>=0),
  updated_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  updated_by uuid REFERENCES auth.users(id) ON DELETE SET NULL
);
INSERT INTO previcloud_saas.ai_control_settings(singleton) VALUES(true);

CREATE TABLE previcloud_saas.ai_plan_limits (
  plan_code text PRIMARY KEY CHECK(plan_code IN ('base','ai','trial','legacy')),
  enabled boolean NOT NULL DEFAULT false,
  monthly_request_limit integer CHECK(monthly_request_limit IS NULL OR monthly_request_limit>=0),
  monthly_input_token_limit bigint CHECK(monthly_input_token_limit IS NULL OR monthly_input_token_limit>=0),
  monthly_output_token_limit bigint CHECK(monthly_output_token_limit IS NULL OR monthly_output_token_limit>=0),
  monthly_audio_seconds_limit bigint CHECK(monthly_audio_seconds_limit IS NULL OR monthly_audio_seconds_limit>=0),
  monthly_cost_limit_usd_micros bigint CHECK(monthly_cost_limit_usd_micros IS NULL OR monthly_cost_limit_usd_micros>=0),
  trial_total_request_limit integer CHECK(trial_total_request_limit IS NULL OR trial_total_request_limit>=0),
  trial_total_audio_seconds_limit bigint CHECK(trial_total_audio_seconds_limit IS NULL OR trial_total_audio_seconds_limit>=0),
  trial_total_cost_limit_usd_micros bigint CHECK(trial_total_cost_limit_usd_micros IS NULL OR trial_total_cost_limit_usd_micros>=0),
  requests_per_10_minutes integer NOT NULL DEFAULT 30 CHECK(requests_per_10_minutes BETWEEN 1 AND 1000),
  updated_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  updated_by uuid REFERENCES auth.users(id) ON DELETE SET NULL
);
INSERT INTO previcloud_saas.ai_plan_limits(plan_code,enabled,requests_per_10_minutes)
VALUES ('base',false,30),('ai',false,30),('trial',false,30),('legacy',false,30);
UPDATE previcloud_saas.ai_plan_limits SET enabled=true,monthly_request_limit=150,monthly_audio_seconds_limit=7200,monthly_cost_limit_usd_micros=2000000 WHERE plan_code='ai';
UPDATE previcloud_saas.ai_plan_limits SET enabled=true,monthly_request_limit=25,monthly_audio_seconds_limit=900,monthly_cost_limit_usd_micros=500000,
  trial_total_request_limit=25,trial_total_audio_seconds_limit=900,trial_total_cost_limit_usd_micros=500000 WHERE plan_code='trial';
-- Preserve pre-SaaS AI access for legacy accounts, but track it under its own unlimited-by-default policy.
UPDATE previcloud_saas.ai_plan_limits SET enabled=true WHERE plan_code='legacy';

CREATE TABLE previcloud_saas.ai_account_controls (
  account_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  suspended boolean NOT NULL DEFAULT false,
  limits_override_enabled boolean NOT NULL DEFAULT false,
  monthly_request_limit integer CHECK(monthly_request_limit IS NULL OR monthly_request_limit>=0),
  monthly_input_token_limit bigint CHECK(monthly_input_token_limit IS NULL OR monthly_input_token_limit>=0),
  monthly_output_token_limit bigint CHECK(monthly_output_token_limit IS NULL OR monthly_output_token_limit>=0),
  monthly_audio_seconds_limit bigint CHECK(monthly_audio_seconds_limit IS NULL OR monthly_audio_seconds_limit>=0),
  monthly_cost_limit_usd_micros bigint CHECK(monthly_cost_limit_usd_micros IS NULL OR monthly_cost_limit_usd_micros>=0),
  trial_total_request_limit integer CHECK(trial_total_request_limit IS NULL OR trial_total_request_limit>=0),
  trial_total_audio_seconds_limit bigint CHECK(trial_total_audio_seconds_limit IS NULL OR trial_total_audio_seconds_limit>=0),
  trial_total_cost_limit_usd_micros bigint CHECK(trial_total_cost_limit_usd_micros IS NULL OR trial_total_cost_limit_usd_micros>=0),
  reason_code text CHECK(reason_code IS NULL OR reason_code ~ '^[a-z0-9_]{1,48}$'),
  changed_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  changed_by uuid REFERENCES auth.users(id) ON DELETE SET NULL
);

CREATE TABLE previcloud_saas.ai_model_rates (
  provider text NOT NULL CHECK(provider IN ('anthropic','openai')),
  model text NOT NULL,
  input_usd_micros_per_million bigint NOT NULL DEFAULT 0 CHECK(input_usd_micros_per_million>=0),
  output_usd_micros_per_million bigint NOT NULL DEFAULT 0 CHECK(output_usd_micros_per_million>=0),
  audio_usd_micros_per_minute bigint NOT NULL DEFAULT 0 CHECK(audio_usd_micros_per_minute>=0),
  effective_at date NOT NULL,
  PRIMARY KEY(provider,model,effective_at)
);

INSERT INTO previcloud_saas.ai_model_rates(provider,model,input_usd_micros_per_million,output_usd_micros_per_million,audio_usd_micros_per_minute,effective_at)
VALUES ('anthropic','claude-sonnet-4-6',3000000,15000000,0,'2026-05-27'),
       ('anthropic','claude-haiku-4-5',1000000,5000000,0,'2026-05-27'),
       ('openai','whisper-1',0,0,6000,'2026-05-27'),
       ('openai','gpt-transcribe',0,0,4500,'2026-12-16');

CREATE TABLE previcloud_saas.ai_usage_requests (
  request_id uuid PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  plan_code text NOT NULL CHECK(plan_code IN ('base','ai','trial','legacy')),
  feature text NOT NULL CHECK(feature IN ('quote_chat','quote_recap','service_import','voice_transcription','other')),
  provider text NOT NULL CHECK(provider IN ('anthropic','openai')),
  model text NOT NULL,
  state text NOT NULL CHECK(state IN ('reserved','succeeded','failed')),
  estimated_input_tokens bigint NOT NULL DEFAULT 0 CHECK(estimated_input_tokens>=0),
  estimated_output_tokens bigint NOT NULL DEFAULT 0 CHECK(estimated_output_tokens>=0),
  estimated_audio_seconds bigint NOT NULL DEFAULT 0 CHECK(estimated_audio_seconds>=0),
  input_tokens bigint,
  output_tokens bigint,
  audio_seconds bigint,
  estimated_cost_usd_micros bigint NOT NULL DEFAULT 0 CHECK(estimated_cost_usd_micros>=0),
  actual_cost_usd_micros bigint CHECK(actual_cost_usd_micros IS NULL OR actual_cost_usd_micros>=0),
  latency_ms integer CHECK(latency_ms IS NULL OR latency_ms>=0),
  error_code text CHECK(error_code IS NULL OR error_code ~ '^[a-z0-9_]{1,48}$'),
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  completed_at timestamptz
);
CREATE INDEX ai_usage_requests_account_month_idx ON previcloud_saas.ai_usage_requests(account_id,created_at);
CREATE INDEX ai_usage_requests_month_idx ON previcloud_saas.ai_usage_requests(created_at);

CREATE TABLE previcloud_saas.ai_admin_audit (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  actor_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  action text NOT NULL CHECK(action IN ('policy_updated','account_suspended','account_unsuspended','account_limits_updated','global_control_updated')),
  target_account_id uuid,
  plan_code text,
  details jsonb NOT NULL DEFAULT '{}'::jsonb CHECK(jsonb_typeof(details)='object'),
  created_at timestamptz NOT NULL DEFAULT statement_timestamp()
);

-- Protect legacy analytics from client-forged or deleted usage rows.
DROP POLICY IF EXISTS "utenti vedono solo il proprio uso AI" ON public.ai_usage;
CREATE POLICY ai_usage_select_own ON public.ai_usage FOR SELECT TO authenticated USING(auth.uid()=user_id);
REVOKE ALL ON public.ai_usage FROM PUBLIC,anon,authenticated;
GRANT SELECT ON public.ai_usage TO authenticated;

DO $rls$
DECLARE v_table text;
BEGIN
  FOREACH v_table IN ARRAY ARRAY['ai_control_settings','ai_plan_limits','ai_account_controls','ai_model_rates','ai_usage_requests','ai_admin_audit'] LOOP
    EXECUTE format('ALTER TABLE previcloud_saas.%I ENABLE ROW LEVEL SECURITY',v_table);
    EXECUTE format('REVOKE ALL ON TABLE previcloud_saas.%I FROM PUBLIC,anon,authenticated,service_role',v_table);
  END LOOP;
END;
$rls$;

CREATE FUNCTION public.saas_ai_reserve(
  p_account uuid,p_request uuid,p_feature text,p_provider text,p_model text,
  p_estimated_input bigint,p_estimated_output bigint,p_estimated_audio_seconds bigint DEFAULT 0
) RETURNS TABLE(result text,plan_code text,used_requests bigint,request_limit integer,used_input_tokens bigint,input_limit bigint,
  used_output_tokens bigint,output_limit bigint,used_audio_seconds bigint,audio_limit bigint,estimated_cost_usd_micros bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $fn$
DECLARE v_access record; v_plan text; v_policy previcloud_saas.ai_plan_limits%ROWTYPE; v_account previcloud_saas.ai_account_controls%ROWTYPE;
  v_control previcloud_saas.ai_control_settings%ROWTYPE; v_rate previcloud_saas.ai_model_rates%ROWTYPE;
  v_req bigint; v_in bigint; v_out bigint; v_audio bigint; v_estimate bigint; v_existing text;
  v_trial_started timestamptz; v_trial_requests bigint; v_trial_cost bigint;
  v_request_limit integer; v_input_limit bigint; v_output_limit bigint; v_audio_limit bigint; v_cost_limit bigint;
  v_trial_request_limit integer; v_trial_audio_limit bigint; v_trial_cost_limit bigint; v_limits_enabled boolean;
BEGIN
  IF p_account IS NULL OR p_request IS NULL OR p_estimated_input<0 OR p_estimated_output<0 OR p_estimated_audio_seconds<0
     OR p_feature NOT IN ('quote_chat','quote_recap','service_import','voice_transcription','other') THEN
    RETURN QUERY SELECT 'invalid',NULL::text,0::bigint,NULL::integer,0::bigint,NULL::bigint,0::bigint,NULL::bigint,0::bigint,NULL::bigint,0::bigint; RETURN;
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_account::text,0));
  SELECT * INTO v_control FROM previcloud_saas.ai_control_settings WHERE singleton FOR SHARE;
  IF v_control.monthly_global_cost_cap_usd_micros IS NOT NULL THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('pc-ai-global-monthly',0));
  END IF;
  IF v_control.hard_disabled THEN
    RETURN QUERY SELECT 'temporarily_disabled',NULL::text,0::bigint,NULL::integer,0::bigint,NULL::bigint,0::bigint,NULL::bigint,0::bigint,NULL::bigint,0::bigint; RETURN;
  END IF;
  IF EXISTS(SELECT 1 FROM previcloud_saas.ai_account_controls WHERE account_id=p_account AND suspended) THEN
    RETURN QUERY SELECT 'account_suspended',NULL::text,0::bigint,NULL::integer,0::bigint,NULL::bigint,0::bigint,NULL::bigint,0::bigint,NULL::bigint,0::bigint; RETURN;
  END IF;
  SELECT * INTO v_access FROM public.saas_effective_access(p_account) LIMIT 1;
  IF NOT coalesce(v_access.profile_exists,false) THEN
    RETURN QUERY SELECT 'account_unavailable',NULL::text,0::bigint,NULL::integer,0::bigint,NULL::bigint,0::bigint,NULL::bigint,0::bigint,NULL::bigint,0::bigint; RETURN;
  END IF;
  v_plan:=CASE WHEN v_access.source='trial' THEN 'trial' WHEN v_access.plan='ai' THEN 'ai'
    WHEN v_access.plan='base' THEN 'base' ELSE 'legacy' END;
  SELECT * INTO v_policy FROM previcloud_saas.ai_plan_limits WHERE ai_plan_limits.plan_code=v_plan FOR SHARE;
  SELECT * INTO v_account FROM previcloud_saas.ai_account_controls WHERE account_id=p_account FOR SHARE;
  v_request_limit:=CASE WHEN coalesce(v_account.limits_override_enabled,false) THEN v_account.monthly_request_limit ELSE v_policy.monthly_request_limit END;
  v_input_limit:=CASE WHEN coalesce(v_account.limits_override_enabled,false) THEN v_account.monthly_input_token_limit ELSE v_policy.monthly_input_token_limit END;
  v_output_limit:=CASE WHEN coalesce(v_account.limits_override_enabled,false) THEN v_account.monthly_output_token_limit ELSE v_policy.monthly_output_token_limit END;
  v_audio_limit:=CASE WHEN coalesce(v_account.limits_override_enabled,false) THEN v_account.monthly_audio_seconds_limit ELSE v_policy.monthly_audio_seconds_limit END;
  v_cost_limit:=CASE WHEN coalesce(v_account.limits_override_enabled,false) THEN v_account.monthly_cost_limit_usd_micros ELSE v_policy.monthly_cost_limit_usd_micros END;
  v_trial_request_limit:=CASE WHEN coalesce(v_account.limits_override_enabled,false) THEN v_account.trial_total_request_limit ELSE v_policy.trial_total_request_limit END;
  v_trial_audio_limit:=CASE WHEN coalesce(v_account.limits_override_enabled,false) THEN v_account.trial_total_audio_seconds_limit ELSE v_policy.trial_total_audio_seconds_limit END;
  v_trial_cost_limit:=CASE WHEN coalesce(v_account.limits_override_enabled,false) THEN v_account.trial_total_cost_limit_usd_micros ELSE v_policy.trial_total_cost_limit_usd_micros END;
  v_limits_enabled:=v_policy.enabled OR coalesce(v_account.limits_override_enabled,false);
  SELECT r.* INTO v_rate FROM previcloud_saas.ai_model_rates r WHERE r.provider=p_provider AND r.model=p_model
    ORDER BY r.effective_at DESC LIMIT 1;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'model_unconfigured',v_plan,0::bigint,NULL::integer,0::bigint,NULL::bigint,0::bigint,NULL::bigint,0::bigint,NULL::bigint,0::bigint; RETURN;
  END IF;
  v_estimate:=ceil((p_estimated_input::numeric*v_rate.input_usd_micros_per_million + p_estimated_output::numeric*v_rate.output_usd_micros_per_million)/1000000
    + (p_estimated_audio_seconds::numeric*v_rate.audio_usd_micros_per_minute)/60)::bigint;
  -- Release abandoned reservations after the longest supported audio request plus processing headroom.
  -- Failed system attempts never consume monthly/trial quotas; this also recovers rows left by a process crash.
  UPDATE previcloud_saas.ai_usage_requests
     SET state='failed', completed_at=statement_timestamp(), error_code='reservation_expired'
   WHERE account_id=p_account AND state='reserved'
     AND created_at<statement_timestamp()-interval '1 hour';
  SELECT count(*) INTO v_req FROM previcloud_saas.ai_usage_requests u WHERE u.account_id=p_account
    AND u.created_at>=date_trunc('month',statement_timestamp()) AND u.state IN ('reserved','succeeded');
  SELECT coalesce(sum(CASE WHEN state='reserved' THEN estimated_input_tokens ELSE coalesce(input_tokens,0) END),0),
    coalesce(sum(CASE WHEN state='reserved' THEN estimated_output_tokens ELSE coalesce(output_tokens,0) END),0),
    coalesce(sum(CASE WHEN state='reserved' THEN estimated_audio_seconds ELSE coalesce(audio_seconds,0) END),0)
    INTO v_in,v_out,v_audio FROM previcloud_saas.ai_usage_requests u WHERE u.account_id=p_account
    AND u.created_at>=date_trunc('month',statement_timestamp()) AND u.state IN ('reserved','succeeded');
  IF EXISTS(SELECT 1 FROM previcloud_saas.ai_usage_requests WHERE request_id=p_request) THEN
    SELECT state INTO v_existing FROM previcloud_saas.ai_usage_requests WHERE request_id=p_request;
    RETURN QUERY SELECT CASE WHEN v_existing='succeeded' THEN 'duplicate_completed' ELSE 'duplicate_in_progress' END,v_plan,v_req,v_request_limit,v_in,v_input_limit,v_out,v_output_limit,v_audio,v_audio_limit,v_estimate; RETURN;
  END IF;
  IF (SELECT count(*) FROM previcloud_saas.ai_usage_requests u WHERE u.account_id=p_account AND u.created_at>statement_timestamp()-interval '10 minutes'
        AND u.state IN ('reserved','succeeded','failed'))>=v_policy.requests_per_10_minutes THEN
    RETURN QUERY SELECT 'rate_limited',v_plan,v_req,v_request_limit,v_in,v_input_limit,v_out,v_output_limit,v_audio,v_audio_limit,v_estimate; RETURN;
  END IF;
  IF v_control.enforcement_enabled THEN
    IF v_plan='legacy' AND NOT v_policy.enabled AND NOT coalesce(v_account.limits_override_enabled,false) THEN
      RETURN QUERY SELECT 'plan_not_included',v_plan,v_req,v_request_limit,v_in,v_input_limit,v_out,v_output_limit,v_audio,v_audio_limit,v_estimate; RETURN;
    END IF;
    IF v_plan='base' AND NOT coalesce(v_access.can_ai,false) THEN
      RETURN QUERY SELECT 'plan_not_included',v_plan,v_req,v_request_limit,v_in,v_input_limit,v_out,v_output_limit,v_audio,v_audio_limit,v_estimate; RETURN;
    END IF;
    IF v_plan<>'legacy' AND v_access.status NOT IN ('active','trialing') THEN
      RETURN QUERY SELECT 'entitlement_required',v_plan,v_req,v_request_limit,v_in,v_input_limit,v_out,v_output_limit,v_audio,v_audio_limit,v_estimate; RETURN;
    END IF;
    IF v_plan='trial' AND (v_trial_request_limit IS NOT NULL OR v_trial_audio_limit IS NOT NULL OR v_trial_cost_limit IS NOT NULL) THEN
      SELECT started_at INTO v_trial_started FROM previcloud_saas.trials WHERE account_id=p_account;
      IF v_trial_started IS NULL THEN
        RETURN QUERY SELECT 'entitlement_required',v_plan,v_req,v_request_limit,v_in,v_input_limit,v_out,v_output_limit,v_audio,v_audio_limit,v_estimate; RETURN;
      END IF;
      SELECT count(*) INTO v_trial_requests FROM previcloud_saas.ai_usage_requests u WHERE u.account_id=p_account AND u.created_at>=v_trial_started AND u.state IN ('reserved','succeeded');
      SELECT coalesce(sum(coalesce(u.actual_cost_usd_micros,u.estimated_cost_usd_micros)),0) INTO v_trial_cost FROM previcloud_saas.ai_usage_requests u WHERE u.account_id=p_account AND u.created_at>=v_trial_started AND u.state IN ('reserved','succeeded');
      IF v_trial_request_limit IS NOT NULL AND v_trial_requests>=v_trial_request_limit THEN
        RETURN QUERY SELECT 'plan_limit_reached',v_plan,v_req,v_request_limit,v_in,v_input_limit,v_out,v_output_limit,v_audio,v_audio_limit,v_estimate; RETURN;
      END IF;
      IF v_trial_audio_limit IS NOT NULL AND coalesce((SELECT sum(coalesce(audio_seconds,estimated_audio_seconds)) FROM previcloud_saas.ai_usage_requests u WHERE u.account_id=p_account AND u.created_at>=v_trial_started AND u.state IN ('reserved','succeeded')),0)+p_estimated_audio_seconds>v_trial_audio_limit THEN
        RETURN QUERY SELECT 'plan_limit_reached',v_plan,v_req,v_request_limit,v_in,v_input_limit,v_out,v_output_limit,v_audio,v_audio_limit,v_estimate; RETURN;
      END IF;
      IF v_trial_cost_limit IS NOT NULL AND v_trial_cost+v_estimate>v_trial_cost_limit THEN
        RETURN QUERY SELECT 'plan_cost_limit_reached',v_plan,v_req,v_request_limit,v_in,v_input_limit,v_out,v_output_limit,v_audio,v_audio_limit,v_estimate; RETURN;
      END IF;
    END IF;
    IF v_limits_enabled AND ((v_request_limit IS NOT NULL AND v_req>=v_request_limit)
      OR (v_input_limit IS NOT NULL AND v_in+p_estimated_input>v_input_limit)
      OR (v_output_limit IS NOT NULL AND v_out+p_estimated_output>v_output_limit)
      OR (v_audio_limit IS NOT NULL AND v_audio+p_estimated_audio_seconds>v_audio_limit)) THEN
      RETURN QUERY SELECT 'plan_limit_reached',v_plan,v_req,v_request_limit,v_in,v_input_limit,v_out,v_output_limit,v_audio,v_audio_limit,v_estimate; RETURN;
    END IF;
    IF v_limits_enabled AND v_cost_limit IS NOT NULL AND
      coalesce((SELECT sum(coalesce(u.actual_cost_usd_micros,u.estimated_cost_usd_micros)) FROM previcloud_saas.ai_usage_requests u WHERE u.account_id=p_account AND u.created_at>=date_trunc('month',statement_timestamp()) AND u.state IN ('reserved','succeeded')),0)+v_estimate>v_cost_limit THEN
      RETURN QUERY SELECT 'plan_cost_limit_reached',v_plan,v_req,v_request_limit,v_in,v_input_limit,v_out,v_output_limit,v_audio,v_audio_limit,v_estimate; RETURN;
    END IF;
    IF v_control.monthly_global_cost_cap_usd_micros IS NOT NULL AND
      coalesce((SELECT sum(coalesce(u.actual_cost_usd_micros,u.estimated_cost_usd_micros)) FROM previcloud_saas.ai_usage_requests u WHERE u.created_at>=date_trunc('month',statement_timestamp()) AND u.state IN ('reserved','succeeded')),0)+v_estimate>v_control.monthly_global_cost_cap_usd_micros THEN
      RETURN QUERY SELECT 'global_cost_limit_reached',v_plan,v_req,v_request_limit,v_in,v_input_limit,v_out,v_output_limit,v_audio,v_audio_limit,v_estimate; RETURN;
    END IF;
  END IF;
  INSERT INTO previcloud_saas.ai_usage_requests(request_id,account_id,plan_code,feature,provider,model,state,
    estimated_input_tokens,estimated_output_tokens,estimated_audio_seconds,estimated_cost_usd_micros)
    VALUES(p_request,p_account,v_plan,p_feature,p_provider,p_model,'reserved',p_estimated_input,p_estimated_output,p_estimated_audio_seconds,v_estimate);
  RETURN QUERY SELECT 'reserved',v_plan,v_req+1,v_request_limit,v_in,v_input_limit,v_out,v_output_limit,v_audio,v_audio_limit,v_estimate;
END;
$fn$;

CREATE FUNCTION public.saas_ai_finalize(p_request uuid,p_state text,p_input bigint,p_output bigint,p_audio bigint,p_actual_cost bigint,p_latency integer,p_error_code text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $fn$
DECLARE v_count integer;
BEGIN
  IF p_state NOT IN ('succeeded','failed') OR (p_input IS NOT NULL AND p_input<0) OR (p_output IS NOT NULL AND p_output<0) OR p_audio<0 OR p_actual_cost<0 OR p_latency<0
     OR (p_error_code IS NOT NULL AND p_error_code !~ '^[a-z0-9_]{1,48}$') THEN RETURN false; END IF;
  UPDATE previcloud_saas.ai_usage_requests SET state=p_state,input_tokens=p_input,output_tokens=p_output,audio_seconds=p_audio,
    actual_cost_usd_micros=p_actual_cost,latency_ms=p_latency,error_code=p_error_code,completed_at=statement_timestamp()
    WHERE request_id=p_request AND state='reserved';
  GET DIAGNOSTICS v_count=ROW_COUNT;
  RETURN v_count=1 OR EXISTS(SELECT 1 FROM previcloud_saas.ai_usage_requests WHERE request_id=p_request AND state=p_state);
END;
$fn$;

CREATE FUNCTION public.saas_ai_user_usage(p_account uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=''
AS $fn$
  SELECT jsonb_build_object('available',true,
    'periodStart',CASE WHEN x.plan_code='trial' THEN x.trial_started_at ELSE date_trunc('month',statement_timestamp()) END,
    'periodResetAt',CASE WHEN x.plan_code='trial' THEN x.trial_ends_at ELSE date_trunc('month',statement_timestamp())+interval '1 month' END,
    'periodLabel',CASE WHEN x.plan_code='trial' THEN 'periodo di prova' ELSE 'questo mese' END,
    'requests',count(u.request_id) FILTER(WHERE u.state IN ('reserved','succeeded')),
    'requestsRemaining',CASE WHEN (CASE WHEN x.plan_code='trial' THEN x.trial_request_limit ELSE x.request_limit END) IS NULL THEN NULL
      ELSE greatest((CASE WHEN x.plan_code='trial' THEN x.trial_request_limit ELSE x.request_limit END)-count(u.request_id) FILTER(WHERE u.state IN ('reserved','succeeded')),0) END,
    'inputTokens',coalesce(sum(CASE WHEN u.state='reserved' THEN u.estimated_input_tokens ELSE u.input_tokens END) FILTER(WHERE u.state IN ('reserved','succeeded')),0),
    'outputTokens',coalesce(sum(CASE WHEN u.state='reserved' THEN u.estimated_output_tokens ELSE u.output_tokens END) FILTER(WHERE u.state IN ('reserved','succeeded')),0),
    'audioSeconds',coalesce(sum(CASE WHEN u.state='reserved' THEN u.estimated_audio_seconds ELSE u.audio_seconds END) FILTER(WHERE u.state IN ('reserved','succeeded')),0),
    'estimatedCostUsdMicros',coalesce(sum(coalesce(u.actual_cost_usd_micros,u.estimated_cost_usd_micros)) FILTER(WHERE u.state IN ('reserved','succeeded')),0),
    'requestLimit',CASE WHEN x.plan_code='trial' THEN x.trial_request_limit ELSE x.request_limit END,
    'inputTokenLimit',x.input_limit,'outputTokenLimit',x.output_limit,
    'audioSecondsLimit',CASE WHEN x.plan_code='trial' THEN x.trial_audio_limit ELSE x.audio_limit END,
    'limitsEnabled',ctl.enforcement_enabled AND (lim.enabled OR coalesce(ac.limits_override_enabled,false)),
    'suspended',coalesce(ac.suspended,false))
  FROM LATERAL (
    SELECT CASE WHEN a.source='trial' THEN 'trial' WHEN a.plan='ai' THEN 'ai' WHEN a.plan='base' THEN 'base' ELSE 'legacy' END AS plan_code,
      t.started_at AS trial_started_at,t.started_at+interval '14 days' AS trial_ends_at,
      CASE WHEN coalesce(ac0.limits_override_enabled,false) THEN ac0.monthly_request_limit ELSE lim0.monthly_request_limit END AS request_limit,
      CASE WHEN coalesce(ac0.limits_override_enabled,false) THEN ac0.monthly_input_token_limit ELSE lim0.monthly_input_token_limit END AS input_limit,
      CASE WHEN coalesce(ac0.limits_override_enabled,false) THEN ac0.monthly_output_token_limit ELSE lim0.monthly_output_token_limit END AS output_limit,
      CASE WHEN coalesce(ac0.limits_override_enabled,false) THEN ac0.monthly_audio_seconds_limit ELSE lim0.monthly_audio_seconds_limit END AS audio_limit,
      CASE WHEN coalesce(ac0.limits_override_enabled,false) THEN ac0.trial_total_request_limit ELSE lim0.trial_total_request_limit END AS trial_request_limit,
      CASE WHEN coalesce(ac0.limits_override_enabled,false) THEN ac0.trial_total_audio_seconds_limit ELSE lim0.trial_total_audio_seconds_limit END AS trial_audio_limit
    FROM public.saas_effective_access(p_account) a
    LEFT JOIN previcloud_saas.trials t ON t.account_id=p_account
    LEFT JOIN previcloud_saas.ai_account_controls ac0 ON ac0.account_id=p_account
    JOIN previcloud_saas.ai_plan_limits lim0 ON lim0.plan_code=CASE WHEN a.source='trial' THEN 'trial' WHEN a.plan='ai' THEN 'ai' WHEN a.plan='base' THEN 'base' ELSE 'legacy' END
    LIMIT 1
  ) x
  JOIN previcloud_saas.ai_plan_limits lim ON lim.plan_code=x.plan_code
  CROSS JOIN previcloud_saas.ai_control_settings ctl
  LEFT JOIN previcloud_saas.ai_account_controls ac ON ac.account_id=p_account
  LEFT JOIN previcloud_saas.ai_usage_requests u ON u.account_id=p_account AND u.created_at>=CASE WHEN x.plan_code='trial' THEN coalesce(x.trial_started_at,date_trunc('month',statement_timestamp())) ELSE date_trunc('month',statement_timestamp()) END
  WHERE ctl.singleton
  GROUP BY x.plan_code,x.trial_started_at,x.trial_ends_at,x.request_limit,x.input_limit,x.output_limit,x.audio_limit,x.trial_request_limit,x.trial_audio_limit,ctl.enforcement_enabled,lim.enabled,ac.suspended,ac.limits_override_enabled
$fn$;
CREATE FUNCTION public.saas_ai_admin_snapshot(p_actor uuid,p_since timestamptz DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=''
AS $fn$
DECLARE v_result jsonb;
BEGIN
  IF NOT EXISTS(SELECT 1 FROM public.profiles WHERE id=p_actor AND is_admin IS TRUE) THEN RETURN NULL; END IF;
  SELECT jsonb_build_object('available',true,'estimatedCostUsdMicros',coalesce(sum(coalesce(actual_cost_usd_micros,estimated_cost_usd_micros)) FILTER(WHERE state IN ('reserved','succeeded')),0),
    'requests',count(*) FILTER(WHERE state IN ('reserved','succeeded','failed')),
    'inputTokens',coalesce(sum(input_tokens) FILTER(WHERE state='succeeded'),0),'outputTokens',coalesce(sum(output_tokens) FILTER(WHERE state='succeeded'),0),
    'audioSeconds',coalesce(sum(audio_seconds) FILTER(WHERE state='succeeded'),0),
    'byProvider',coalesce((SELECT jsonb_agg(to_jsonb(x)) FROM (SELECT provider,model,count(*) requests,coalesce(sum(coalesce(actual_cost_usd_micros,estimated_cost_usd_micros)) FILTER(WHERE state IN ('reserved','succeeded')),0) estimated_cost_usd_micros FROM previcloud_saas.ai_usage_requests WHERE created_at>=coalesce(p_since,date_trunc('month',statement_timestamp())) GROUP BY provider,model ORDER BY provider,model) x),'[]'::jsonb),
    'byPlan',coalesce((SELECT jsonb_agg(to_jsonb(x)) FROM (SELECT plan_code,count(*) FILTER(WHERE state IN ('reserved','succeeded','failed')) requests,
      coalesce(sum(coalesce(actual_cost_usd_micros,estimated_cost_usd_micros)) FILTER(WHERE state IN ('reserved','succeeded')),0) estimated_cost_usd_micros,
      coalesce(sum(coalesce(audio_seconds,estimated_audio_seconds)) FILTER(WHERE state IN ('reserved','succeeded')),0) audio_seconds
      FROM previcloud_saas.ai_usage_requests WHERE created_at>=coalesce(p_since,date_trunc('month',statement_timestamp())) GROUP BY plan_code ORDER BY plan_code) x),'[]'::jsonb),
    'topAccounts',coalesce((SELECT jsonb_agg(to_jsonb(x)) FROM (SELECT account_id,count(*) requests,coalesce(sum(coalesce(actual_cost_usd_micros,estimated_cost_usd_micros)) FILTER(WHERE state IN ('reserved','succeeded')),0) estimated_cost_usd_micros FROM previcloud_saas.ai_usage_requests WHERE created_at>=coalesce(p_since,date_trunc('month',statement_timestamp())) GROUP BY account_id ORDER BY estimated_cost_usd_micros DESC LIMIT 20) x),'[]'::jsonb),
    'limits',(SELECT jsonb_agg(to_jsonb(l)) FROM previcloud_saas.ai_plan_limits l),
    'control',(SELECT to_jsonb(c) FROM previcloud_saas.ai_control_settings c WHERE singleton))
  INTO v_result FROM previcloud_saas.ai_usage_requests u WHERE u.created_at>=coalesce(p_since,date_trunc('month',statement_timestamp()));
  RETURN coalesce(v_result,jsonb_build_object('available',true,'estimatedCostUsdMicros',0,'requests',0,'inputTokens',0,'outputTokens',0,'audioSeconds',0,'byProvider','[]'::jsonb,'byPlan','[]'::jsonb,'topAccounts','[]'::jsonb));
END;
$fn$;

CREATE FUNCTION public.saas_ai_admin_set_policy(p_actor uuid,p_plan text,p_enabled boolean,p_requests integer,p_input bigint,p_output bigint,p_audio bigint,p_cost bigint,p_trial_requests integer,p_trial_audio bigint,p_trial_cost bigint,p_enforcement boolean,p_hard_disabled boolean,p_global_cost bigint)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $fn$
BEGIN
  IF NOT EXISTS(SELECT 1 FROM public.profiles WHERE id=p_actor AND is_admin IS TRUE) THEN RETURN 'forbidden'; END IF;
  IF p_plan NOT IN ('base','ai','trial','legacy') OR p_requests<0 OR p_input<0 OR p_output<0 OR p_audio<0 OR p_cost<0 OR p_trial_requests<0 OR p_trial_audio<0 OR p_trial_cost<0 OR p_global_cost<0 THEN RETURN 'invalid'; END IF;
  UPDATE previcloud_saas.ai_plan_limits SET enabled=p_enabled,monthly_request_limit=p_requests,monthly_input_token_limit=p_input,
    monthly_output_token_limit=p_output,monthly_audio_seconds_limit=p_audio,monthly_cost_limit_usd_micros=p_cost,
    trial_total_request_limit=p_trial_requests,trial_total_audio_seconds_limit=p_trial_audio,trial_total_cost_limit_usd_micros=p_trial_cost,updated_at=statement_timestamp(),updated_by=p_actor WHERE plan_code=p_plan;
  UPDATE previcloud_saas.ai_control_settings SET enforcement_enabled=p_enforcement,hard_disabled=p_hard_disabled,
    monthly_global_cost_cap_usd_micros=p_global_cost,updated_at=statement_timestamp(),updated_by=p_actor WHERE singleton;
  INSERT INTO previcloud_saas.ai_admin_audit(actor_id,action,plan_code,details) VALUES(p_actor,'policy_updated',p_plan,jsonb_build_object('enabled',p_enabled,'enforcement',p_enforcement,'hardDisabled',p_hard_disabled));
  RETURN 'ok';
END;
$fn$;

CREATE FUNCTION public.saas_ai_admin_set_account(p_actor uuid,p_account uuid,p_suspended boolean,p_reason text,p_override_enabled boolean,
  p_monthly_requests integer,p_monthly_input bigint,p_monthly_output bigint,p_monthly_audio bigint,p_monthly_cost bigint,
  p_trial_requests integer,p_trial_audio bigint,p_trial_cost bigint)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $fn$
DECLARE v_action text;
BEGIN
  IF NOT EXISTS(SELECT 1 FROM public.profiles WHERE id=p_actor AND is_admin IS TRUE) THEN RETURN 'forbidden'; END IF;
  IF p_account IS NULL OR p_suspended IS NULL OR p_override_enabled IS NULL OR p_monthly_requests<0 OR p_monthly_input<0 OR p_monthly_output<0 OR p_monthly_audio<0 OR p_monthly_cost<0 OR p_trial_requests<0 OR p_trial_audio<0 OR p_trial_cost<0 OR (p_reason IS NOT NULL AND p_reason !~ '^[a-z0-9_]{1,48}$') THEN RETURN 'invalid'; END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_account::text,0));
  INSERT INTO previcloud_saas.ai_account_controls(account_id,suspended,limits_override_enabled,monthly_request_limit,monthly_input_token_limit,monthly_output_token_limit,monthly_audio_seconds_limit,monthly_cost_limit_usd_micros,trial_total_request_limit,trial_total_audio_seconds_limit,trial_total_cost_limit_usd_micros,reason_code,changed_at,changed_by)
    VALUES(p_account,p_suspended,p_override_enabled,p_monthly_requests,p_monthly_input,p_monthly_output,p_monthly_audio,p_monthly_cost,p_trial_requests,p_trial_audio,p_trial_cost,p_reason,statement_timestamp(),p_actor)
    ON CONFLICT(account_id) DO UPDATE SET suspended=excluded.suspended,limits_override_enabled=excluded.limits_override_enabled,
      monthly_request_limit=excluded.monthly_request_limit,monthly_input_token_limit=excluded.monthly_input_token_limit,
      monthly_output_token_limit=excluded.monthly_output_token_limit,monthly_audio_seconds_limit=excluded.monthly_audio_seconds_limit,
      monthly_cost_limit_usd_micros=excluded.monthly_cost_limit_usd_micros,trial_total_request_limit=excluded.trial_total_request_limit,
      trial_total_audio_seconds_limit=excluded.trial_total_audio_seconds_limit,trial_total_cost_limit_usd_micros=excluded.trial_total_cost_limit_usd_micros,
      reason_code=excluded.reason_code,changed_at=excluded.changed_at,changed_by=excluded.changed_by;
  v_action:=CASE WHEN p_override_enabled THEN 'account_limits_updated' WHEN p_suspended THEN 'account_suspended' ELSE 'account_unsuspended' END;
  INSERT INTO previcloud_saas.ai_admin_audit(actor_id,action,target_account_id,details)
    VALUES(p_actor,v_action,p_account,jsonb_build_object('reasonCode',p_reason,'limitsOverrideEnabled',p_override_enabled));
  RETURN 'ok';
END;
$fn$;

REVOKE ALL ON FUNCTION public.saas_ai_reserve(uuid,uuid,text,text,text,bigint,bigint,bigint) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.saas_ai_finalize(uuid,text,bigint,bigint,bigint,bigint,integer,text) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.saas_ai_user_usage(uuid) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.saas_ai_admin_snapshot(uuid,timestamptz) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.saas_ai_admin_set_policy(uuid,text,boolean,integer,bigint,bigint,bigint,bigint,integer,bigint,bigint,boolean,boolean,bigint) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.saas_ai_admin_set_account(uuid,uuid,boolean,text,boolean,integer,bigint,bigint,bigint,bigint,integer,bigint,bigint) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.saas_ai_reserve(uuid,uuid,text,text,text,bigint,bigint,bigint) TO service_role;
GRANT EXECUTE ON FUNCTION public.saas_ai_finalize(uuid,text,bigint,bigint,bigint,bigint,integer,text) TO service_role;
GRANT EXECUTE ON FUNCTION public.saas_ai_user_usage(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.saas_ai_admin_snapshot(uuid,timestamptz) TO service_role;
GRANT EXECUTE ON FUNCTION public.saas_ai_admin_set_policy(uuid,text,boolean,integer,bigint,bigint,bigint,bigint,integer,bigint,bigint,boolean,boolean,bigint) TO service_role;
GRANT EXECUTE ON FUNCTION public.saas_ai_admin_set_account(uuid,uuid,boolean,text,boolean,integer,bigint,bigint,bigint,bigint,integer,bigint,bigint) TO service_role;

DO $postcheck$
BEGIN
  IF (SELECT count(*) FROM previcloud_saas.ai_plan_limits)<>4 THEN RAISE EXCEPTION 'W31 AI postcheck: plan policies missing'; END IF;
  IF NOT EXISTS(SELECT 1 FROM previcloud_saas.ai_plan_limits WHERE plan_code='ai' AND enabled AND monthly_request_limit=150 AND monthly_audio_seconds_limit=7200 AND monthly_cost_limit_usd_micros=2000000)
     OR NOT EXISTS(SELECT 1 FROM previcloud_saas.ai_plan_limits WHERE plan_code='trial' AND enabled AND monthly_request_limit=25 AND monthly_audio_seconds_limit=900 AND monthly_cost_limit_usd_micros=500000 AND trial_total_request_limit=25 AND trial_total_audio_seconds_limit=900 AND trial_total_cost_limit_usd_micros=500000)
     OR NOT EXISTS(SELECT 1 FROM previcloud_saas.ai_plan_limits WHERE plan_code='base' AND NOT enabled)
     OR NOT EXISTS(SELECT 1 FROM previcloud_saas.ai_plan_limits WHERE plan_code='legacy' AND enabled
       AND monthly_request_limit IS NULL AND monthly_input_token_limit IS NULL AND monthly_output_token_limit IS NULL
       AND monthly_audio_seconds_limit IS NULL AND monthly_cost_limit_usd_micros IS NULL
       AND trial_total_request_limit IS NULL AND trial_total_audio_seconds_limit IS NULL AND trial_total_cost_limit_usd_micros IS NULL)
     OR NOT EXISTS(SELECT 1 FROM previcloud_saas.ai_model_rates WHERE provider='openai' AND model='gpt-transcribe' AND audio_usd_micros_per_minute=4500)
  THEN RAISE EXCEPTION 'W31 AI postcheck: candidate policy or model rates differ'; END IF;
  IF NOT (SELECT bool_and(relrowsecurity) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='previcloud_saas' AND c.relname IN ('ai_control_settings','ai_plan_limits','ai_account_controls','ai_model_rates','ai_usage_requests','ai_admin_audit')) THEN RAISE EXCEPTION 'W31 AI postcheck: RLS disabled'; END IF;
  IF has_table_privilege('authenticated','previcloud_saas.ai_usage_requests','SELECT') OR has_table_privilege('anon','previcloud_saas.ai_usage_requests','SELECT') THEN RAISE EXCEPTION 'W31 AI postcheck: client table access exists'; END IF;
  IF has_function_privilege('authenticated','public.saas_ai_reserve(uuid,uuid,text,text,text,bigint,bigint,bigint)','EXECUTE') OR has_function_privilege('anon','public.saas_ai_admin_snapshot(uuid,timestamptz)','EXECUTE') THEN RAISE EXCEPTION 'W31 AI postcheck: public execute exists'; END IF;
  IF NOT has_function_privilege('service_role','public.saas_ai_reserve(uuid,uuid,text,text,text,bigint,bigint,bigint)','EXECUTE') THEN RAISE EXCEPTION 'W31 AI postcheck: service_role cannot reserve'; END IF;
  IF (SELECT enforcement_enabled OR hard_disabled FROM previcloud_saas.ai_control_settings WHERE singleton) THEN RAISE EXCEPTION 'W31 AI postcheck: rollout should be disabled'; END IF;
END;
$postcheck$;
COMMIT;


