BEGIN;
ALTER TABLE public.supplier_catalog_scopes ADD COLUMN next_start integer NOT NULL DEFAULT 0;
CREATE OR REPLACE FUNCTION public.get_supplier_workspace_categories(p_provider text,p_scope text) RETURNS jsonb LANGUAGE sql STABLE SET search_path='' AS $$
 SELECT COALESCE(jsonb_agg(category ORDER BY category),'[]') FROM (SELECT DISTINCT category FROM public.supplier_catalog_items WHERE provider=p_provider AND scope=p_scope AND present AND category<>'') c
$$;
-- Commit catalogue data and the next Bitrefill page under the same lease lock.
CREATE FUNCTION public.finish_supplier_workspace_catalogue_chunk(p_provider text,p_scope text,p_lease uuid,p_items jsonb,p_complete boolean,p_hash text,p_unchanged boolean,p_next_start integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_result jsonb;
BEGIN
 IF p_next_start IS NULL OR p_next_start<0 OR p_next_start>1000000 THEN RAISE EXCEPTION 'invalid_catalogue_page';END IF;
 v_result:=public.finish_supplier_workspace_sync(p_provider,p_scope,p_lease,p_items,p_complete,p_hash,p_unchanged);
 IF v_result->>'success'='true' THEN UPDATE public.supplier_catalog_scopes SET next_start=p_next_start WHERE provider=p_provider AND scope=p_scope;END IF;
 RETURN v_result;
END $$;
REVOKE ALL ON FUNCTION public.finish_supplier_workspace_catalogue_chunk(text,text,uuid,jsonb,boolean,text,boolean,integer) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.finish_supplier_workspace_catalogue_chunk(text,text,uuid,jsonb,boolean,text,boolean,integer) TO service_role;
NOTIFY pgrst,'reload schema';
COMMIT;
