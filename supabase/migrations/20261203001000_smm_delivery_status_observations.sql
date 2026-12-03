-- This RPC cannot credit wallets or dispatch orders. Financial supplier
-- outcomes are recorded as review items while the original local state stays.
CREATE TABLE IF NOT EXISTS public.smm_delivery_observations(
  id uuid PRIMARY KEY REFERENCES public.smm_orders(id),external_order_id integer NOT NULL,
  provider text NOT NULL CHECK(provider IN ('lordofpanels','bulkfollows')),
  supplier_status text NOT NULL,snapshot jsonb NOT NULL,legacy_held boolean NOT NULL DEFAULT false,observed_at timestamptz NOT NULL DEFAULT now());
ALTER TABLE public.smm_delivery_observations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.smm_delivery_observations FROM PUBLIC,anon,authenticated;
GRANT SELECT,INSERT,UPDATE ON public.smm_delivery_observations TO service_role;

CREATE OR REPLACE FUNCTION public.apply_smm_status_observations(p_observations jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE item jsonb; current_order public.smm_orders%ROWTYPE; mapped text;
  snapshot jsonb; updated integer:=0; reviews integer:=0; held integer:=0;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' AND session_user <> 'postgres' THEN
    RAISE EXCEPTION 'service_role_required' USING ERRCODE='42501';
  END IF;
  IF jsonb_typeof(p_observations) IS DISTINCT FROM 'array' OR jsonb_array_length(p_observations)>500 THEN
    RETURN jsonb_build_object('success',false,'code','INVALID_OBSERVATIONS');
  END IF;
  FOR item IN SELECT value FROM jsonb_array_elements(p_observations) LOOP
    IF coalesce(item->>'id','') !~ '^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$'
      OR item->>'provider' NOT IN ('lordofpanels','bulkfollows') THEN CONTINUE; END IF;
    SELECT * INTO current_order FROM public.smm_orders WHERE id=(item->>'id')::uuid FOR UPDATE;
    IF NOT FOUND OR current_order.status NOT IN ('pending','processing','in_progress')
      OR current_order.status IS DISTINCT FROM item->>'expected_status'
      OR current_order.external_order_id::text IS DISTINCT FROM item->>'external_order_id'
      OR coalesce(current_order.panel_response->'routing'->>'provider','lordofpanels') IS DISTINCT FROM item->>'provider' THEN CONTINUE; END IF;
    mapped:=CASE item->>'status' WHEN 'Completed' THEN 'completed' WHEN 'Pending' THEN 'pending'
      WHEN 'Processing' THEN 'processing' WHEN 'In progress' THEN 'in_progress'
      WHEN 'Canceled' THEN 'review' WHEN 'Cancelled' THEN 'review' WHEN 'Refunded' THEN 'review'
      WHEN 'Partial' THEN 'review' WHEN 'Failed' THEN 'review' ELSE NULL END;
    IF mapped IS NULL THEN CONTINUE; END IF;
    snapshot:=jsonb_build_object('provider',item->>'provider','external_order_id',item->'external_order_id',
      'status',item->>'status','charge',item->'charge','currency',item->'currency',
      'remains',item->'remains','start_count',item->'start_count','refund_review_required',mapped='review');
    IF mapped='review' THEN reviews:=reviews+1; END IF;
    INSERT INTO public.smm_delivery_observations(id,external_order_id,provider,supplier_status,snapshot)
    VALUES(current_order.id,current_order.external_order_id,item->>'provider',item->>'status',snapshot)
    ON CONFLICT(id) DO UPDATE SET snapshot=EXCLUDED.snapshot,supplier_status=EXCLUDED.supplier_status,observed_at=now()
      ;
    IF EXISTS(SELECT 1 FROM public.smm_delivery_observations WHERE id=current_order.id AND legacy_held) THEN held:=held+1;CONTINUE;END IF;
    IF (current_order.panel_response->'status_observation')-'observed_at' IS NOT DISTINCT FROM snapshot THEN CONTINUE; END IF;
    BEGIN
    UPDATE public.smm_orders SET
      status=CASE WHEN mapped='review' THEN current_order.status ELSE mapped END,
      completed_at=CASE WHEN mapped='completed' THEN coalesce(current_order.completed_at,now()) ELSE current_order.completed_at END,
      panel_response=coalesce(current_order.panel_response,'{}'::jsonb)||jsonb_build_object('status_observation',snapshot||jsonb_build_object('observed_at',now())),
      updated_at=now()
    WHERE id=current_order.id;
    updated:=updated+1;
    EXCEPTION WHEN SQLSTATE '55000' THEN
      IF SQLERRM NOT IN ('LEGACY_FINANCIAL_OBLIGATION_QUARANTINED','LEGACY_FINANCIAL_BINDING_QUARANTINED') THEN RAISE; END IF;
      UPDATE public.smm_delivery_observations SET legacy_held=true WHERE id=current_order.id;
      held:=held+1;
    END;
  END LOOP;
  RETURN jsonb_build_object('success',true,'updated',updated,'refund_review_orders',reviews,'refunds_issued',0,'legacy_held',held);
END $$;
REVOKE ALL ON FUNCTION public.apply_smm_status_observations(jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.apply_smm_status_observations(jsonb) TO service_role;


-- User-owned delivery projection; no financial or supplier identifiers escape.
CREATE OR REPLACE FUNCTION public.get_smm_delivery_statuses(p_order_ids uuid[])
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
BEGIN
 IF coalesce(cardinality(p_order_ids),0)>500 THEN RAISE EXCEPTION 'too_many_orders'; END IF;
 IF auth.role() IS DISTINCT FROM 'service_role' AND auth.uid() IS NULL THEN
  RAISE EXCEPTION 'authenticated_required' USING ERRCODE='42501'; END IF;
 RETURN (SELECT coalesce(jsonb_agg(jsonb_build_object('id',s.id,
   'status',CASE d.supplier_status WHEN 'Completed' THEN 'completed' WHEN 'Processing' THEN 'processing'
     WHEN 'Pending' THEN 'pending' WHEN 'In progress' THEN 'in_progress' ELSE s.status END,
   'updated_at',d.observed_at,'refund_review_required',d.snapshot->'refund_review_required')),'[]'::jsonb)
 FROM public.smm_orders s JOIN public.smm_delivery_observations d ON d.id=s.id
   AND d.external_order_id=s.external_order_id AND d.provider=coalesce(s.panel_response->'routing'->>'provider','lordofpanels')
 WHERE s.id=ANY(p_order_ids) AND s.status IN ('pending','processing','in_progress')
   AND (auth.role()='service_role' OR s.user_id=auth.uid() OR EXISTS(
     SELECT 1 FROM public.profiles p WHERE p.id=auth.uid() AND (p.is_admin OR p.is_staff) AND p.account_suspended IS DISTINCT FROM true)));
END $$;
REVOKE ALL ON FUNCTION public.get_smm_delivery_statuses(uuid[]) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.get_smm_delivery_statuses(uuid[]) TO authenticated,service_role;


CREATE OR REPLACE FUNCTION public.get_smm_status_refresh_targets()
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
 SELECT coalesce(jsonb_agg(jsonb_build_object('id',s.id,'status',s.status,'external_order_id',s.external_order_id,
   'quantity',s.quantity,'panel_response',jsonb_build_object('routing',jsonb_build_object('provider',coalesce(s.panel_response->'routing'->>'provider','lordofpanels'))))),'[]'::jsonb)
 FROM (SELECT o.* FROM public.smm_orders o LEFT JOIN public.smm_delivery_observations d ON d.id=o.id
   AND d.external_order_id=o.external_order_id AND d.provider=coalesce(o.panel_response->'routing'->>'provider','lordofpanels')
   WHERE o.status IN ('pending','processing','in_progress') AND o.external_order_id IS NOT NULL
     AND d.supplier_status IS DISTINCT FROM 'Completed'
   ORDER BY coalesce(d.observed_at,o.updated_at) ASC LIMIT 500) s;
$$;
REVOKE ALL ON FUNCTION public.get_smm_status_refresh_targets() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.get_smm_status_refresh_targets() TO service_role;
