\set ON_ERROR_STOP on
BEGIN READ ONLY;
SELECT to_regnamespace('previcloud_saas') IS NOT NULL AS saas_schema_present,
       to_regclass('previcloud_saas.plans') IS NOT NULL AS plans_present,
       to_regprocedure('public.saas_effective_access(uuid)') IS NOT NULL AS entitlement_rpc_present,
       to_regclass('public.profiles') IS NOT NULL AS profiles_present,
       to_regclass('public.ai_usage') IS NOT NULL AS legacy_ai_usage_present,
       to_regclass('auth.users') IS NOT NULL AS auth_users_present,
       to_regclass('previcloud_saas.ai_usage_requests') IS NULL AS ai_tables_absent,
       to_regprocedure('public.saas_ai_reserve(uuid,uuid,text,text,text,bigint,bigint,bigint)') IS NULL AS ai_rpc_absent,
       EXISTS(SELECT 1 FROM pg_roles WHERE rolname='service_role') AS service_role_present;
ROLLBACK;
