-- An earlier provider refusal is not proof about a later paid fallback.
DO $$
DECLARE source text; updated text;
BEGIN
 source:=pg_get_functiondef('public.refund_sms_saved_rejection(uuid)'::regprocedure);
 updated:=replace(source,$old$IF reply->>'action' IS DISTINCT FROM 'getNumber'$old$,$new$IF nullif(o.provider_payload->'current_attempt'->>'attempt_id','') IS NULL
    OR reply->>'attempt_id' IS DISTINCT FROM o.provider_payload->'current_attempt'->>'attempt_id'
    OR reply->>'provider' IS DISTINCT FROM o.provider_payload->'current_attempt'->>'provider' THEN
   RETURN jsonb_build_object('success',false,'code','LATEST_ATTEMPT_NOT_CONFIRMED'); END IF;
  IF reply->>'action' IS DISTINCT FROM 'getNumber'$new$);
 IF updated=source THEN RAISE EXCEPTION 'sms_rejection_recovery_source_changed'; END IF;
 EXECUTE updated;
END $$;
