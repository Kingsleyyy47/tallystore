BEGIN;
SET LOCAL lock_timeout='5s';
ALTER TABLE public.categories ADD COLUMN display_order integer;
ALTER TABLE public.product_groups ADD COLUMN display_order integer, ADD COLUMN image_url text;
ALTER TABLE public.smm_services ADD COLUMN store_name text, ADD COLUMN store_description text, ADD COLUMN store_image_url text, ADD COLUMN store_category text, ADD COLUMN store_markup_percent numeric CHECK(store_markup_percent BETWEEN 0 AND 1000);
ALTER TABLE public.telegram_products ADD COLUMN store_description text, ADD COLUMN image_url text;
GRANT SELECT(display_order,image_url) ON public.product_groups TO anon,authenticated;

CREATE INDEX smm_workspace_external_id_text ON public.smm_services((external_id::text));
CREATE TABLE public.supplier_workspace_config (
 provider text PRIMARY KEY, currency text, fx_ngn numeric CHECK(fx_ngn>0 AND fx_ngn<1000000000),
 default_markup_percent numeric NOT NULL DEFAULT 20 CHECK(default_markup_percent BETWEEN 0 AND 1000),
 low_balance numeric CHECK(low_balance>=0 AND low_balance<1000000000),
 sync_enabled boolean NOT NULL DEFAULT false,
 sync_minutes integer NOT NULL DEFAULT 1 CHECK(sync_minutes IN(1,5,15,60,360)),
 updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.supplier_catalog_scopes (
 provider text NOT NULL, scope text NOT NULL DEFAULT 'global',
 last_synced_at timestamptz, last_attempt_at timestamptz, status text NOT NULL DEFAULT 'not_synced',
 item_count integer NOT NULL DEFAULT 0, lease_id uuid, lease_until timestamptz,catalogue_hash text,
 PRIMARY KEY(provider,scope)
);
CREATE TABLE public.supplier_catalog_items (
 provider text NOT NULL, scope text NOT NULL, item_key text NOT NULL CHECK(length(item_key) BETWEEN 1 AND 200),
 name text NOT NULL, description text NOT NULL DEFAULT '', category text NOT NULL DEFAULT '',
 currency text, cost numeric CHECK(cost>=0 AND cost<1000000000), stock integer CHECK(stock>=0),
 meta jsonb NOT NULL DEFAULT '{}', present boolean NOT NULL DEFAULT true,
 observed_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(provider,scope,item_key)
);
CREATE INDEX ON public.supplier_catalog_items(provider,scope,category,name) WHERE present;
CREATE TABLE public.supplier_workspace_imports (
 family text NOT NULL CHECK(family IN('accounts','sms','boosting','giftcards','telegram')),
 native_key text NOT NULL, provider text NOT NULL, scope text NOT NULL, item_key text NOT NULL,
 name text NOT NULL, description text NOT NULL DEFAULT '', category_id uuid REFERENCES public.categories(id),
 image_url text, markup_percent numeric CHECK(markup_percent BETWEEN 0 AND 1000),
 enabled boolean NOT NULL DEFAULT true, auto_sync boolean NOT NULL DEFAULT true,
 last_price_ngn numeric, last_synced_at timestamptz, updated_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(family,native_key), UNIQUE(provider,scope,item_key)
);
CREATE TABLE public.supplier_workspace_audit (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, actor uuid REFERENCES public.profiles(id),
 action text NOT NULL, provider text, target text, created_at timestamptz NOT NULL DEFAULT now()
);
-- Service-only projection recognises both existing native imports and new workspace imports.
CREATE VIEW public.supplier_workspace_catalogue WITH(security_invoker=true) AS
SELECT c.provider,c.scope,c.item_key,c.name,c.description,c.category,c.currency,c.cost,c.stock,c.meta,c.present,GREATEST(c.observed_at,sc.last_synced_at) AS observed_at,CASE WHEN i.native_key IS NOT NULL THEN to_jsonb(i)
 WHEN g.id IS NOT NULL THEN jsonb_build_object('family','accounts','native_key',g.id,'provider',c.provider,'scope',c.scope,'item_key',c.item_key,'name',g.name,'description',g.description,'category_id',g.category_id,'image_url',g.image_url,'enabled',g.is_active,'auto_sync',false,'last_price_ngn',g.price,'legacy',true)
 WHEN s.id IS NOT NULL THEN jsonb_build_object('family','boosting','native_key',s.external_id::text,'provider',c.provider,'scope',c.scope,'item_key',c.item_key,'name',COALESCE(s.store_name,c.name),'description',COALESCE(s.store_description,c.description),'image_url',s.store_image_url,'markup_percent',s.store_markup_percent,'enabled',s.is_active,'auto_sync',true,'legacy',true)
 WHEN m.service_code IS NOT NULL THEN jsonb_build_object('family','sms','native_key',m.service_code,'provider',c.provider,'scope',c.scope,'item_key',c.item_key,'name',m.service_name,'enabled',m.is_enabled,'auto_sync',true,'legacy',true)
 WHEN t.id IS NOT NULL THEN jsonb_build_object('family','telegram','native_key',t.id,'provider',c.provider,'scope',c.scope,'item_key',c.item_key,'name',t.label,'enabled',t.is_active,'auto_sync',true,'last_price_ngn',t.price_ngn,'legacy',true)
 ELSE NULL END AS store_import
FROM public.supplier_catalog_items c
LEFT JOIN public.supplier_catalog_scopes sc ON sc.provider=c.provider AND sc.scope=c.scope
LEFT JOIN public.supplier_workspace_imports i ON i.family=c.meta->>'family' AND ((i.provider=c.provider AND i.scope=c.scope AND i.item_key=c.item_key) OR (i.family<>'accounts' AND i.native_key=c.meta->>'native_key'))
LEFT JOIN LATERAL(SELECT p.* FROM public.product_groups p WHERE c.meta->>'family'='accounts' AND CASE c.provider WHEN 'muabanvia' THEN p.muabanvia_product_id WHEN 'shopclone' THEN p.shopclone_product_id WHEN 'shopviaclone' THEN p.shopviaclone_product_id END=c.item_key ORDER BY p.created_at,p.id LIMIT 1) g ON true
LEFT JOIN public.smm_services s ON c.meta->>'family'='boosting' AND s.external_id::text=c.meta->>'native_key'
LEFT JOIN public.sms_product_settings m ON c.meta->>'family'='sms' AND m.service_code=c.meta->>'native_key'
LEFT JOIN public.telegram_products t ON c.meta->>'family'='telegram' AND t.id::text=c.meta->>'native_key';
REVOKE ALL ON public.supplier_workspace_catalogue FROM PUBLIC,anon,authenticated;
GRANT SELECT ON public.supplier_workspace_catalogue TO service_role;
DO $$ DECLARE t text; BEGIN
 FOREACH t IN ARRAY ARRAY['supplier_workspace_config','supplier_catalog_scopes','supplier_catalog_items','supplier_workspace_imports','supplier_workspace_audit'] LOOP
  EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY',t);
  EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC,anon,authenticated',t);
  EXECUTE format('GRANT SELECT,INSERT,UPDATE,DELETE ON public.%I TO service_role',t);
 END LOOP;
END $$;
GRANT USAGE,SELECT ON SEQUENCE public.supplier_workspace_audit_id_seq TO service_role;

CREATE FUNCTION public.claim_supplier_workspace_sync(p_provider text,p_scope text,p_force boolean DEFAULT false) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_id uuid:=gen_random_uuid();
BEGIN
 INSERT INTO public.supplier_catalog_scopes(provider,scope) VALUES(p_provider,p_scope) ON CONFLICT DO NOTHING;
 UPDATE public.supplier_catalog_scopes SET lease_id=v_id,lease_until=now()+interval '3 minutes',last_attempt_at=now(),status='syncing'
 WHERE provider=p_provider AND scope=p_scope AND COALESCE(lease_until,'-infinity')<now()
 AND (last_attempt_at IS NULL OR last_attempt_at<now()-interval '55 seconds');
 IF NOT FOUND THEN RETURN NULL;END IF;
 RETURN v_id;
END $$;

CREATE FUNCTION public.finish_supplier_workspace_sync(p_provider text,p_scope text,p_lease uuid,p_items jsonb,p_complete boolean DEFAULT true,p_hash text DEFAULT NULL,p_unchanged boolean DEFAULT false) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_count integer;v_row public.supplier_workspace_imports;v_item public.supplier_catalog_items;v_config public.supplier_workspace_config;v_fx numeric;v_price numeric;
BEGIN
 PERFORM 1 FROM public.supplier_catalog_scopes WHERE provider=p_provider AND scope=p_scope AND lease_id=p_lease AND lease_until>now() FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'sync_lease_expired';END IF;
 IF p_items IS NULL THEN
  UPDATE public.supplier_catalog_scopes SET status='unavailable',lease_until=NULL,lease_id=NULL WHERE provider=p_provider AND scope=p_scope;
  RETURN jsonb_build_object('success',false);
 END IF;
 IF jsonb_typeof(p_items)<>'array' OR jsonb_array_length(p_items)>25000 THEN RAISE EXCEPTION 'invalid_catalogue';END IF;
 IF p_unchanged AND (p_hash IS NULL OR NOT EXISTS(SELECT 1 FROM public.supplier_catalog_scopes WHERE provider=p_provider AND scope=p_scope AND catalogue_hash=p_hash)) THEN RAISE EXCEPTION 'catalogue_hash_changed';END IF;
 INSERT INTO public.supplier_catalog_items(provider,scope,item_key,name,description,category,currency,cost,stock,meta,present,observed_at)
 SELECT p_provider,p_scope,r->>'item_key',r->>'name',COALESCE(r->>'description',''),COALESCE(r->>'category',''),r->>'currency',
 (r->>'cost')::numeric,(r->>'stock')::integer,COALESCE(r->'meta','{}'),true,now() FROM jsonb_array_elements(p_items) r
 ON CONFLICT(provider,scope,item_key) DO UPDATE SET name=excluded.name,description=excluded.description,category=excluded.category,currency=excluded.currency,cost=excluded.cost,stock=excluded.stock,meta=excluded.meta,present=true,observed_at=excluded.observed_at
 WHERE (supplier_catalog_items.name,supplier_catalog_items.description,supplier_catalog_items.category,supplier_catalog_items.currency,supplier_catalog_items.cost,supplier_catalog_items.stock,supplier_catalog_items.meta,supplier_catalog_items.present)
 IS DISTINCT FROM (excluded.name,excluded.description,excluded.category,excluded.currency,excluded.cost,excluded.stock,excluded.meta,true);
 IF p_complete AND NOT p_unchanged THEN UPDATE public.supplier_catalog_items SET present=false WHERE provider=p_provider AND scope=p_scope AND present AND item_key NOT IN(SELECT r->>'item_key' FROM jsonb_array_elements(p_items) r);END IF;
 SELECT count(*) INTO v_count FROM public.supplier_catalog_items WHERE provider=p_provider AND scope=p_scope AND present;
 UPDATE public.supplier_catalog_scopes SET status=CASE WHEN p_complete THEN 'ready' ELSE 'partial' END,last_synced_at=now(),item_count=v_count,lease_id=NULL,lease_until=NULL,catalogue_hash=p_hash WHERE provider=p_provider AND scope=p_scope;
 -- Only explicitly linked imports follow supplier prices. Custom copy and images survive sync.
 SELECT * INTO v_config FROM public.supplier_workspace_config WHERE provider=p_provider;
 FOR v_row IN SELECT * FROM public.supplier_workspace_imports WHERE provider=p_provider AND scope=p_scope AND family='accounts' AND auto_sync LOOP
  SELECT * INTO v_item FROM public.supplier_catalog_items WHERE provider=p_provider AND scope=p_scope AND item_key=v_row.item_key;
  v_fx:=CASE WHEN v_item.currency='NGN' THEN 1 ELSE v_config.fx_ngn END;
  IF v_item.present AND v_fx>0 AND v_item.cost>0 THEN
   v_price:=ceil(v_item.cost*v_fx*(1+COALESCE(v_row.markup_percent,v_config.default_markup_percent)/100));
   IF v_price>0 AND v_price<1000000000 THEN
    UPDATE public.product_groups SET price=v_price WHERE id=v_row.native_key::uuid AND price IS DISTINCT FROM v_price;
    UPDATE public.supplier_workspace_imports SET last_price_ngn=v_price,last_synced_at=now() WHERE family=v_row.family AND native_key=v_row.native_key;
   END IF;
  END IF;
 END LOOP;
 RETURN jsonb_build_object('success',true,'count',v_count);
END $$;

CREATE FUNCTION public.import_supplier_workspace_item(p_actor uuid,p_provider text,p_scope text,p_item_key text,p_options jsonb,p_price numeric,p_fx numeric) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_item public.supplier_catalog_items;v_existing public.supplier_workspace_imports;v_family text;v_native text;v_name text;v_description text;v_category uuid;v_image text;v_markup numeric;v_expected numeric;v_enabled boolean;v_product uuid;v_blocklist jsonb;v_pricing jsonb;
BEGIN
 IF NOT EXISTS(SELECT 1 FROM public.profiles WHERE id=p_actor AND is_admin IS TRUE AND account_suspended IS NOT TRUE) THEN RAISE EXCEPTION 'admin_required';END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('supplier-import:'||p_provider||':'||p_scope||':'||p_item_key,0));
 SELECT c.* INTO v_item FROM public.supplier_catalog_items c JOIN public.supplier_catalog_scopes sc USING(provider,scope) WHERE c.provider=p_provider AND c.scope=p_scope AND c.item_key=p_item_key AND c.present AND GREATEST(c.observed_at,sc.last_synced_at)>now()-interval '15 minutes' FOR SHARE OF c;
 IF NOT FOUND THEN RAISE EXCEPTION 'refresh_catalogue_before_import';END IF;
 v_family:=v_item.meta->>'family';
 IF v_family NOT IN('accounts','sms','boosting','giftcards','telegram') THEN RAISE EXCEPTION 'invalid_product_family';END IF;
 v_name:=btrim(p_options->>'name');v_description:=COALESCE(p_options->>'description','');v_category:=NULLIF(p_options->>'category_id','')::uuid;v_image:=NULLIF(p_options->>'image_url','');v_markup:=NULLIF(p_options->>'markup_percent','')::numeric;v_enabled:=COALESCE((p_options->>'enabled')::boolean,true);
 IF length(v_name) NOT BETWEEN 1 AND 300 OR length(v_description)>5000 OR v_markup<0 OR v_markup>1000 THEN RAISE EXCEPTION 'invalid_import';END IF;
 IF v_category IS NOT NULL AND NOT EXISTS(SELECT 1 FROM public.categories WHERE id=v_category AND is_active IS TRUE) THEN RAISE EXCEPTION 'invalid_category';END IF;
 IF v_image IS NOT NULL AND (length(v_image)>2000 OR v_image!~'^https://[^/]+/storage/v1/object/public/supplier-images/') THEN RAISE EXCEPTION 'invalid_image';END IF;
 IF v_family IN('accounts','boosting','sms') THEN
  IF p_fx IS NULL OR p_fx<=0 OR p_fx>1000000000 OR v_item.cost IS NULL THEN RAISE EXCEPTION 'invalid_price';END IF;
  v_expected:=CASE WHEN v_family='sms' THEN ceil(COALESCE((v_item.meta->>'pricing_cost')::numeric,v_item.cost)*p_fx)+CASE p_scope WHEN 'US' THEN 700 WHEN 'CA' THEN 600 ELSE 500 END ELSE ceil(COALESCE((v_item.meta->>'pricing_cost')::numeric,v_item.cost)*p_fx*(1+v_markup/100)) END;
  IF p_price IS NULL OR v_expected IS NULL OR p_price<>v_expected OR p_price<=0 OR p_price>1000000000 THEN RAISE EXCEPTION 'price_changed';END IF;
 END IF;
 SELECT * INTO v_existing FROM public.supplier_workspace_imports WHERE provider=p_provider AND scope=p_scope AND item_key=p_item_key FOR UPDATE;
 v_native:=COALESCE(v_existing.native_key,v_item.meta->>'native_key');
 IF v_family='accounts' THEN
  IF v_category IS NULL THEN RAISE EXCEPTION 'category_required';END IF;
  -- Reuse an existing exact supplier link; never create a second card for it.
  IF v_existing.native_key IS NULL THEN
   SELECT id INTO v_product FROM public.product_groups WHERE
    CASE p_provider WHEN 'muabanvia' THEN muabanvia_product_id WHEN 'shopclone' THEN shopclone_product_id WHEN 'shopviaclone' THEN shopviaclone_product_id END=p_item_key ORDER BY created_at,id LIMIT 1 FOR UPDATE;
  ELSE v_product:=v_existing.native_key::uuid;END IF;
  IF v_product IS NULL THEN
   INSERT INTO public.product_groups(name,description,category_id,price,image_url,is_active,auto_fulfill_enabled,muabanvia_product_id,shopclone_product_id,shopviaclone_product_id)
   VALUES(v_name,v_description,v_category,p_price,v_image,v_enabled,true,CASE WHEN p_provider='muabanvia' THEN p_item_key END,CASE WHEN p_provider='shopclone' THEN p_item_key END,CASE WHEN p_provider='shopviaclone' THEN p_item_key END) RETURNING id INTO v_product;
  ELSE
   UPDATE public.product_groups SET name=v_name,description=v_description,category_id=v_category,price=p_price,image_url=v_image,is_active=v_enabled,auto_fulfill_enabled=true WHERE id=v_product;
  END IF;
  v_native:=v_product::text;
 ELSIF v_family='sms' THEN
  v_markup:=NULL;
  INSERT INTO public.sms_product_settings(service_code,service_name,is_enabled) VALUES(v_native,v_name,v_enabled)
  ON CONFLICT(service_code) DO UPDATE SET service_name=excluded.service_name,is_enabled=excluded.is_enabled;
 ELSIF v_family='boosting' THEN
  UPDATE public.smm_services SET is_active=v_enabled,store_name=v_name,store_description=v_description,store_image_url=v_image,store_markup_percent=v_markup,store_category=(SELECT name FROM public.categories WHERE id=v_category) WHERE external_id=v_native::integer;
  IF NOT FOUND THEN RAISE EXCEPTION 'sync_boosting_catalogue_first';END IF;
 ELSIF v_family='telegram' THEN
  UPDATE public.telegram_products SET label=v_name,is_active=v_enabled,store_description=v_description,image_url=v_image WHERE id=v_native::uuid;
  IF NOT FOUND THEN RAISE EXCEPTION 'telegram_package_missing';END IF;
 ELSIF v_family='giftcards' THEN
  IF v_markup IS NOT NULL THEN
   v_pricing:=public.set_customer_bitrefill_pricing(p_owner_user_id=>p_actor,p_kind=>'gift_card',p_scope=>'product',p_product_id=>p_item_key,p_package_id=>NULL,p_unit_value=>NULL,p_currency=>NULL,p_mode=>'percent',p_value=>v_markup,p_remove=>false);
   IF v_pricing->>'success' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'pricing_update_failed';END IF;
  END IF;
  -- Reuse the existing server-enforced blocklist, including forged checkout requests.
  PERFORM pg_advisory_xact_lock(hashtextextended('bitrefill-blocklist',0));
  SELECT COALESCE(NULLIF(value,''),'[]')::jsonb INTO v_blocklist FROM public.app_settings WHERE key='bitrefill_blocked_products' FOR UPDATE;
  SELECT COALESCE(jsonb_agg(r),'[]') INTO v_blocklist FROM jsonb_array_elements(COALESCE(v_blocklist,'[]')) r WHERE r->>'product_id'<>p_item_key;
  IF NOT v_enabled THEN v_blocklist:=v_blocklist||jsonb_build_array(jsonb_build_object('product_id',p_item_key,'name',v_name));END IF;
  INSERT INTO public.app_settings(key,value) VALUES('bitrefill_blocked_products',v_blocklist::text) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=now();
 END IF;
 INSERT INTO public.supplier_workspace_imports(family,native_key,provider,scope,item_key,name,description,category_id,image_url,markup_percent,enabled,auto_sync,last_price_ngn,last_synced_at)
 VALUES(v_family,v_native,p_provider,p_scope,p_item_key,v_name,v_description,v_category,v_image,v_markup,v_enabled,COALESCE((p_options->>'auto_sync')::boolean,true),p_price,now())
 ON CONFLICT(family,native_key) DO UPDATE SET name=excluded.name,description=excluded.description,category_id=excluded.category_id,image_url=excluded.image_url,markup_percent=excluded.markup_percent,enabled=excluded.enabled,auto_sync=excluded.auto_sync,last_price_ngn=excluded.last_price_ngn,updated_at=now();
 INSERT INTO public.supplier_workspace_audit(actor,action,provider,target) VALUES(p_actor,'import',p_provider,v_native);
 INSERT INTO public.supplier_workspace_config(provider,sync_enabled,default_markup_percent) VALUES(p_provider,true,CASE WHEN v_family='boosting' THEN 100 ELSE 20 END) ON CONFLICT(provider) DO UPDATE SET sync_enabled=true;
 RETURN jsonb_build_object('success',true,'native_key',v_native,'family',v_family,'price_ngn',p_price);
