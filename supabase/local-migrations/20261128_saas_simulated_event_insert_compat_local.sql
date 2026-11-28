-- Compatibility for the pre-existing local mock/simulation RPC after additive
-- columns were added to contracts. Mock snapshots do not qualify for paid grace.
CREATE OR REPLACE FUNCTION public.saas_apply_simulated_event(
 p_provider text,p_event text,p_account uuid,p_contract text,p_revision bigint,
 p_plan text,p_status text,p_start timestamptz,p_end timestamptz,p_payment text
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE payload jsonb:=jsonb_build_array(p_contract,p_revision,p_plan,p_status,
  extract(epoch FROM p_start),extract(epoch FROM p_end),p_payment);
 existing previcloud_saas.simulated_provider_events%ROWTYPE;
 contract previcloud_saas.contracts%ROWTYPE;
 result text:='applied';
BEGIN
 IF p_event IS NULL OR length(p_event) NOT BETWEEN 1 AND 150 OR p_contract IS NULL OR
   length(p_contract) NOT BETWEEN 1 AND 150 OR p_provider IS NULL OR p_provider NOT IN ('stripe','apple','google') OR
   p_revision IS NULL OR p_revision<=0 OR p_start IS NULL OR p_end IS NULL OR NOT isfinite(p_start) OR
   NOT isfinite(p_end) OR p_start>=p_end OR p_status IS NULL OR
   p_status NOT IN ('active','canceled','past_due','expired','revoked') OR p_payment IS NULL OR
   p_payment NOT IN ('none','paid','failed','refunded') OR
   NOT EXISTS(SELECT 1 FROM previcloud_saas.plans WHERE code=p_plan) THEN RETURN 'invalid'; END IF;
 PERFORM pg_advisory_xact_lock(23031,hashtext(p_provider||':'||p_event));
 SELECT * INTO existing FROM previcloud_saas.simulated_provider_events WHERE provider=p_provider AND event_id=p_event;
 IF FOUND THEN RETURN CASE WHEN existing.account_id=p_account AND existing.snapshot=payload
   THEN 'duplicate' ELSE 'conflict' END; END IF;
 PERFORM pg_advisory_xact_lock(23032,hashtext(p_provider||':'||p_contract));
 PERFORM 1 FROM auth.users WHERE id=p_account FOR KEY SHARE;
 IF NOT FOUND THEN RETURN 'account_missing'; END IF;
 SELECT * INTO contract FROM previcloud_saas.contracts WHERE provider=p_provider AND external_id=p_contract;
 IF FOUND THEN
   IF contract.account_id<>p_account THEN result:='conflict';
   ELSIF contract.revision>p_revision THEN result:='stale';
   ELSIF contract.revision=p_revision THEN
     result:=CASE WHEN (contract.plan,contract.status,contract.period_start,contract.period_end)
       IS NOT DISTINCT FROM (p_plan,p_status,p_start,p_end) THEN 'stale' ELSE 'conflict' END;
   END IF;
 END IF;
 IF result='applied' THEN
   INSERT INTO previcloud_saas.contracts(provider,external_id,account_id,plan,status,period_start,period_end,revision)
   VALUES(p_provider,p_contract,p_account,p_plan,p_status,p_start,p_end,p_revision)
   ON CONFLICT(provider,external_id) DO UPDATE SET plan=EXCLUDED.plan,status=EXCLUDED.status,
     period_start=EXCLUDED.period_start,period_end=EXCLUDED.period_end,revision=EXCLUDED.revision;
 END IF;
 INSERT INTO previcloud_saas.simulated_provider_events(provider,event_id,account_id,snapshot,payment_status,outcome)
 VALUES(p_provider,p_event,p_account,payload,p_payment,result);
 RETURN result;
END $$;

REVOKE ALL ON FUNCTION public.saas_apply_simulated_event(text,text,uuid,text,bigint,text,text,timestamptz,timestamptz,text)
 FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.saas_apply_simulated_event(text,text,uuid,text,bigint,text,text,timestamptz,timestamptz,text)
 TO service_role;
