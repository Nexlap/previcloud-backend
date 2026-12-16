-- W31 safe rollback: disables W31 enforcement and returns the pre-W31 AI policy behavior.
-- Retains the usage ledger and audit history; does not drop tables or delete data.
BEGIN;
SET LOCAL lock_timeout='5s';
UPDATE previcloud_saas.ai_control_settings
   SET enforcement_enabled=false, hard_disabled=false, monthly_global_cost_cap_usd_micros=NULL,
       updated_at=statement_timestamp(), updated_by=NULL
 WHERE singleton;
UPDATE previcloud_saas.ai_plan_limits
   SET enabled=false, monthly_request_limit=NULL, monthly_input_token_limit=NULL,
       monthly_output_token_limit=NULL, monthly_audio_seconds_limit=NULL,
       monthly_cost_limit_usd_micros=NULL, trial_total_request_limit=NULL,
       trial_total_audio_seconds_limit=NULL, trial_total_cost_limit_usd_micros=NULL,
       updated_at=statement_timestamp(), updated_by=NULL;
UPDATE previcloud_saas.ai_account_controls
   SET suspended=false, limits_override_enabled=false, monthly_request_limit=NULL,
       monthly_input_token_limit=NULL, monthly_output_token_limit=NULL, monthly_audio_seconds_limit=NULL,
       monthly_cost_limit_usd_micros=NULL, trial_total_request_limit=NULL,
       trial_total_audio_seconds_limit=NULL, trial_total_cost_limit_usd_micros=NULL,
       changed_at=statement_timestamp(), changed_by=NULL;
COMMIT;
