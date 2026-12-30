-- A sales allowance limits NEW account orders. It never creates credentials,
-- changes wallet balances, or cancels an order already being fulfilled.
BEGIN;
SET LOCAL lock_timeout='5s';
ALTER TABLE public.product_groups
 ADD COLUMN sales_limit_remaining integer CHECK (sales_limit_remaining BETWEEN 0 AND 1000000),
 ADD COLUMN sales_limit_revision integer NOT NULL DEFAULT 0;
GRANT SELECT(sales_limit_remaining) ON public.product_groups TO anon,authenticated;

CREATE TABLE public.product_sales_limit_reservations (
 order_id uuid PRIMARY KEY REFERENCES public.orders(id),
 product_group_id uuid NOT NULL REFERENCES public.product_groups(id),
 quantity integer NOT NULL CHECK(quantity BETWEEN 1 AND 500),
 revision integer NOT NULL,
 state text NOT NULL CHECK(state IN ('reserved','consumed','released')),
 created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.product_sales_limit_reservations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.product_sales_limit_reservations FROM PUBLIC,anon,authenticated;
GRANT ALL ON public.product_sales_limit_reservations TO service_role;

CREATE FUNCTION public.guard_product_sales_limit() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
BEGIN
 IF current_user NOT IN ('postgres','service_role','supabase_admin') AND
 ((TG_OP='INSERT' AND (NEW.sales_limit_remaining IS NOT NULL OR NEW.sales_limit_revision<>0)) OR
  (TG_OP='UPDATE' AND (NEW.sales_limit_remaining,NEW.sales_limit_revision) IS DISTINCT FROM (OLD.sales_limit_remaining,OLD.sales_limit_revision))) THEN
  RAISE EXCEPTION 'sales_limit_requires_admin_service' USING ERRCODE='42501';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER aa_guard_product_sales_limit BEFORE INSERT OR UPDATE ON public.product_groups
 FOR EACH ROW EXECUTE FUNCTION public.guard_product_sales_limit();
REVOKE ALL ON FUNCTION public.guard_product_sales_limit() FROM PUBLIC,anon,authenticated;

CREATE FUNCTION public.set_product_sales_limit(p_actor uuid,p_product uuid,p_remaining integer,p_revision integer,p_expected_remaining integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE v_product public.product_groups%ROWTYPE;
BEGIN
 IF NOT EXISTS(SELECT 1 FROM public.profiles WHERE id=p_actor AND is_admin IS TRUE AND account_suspended IS NOT TRUE) THEN
  RAISE EXCEPTION 'admin_required' USING ERRCODE='42501';
 END IF;
 IF p_remaining IS NOT NULL AND (p_remaining<0 OR p_remaining>1000000) THEN RAISE EXCEPTION 'invalid_sales_limit'; END IF;
 SELECT * INTO v_product FROM public.product_groups WHERE id=p_product FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'product_not_found'; END IF;
 IF p_revision IS DISTINCT FROM v_product.sales_limit_revision OR p_expected_remaining IS DISTINCT FROM v_product.sales_limit_remaining THEN RAISE EXCEPTION 'stock_changed_refresh'; END IF;
 UPDATE public.product_groups SET sales_limit_remaining=p_remaining,sales_limit_revision=sales_limit_revision+1 WHERE id=p_product;
 INSERT INTO public.supplier_workspace_audit(actor,action,target) VALUES(p_actor,'sales_limit',p_product::text);
 RETURN jsonb_build_object('success',true,'remaining',p_remaining,'revision',v_product.sales_limit_revision+1);
END $$;
REVOKE ALL ON FUNCTION public.set_product_sales_limit(uuid,uuid,integer,integer,integer) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.set_product_sales_limit(uuid,uuid,integer,integer,integer) TO service_role;

-- Both existing authorization functions lock the product before reserving funds.
-- Keep their financial logic and grants intact, adding one pre-reservation gate.
DO $patch$
DECLARE v_signature text; v_definition text; v_anchor text := '  IF v_product.is_active IS FALSE';
BEGIN
 FOREACH v_signature IN ARRAY ARRAY[
 'public.authorize_product_purchase(uuid,uuid,integer,numeric,text,jsonb,uuid,integer)',
 'public.authorize_supplier_product_purchase(uuid,uuid,integer,numeric,text,jsonb,integer)'] LOOP
  v_definition:=pg_get_functiondef(v_signature::regprocedure);
  IF (length(v_definition)-length(replace(v_definition,v_anchor,'')))/length(v_anchor)<>1 THEN RAISE EXCEPTION 'authorization_stock_anchor_changed'; END IF;
  v_definition:=replace(v_definition,v_anchor,$guard$
  IF v_product.sales_limit_remaining IS NOT NULL AND p_quantity>v_product.sales_limit_remaining THEN
    RETURN jsonb_build_object('success',false,'code','PRODUCT_UNAVAILABLE','available',v_product.sales_limit_remaining);
  END IF;

$guard$||v_anchor);
  EXECUTE v_definition;
 END LOOP;
END $patch$;

-- The allowance gates NEW authorization only. Existing supplier paid-send and
-- settlement checks continue to use measured inventory/readiness, so consuming
-- the final allowance does not prevent that already-reserved order completing.
CREATE FUNCTION public.track_product_sales_limit() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE v_product public.product_groups%ROWTYPE; v_hold public.product_sales_limit_reservations%ROWTYPE; v_quantity integer;
BEGIN
 IF TG_OP='INSERT' THEN
  IF NEW.product_group_id IS NULL OR NEW.status NOT IN ('processing','completed') THEN RETURN NEW; END IF;
  SELECT * INTO v_product FROM public.product_groups WHERE id=NEW.product_group_id FOR UPDATE;
  IF NOT FOUND OR v_product.sales_limit_remaining IS NULL THEN RETURN NEW; END IF;
  v_quantity:=COALESCE((NEW.account_details->>'quantity')::integer,1);
  IF v_quantity<1 OR v_quantity>500 OR v_quantity>v_product.sales_limit_remaining THEN
   RAISE EXCEPTION 'product_sales_limit_exceeded' USING ERRCODE='P0001';
  END IF;
  INSERT INTO public.product_sales_limit_reservations(order_id,product_group_id,quantity,revision,state)
   VALUES(NEW.id,NEW.product_group_id,v_quantity,v_product.sales_limit_revision,CASE WHEN NEW.status='completed' THEN 'consumed' ELSE 'reserved' END);
  UPDATE public.product_groups SET sales_limit_remaining=sales_limit_remaining-v_quantity WHERE id=v_product.id;
 ELSIF (NEW.status,NEW.financial_authorization_status) IS DISTINCT FROM (OLD.status,OLD.financial_authorization_status) THEN
  -- Product first, then hold: same lock order as checkout and admin adjustment.
  PERFORM 1 FROM public.product_groups WHERE id=NEW.product_group_id FOR UPDATE;
  SELECT * INTO v_hold FROM public.product_sales_limit_reservations WHERE order_id=NEW.id FOR UPDATE;
  IF NOT FOUND OR v_hold.state<>'reserved' THEN RETURN NEW; END IF;
  IF NEW.status='completed' THEN
   UPDATE public.product_sales_limit_reservations SET state='consumed' WHERE order_id=NEW.id;
  ELSIF NEW.status IN ('failed','cancelled','refunded') AND NEW.financial_authorization_status IN ('released','authorization_failed') THEN
   -- Release only after the canonical engine confirms release. Unknown supplier
   -- outcomes stay reserved. A later manual limit must never be undone.
   UPDATE public.product_sales_limit_reservations SET state='released' WHERE order_id=NEW.id;
   UPDATE public.product_groups SET sales_limit_remaining=LEAST(1000000,sales_limit_remaining+v_hold.quantity)
    WHERE id=v_hold.product_group_id AND sales_limit_remaining IS NOT NULL AND sales_limit_revision=v_hold.revision;
  END IF;
 END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.track_product_sales_limit() FROM PUBLIC,anon,authenticated;
CREATE TRIGGER track_product_sales_limit AFTER INSERT OR UPDATE OF status,financial_authorization_status ON public.orders
 FOR EACH ROW EXECUTE FUNCTION public.track_product_sales_limit();
COMMIT;
