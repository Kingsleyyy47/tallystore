-- New allocation evidence records the actual compatible provider, rather than
-- the historical generic label. Keep the existing exact HTTP/body/debit guards.
DO $$
DECLARE source text; updated text;
BEGIN
 source:=pg_get_functiondef('public.recover_sms_saved_no_balance(uuid)'::regprocedure);
 updated:=replace(source,$old$IF reply->>'provider' IS DISTINCT FROM 'daisysms'$old$,
   $new$IF coalesce(reply->>'provider','') NOT IN ('daisysms','daisysms_io','daisysms_com','herosms')$new$);
 IF updated=source THEN RAISE EXCEPTION 'sms_recovery_source_changed'; END IF;
 EXECUTE updated;
END $$;
