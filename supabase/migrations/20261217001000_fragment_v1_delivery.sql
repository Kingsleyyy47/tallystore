BEGIN;
ALTER TABLE public.telegram_orders ADD COLUMN fragment_v1 boolean NOT NULL DEFAULT false;
CREATE INDEX telegram_fragment_pending ON public.telegram_orders(created_at) WHERE fragment_v1 AND status IN ('pending','processing');
CREATE TABLE private.fragment_order_tracking(
 order_id uuid PRIMARY KEY REFERENCES public.telegram_orders(id),
 state text NOT NULL CHECK(state IN ('sending','accepted','completed','failed','review')),
 next_check_at timestamptz NOT NULL DEFAULT now(),lease_until timestamptz,
 provider_order_id text UNIQUE,provider_amount numeric,refund_transaction_id text UNIQUE,
 last_receipt jsonb,attempts integer NOT NULL DEFAULT 0,created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX fragment_pending_checks ON private.fragment_order_tracking(next_check_at) WHERE state IN ('sending','accepted');
CREATE TABLE private.fragment_webhook_notifications(
 body_hash text PRIMARY KEY,delivery_id text,provider_order_id text NOT NULL,event_type text NOT NULL,
 received_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX fragment_notification_delivery ON private.fragment_webhook_notifications(delivery_id) WHERE delivery_id IS NOT NULL;
REVOKE ALL ON private.fragment_order_tracking,private.fragment_webhook_notifications FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION public.begin_fragment_dispatch(p_order_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE o public.telegram_orders%ROWTYPE;d public.transactions%ROWTYPE;
BEGIN
 IF auth.role() IS DISTINCT FROM 'service_role' AND session_user<>'postgres' THEN RAISE EXCEPTION 'service_role_required';END IF;
 SELECT * INTO o FROM public.telegram_orders WHERE id=p_order_id;
 IF NOT FOUND OR NOT o.fragment_v1 OR o.status NOT IN ('pending','processing') OR o.refunded_at IS NOT NULL OR o.istar_order_id IS NOT NULL
   OR o.created_at<now()-interval '10 minutes' OR o.wallet_type NOT IN ('TON','USDT')
   OR o.order_type NOT IN ('stars','premium') THEN RETURN jsonb_build_object('success',false,'code','DISPATCH_NOT_ELIGIBLE');END IF;
 SELECT * INTO d FROM public.transactions WHERE user_id=o.user_id AND reference=o.reference AND type='purchase';
 IF NOT FOUND OR d.status<>'completed' OR d.amount IS DISTINCT FROM -o.price_ngn
   OR d.metadata->>'trusted_principal_authorized' IS DISTINCT FROM 'true'
   OR d.metadata->>'source_order_id' IS DISTINCT FROM o.id::text
   OR d.metadata->>'source_order_table' IS DISTINCT FROM 'telegram_orders'
   OR d.idempotency_key IS DISTINCT FROM 'telegram:purchase:'||o.idempotency_key
   OR upper(COALESCE(d.currency,''))<>'NGN' THEN
   RETURN jsonb_build_object('success',false,'code','VERIFIED_DEBIT_REQUIRED');END IF;
 INSERT INTO private.fragment_order_tracking(order_id,state,next_check_at,lease_until)
 VALUES(o.id,'sending',now()+interval '60 seconds',now()+interval '60 seconds') ON CONFLICT DO NOTHING;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'code','DISPATCH_ALREADY_STARTED');END IF;
 RETURN jsonb_build_object('success',true,'idempotency_key',o.id);
END $$;

CREATE FUNCTION public.claim_fragment_order_checks(p_limit integer DEFAULT 3) RETURNS SETOF jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE chosen uuid[];orphan uuid;started jsonb;
BEGIN
 IF auth.role() IS DISTINCT FROM 'service_role' AND session_user<>'postgres' THEN RAISE EXCEPTION 'service_role_required';END IF;
 FOR orphan IN SELECT o.id FROM public.telegram_orders o WHERE o.fragment_v1 AND o.status IN ('pending','processing')
   AND o.istar_order_id IS NULL AND o.refunded_at IS NULL AND o.created_at<now()-interval '60 seconds'
   AND o.created_at>now()-interval '10 minutes' AND NOT EXISTS(SELECT 1 FROM private.fragment_order_tracking t WHERE t.order_id=o.id)
   ORDER BY o.created_at LIMIT 3 LOOP
  started:=public.begin_fragment_dispatch(orphan);
  IF started->>'success'='true' THEN UPDATE private.fragment_order_tracking SET lease_until=NULL,next_check_at=now() WHERE order_id=orphan;END IF;
 END LOOP;
 SELECT array_agg(order_id) INTO chosen FROM (
  SELECT t.order_id FROM private.fragment_order_tracking t JOIN public.telegram_orders o ON o.id=t.order_id
  WHERE t.state IN ('sending','accepted') AND t.next_check_at<=now() AND COALESCE(t.lease_until,'-infinity')<=now()
   AND o.status IN ('pending','processing') AND o.refunded_at IS NULL
  ORDER BY t.next_check_at,t.order_id FOR UPDATE OF t SKIP LOCKED LIMIT GREATEST(1,LEAST(COALESCE(p_limit,3),5))
 ) q;
 UPDATE private.fragment_order_tracking SET lease_until=now()+interval '2 minutes',next_check_at=now()+interval '2 minutes',attempts=attempts+1 WHERE order_id=ANY(chosen);
 RETURN QUERY SELECT to_jsonb(o)||jsonb_build_object('_fragment_decline',t.last_receipt->'definitive_decline') FROM public.telegram_orders o JOIN private.fragment_order_tracking t ON t.order_id=o.id WHERE o.id=ANY(chosen) ORDER BY o.created_at,o.id;
END $$;

CREATE FUNCTION public.apply_fragment_order_receipt(p_order_id uuid,p_receipt jsonb,p_source text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE o public.telegram_orders%ROWTYPE;t private.fragment_order_tracking%ROWTYPE;d public.transactions%ROWTYPE;
 uid uuid;pid text;amount numeric;r public.transactions%ROWTYPE;n integer;result jsonb;
BEGIN
 IF auth.role() IS DISTINCT FROM 'service_role' AND session_user<>'postgres' THEN RAISE EXCEPTION 'service_role_required';END IF;
 IF p_source NOT IN ('create','poll') OR p_source IS NULL OR jsonb_typeof(p_receipt) IS DISTINCT FROM 'object' THEN RAISE EXCEPTION 'invalid_fragment_receipt';END IF;
 SELECT user_id INTO uid FROM public.telegram_orders WHERE id=p_order_id;
 PERFORM 1 FROM public.profiles WHERE id=uid FOR UPDATE;
 SELECT * INTO o FROM public.telegram_orders WHERE id=p_order_id FOR UPDATE;
 SELECT * INTO t FROM private.fragment_order_tracking WHERE order_id=p_order_id FOR UPDATE;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'code','FRAGMENT_TRACKING_REQUIRED');END IF;
 pid:=p_receipt->>'order_id';
 IF COALESCE(pid,'')!~'^[A-Za-z0-9][A-Za-z0-9:_-]{0,159}$'
   OR p_receipt->>'status' IS NULL OR p_receipt->>'status' NOT IN ('pending','processing','completed','failed')
   OR COALESCE(p_receipt->>'amount','')!~'^[0-9]{1,20}([.][0-9]{1,18})?$'
   OR p_receipt->>'username' IS DISTINCT FROM o.username
   OR p_receipt->>'recipient_hash' IS DISTINCT FROM o.recipient_hash
   OR p_receipt->>'wallet_type' IS DISTINCT FROM o.wallet_type
   OR p_receipt->>'order_type' IS DISTINCT FROM o.order_type
   OR (o.order_type='stars' AND p_receipt->>'quantity' IS DISTINCT FROM o.quantity::text)
   OR (o.order_type='premium' AND p_receipt->>'months' IS DISTINCT FROM o.months::text)
   OR (t.provider_order_id IS NOT NULL AND t.provider_order_id<>pid)
   OR (o.istar_order_id IS NOT NULL AND o.istar_order_id<>pid)
   OR EXISTS(SELECT 1 FROM public.telegram_orders other WHERE other.istar_order_id=pid AND other.id<>o.id)
 THEN RAISE EXCEPTION 'fragment_receipt_mismatch';END IF;
 amount:=(p_receipt->>'amount')::numeric;
 IF amount<=0 OR (t.provider_amount IS NOT NULL AND t.provider_amount<>amount) THEN RAISE EXCEPTION 'fragment_amount_mismatch';END IF;
 IF t.state IN ('completed','failed') THEN
   RETURN jsonb_build_object('success',true,'idempotent_replay',true,'status',o.status);END IF;
 UPDATE private.fragment_order_tracking SET provider_order_id=pid,provider_amount=amount,last_receipt=p_receipt,
   state='accepted',next_check_at=now()+interval '30 seconds',lease_until=NULL WHERE order_id=o.id;
 IF p_source='create' OR p_receipt->>'status' IN ('pending','processing') THEN
   UPDATE public.telegram_orders SET istar_order_id=pid,istar_amount=amount,status='processing',error_message=NULL,updated_at=now() WHERE id=o.id AND refunded_at IS NULL AND status IN ('pending','processing');
   RETURN jsonb_build_object('success',true,'status','processing');END IF;
 IF o.refunded_at IS NOT NULL OR o.status NOT IN ('pending','processing') THEN RAISE EXCEPTION 'fragment_terminal_conflict';END IF;
 IF p_receipt->>'status'='completed' THEN
   UPDATE public.telegram_orders SET istar_order_id=pid,istar_amount=amount,status='completed',completed_at=now(),updated_at=now(),error_message=NULL WHERE id=o.id;
   UPDATE private.fragment_order_tracking SET state='completed' WHERE order_id=o.id;
   RETURN jsonb_build_object('success',true,'status','completed');END IF;
 IF p_receipt->>'refunded' IS DISTINCT FROM 'true'
   OR COALESCE(p_receipt->>'refund_amount','')!~'^[0-9]{1,20}([.][0-9]{1,18})?$'
   OR COALESCE(p_receipt->>'refund_transaction_id','')!~'^[A-Za-z0-9][A-Za-z0-9:_-]{0,159}$' THEN
   UPDATE private.fragment_order_tracking SET next_check_at=now()+interval '5 minutes' WHERE order_id=o.id;
   RETURN jsonb_build_object('success',true,'status','processing','refund_review',true);END IF;
 IF (p_receipt->>'refund_amount')::numeric<>amount THEN RAISE EXCEPTION 'fragment_refund_amount_mismatch';END IF;
 SELECT * INTO d FROM public.transactions WHERE user_id=o.user_id AND reference=o.reference AND type='purchase' FOR UPDATE;
 IF NOT FOUND OR d.status<>'completed' OR d.amount IS DISTINCT FROM -o.price_ngn
   OR d.metadata->>'trusted_principal_authorized' IS DISTINCT FROM 'true'
   OR d.metadata->>'source_order_id' IS DISTINCT FROM o.id::text
   OR d.metadata->>'source_order_table' IS DISTINCT FROM 'telegram_orders'
 THEN RAISE EXCEPTION 'fragment_debit_proof_required';END IF;
 SELECT count(*) INTO n FROM public.transactions x WHERE x.user_id=o.user_id AND x.type IN ('refund','purchase_refund','auto_refund')
  AND (x.reference='REFUND-'||o.reference OR x.metadata->>'source_order_id'=o.id::text OR x.metadata->>'order_id'=o.id::text
    OR public.wallet_refund_links_debit(x.metadata,d.id,d.idempotency_key,d.metadata,d.reference));
 IF n>1 THEN RAISE EXCEPTION 'fragment_refund_ledger_conflict';END IF;
 IF n=1 THEN
  SELECT * INTO r FROM public.transactions x WHERE x.user_id=o.user_id AND x.type IN ('refund','purchase_refund','auto_refund')
   AND (x.reference='REFUND-'||o.reference OR x.metadata->>'source_order_id'=o.id::text OR x.metadata->>'order_id'=o.id::text
    OR public.wallet_refund_links_debit(x.metadata,d.id,d.idempotency_key,d.metadata,d.reference));
  IF r.status<>'completed' OR r.amount IS DISTINCT FROM o.price_ngn OR upper(COALESCE(r.currency,''))<>'NGN' THEN RAISE EXCEPTION 'fragment_refund_ledger_conflict';END IF;
 ELSE
  result:=public.apply_wallet_transaction(p_user_id=>o.user_id,p_type=>'refund',p_amount=>o.price_ngn,
   p_reference=>'REFUND-'||o.reference,p_description=>'Refund: Fragment confirmed undelivered order',
   p_idempotency_key=>'telegram:refund:'||o.id::text,
   p_metadata=>jsonb_build_object('source','fragment-api-v1','source_order_id',o.id,'source_order_table','telegram_orders',
    'order_id',o.id,'original_reference',o.reference,'source_debit_transaction_id',d.id,
    'source_debit_idempotency_key',d.idempotency_key,'original_purchase_idempotency_key',d.idempotency_key,
    'provider_order_id',pid,'provider_refund_transaction_id',p_receipt->>'refund_transaction_id'),
   p_currency=>'NGN',p_balance_type=>'wallet',p_external_payment_id=>NULL,p_created_by=>NULL);
  IF result->>'success' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'fragment_wallet_refund_rejected';END IF;
 END IF;
 UPDATE public.telegram_orders SET istar_order_id=pid,istar_amount=amount,status='failed',error_message='Supplier confirmed order failure',
  refunded_at=now(),refund_amount_ngn=o.price_ngn,refund_reference='REFUND-'||o.reference,updated_at=now() WHERE id=o.id;
 UPDATE private.fragment_order_tracking SET state='failed',refund_transaction_id=p_receipt->>'refund_transaction_id' WHERE order_id=o.id;
 RETURN jsonb_build_object('success',true,'status','failed','refunded',true);
END $$;

CREATE FUNCTION public.record_fragment_dispatch_decline(p_order_id uuid,p_code text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
 IF auth.role() IS DISTINCT FROM 'service_role' AND session_user<>'postgres' THEN RAISE EXCEPTION 'service_role_required';END IF;
 IF p_code IS NULL OR p_code NOT IN ('NO_BALANCE','BAD_API_KEY','INVALID_REQUEST') THEN RAISE EXCEPTION 'invalid_fragment_decline';END IF;
 UPDATE private.fragment_order_tracking SET last_receipt=jsonb_build_object('definitive_decline',jsonb_build_object('code',p_code,'observed_at',now())),lease_until=NULL,next_check_at=now()
 WHERE order_id=p_order_id AND state='sending' AND provider_order_id IS NULL AND attempts=0;
 RETURN jsonb_build_object('success',FOUND);
END $$;
CREATE FUNCTION public.refund_fragment_dispatch_decline(p_order_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE o public.telegram_orders%ROWTYPE;t private.fragment_order_tracking%ROWTYPE;d public.transactions%ROWTYPE;r public.transactions%ROWTYPE;uid uuid;result jsonb;
BEGIN
 IF auth.role() IS DISTINCT FROM 'service_role' AND session_user<>'postgres' THEN RAISE EXCEPTION 'service_role_required';END IF;
 SELECT user_id INTO uid FROM public.telegram_orders WHERE id=p_order_id;
 PERFORM 1 FROM public.profiles WHERE id=uid FOR UPDATE;
 SELECT * INTO o FROM public.telegram_orders WHERE id=p_order_id FOR UPDATE;
 SELECT * INTO t FROM private.fragment_order_tracking WHERE order_id=p_order_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'fragment_tracking_required';END IF;
 IF t.state='failed' AND o.refunded_at IS NOT NULL THEN RETURN jsonb_build_object('success',true,'idempotent_replay',true);END IF;
 IF t.state<>'sending' OR t.provider_order_id IS NOT NULL OR o.istar_order_id IS NOT NULL OR o.refunded_at IS NOT NULL
  OR o.status NOT IN ('pending','processing') OR COALESCE(t.last_receipt->'definitive_decline'->>'code','') NOT IN ('NO_BALANCE','BAD_API_KEY','INVALID_REQUEST') THEN RAISE EXCEPTION 'fragment_decline_proof_required';END IF;
 SELECT * INTO d FROM public.transactions WHERE user_id=o.user_id AND reference=o.reference AND type='purchase' FOR UPDATE;
 IF NOT FOUND OR d.status<>'completed' OR d.amount IS DISTINCT FROM -o.price_ngn
  OR d.metadata->>'trusted_principal_authorized' IS DISTINCT FROM 'true' OR d.metadata->>'source_order_id' IS DISTINCT FROM o.id::text THEN RAISE EXCEPTION 'fragment_debit_proof_required';END IF;
 IF EXISTS(SELECT 1 FROM public.transactions x WHERE x.user_id=o.user_id AND x.type IN ('refund','purchase_refund','auto_refund')
   AND x.idempotency_key IS DISTINCT FROM 'telegram:refund:'||o.id::text
   AND (x.reference='REFUND-'||o.reference OR x.metadata->>'source_order_id'=o.id::text OR x.metadata->>'order_id'=o.id::text
    OR public.wallet_refund_links_debit(x.metadata,d.id,d.idempotency_key,d.metadata,d.reference))) THEN RAISE EXCEPTION 'fragment_refund_ledger_conflict';END IF;
 result:=public.apply_wallet_transaction(p_user_id=>o.user_id,p_type=>'refund',p_amount=>o.price_ngn,
  p_reference=>'REFUND-'||o.reference,p_description=>'Refund: Fragment declined before creating an order',p_idempotency_key=>'telegram:refund:'||o.id::text,
  p_metadata=>jsonb_build_object('source','fragment-api-v1','source_order_id',o.id,'source_order_table','telegram_orders','order_id',o.id,
   'original_reference',o.reference,'source_debit_transaction_id',d.id,'source_debit_idempotency_key',d.idempotency_key,
   'original_purchase_idempotency_key',d.idempotency_key,'definitive_decline',t.last_receipt->'definitive_decline'),
  p_currency=>'NGN',p_balance_type=>'wallet',p_external_payment_id=>NULL,p_created_by=>NULL);
 IF result->>'success' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'fragment_wallet_refund_rejected';END IF;
 SELECT * INTO r FROM public.transactions WHERE idempotency_key='telegram:refund:'||o.id::text;
 IF NOT FOUND OR r.user_id IS DISTINCT FROM o.user_id OR r.amount IS DISTINCT FROM o.price_ngn OR r.status<>'completed'
   OR r.metadata->>'source_order_id' IS DISTINCT FROM o.id::text THEN RAISE EXCEPTION 'fragment_refund_ledger_conflict';END IF;
 UPDATE public.telegram_orders SET status='failed',refunded_at=now(),refund_amount_ngn=o.price_ngn,refund_reference='REFUND-'||o.reference,error_message='Supplier declined before order creation',updated_at=now() WHERE id=o.id;
 UPDATE private.fragment_order_tracking SET state='failed',lease_until=NULL WHERE order_id=o.id;
 RETURN jsonb_build_object('success',true,'refunded',true);
END $$;
REVOKE ALL ON FUNCTION public.record_fragment_dispatch_decline(uuid,text),public.refund_fragment_dispatch_decline(uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.record_fragment_dispatch_decline(uuid,text),public.refund_fragment_dispatch_decline(uuid) TO service_role;

CREATE FUNCTION public.notify_fragment_order(p_hash text,p_delivery_id text,p_provider_order_id text,p_event_type text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
 IF auth.role() IS DISTINCT FROM 'service_role' AND session_user<>'postgres' THEN RAISE EXCEPTION 'service_role_required';END IF;
 IF COALESCE(p_hash,'')!~'^[a-f0-9]{64}$' OR COALESCE(p_provider_order_id,'')!~'^[A-Za-z0-9][A-Za-z0-9:_-]{0,159}$'
  OR p_event_type IS NULL OR p_event_type NOT IN ('order.completed','order.failed')
  OR (p_delivery_id IS NOT NULL AND p_delivery_id!~'^[0-9]{1,40}$') THEN RAISE EXCEPTION 'invalid_fragment_notification';END IF;
 IF EXISTS(SELECT 1 FROM private.fragment_webhook_notifications WHERE delivery_id=p_delivery_id AND body_hash<>p_hash) THEN RAISE EXCEPTION 'fragment_delivery_conflict';END IF;
 INSERT INTO private.fragment_webhook_notifications(body_hash,delivery_id,provider_order_id,event_type)
 VALUES(p_hash,p_delivery_id,p_provider_order_id,p_event_type) ON CONFLICT(body_hash) DO NOTHING;
 UPDATE private.fragment_order_tracking SET next_check_at=now() WHERE provider_order_id=p_provider_order_id AND state='accepted';
 RETURN jsonb_build_object('success',true);
END $$;
REVOKE ALL ON FUNCTION public.begin_fragment_dispatch(uuid),public.claim_fragment_order_checks(integer),
 public.apply_fragment_order_receipt(uuid,jsonb,text),public.notify_fragment_order(text,text,text,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.begin_fragment_dispatch(uuid),public.claim_fragment_order_checks(integer),
 public.apply_fragment_order_receipt(uuid,jsonb,text),public.notify_fragment_order(text,text,text,text) TO service_role;
COMMIT;