END $$;

CREATE FUNCTION public.save_catalogue_display_order(p_actor uuid,p_kind text,p_category uuid,p_ids uuid[]) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_count integer;
BEGIN
 IF NOT EXISTS(SELECT 1 FROM public.profiles WHERE id=p_actor AND is_admin IS TRUE AND account_suspended IS NOT TRUE) THEN RAISE EXCEPTION 'admin_required';END IF;
 IF p_ids IS NULL OR cardinality(p_ids)>10000 OR cardinality(p_ids)<>(SELECT count(DISTINCT id) FROM unnest(p_ids) id) THEN RAISE EXCEPTION 'invalid_order';END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('catalogue-order:'||p_kind||COALESCE(p_category::text,''),0));
 IF p_kind='categories' THEN
  SELECT count(*) INTO v_count FROM public.categories WHERE is_active IS TRUE;
  IF v_count<>cardinality(p_ids) OR EXISTS(SELECT 1 FROM unnest(p_ids) id WHERE NOT EXISTS(SELECT 1 FROM public.categories c WHERE c.id=id AND c.is_active IS TRUE)) THEN RAISE EXCEPTION 'catalogue_changed_refresh';END IF;
  UPDATE public.categories c SET display_order=o.position FROM unnest(p_ids) WITH ORDINALITY o(id,position) WHERE c.id=o.id;
 ELSIF p_kind='products' AND p_category IS NOT NULL THEN
  SELECT count(*) INTO v_count FROM public.product_groups WHERE category_id=p_category AND is_active IS TRUE;
  IF v_count<>cardinality(p_ids) OR EXISTS(SELECT 1 FROM unnest(p_ids) id WHERE NOT EXISTS(SELECT 1 FROM public.product_groups g WHERE g.id=id AND g.category_id=p_category AND g.is_active IS TRUE)) THEN RAISE EXCEPTION 'catalogue_changed_refresh';END IF;
  UPDATE public.product_groups g SET display_order=o.position FROM unnest(p_ids) WITH ORDINALITY o(id,position) WHERE g.id=o.id;
 ELSE RAISE EXCEPTION 'invalid_order_kind';END IF;
 INSERT INTO public.supplier_workspace_audit(actor,action,target) VALUES(p_actor,'display_order',p_kind||':'||COALESCE(p_category::text,'all'));
 RETURN jsonb_build_object('success',true,'updated',v_count);
