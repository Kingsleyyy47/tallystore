BEGIN;
CREATE FUNCTION private.enqueue_fragment_checks() RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE token text;request_id bigint;
BEGIN
 IF NOT EXISTS(SELECT 1 FROM private.fragment_order_tracking WHERE state IN ('sending','accepted')
   AND next_check_at<=now() AND COALESCE(lease_until,'-infinity')<=now())
 AND NOT EXISTS(SELECT 1 FROM public.telegram_orders o WHERE fragment_v1 AND status IN ('pending','processing')
  AND istar_order_id IS NULL AND refunded_at IS NULL AND created_at<now()-interval '60 seconds'
  AND created_at>now()-interval '10 minutes' AND NOT EXISTS(SELECT 1 FROM private.fragment_order_tracking t WHERE t.order_id=o.id)) THEN RETURN NULL;END IF;
 SELECT decrypted_secret INTO token FROM vault.decrypted_secrets WHERE name='tallystore_provider_catalog_sync';
 IF token IS NULL OR length(token)<32 THEN RAISE EXCEPTION 'fragment_scheduler_secret_missing';END IF;
 SELECT net.http_post(
  url:='https://ktmlojvchkmzcdbjdyjx.supabase.co/functions/v1/fragment-maintenance',
  body:='{}'::jsonb,
  headers:=jsonb_build_object('Content-Type','application/json','x-provider-catalog-secret',token),
  timeout_milliseconds:=85000) INTO request_id;
 RETURN request_id;
END $$;
REVOKE ALL ON FUNCTION private.enqueue_fragment_checks() FROM PUBLIC,anon,authenticated;
SELECT cron.schedule('tallystore-fragment-orders','* * * * *','SELECT private.enqueue_fragment_checks()');
COMMIT;
