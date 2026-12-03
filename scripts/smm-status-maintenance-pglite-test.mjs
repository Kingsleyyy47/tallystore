import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {PGlite} from '@electric-sql/pglite';
const db=new PGlite();
const id=n=>`11111111-1111-4111-8111-${String(n).padStart(12,'0')}`;
try{
 await db.exec(`CREATE ROLE anon;CREATE ROLE authenticated;CREATE ROLE service_role;CREATE SCHEMA auth;
 CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$SELECT current_setting('request.jwt.claim.role',true)$$;
 CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$SELECT nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
 CREATE TABLE public.profiles(id uuid,is_admin boolean,is_staff boolean,account_suspended boolean);
 CREATE TABLE public.smm_orders(id uuid PRIMARY KEY,user_id uuid DEFAULT '22222222-2222-4222-8222-222222222222',status text,quantity integer DEFAULT 1000,external_order_id integer,panel_response jsonb,completed_at timestamptz,updated_at timestamptz);
 CREATE TABLE public.transactions(id uuid);`);
 await db.exec(readFileSync('supabase/migrations/20261203001000_smm_delivery_status_observations.sql','utf8'));
 for(let n=1;n<=6;n++)await db.query(`INSERT INTO public.smm_orders(id,status,external_order_id,panel_response,completed_at,updated_at) VALUES($1,'processing',123,$2::jsonb,NULL,now()-interval '10 days')`,[id(n),JSON.stringify({order:123,routing:{provider:n===3?'bulkfollows':'lordofpanels'},attempts:['preserve']})]);
 const observe=(n,status,changes={})=>({id:id(n),external_order_id:123,provider:'lordofpanels',expected_status:'processing',status,charge:'0',currency:'USD',remains:'0',start_count:'10',...changes});
 const apply=async rows=>(await db.query('SELECT public.apply_smm_status_observations($1::jsonb) result',[JSON.stringify(rows)])).rows[0].result;
 const grants=(await db.query(`SELECT has_function_privilege('anon','public.apply_smm_status_observations(jsonb)','EXECUTE') a,has_function_privilege('authenticated','public.apply_smm_status_observations(jsonb)','EXECUTE') u,has_function_privilege('service_role','public.apply_smm_status_observations(jsonb)','EXECUTE') s`)).rows[0];assert.deepEqual(grants,{a:false,u:false,s:true});
 let r=await apply([observe(1,'Completed'),observe(2,'Canceled'),observe(3,'Completed'),observe(4,'Partial',{remains:'5'}),observe(5,'Unfamiliar'),observe(6,'Completed',{external_order_id:999})]);
 assert.equal(r.updated,3);assert.equal(r.refund_review_orders,2);assert.equal(r.refunds_issued,0);
 const rows=(await db.query('SELECT * FROM public.smm_orders ORDER BY id')).rows;
 assert.equal(rows[0].status,'completed');assert.ok(rows[0].completed_at);assert.deepEqual(rows[0].panel_response.attempts,['preserve']);assert.equal(rows[0].panel_response.order,123);
 for(const n of [1,3]){assert.equal(rows[n].status,'processing');assert.equal(rows[n].panel_response.status_observation.refund_review_required,true);assert.equal(rows[n].completed_at,null);}
 assert.equal(rows[2].status,'processing');assert.equal(rows[4].status,'processing');assert.equal(rows[5].status,'processing');
 r=await apply([observe(1,'Canceled'),observe(2,'Canceled'),observe(4,'Partial',{remains:'5'})]);assert.equal(r.updated,0);
 assert.equal((await db.query('SELECT count(*)::int n FROM public.transactions')).rows[0].n,0);
 await db.query(`INSERT INTO public.smm_orders(id,status,external_order_id,panel_response,updated_at) VALUES($1,'processing',123,'{}',now())`,[id(7)]);
 await db.exec(`CREATE FUNCTION public.test_quarantine() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN IF NEW.id='${id(7)}' THEN RAISE EXCEPTION 'LEGACY_FINANCIAL_OBLIGATION_QUARANTINED' USING ERRCODE='55000'; END IF; RETURN NEW; END $$;CREATE TRIGGER test_quarantine BEFORE UPDATE ON public.smm_orders FOR EACH ROW EXECUTE FUNCTION public.test_quarantine();`);
 r=await apply([observe(7,'Completed')]);assert.equal(r.legacy_held,1);assert.equal(r.updated,0);
 assert.equal((await db.query('SELECT status FROM public.smm_orders WHERE id=$1',[id(7)])).rows[0].status,'processing');
 await db.exec(`SET request.jwt.claim.role='authenticated';SET request.jwt.claim.sub='22222222-2222-4222-8222-222222222222';`);
 let projection=(await db.query('SELECT public.get_smm_delivery_statuses($1) result',[[id(7)]])).rows[0].result;assert.equal(projection[0].status,'completed');assert.equal(projection[0].id,id(7));assert.equal(JSON.stringify(projection).includes('lordofpanels'),false);
 await db.exec(`SET request.jwt.claim.sub='33333333-3333-4333-8333-333333333333'`);
 projection=(await db.query('SELECT public.get_smm_delivery_statuses($1) result',[[id(7)]])).rows[0].result;assert.deepEqual(projection,[]);
 console.log('SMM delivery SQL: pinned supplier/order, completed updates, preserved receipts, unchanged financial cases, replay and private grants passed');
}catch(error){console.error(error.code,error.message);process.exitCode=1;}finally{await db.close();}
