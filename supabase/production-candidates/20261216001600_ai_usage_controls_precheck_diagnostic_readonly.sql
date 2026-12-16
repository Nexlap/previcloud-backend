\set ON_ERROR_STOP on
BEGIN READ ONLY;
WITH checks(check_order, check_name, expected, actual) AS (
  SELECT 1, 'saas_schema_present', true, to_regnamespace('previcloud_saas') IS NOT NULL
  UNION ALL
  SELECT 2, 'plans_present', true, to_regclass('previcloud_saas.plans') IS NOT NULL
  UNION ALL
  SELECT 3, 'entitlement_rpc_present', true, to_regprocedure('public.saas_effective_access(uuid)') IS NOT NULL
  UNION ALL
  SELECT 4, 'profiles_present', true, to_regclass('public.profiles') IS NOT NULL
  UNION ALL
  SELECT 5, 'legacy_ai_usage_present', true, to_regclass('public.ai_usage') IS NOT NULL
  UNION ALL
  SELECT 6, 'auth_users_present', true, to_regclass('auth.users') IS NOT NULL
  UNION ALL
  SELECT 7, 'ai_tables_absent', true, to_regclass('previcloud_saas.ai_usage_requests') IS NULL
  UNION ALL
  SELECT 8, 'ai_rpc_absent', true, to_regprocedure('public.saas_ai_reserve(uuid,uuid,text,text,text,bigint,bigint,bigint)') IS NULL
  UNION ALL
  SELECT 9, 'service_role_present', true, EXISTS(SELECT 1 FROM pg_roles WHERE rolname='service_role')
)
SELECT check_name, expected, actual,
       CASE WHEN actual=expected THEN 'PASS' ELSE 'FAIL' END AS result
FROM checks
ORDER BY check_order;
ROLLBACK;