END $$;

CREATE FUNCTION public.supplier_store_presentations(p_family text,p_keys text[]) RETURNS jsonb LANGUAGE sql STABLE SET search_path='' AS $$
 SELECT COALESCE(jsonb_agg(jsonb_build_object('native_key',native_key,'name',name,'description',description,'image_url',image_url,'category_id',category_id,'markup_percent',markup_percent,'enabled',enabled)),'[]') FROM public.supplier_workspace_imports WHERE family=p_family AND native_key=ANY(p_keys)
$$;
CREATE FUNCTION public.get_supplier_workspace_categories(p_provider text,p_scope text) RETURNS jsonb LANGUAGE sql STABLE SET search_path='' AS $$
 SELECT COALESCE(jsonb_agg(category ORDER BY category),'[]') FROM (SELECT DISTINCT category FROM public.supplier_catalog_items WHERE provider=p_provider AND scope=p_scope AND present AND category<>'' LIMIT 1000) c
$$;
CREATE FUNCTION public.get_supplier_workspace_smm_routes(p_provider text) RETURNS jsonb LANGUAGE sql STABLE SET search_path='' AS $$
 SELECT COALESCE(jsonb_agg(jsonb_build_object('native_key',r.product_key,'service_id',route->>'serviceId')),'[]') FROM public.supplier_product_routes r CROSS JOIN LATERAL jsonb_array_elements(r.routes) route WHERE r.family='smm' AND route->>'provider'=p_provider
