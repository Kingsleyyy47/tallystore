-- Explicit owner approval may absorb an expired, undelivered GetAText rental.
-- This does not claim that the supplier refunded it, enable automatic expiry
-- refunds, or relax the original debit/funding and duplicate-credit checks.
DO $$
DECLARE source text; updated text;
BEGIN
 source:=pg_get_functiondef('public.cancel_sms_order_and_refund(uuid,text,jsonb,uuid,boolean)'::regprocedure);
 updated:=replace(source,$old$    ELSIF p_evidence->>'kind' = 'OWNER_UNDELIVERED_NO_ACTIVATION' THEN$old$,$new$    ELSIF p_evidence->>'kind' = 'OWNER_UNDELIVERED_EXPIRED' THEN
      IF v_order.status NOT IN ('waiting','active','processing')
        OR COALESCE(v_order.provider_request_id,'') NOT LIKE 'p1:getatext:%'
        OR NULLIF(btrim(COALESCE(v_order.phone_number,'')),'') IS NULL
        OR p_evidence->>'activation_id' IS DISTINCT FROM v_order.provider_request_id
        OR p_evidence->>'provider_response' IS DISTINCT FROM 'EXPIRED_NO_SMS'
        OR p_evidence->>'probe_source' IS DISTINCT FROM 'getatext_rest_status'
        OR p_evidence->>'http_status' IS DISTINCT FROM '200'
        OR p_evidence->>'has_sms' IS DISTINCT FROM 'false'
        OR p_evidence->>'code_count' IS DISTINCT FROM '0'
        OR COALESCE(p_evidence->>'probed_at','') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,6})?(Z|[+]00:00)$' THEN
        RETURN jsonb_build_object('success',false,'code','OWNER_OVERRIDE_REVIEW_REQUIRED');
      END IF;
      IF (p_evidence->>'probed_at')::timestamptz<now()-interval '60 minutes'
        OR (p_evidence->>'probed_at')::timestamptz>now()+interval '1 minute' THEN
        RETURN jsonb_build_object('success',false,'code','OWNER_OVERRIDE_REVIEW_REQUIRED');
      END IF;
      v_proof:=jsonb_build_object('kind','OWNER_UNDELIVERED_EXPIRED','owner_user_id',p_actor_user_id,
        'activation_id',v_order.provider_request_id,'provider_response','EXPIRED_NO_SMS',
        'probe_source','getatext_rest_status','probed_at',p_evidence->>'probed_at',
        'supplier_outcome','expired_without_sms','supplier_refund_confirmed',false,
        'owner_accepted_supplier_cost',true,'reason',p_reason,'recorded_at',now());
    ELSIF p_evidence->>'kind' = 'OWNER_UNDELIVERED_NO_ACTIVATION' THEN$new$);
 IF updated=source THEN RAISE EXCEPTION 'sms_owner_refund_source_changed'; END IF;
 EXECUTE updated;
END $$;
