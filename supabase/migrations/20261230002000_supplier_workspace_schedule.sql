BEGIN;
CREATE FUNCTION private.enqueue_supplier_workspace_sync() RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_request bigint;v_secret text;
BEGIN
 IF NOT EXISTS(SELECT 1 FROM public.supplier_catalog_scopes s JOIN public.supplier_workspace_config c USING(provider)
  WHERE c.sync_enabled AND (s.lease_until IS NULL OR s.lease_until<now()) AND (s.last_attempt_at IS NULL OR s.last_attempt_at<now()-make_interval(secs=>GREATEST(55,c.sync_minutes*60-5)))
  AND EXISTS(SELECT 1 FROM public.supplier_workspace_imports i WHERE i.provider=s.provider AND i.scope=s.scope AND i.auto_sync)) THEN RETURN NULL;END IF;
 SELECT decrypted_secret INTO v_secret FROM vault.decrypted_secrets WHERE name='tallystore_provider_catalog_sync' LIMIT 1;
 IF v_secret IS NULL THEN RAISE EXCEPTION 'supplier_sync_secret_missing';END IF;
 SELECT net.http_post(url:='https://ktmlojvchkmzcdbjdyjx.supabase.co/functions/v1/supplier-workspace',headers:=jsonb_build_object('Content-Type','application/json','x-provider-catalog-secret',v_secret),body:='{"action":"sync_due"}'::jsonb,timeout_milliseconds:=100000) INTO v_request;
 RETURN v_request;
END $$;
REVOKE ALL ON FUNCTION private.enqueue_supplier_workspace_sync() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION private.enqueue_supplier_workspace_sync() TO postgres;
SELECT cron.schedule('tallystore-supplier-workspace','* * * * *','SELECT private.enqueue_supplier_workspace_sync()');
COMMIT;
