BEGIN;
CREATE FUNCTION public.cache_supplier_workspace_search(p_items jsonb) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
 IF jsonb_typeof(p_items) IS DISTINCT FROM 'array' OR jsonb_array_length(p_items)>50 THEN RAISE EXCEPTION 'invalid_search_page';END IF;
 INSERT INTO public.supplier_catalog_scopes(provider,scope) VALUES('bitrefill','global') ON CONFLICT DO NOTHING;
 INSERT INTO public.supplier_catalog_items(provider,scope,item_key,name,description,category,currency,cost,stock,meta,present,observed_at)
 SELECT 'bitrefill','global',r->>'item_key',r->>'name',COALESCE(r->>'description',''),COALESCE(r->>'category',''),NULL,NULL,NULL,r->'meta',true,now() FROM jsonb_array_elements(p_items) r
 ON CONFLICT(provider,scope,item_key) DO UPDATE SET name=excluded.name,description=excluded.description,category=excluded.category,meta=excluded.meta,present=true,observed_at=now();
END $$;
REVOKE ALL ON FUNCTION public.cache_supplier_workspace_search(jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.cache_supplier_workspace_search(jsonb) TO service_role;
NOTIFY pgrst,'reload schema';
COMMIT;
