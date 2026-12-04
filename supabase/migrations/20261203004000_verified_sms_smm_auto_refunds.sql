-- Server-only, evidence-bound refunds. No owner override, supplier purchase,
-- arbitrary refund amount, or direct profile balance update is accepted.
CREATE FUNCTION public.refund_sms_saved_rejection(p_order_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE o public.sms_orders%ROWTYPE; customer uuid; reply jsonb; body jsonb;
  raw text; decline text; stamp timestamptz; failure jsonb;
BEGIN
 IF auth.role() IS DISTINCT FROM 'service_role' AND session_user<>'postgres' THEN
  RAISE EXCEPTION 'service_role_required' USING ERRCODE='42501'; END IF;
 SELECT user_id INTO customer FROM public.sms_orders WHERE id=p_order_id;
 IF customer IS NULL THEN RETURN jsonb_build_object('success',false,'code','ORDER_NOT_FOUND'); END IF;
 PERFORM 1 FROM public.profiles WHERE id=customer FOR UPDATE;
 SELECT * INTO o FROM public.sms_orders WHERE id=p_order_id FOR UPDATE;
 -- Canonical replay still verifies the actual debit and posted refund ledger.
 IF o.status='cancelled' AND o.refunded_at IS NOT NULL THEN
  RETURN public.cancel_sms_order_and_refund(o.id,'automatic_refund_replay','{}'::jsonb,NULL,false); END IF;
 IF o.status IS DISTINCT FROM 'processing' OR o.provider_payload->>'pending_provider_allocation' IS DISTINCT FROM 'true'
   OR nullif(btrim(o.provider_request_id),'') IS NOT NULL OR nullif(btrim(o.provider_order_id),'') IS NOT NULL
   OR nullif(btrim(o.phone_number),'') IS NOT NULL OR nullif(btrim(o.raw_phone_number),'') IS NOT NULL
   OR o.completed_at IS NOT NULL OR jsonb_typeof(coalesce(o.messages,'[]'::jsonb))<>'array'
   OR jsonb_array_length(coalesce(o.messages,'[]'::jsonb))<>0 THEN
  RETURN jsonb_build_object('success',false,'code','ALLOCATION_REVIEW_REQUIRED'); END IF;
 reply:=o.last_provider_response->'allocation_reply';
 failure:=o.last_provider_response->'allocation_failure';
 BEGIN body:=(reply->>'body')::jsonb; EXCEPTION WHEN invalid_text_representation THEN body:=NULL; END;
 IF coalesce(reply->>'body','') LIKE 'ACCESS_NUMBER:%' OR body ?| ARRAY['id','number','order_id','activationId','activation_id','phoneNumber','phone_number'] THEN
  RETURN jsonb_build_object('success',false,'code','ALLOCATION_RECEIPT_REQUIRES_REVIEW'); END IF;

 -- A typed definitive no-send/decline recorded by the trusted handler can
 -- resume after a failed refund even if no supplier HTTP request was needed.
 IF failure->>'phase'='allocation' AND failure->>'activation_id'=''
   AND failure->>'response' IN ('NO_NUMBERS','MAX_PRICE_EXCEEDED','NO_MONEY','TOO_MANY_ACTIVE_RENTALS','BAD_KEY','BAD_SERVICE','NOT_REQUESTED') THEN
  decline:=failure->>'response';
  BEGIN stamp:=(failure->>'observed_at')::timestamptz;
  EXCEPTION WHEN invalid_text_representation OR invalid_datetime_format OR datetime_field_overflow THEN stamp:=NULL; END;
 ELSE
  IF reply->>'action' IS DISTINCT FROM 'getNumber' OR reply->'body_complete' IS DISTINCT FROM 'true'::jsonb
    OR coalesce(reply->>'provider','') NOT IN ('daisysms','daisysms_io','daisysms_com','herosms','getatext')
    OR jsonb_typeof(reply->'body') IS DISTINCT FROM 'string' OR length(reply->>'body')>512 THEN
   RETURN jsonb_build_object('success',false,'code','SAVED_REJECTION_NOT_VERIFIED'); END IF;
  raw:=reply->>'body';
  BEGIN body:=raw::jsonb; EXCEPTION WHEN invalid_text_representation THEN body:=NULL; END;
  IF reply->'http_status'='404'::jsonb AND body='{"title":"NO_NUMBERS","details":"Numbers Not Found. Try Later"}'::jsonb THEN decline:='NO_NUMBERS';
  ELSIF reply->'http_status'='402'::jsonb AND body='{"title":"NO_BALANCE","details":"Payment Required"}'::jsonb THEN decline:='NO_MONEY';
  ELSIF reply->'http_status'='200'::jsonb THEN
   decline:=CASE WHEN raw IN ('NO_NUMBERS','NO_NUMBER_AVAILABLE','NO_NUMBERS_AVAILABLE') THEN 'NO_NUMBERS'
    WHEN raw IN ('NO_MONEY','NO_BALANCE','INSUFFICIENT_BALANCE') THEN 'NO_MONEY'
    WHEN raw IN ('MAX_PRICE_EXCEEDED','TOO_MANY_ACTIVE_RENTALS','BAD_KEY','BAD_SERVICE') THEN raw ELSE NULL END;
  ELSIF reply->>'provider'='getatext' AND reply->'http_status'='400'::jsonb THEN
   IF body IN ('{"errors":"Service is out of stock"}'::jsonb,'{"errors":"Service is not available"}'::jsonb) THEN decline:='NO_NUMBERS';
   ELSIF body='{"errors":"Insufficient funds"}'::jsonb THEN decline:='NO_MONEY'; END IF;
  END IF;
  BEGIN stamp:=(reply->>'observed_at')::timestamptz;
  EXCEPTION WHEN invalid_text_representation OR invalid_datetime_format OR datetime_field_overflow THEN stamp:=NULL; END;
 END IF;
 IF decline IS NULL OR stamp IS NULL OR o.created_at IS NULL OR stamp<o.created_at
   OR stamp>o.created_at+interval '2 minutes' THEN
  RETURN jsonb_build_object('success',false,'code','SAVED_REJECTION_NOT_VERIFIED'); END IF;
 RETURN public.cancel_sms_order_and_refund(o.id,'automatic_saved_rejection',
   jsonb_build_object('phase','allocation','activation_id','','response',decline,'observed_at',stamp),NULL,false);
END $$;

CREATE FUNCTION public.refund_smm_verified_delivery(p_order_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE o public.smm_orders%ROWTYPE; evidence public.smm_delivery_observations%ROWTYPE;
 customer uuid; d public.transactions%ROWTYPE; r public.transactions%ROWTYPE;
 debit_count integer; refund_count integer; amount numeric; remaining numeric;
 result jsonb; refund_key text; refund_ref text; terminal text; fresh boolean;
BEGIN
 IF auth.role() IS DISTINCT FROM 'service_role' AND session_user<>'postgres' THEN
  RAISE EXCEPTION 'service_role_required' USING ERRCODE='42501'; END IF;
 SELECT user_id INTO customer FROM public.smm_orders WHERE id=p_order_id;
 IF customer IS NULL THEN RETURN jsonb_build_object('success',false,'code','ORDER_NOT_FOUND'); END IF;
 -- Match wallet lock order across scheduled and customer-initiated refunds.
 PERFORM 1 FROM public.profiles WHERE id=customer FOR UPDATE;
 SELECT * INTO o FROM public.smm_orders WHERE id=p_order_id FOR UPDATE;
 SELECT * INTO evidence FROM public.smm_delivery_observations WHERE id=p_order_id FOR UPDATE;
 IF NOT FOUND OR evidence.legacy_held OR o.status='completed'
   OR evidence.external_order_id IS DISTINCT FROM o.external_order_id
   OR evidence.provider IS DISTINCT FROM coalesce(o.panel_response->'routing'->>'provider','lordofpanels')
   OR o.status NOT IN ('pending','processing','in_progress','cancelled','partial','failed')
   OR o.amount_ngn IS NULL OR o.amount_ngn<=0 OR o.amount_ngn<>round(o.amount_ngn,2)
   OR o.quantity IS NULL OR o.quantity<=0 OR nullif(btrim(o.reference),'') IS NULL THEN
  RETURN jsonb_build_object('success',false,'code','DELIVERY_REVIEW_REQUIRED'); END IF;
 fresh:=evidence.observed_at>=now()-interval '45 minutes' AND evidence.observed_at<=now()+interval '1 minute';
 IF evidence.snapshot->>'currency' IS DISTINCT FROM 'USD' THEN
  RETURN jsonb_build_object('success',false,'code','CURRENCY_REVIEW_REQUIRED'); END IF;
 IF evidence.supplier_status IN ('Canceled','Cancelled','Refunded') THEN
  IF coalesce(evidence.snapshot->>'charge','') !~ '^[0-9]+(\.[0-9]+)?$'
    OR length(evidence.snapshot->>'charge')>80 OR (evidence.snapshot->>'charge')::numeric<>0 THEN
   RETURN jsonb_build_object('success',false,'code','SUPPLIER_CHARGE_REVIEW_REQUIRED'); END IF;
  amount:=o.amount_ngn; terminal:='cancelled';
 ELSIF evidence.supplier_status='Partial' THEN
  IF coalesce(evidence.snapshot->>'remains','') !~ '^[0-9]{1,10}$' THEN
   RETURN jsonb_build_object('success',false,'code','PARTIAL_REVIEW_REQUIRED'); END IF;
  remaining:=(evidence.snapshot->>'remains')::numeric;
  IF remaining<=0 OR remaining>o.quantity THEN RETURN jsonb_build_object('success',false,'code','PARTIAL_REVIEW_REQUIRED'); END IF;
  amount:=floor(o.amount_ngn*remaining/o.quantity); terminal:='partial';
 ELSE RETURN jsonb_build_object('success',false,'code','NO_CONFIRMED_REFUND_DUE'); END IF;
 SELECT count(*)::integer INTO debit_count FROM public.transactions
   WHERE user_id=o.user_id AND type='purchase' AND reference=o.reference;
 IF debit_count<>1 THEN RETURN jsonb_build_object('success',false,'code','DEBIT_REVIEW_REQUIRED'); END IF;
 SELECT * INTO d FROM public.transactions WHERE user_id=o.user_id AND type='purchase' AND reference=o.reference FOR UPDATE;
 IF d.status IS DISTINCT FROM 'completed' OR d.amount IS DISTINCT FROM -o.amount_ngn
   OR upper(coalesce(d.currency,''))<>'NGN' OR coalesce(d.balance_type,'wallet')<>'wallet' THEN
  RETURN jsonb_build_object('success',false,'code','DEBIT_REVIEW_REQUIRED'); END IF;
 refund_ref:='REFUND-'||o.reference; refund_key:='smm:refund:'||o.id::text;
 SELECT count(*)::integer INTO refund_count FROM public.transactions t WHERE t.user_id=o.user_id
   AND t.type IN ('refund','purchase_refund','auto_refund') AND (
     t.reference=refund_ref OR t.metadata->>'source_order_id'=o.id::text OR t.metadata->>'order_id'=o.id::text
     OR public.wallet_refund_links_debit(t.metadata,d.id,d.idempotency_key,d.metadata,d.reference));
 IF refund_count>1 THEN RETURN jsonb_build_object('success',false,'code','REFUND_LEDGER_REVIEW_REQUIRED'); END IF;
 IF refund_count=1 THEN
  SELECT * INTO r FROM public.transactions t WHERE t.user_id=o.user_id AND t.type IN ('refund','purchase_refund','auto_refund')
   AND (t.reference=refund_ref OR t.metadata->>'source_order_id'=o.id::text OR t.metadata->>'order_id'=o.id::text
     OR public.wallet_refund_links_debit(t.metadata,d.id,d.idempotency_key,d.metadata,d.reference)) FOR UPDATE;
  IF r.status IS DISTINCT FROM 'completed' OR r.amount IS DISTINCT FROM amount
    OR upper(coalesce(r.currency,''))<>'NGN' OR coalesce(r.balance_type,'wallet')<>'wallet'
    OR (nullif(r.metadata->>'source_debit_transaction_id','') IS NOT NULL AND r.metadata->>'source_debit_transaction_id'<>d.id::text)
    OR (nullif(r.metadata->>'source_order_id','') IS NOT NULL AND r.metadata->>'source_order_id'<>o.id::text)
    OR (nullif(r.metadata->>'order_id','') IS NOT NULL AND r.metadata->>'order_id'<>o.id::text)
    OR (nullif(r.metadata->>'source_debit_idempotency_key','') IS NOT NULL AND r.metadata->>'source_debit_idempotency_key' IS DISTINCT FROM d.idempotency_key)
    OR (nullif(r.metadata->>'original_purchase_idempotency_key','') IS NOT NULL AND r.metadata->>'original_purchase_idempotency_key' IS DISTINCT FROM d.idempotency_key)
    OR (nullif(r.metadata->>'source_order_table','') IS NOT NULL AND r.metadata->>'source_order_table'<>'smm_orders')
    OR (nullif(r.metadata->>'original_reference','') IS NOT NULL AND r.metadata->>'original_reference'<>o.reference) THEN
   RETURN jsonb_build_object('success',false,'code','REFUND_LEDGER_REVIEW_REQUIRED'); END IF;
 ELSE
  IF NOT fresh THEN RETURN jsonb_build_object('success',false,'code','FRESH_DELIVERY_CHECK_REQUIRED'); END IF;
  IF d.metadata->>'trusted_principal_authorized' IS DISTINCT FROM 'true'
    OR coalesce(d.metadata->>'trusted_principal_debit_amount','') !~ '^[0-9]+(\.[0-9]+)?$' THEN
   RETURN jsonb_build_object('success',false,'code','FUNDING_REVIEW_REQUIRED'); END IF;
  IF (d.metadata->>'trusted_principal_debit_amount')::numeric<o.amount_ngn THEN
   RETURN jsonb_build_object('success',false,'code','FUNDING_REVIEW_REQUIRED'); END IF;
  IF amount>0 THEN
   result:=public.apply_wallet_transaction(p_user_id:=o.user_id,p_type:='refund',p_amount:=amount,
    p_reference:=refund_ref,p_description:='Automatic verified boosting delivery refund',p_idempotency_key:=refund_key,
    p_metadata:=jsonb_build_object('source','smm-verified-refund','source_order_id',o.id,'order_id',o.id,
      'source_order_table','smm_orders','source_debit_transaction_id',d.id,'original_reference',o.reference,
      'supplier_status',evidence.supplier_status,'undelivered_quantity',evidence.snapshot->'remains'),
    p_currency:='NGN',p_balance_type:='wallet',p_external_payment_id:=NULL,p_created_by:=NULL);
   IF coalesce((result->>'success')::boolean,false) IS NOT TRUE THEN RAISE EXCEPTION 'smm_wallet_refund_rejected'; END IF;
   SELECT * INTO r FROM public.transactions WHERE idempotency_key=refund_key FOR UPDATE;
   IF NOT FOUND OR r.user_id IS DISTINCT FROM o.user_id OR r.type IS DISTINCT FROM 'refund'
     OR r.status IS DISTINCT FROM 'completed' OR r.amount IS DISTINCT FROM amount OR r.reference IS DISTINCT FROM refund_ref
     OR upper(coalesce(r.currency,''))<>'NGN' OR coalesce(r.balance_type,'wallet')<>'wallet'
     OR NOT public.wallet_refund_links_debit(r.metadata,d.id,d.idempotency_key,d.metadata,d.reference) THEN
    RAISE EXCEPTION 'smm_wallet_refund_unverified'; END IF;
  END IF;
 END IF;
 -- Any migration guard or persistence error rolls back the credit with it.
 UPDATE public.smm_orders SET status=terminal,completed_at=coalesce(completed_at,now()),updated_at=now(),
  panel_response=coalesce(panel_response,'{}'::jsonb)||jsonb_build_object('verified_refund',jsonb_build_object(
    'amount_ngn',amount,'reference',CASE WHEN amount>0 THEN refund_ref ELSE NULL END,'supplier_status',evidence.supplier_status))
 WHERE id=o.id;
 UPDATE public.smm_delivery_observations SET snapshot=snapshot||jsonb_build_object('refund_review_required',false,
   'refund_amount_ngn',amount,'refund_reference',CASE WHEN amount>0 THEN refund_ref ELSE NULL END) WHERE id=o.id;
 RETURN jsonb_build_object('success',true,'order_id',o.id,'status',terminal,'refunded',amount>0,
   'refund_amount_ngn',amount,'idempotent_replay',refund_count=1);
END $$;

CREATE FUNCTION public.auto_refund_verified_orders(p_sms_order_ids uuid[] DEFAULT NULL,p_smm_order_ids uuid[] DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE target record; result jsonb; results jsonb:='[]'; issued integer:=0; replays integer:=0; review integer:=0; total numeric:=0;
BEGIN
 IF auth.role() IS DISTINCT FROM 'service_role' AND session_user<>'postgres' THEN
  RAISE EXCEPTION 'service_role_required' USING ERRCODE='42501'; END IF;
 IF coalesce(cardinality(p_sms_order_ids),0)>100 OR coalesce(cardinality(p_smm_order_ids),0)>100 THEN
  RETURN jsonb_build_object('success',false,'code','BATCH_TOO_LARGE'); END IF;
 FOR target IN
  SELECT s.user_id,'sms'::text family,s.id FROM public.sms_orders s WHERE
   (p_sms_order_ids IS NOT NULL AND s.id=ANY(p_sms_order_ids)) OR
   (p_sms_order_ids IS NULL AND s.status='processing' AND s.refunded_at IS NULL AND s.provider_request_id IS NULL
    AND s.provider_payload->>'pending_provider_allocation'='true' AND (
     s.last_provider_response->'allocation_failure'->>'response' IN ('NO_NUMBERS','NO_MONEY','MAX_PRICE_EXCEEDED','BAD_KEY','BAD_SERVICE','TOO_MANY_ACTIVE_RENTALS','NOT_REQUESTED')
     OR s.last_provider_response->'allocation_reply'->>'http_status' IN ('402','404')
     OR s.last_provider_response->'allocation_reply'->>'body' IN ('NO_NUMBERS','NO_NUMBER_AVAILABLE','NO_NUMBERS_AVAILABLE','NO_MONEY','NO_BALANCE','INSUFFICIENT_BALANCE','MAX_PRICE_EXCEEDED','BAD_KEY','BAD_SERVICE','TOO_MANY_ACTIVE_RENTALS')))
  UNION ALL
  SELECT s.user_id,'smm',s.id FROM public.smm_orders s JOIN public.smm_delivery_observations d ON d.id=s.id WHERE
   (p_smm_order_ids IS NOT NULL AND s.id=ANY(p_smm_order_ids)) OR
   (p_smm_order_ids IS NULL AND NOT d.legacy_held AND d.snapshot->>'refund_review_required'='true'
     AND d.observed_at>=now()-interval '45 minutes' AND s.status IN ('pending','processing','in_progress','cancelled','partial','failed'))
  ORDER BY user_id,family,id LIMIT 200
 LOOP
  BEGIN
   result:=CASE WHEN target.family='sms' THEN public.refund_sms_saved_rejection(target.id) ELSE public.refund_smm_verified_delivery(target.id) END;
  EXCEPTION WHEN others THEN result:=jsonb_build_object('success',false,'code',CASE
    WHEN SQLSTATE='55000' THEN 'MIGRATION_REVIEW_REQUIRED' ELSE 'REFUND_REVIEW_REQUIRED' END); END;
  IF result->>'success'='true' THEN
   IF coalesce((result->>'idempotent_replay')::boolean,false) THEN replays:=replays+1;
   ELSIF result->>'refunded'='true' THEN issued:=issued+1;total:=total+coalesce((result->>'refund_amount_ngn')::numeric,0); END IF;
  ELSE review:=review+1; END IF;
  results:=results||jsonb_build_array(result||jsonb_build_object('family',target.family,'order_id',target.id));
 END LOOP;
 RETURN jsonb_build_object('success',true,'refunds_issued',issued,'refund_amount_ngn',total,'idempotent_replays',replays,'review_count',review,'results',results);
END $$;
REVOKE ALL ON FUNCTION public.refund_sms_saved_rejection(uuid),public.refund_smm_verified_delivery(uuid),public.auto_refund_verified_orders(uuid[],uuid[]) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.refund_sms_saved_rejection(uuid),public.refund_smm_verified_delivery(uuid),public.auto_refund_verified_orders(uuid[],uuid[]) TO service_role;
