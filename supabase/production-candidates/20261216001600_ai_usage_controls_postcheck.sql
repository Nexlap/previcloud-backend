\set ON_ERROR_STOP on
BEGIN READ ONLY;
SELECT to_regclass('previcloud_saas.ai_usage_requests') IS NOT NULL AS usage_table_present,
       (SELECT count(*)=4 FROM previcloud_saas.ai_plan_limits) AS four_plan_policies_present,
       (SELECT bool_and(relrowsecurity) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='previcloud_saas' AND c.relname IN ('ai_control_settings','ai_plan_limits','ai_account_controls','ai_model_rates','ai_usage_requests','ai_admin_audit')) AS all_tables_rls_enabled,
       (SELECT enabled AND monthly_request_limit=150 AND monthly_audio_seconds_limit=7200 AND monthly_cost_limit_usd_micros=2000000 FROM previcloud_saas.ai_plan_limits WHERE plan_code='ai')
         AND (SELECT enabled AND monthly_request_limit=25 AND monthly_audio_seconds_limit=900 AND monthly_cost_limit_usd_micros=500000 AND trial_total_request_limit=25 AND trial_total_audio_seconds_limit=900 AND trial_total_cost_limit_usd_micros=500000 FROM previcloud_saas.ai_plan_limits WHERE plan_code='trial')
         AND (SELECT NOT enabled FROM previcloud_saas.ai_plan_limits WHERE plan_code='base')
         AND (SELECT enabled AND monthly_request_limit IS NULL AND monthly_input_token_limit IS NULL
                 AND monthly_output_token_limit IS NULL AND monthly_audio_seconds_limit IS NULL
                 AND monthly_cost_limit_usd_micros IS NULL AND trial_total_request_limit IS NULL
                 AND trial_total_audio_seconds_limit IS NULL AND trial_total_cost_limit_usd_micros IS NULL
              FROM previcloud_saas.ai_plan_limits WHERE plan_code='legacy')
         AND EXISTS(SELECT 1 FROM previcloud_saas.ai_model_rates WHERE provider='openai' AND model='gpt-transcribe' AND audio_usd_micros_per_minute=4500) AS proposed_policy_seeded,
       NOT has_table_privilege('authenticated','previcloud_saas.ai_usage_requests','SELECT') AND NOT has_table_privilege('anon','previcloud_saas.ai_usage_requests','SELECT') AS no_client_table_access,
       NOT has_function_privilege('authenticated','public.saas_ai_reserve(uuid,uuid,text,text,text,bigint,bigint,bigint)','EXECUTE') AND NOT has_function_privilege('anon','public.saas_ai_admin_snapshot(uuid,timestamptz)','EXECUTE') AS no_client_rpc_execute,
       has_function_privilege('service_role','public.saas_ai_reserve(uuid,uuid,text,text,text,bigint,bigint,bigint)','EXECUTE') AS service_role_rpc_execute,
       NOT (SELECT enforcement_enabled OR hard_disabled FROM previcloud_saas.ai_control_settings WHERE singleton) AS rollout_controls_off,
       NOT EXISTS(SELECT 1 FROM previcloud_saas.ai_usage_requests WHERE account_id IS NULL) AS usage_rows_have_account;
ROLLBACK;
