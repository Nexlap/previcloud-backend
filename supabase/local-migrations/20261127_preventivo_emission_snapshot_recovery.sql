-- Additive upgrade for the already-running isolated Fase 01.3R database.
-- Safe to include after 20261127_preventivo_emission_ledger.sql on a fresh local stack.
ALTER TABLE public.preventivo_emissioni
  ADD COLUMN IF NOT EXISTS testo_snapshot text,
  ADD COLUMN IF NOT EXISTS titolo_snapshot text,
  ADD COLUMN IF NOT EXISTS request_payload jsonb NOT NULL DEFAULT '{}'::jsonb;
DO $migration$
BEGIN
  ALTER TABLE public.preventivo_emissioni
    ADD CONSTRAINT preventivo_emissioni_request_payload_object_ck
    CHECK (jsonb_typeof(request_payload) = 'object');
EXCEPTION WHEN duplicate_object THEN NULL;
END;
$migration$;

DROP FUNCTION IF EXISTS public.riserva_emissione_preventivo(uuid, uuid, uuid, text, uuid, integer);
DROP FUNCTION IF EXISTS public.riserva_emissione_preventivo(uuid, uuid, uuid, text, jsonb, uuid, integer);
CREATE OR REPLACE FUNCTION public.riserva_emissione_preventivo(
  p_user_id uuid, p_preventivo_id uuid, p_idempotency_key uuid,
  p_request_hash text, p_request_payload jsonb, p_lease_token uuid, p_anno integer
)
RETURNS TABLE (
  emissione_id uuid, numero_preventivo text, stato text,
  storage_path text, pdf_sha256 text, html_snapshot text,
  lease_token uuid, acquisita boolean
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
DECLARE
  v_contatore integer;
  v_progressivo integer;
  v_numero text;
  v_emissione public.preventivo_emissioni%ROWTYPE;
  v_preventivo public.preventivi%ROWTYPE;
BEGIN
  IF p_user_id IS NULL OR p_preventivo_id IS NULL OR p_idempotency_key IS NULL
     OR p_lease_token IS NULL OR p_anno IS NULL OR p_anno NOT BETWEEN 2000 AND 9999
     OR p_request_hash IS NULL OR p_request_hash !~ '^[0-9a-f]{64}$'
     OR p_request_payload IS NULL OR jsonb_typeof(p_request_payload) <> 'object' THEN
    RAISE EXCEPTION 'Parametri emissione non validi' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_preventivo FROM public.preventivi p
   WHERE p.id = p_preventivo_id AND p.user_id = p_user_id AND p.deleted_at IS NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'Bozza non trovata' USING ERRCODE = 'P0002'; END IF;

  SELECT COALESCE(pr.contatore_preventivi, 0) INTO v_contatore
    FROM public.profiles pr WHERE pr.id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Profilo non trovato' USING ERRCODE = 'P0002'; END IF;

  SELECT * INTO v_emissione FROM public.preventivo_emissioni e
   WHERE e.user_id = p_user_id
     AND (e.idempotency_key = p_idempotency_key OR e.preventivo_id = p_preventivo_id)
   FOR UPDATE;
  IF FOUND THEN
    IF v_emissione.idempotency_key <> p_idempotency_key
       OR v_emissione.preventivo_id <> p_preventivo_id THEN
      RAISE EXCEPTION 'Chiave emissione già associata a una richiesta diversa' USING ERRCODE = '23505';
    END IF;
    IF v_emissione.stato = 'completed' THEN
      RETURN QUERY SELECT v_emissione.id, v_emissione.numero_preventivo, v_emissione.stato,
        v_emissione.storage_path, v_emissione.pdf_sha256, v_emissione.html_snapshot, NULL::uuid, false;
      RETURN;
    END IF;
    IF v_emissione.stato = 'pending' AND v_emissione.lease_scade_at > now() THEN
      RETURN QUERY SELECT v_emissione.id, v_emissione.numero_preventivo, v_emissione.stato,
        v_emissione.storage_path, v_emissione.pdf_sha256, v_emissione.html_snapshot, NULL::uuid, false;
      RETURN;
    END IF;
    UPDATE public.preventivo_emissioni e SET
      stato = 'pending', tentativi = e.tentativi + 1,
      lease_token = p_lease_token, lease_scade_at = now() + interval '5 minutes',
      errore_codice = NULL, updated_at = now()
      WHERE e.id = v_emissione.id RETURNING * INTO v_emissione;
    RETURN QUERY SELECT v_emissione.id, v_emissione.numero_preventivo, v_emissione.stato,
      v_emissione.storage_path, v_emissione.pdf_sha256, v_emissione.html_snapshot,
      v_emissione.lease_token, true;
    RETURN;
  END IF;

  IF v_preventivo.stato <> 'bozza' OR v_preventivo.numero_preventivo IS NOT NULL THEN
    RAISE EXCEPTION 'Il preventivo non è una bozza emettibile' USING ERRCODE = '55000';
  END IF;
  v_progressivo := v_contatore;
  LOOP
    v_progressivo := v_progressivo + 1;
    v_numero := 'PRV-' || p_anno::text || '-' || lpad(v_progressivo::text, 4, '0');
    EXIT WHEN NOT EXISTS (
      SELECT 1 FROM public.preventivi p WHERE p.user_id = p_user_id AND p.numero_preventivo = v_numero
      UNION ALL
      SELECT 1 FROM public.preventivo_emissioni e WHERE e.user_id = p_user_id AND e.numero_preventivo = v_numero
    );
    IF v_progressivo = 2147483647 THEN
      RAISE EXCEPTION 'Contatore preventivi esaurito' USING ERRCODE = '22003';
    END IF;
  END LOOP;
  UPDATE public.profiles pr SET contatore_preventivi = v_progressivo WHERE pr.id = p_user_id;
  INSERT INTO public.preventivo_emissioni (
    user_id, preventivo_id, idempotency_key, request_hash, request_payload, versione, numero_preventivo,
    anno, progressivo, stato, lease_token, lease_scade_at
  ) VALUES (
    p_user_id, p_preventivo_id, p_idempotency_key, p_request_hash, p_request_payload, COALESCE(v_preventivo.versione, 1),
    v_numero, p_anno, v_progressivo, 'pending', p_lease_token, now() + interval '5 minutes'
  ) RETURNING * INTO v_emissione;
  RETURN QUERY SELECT v_emissione.id, v_emissione.numero_preventivo, v_emissione.stato,
    v_emissione.storage_path, v_emissione.pdf_sha256, v_emissione.html_snapshot,
    v_emissione.lease_token, true;
END;
$function$;

DROP FUNCTION IF EXISTS public.salva_snapshot_emissione_preventivo(uuid, uuid, uuid, text);
DROP FUNCTION IF EXISTS public.salva_snapshot_emissione_preventivo(uuid, uuid, uuid, text, text);
CREATE OR REPLACE FUNCTION public.salva_snapshot_emissione_preventivo(
  p_user_id uuid, p_emissione_id uuid, p_lease_token uuid,
  p_html text, p_testo text, p_titolo text
)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public
AS $function$
DECLARE v_html text;
BEGIN
  UPDATE public.preventivo_emissioni e SET
    html_snapshot = COALESCE(e.html_snapshot, p_html),
    testo_snapshot = COALESCE(e.testo_snapshot, p_testo),
    titolo_snapshot = COALESCE(e.titolo_snapshot, p_titolo), updated_at = now()
    WHERE e.id = p_emissione_id AND e.user_id = p_user_id
      AND e.stato = 'pending' AND e.lease_token = p_lease_token
    RETURNING e.html_snapshot INTO v_html;
  IF NOT FOUND THEN RAISE EXCEPTION 'Lease emissione non valida' USING ERRCODE = '40001'; END IF;
  RETURN v_html;
END;
$function$;

DROP FUNCTION IF EXISTS public.carica_snapshot_emissione_preventivo(uuid, uuid);
CREATE FUNCTION public.carica_snapshot_emissione_preventivo(p_user_id uuid, p_emissione_id uuid)
RETURNS TABLE (request_payload jsonb, html_snapshot text, testo_snapshot text, titolo_snapshot text)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public
AS $function$
  SELECT e.request_payload, e.html_snapshot, e.testo_snapshot, e.titolo_snapshot
  FROM public.preventivo_emissioni e
  WHERE e.id = p_emissione_id AND e.user_id = p_user_id
$function$;

CREATE OR REPLACE FUNCTION public.completa_emissione_preventivo(
  p_user_id uuid, p_emissione_id uuid, p_lease_token uuid,
  p_testo text, p_titolo text, p_storage_path text, p_pdf_sha256 text
)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public
AS $function$
DECLARE
  v_emissione public.preventivo_emissioni%ROWTYPE;
  v_padre_id uuid;
BEGIN
  SELECT * INTO v_emissione FROM public.preventivo_emissioni e
    WHERE e.id = p_emissione_id AND e.user_id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Emissione non trovata' USING ERRCODE = 'P0002'; END IF;
  IF v_emissione.stato = 'completed' THEN RETURN true; END IF;
  IF v_emissione.stato <> 'pending' OR v_emissione.lease_token <> p_lease_token THEN
    RAISE EXCEPTION 'Lease emissione non valida' USING ERRCODE = '40001';
  END IF;
  IF p_storage_path IS DISTINCT FROM p_user_id::text || '/emissioni/' || p_emissione_id::text || '.pdf'
     OR p_pdf_sha256 IS NULL OR p_pdf_sha256 !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'Riferimento PDF non valido' USING ERRCODE = '22023';
  END IF;
  UPDATE public.preventivi p SET
    numero_preventivo = v_emissione.numero_preventivo,
    testo_preventivo = p_testo,
    titolo = COALESCE(NULLIF(p_titolo, ''), p.titolo),
    pdf_url = p_storage_path
    WHERE p.id = v_emissione.preventivo_id AND p.user_id = p_user_id
      AND p.stato = 'bozza' AND p.numero_preventivo IS NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'Bozza non finalizzabile' USING ERRCODE = '55000'; END IF;
  SELECT p.preventivo_padre_id INTO v_padre_id FROM public.preventivi p
    WHERE p.id = v_emissione.preventivo_id AND p.user_id = p_user_id;
  IF v_padre_id IS NOT NULL THEN
    UPDATE public.preventivi p SET is_ultimo = false WHERE p.id = v_padre_id AND p.user_id = p_user_id;
  END IF;
  UPDATE public.preventivo_emissioni e SET
    stato = 'completed', storage_path = p_storage_path, pdf_sha256 = p_pdf_sha256,
    lease_token = NULL, lease_scade_at = NULL, errore_codice = NULL,
    completed_at = now(), updated_at = now()
    WHERE e.id = p_emissione_id;
  RETURN true;
END;
$function$;

REVOKE ALL ON FUNCTION public.riserva_emissione_preventivo(uuid, uuid, uuid, text, jsonb, uuid, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.salva_snapshot_emissione_preventivo(uuid, uuid, uuid, text, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.carica_snapshot_emissione_preventivo(uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.completa_emissione_preventivo(uuid, uuid, uuid, text, text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.riserva_emissione_preventivo(uuid, uuid, uuid, text, jsonb, uuid, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.salva_snapshot_emissione_preventivo(uuid, uuid, uuid, text, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.carica_snapshot_emissione_preventivo(uuid, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.completa_emissione_preventivo(uuid, uuid, uuid, text, text, text, text) TO service_role;