$$;
REVOKE ALL ON FUNCTION public.get_supplier_workspace_smm_routes(text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.get_supplier_workspace_smm_routes(text) TO service_role;
CREATE FUNCTION public.set_supplier_workspace_import_enabled(p_actor uuid,p_family text,p_key text,p_enabled boolean) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_rows integer;v_blocklist jsonb;
BEGIN
 IF p_enabled IS NULL OR NOT EXISTS(SELECT 1 FROM public.profiles WHERE id=p_actor AND is_admin IS TRUE AND account_suspended IS NOT TRUE) THEN RAISE EXCEPTION 'admin_required';END IF;
 IF p_enabled AND NOT EXISTS(SELECT 1 FROM public.supplier_workspace_catalogue c LEFT JOIN public.supplier_workspace_imports i ON i.provider=c.provider AND i.scope=c.scope AND i.item_key=c.item_key WHERE c.present AND c.observed_at>now()-interval '15 minutes' AND c.meta->>'family'=p_family AND (i.native_key=p_key OR (p_family<>'accounts' AND c.meta->>'native_key'=p_key))) THEN RAISE EXCEPTION 'refresh_catalogue_before_import';END IF;
 IF p_family='accounts' THEN UPDATE public.product_groups SET is_active=p_enabled WHERE id=p_key::uuid;
 ELSIF p_family='boosting' THEN UPDATE public.smm_services SET is_active=p_enabled WHERE external_id=p_key::integer;
 ELSIF p_family='sms' THEN UPDATE public.sms_product_settings SET is_enabled=p_enabled WHERE service_code=p_key;
 ELSIF p_family='telegram' THEN UPDATE public.telegram_products SET is_active=p_enabled WHERE id=p_key::uuid;
 ELSIF p_family='giftcards' AND EXISTS(SELECT 1 FROM public.supplier_workspace_imports WHERE family=p_family AND native_key=p_key) THEN
  PERFORM pg_advisory_xact_lock(hashtextextended('bitrefill-blocklist',0));
  SELECT COALESCE(NULLIF(value,''),'[]')::jsonb INTO v_blocklist FROM public.app_settings WHERE key='bitrefill_blocked_products' FOR UPDATE;
  SELECT COALESCE(jsonb_agg(r),'[]') INTO v_blocklist FROM jsonb_array_elements(COALESCE(v_blocklist,'[]')) r WHERE r->>'product_id'<>p_key;
  IF NOT p_enabled THEN v_blocklist:=v_blocklist||jsonb_build_array(jsonb_build_object('product_id',p_key,'name',p_key));END IF;
  INSERT INTO public.app_settings(key,value) VALUES('bitrefill_blocked_products',v_blocklist::text) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=now();
 ELSE RAISE EXCEPTION 'import_not_found';END IF;
 GET DIAGNOSTICS v_rows=ROW_COUNT;
 IF v_rows=0 THEN RAISE EXCEPTION 'import_not_found';END IF;
 UPDATE public.supplier_workspace_imports SET enabled=p_enabled,updated_at=now() WHERE family=p_family AND native_key=p_key;
 INSERT INTO public.supplier_workspace_audit(actor,action,target) VALUES(p_actor,'set_import_enabled',p_family||':'||p_key);
 RETURN jsonb_build_object('success',true);
END $$;
REVOKE ALL ON FUNCTION public.get_supplier_workspace_categories(text,text),public.set_supplier_workspace_import_enabled(uuid,text,text,boolean) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.get_supplier_workspace_categories(text,text),public.set_supplier_workspace_import_enabled(uuid,text,text,boolean) TO service_role;
REVOKE ALL ON FUNCTION public.claim_supplier_workspace_sync(text,text,boolean),public.finish_supplier_workspace_sync(text,text,uuid,jsonb,boolean,text,boolean),public.import_supplier_workspace_item(uuid,text,text,text,jsonb,numeric,numeric),public.save_catalogue_display_order(uuid,text,uuid,uuid[]),public.supplier_store_presentations(text,text[]) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.claim_supplier_workspace_sync(text,text,boolean),public.finish_supplier_workspace_sync(text,text,uuid,jsonb,boolean,text,boolean),public.import_supplier_workspace_item(uuid,text,text,text,jsonb,numeric,numeric),public.save_catalogue_display_order(uuid,text,uuid,uuid[]),public.supplier_store_presentations(text,text[]) TO service_role;

CREATE OR REPLACE FUNCTION public.get_enabled_smm_catalog() RETURNS jsonb LANGUAGE sql STABLE SET search_path='' AS $$
 SELECT COALESCE(jsonb_agg(jsonb_build_object('id',s.id,'external_id',s.external_id,'is_active',true,'supplier_routing',s.supplier_routing,
 'store_name',i.name,'store_description',i.description,'store_image_url',i.image_url,'store_markup_percent',i.markup_percent,'store_category',s.store_category,
 'supplier_routes',CASE WHEN s.supplier_routing THEN r.routes ELSE NULL END) ORDER BY s.id),'[]'::jsonb)
 FROM public.smm_services s LEFT JOIN public.supplier_product_routes r ON r.family='smm' AND r.product_key=s.external_id::text
 LEFT JOIN public.supplier_workspace_imports i ON i.family='boosting' AND i.native_key=s.external_id::text WHERE s.is_active IS TRUE
$$;
CREATE OR REPLACE FUNCTION public.get_sms_catalog_settings(p_service_codes text[]) RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path='' AS $$
BEGIN
 IF cardinality(p_service_codes)>5000 THEN RAISE EXCEPTION 'sms_catalog_too_large';END IF;
 RETURN COALESCE((SELECT jsonb_agg(jsonb_build_object('service_code',s.service_code,'service_name',COALESCE(i.name,s.service_name),'is_enabled',s.is_enabled,
 'is_favorite',s.is_favorite,'price_override_ngn',s.price_override_ngn,'auto_markup_enabled',s.auto_markup_enabled,'margin_ngn',s.margin_ngn,
 'store_description',i.description,'store_image_url',i.image_url)) FROM public.sms_product_settings s LEFT JOIN public.supplier_workspace_imports i ON i.family='sms' AND i.native_key=s.service_code WHERE s.service_code=ANY(p_service_codes)),'[]'::jsonb);
END $$;

INSERT INTO storage.buckets(id,name,public,file_size_limit,allowed_mime_types) VALUES('supplier-images','supplier-images',true,2097152,ARRAY['image/jpeg','image/png','image/webp']) ON CONFLICT(id) DO NOTHING;
-- Uploads go through the authenticated Edge Function; no browser storage write policy.
NOTIFY pgrst,'reload schema';
COMMIT;
