BEGIN;
CREATE FUNCTION public.get_supplier_workspace_inventory_state() RETURNS jsonb LANGUAGE sql STABLE SET search_path='' AS $$
 SELECT COALESCE(jsonb_agg(jsonb_build_object('product_group_id',i.native_key,'provider',i.provider,'ready',COALESCE(c.present AND c.stock>0 AND GREATEST(c.observed_at,sc.last_synced_at)>now()-interval '15 minutes',false))),'[]')
 FROM public.supplier_workspace_imports i LEFT JOIN public.supplier_catalog_items c ON c.provider=i.provider AND c.scope=i.scope AND c.item_key=i.item_key
 LEFT JOIN public.supplier_catalog_scopes sc ON sc.provider=i.provider AND sc.scope=i.scope WHERE i.family='accounts' AND i.auto_sync
$$;
CREATE FUNCTION public.refresh_supplier_workspace_availability_batch(p_rows jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE r jsonb;v_result jsonb;v_processed integer:=0;v_ready integer:=0;v_paused integer:=0;v_updated integer:=0;v_failed integer:=0;
BEGIN
 IF jsonb_typeof(p_rows) IS DISTINCT FROM 'array' OR jsonb_array_length(p_rows)>250 THEN RAISE EXCEPTION 'invalid_availability_batch';END IF;
 FOR r IN SELECT value FROM jsonb_array_elements(p_rows) LOOP
  v_processed:=v_processed+1;
  BEGIN
   IF COALESCE(r->>'id','')!~*'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN RAISE EXCEPTION 'invalid_product_id';END IF;
   IF jsonb_typeof(r->'enabled') IS DISTINCT FROM 'boolean' THEN RAISE EXCEPTION 'invalid_availability_flag';END IF;
   v_result:=public.refresh_supplier_product_availability((r->>'id')::uuid,(r->>'enabled')::boolean);
   IF v_result->>'success' IS DISTINCT FROM 'true' THEN v_failed:=v_failed+1;
   ELSE
    IF v_result->>'supplier_fallback_enabled'='true' THEN v_ready:=v_ready+1;END IF;
    IF v_result->>'availability_status'='PAUSED' THEN v_paused:=v_paused+1;END IF;
    IF v_result->>'updated'='true' THEN v_updated:=v_updated+1;END IF;
   END IF;
  EXCEPTION WHEN OTHERS THEN v_failed:=v_failed+1;
  END;
 END LOOP;
 RETURN jsonb_build_object('processed',v_processed,'ready',v_ready,'paused',v_paused,'updated',v_updated,'failed',v_failed);
END $$;
REVOKE ALL ON FUNCTION public.get_supplier_workspace_inventory_state(),public.refresh_supplier_workspace_availability_batch(jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.get_supplier_workspace_inventory_state(),public.refresh_supplier_workspace_availability_batch(jsonb) TO service_role;
NOTIFY pgrst,'reload schema';
COMMIT;
