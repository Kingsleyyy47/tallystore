import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {PGlite} from '@electric-sql/pglite';
const db=new PGlite();
const staff='11111111-1111-4111-8111-111111111111',customer='22222222-2222-4222-8222-222222222222',suspended='33333333-3333-4333-8333-333333333333';
const rpc=async(name,values=[])=>{const args=values.map((_,i)=>`$${i+1}`).join(',');return (await db.query(`SELECT public.${name}(${args}) AS value`,values)).rows[0].value};
try{
 await db.exec(`CREATE ROLE anon;CREATE ROLE authenticated;CREATE ROLE service_role;CREATE SCHEMA private;CREATE SCHEMA auth;
 CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql AS $$ SELECT 'service_role'::text $$;
 CREATE TABLE public.profiles(id uuid PRIMARY KEY,is_admin boolean DEFAULT false,is_staff boolean DEFAULT false,account_suspended boolean DEFAULT false);
 INSERT INTO public.profiles VALUES('${staff}',false,true,false),('${customer}',false,false,false),('${suspended}',false,true,true);
 CREATE TABLE public.sms_orders(provider_request_id text,service_id text,created_at timestamptz,status text,completed_at timestamptz,updated_at timestamptz,refunded_at timestamptz);
 INSERT INTO public.sms_orders VALUES('p1:daisysms_io:old','wa',now()-interval '1 minute','completed',now()-interval '15 seconds',now(),NULL);
 CREATE TABLE public.supplier_product_routes(family text,product_key text,match_key text,routes jsonb,synced_at timestamptz,PRIMARY KEY(family,product_key));
 CREATE TABLE public.smm_services(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),external_id integer UNIQUE,name text,category text,platform text,service_type text,
 rate_usd numeric,price_ngn numeric,min_quantity integer,max_quantity integer,has_refill boolean,has_cancel boolean,supplier_routing boolean DEFAULT false,last_synced_at timestamptz,is_active boolean DEFAULT false);
 CREATE SCHEMA vault;CREATE TABLE vault.secrets(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),name text UNIQUE,secret text);
 CREATE FUNCTION vault.create_secret(secret text,name text,description text) RETURNS uuid LANGUAGE plpgsql AS $$ DECLARE result uuid;BEGIN INSERT INTO vault.secrets(name,secret) VALUES($2,$1) RETURNING id INTO result;RETURN result;END $$;
 CREATE FUNCTION vault.update_secret(id uuid,secret text,name text,description text) RETURNS void LANGUAGE sql AS $$ UPDATE vault.secrets SET name=$3,secret=$2 WHERE id=$1 $$;
 CREATE SCHEMA cron;CREATE TABLE cron.jobs(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,name text UNIQUE,schedule text,command text);
 CREATE FUNCTION cron.schedule(p_name text,p_schedule text,p_command text) RETURNS bigint LANGUAGE plpgsql AS $$ DECLARE result bigint;BEGIN INSERT INTO cron.jobs(name,schedule,command) VALUES($1,$2,$3) ON CONFLICT(name) DO UPDATE SET schedule=excluded.schedule,command=excluded.command RETURNING id INTO result;RETURN result;END $$;`);
 for(const name of ['20261122002000_sms_provider_operations.sql','20261122003000_provider_catalog_auto_sync.sql','20261122004000_schedule_provider_catalog_sync.sql'])await db.exec(readFileSync(new URL('../supabase/migrations/'+name,import.meta.url),'utf8'));
 let state=await rpc('get_sms_provider_routing_state',[null]);assert.equal(state.metrics[0].delivered,1);assert.equal(Number(state.metrics[0].mean_delivery_ms),45000);
 await assert.rejects(rpc('set_sms_provider_enabled',['getatext',false,customer]),/staff_access_required/);
 await assert.rejects(rpc('set_sms_provider_enabled',['getatext',false,suspended]),/staff_access_required/);
 assert.equal((await rpc('set_sms_provider_enabled',['getatext',false,staff])).success,true);
 assert.equal((await rpc('get_sms_provider_routing_state',[null])).controls.getatext,false);
 assert.equal((await db.query('SELECT count(*)::int AS n FROM public.sms_provider_control_audit')).rows[0].n,1);
 const ref='p1:getatext:123';
 assert.equal(await rpc('record_sms_provider_delivery',['getatext','wa','accepted',ref,null]),true);
 assert.equal(await rpc('record_sms_provider_delivery',['getatext','wa','accepted',ref,null]),false);
 assert.equal(await rpc('record_sms_provider_delivery',['getatext',null,'delivered',ref,null]),true);
 assert.equal(await rpc('record_sms_provider_delivery',['getatext',null,'delivered',ref,null]),false);
 assert.equal(await rpc('record_sms_provider_delivery',['getatext','wa','no_stock',null,'stock-event']),true);
 assert.equal(await rpc('record_sms_provider_delivery',['getatext','wa','no_stock',null,'stock-event']),false);
 await db.exec("INSERT INTO public.sms_provider_delivery_receipts VALUES('p1:getatext:failed','getatext','wa',now()-interval '25 minutes',NULL,NULL),('p1:getatext:quick-cancel','getatext','wa',now()-interval '25 minutes',NULL,now()-interval '24 minutes');");
 state=await rpc('get_sms_provider_routing_state',['wa']);const getatext=state.metrics.find(row=>row.provider==='getatext');assert.equal(getatext.delivered,1);assert.equal(getatext.failed,1);assert.equal(getatext.no_stock,1);assert.ok(getatext.circuit_until);
 await assert.rejects(rpc('set_sms_provider_enabled',['not-a-provider',true,staff]),/unknown_sms_provider/);
 const run=await rpc('claim_provider_catalog_sync');assert.ok(run);assert.equal(await rpc('claim_provider_catalog_sync'),null);
 await rpc('finish_provider_catalog_sync',[run,'success','{}']);const next=await rpc('claim_provider_catalog_sync');assert.ok(next&&next!==run);
 await rpc('finish_provider_catalog_sync',[run,'failed','{}']);assert.equal(await rpc('claim_provider_catalog_sync'),null,'Old run cannot release a newer lease');
 await rpc('finish_provider_catalog_sync',[next,'partial','{}']);
 const service=id=>({external_id:id,name:'Followers',category:'Instagram',platform:'instagram',service_type:'Default',rate_usd:1,price_ngn:3000,min_quantity:10,max_quantity:1000,has_refill:true,has_cancel:false,supplier_routing:true,last_synced_at:'2026-11-22T00:00:00Z'});
 const route=id=>({family:'smm',product_key:String(id),match_key:'identity',routes:[{provider:'lordofpanels',serviceId:id,rate:1}],synced_at:'2026-11-22T00:00:00Z'});
 await db.exec("INSERT INTO public.smm_services(external_id,name,is_active) VALUES(1,'Old',true);");
 let saved=await rpc('upsert_smm_provider_catalog_batch',[JSON.stringify([route(1),route(2)]),JSON.stringify([service(1),service(2)])]);assert.equal(saved.services_changed,2);
 saved=await rpc('upsert_smm_provider_catalog_batch',[JSON.stringify([route(1),route(2)]),JSON.stringify([service(1),service(2)])]);assert.equal(saved.services_changed,0);assert.equal(saved.routes_changed,0);
 assert.deepEqual((await db.query('SELECT external_id,is_active FROM public.smm_services ORDER BY external_id')).rows,[{external_id:1,is_active:true},{external_id:2,is_active:false}]);
 await assert.rejects(rpc('upsert_smm_provider_catalog_batch',[JSON.stringify([route(3)]),JSON.stringify([{...service(3),max_quantity:'invalid'}])]));
 assert.equal((await db.query("SELECT count(*)::int n FROM public.supplier_product_routes WHERE product_key='3'")).rows[0].n,0,'Batch must commit atomically');
 const secret='x'.repeat(43);const job=await rpc('configure_provider_catalog_auto_sync',[secret]);assert.equal(job.success,true);await rpc('configure_provider_catalog_auto_sync',[secret]);
 const jobs=(await db.query('SELECT * FROM cron.jobs')).rows;assert.equal(jobs.length,1);assert.equal(jobs[0].schedule,'17 */6 * * *');assert.equal(jobs[0].command.includes(secret),false);assert.ok(jobs[0].command.includes('vault.decrypted_secrets'));
 for(const signature of ['set_sms_provider_enabled(text,boolean,uuid)','get_sms_provider_routing_state(text)','record_sms_provider_delivery(text,text,text,text,text)','claim_provider_catalog_sync()','upsert_smm_provider_catalog_batch(jsonb,jsonb)','configure_provider_catalog_auto_sync(text)'])for(const role of ['anon','authenticated'])assert.equal((await db.query('SELECT has_function_privilege($1,$2,$3) AS allowed',[role,'public.'+signature,'EXECUTE'])).rows[0].allowed,false);

 await db.exec('ALTER FUNCTION public.get_sms_provider_routing_state(text) RENAME TO get_sms_provider_delivery_state');
 await db.exec(readFileSync(new URL('../supabase/migrations/20261204002000_sms_delivery_route_cooldowns.sql',import.meta.url),'utf8'));
 await db.exec(`INSERT INTO public.sms_provider_delivery_receipts(activation_ref,provider,product_key,allocated_at,cancelled_at)
   SELECT 'p1:herosms:quality-'||n,'herosms','c-GB~wa',now()-interval '10 minutes',now()-interval '5 minutes' FROM generate_series(1,8)n;
 INSERT INTO public.sms_provider_delivery_receipts(activation_ref,provider,product_key,allocated_at,cancelled_at)
   SELECT 'p1:herosms:quick-'||n,'herosms','c-CA~wa',now()-interval '10 minutes',now()-interval '9 minutes' FROM generate_series(1,12)n;`);
 const metric=async product=>(await rpc('get_sms_provider_routing_state',[product])).metrics.find(row=>row.provider==='herosms');
 let gb=await metric('c-GB~wa');assert.ok(Date.parse(gb.delivery_cooldown_until)>Date.now());
 assert.equal((await metric('c-CA~wa')).delivery_cooldown_until,null,'Quick customer cancellations cannot open delivery circuit');
 assert.equal((await rpc('get_sms_provider_routing_state',['wa'])).metrics.some(row=>row.provider==='herosms'),false,'Country/service isolation');
 assert.equal((await metric('c-GB~wa')).delivery_cooldown_until,gb.delivery_cooldown_until,'Reads cannot prolong cooldown');
 await db.exec(`UPDATE public.sms_provider_delivery_receipts SET allocated_at=now()-interval '50 minutes',cancelled_at=now()-interval '40 minutes' WHERE product_key='c-GB~wa'`);
 gb=await metric('c-GB~wa');assert.ok(Date.parse(gb.delivery_cooldown_until)<Date.now(),'Expired cooldown permits a recovery attempt');
 await db.exec(`INSERT INTO public.sms_provider_delivery_receipts VALUES('p1:herosms:probe-failed','herosms','c-GB~wa',now()-interval '5 minutes',NULL,now())`);
 assert.ok(Date.parse((await metric('c-GB~wa')).delivery_cooldown_until)>Date.now(),'New failed recovery attempt reopens circuit');
 await db.exec(`INSERT INTO public.sms_provider_delivery_receipts VALUES('p1:herosms:probe-success','herosms','c-GB~wa',now()-interval '1 minute',now()+interval '1 second',NULL)`);
 assert.equal((await metric('c-GB~wa')).delivery_cooldown_until,null,'Confirmed recovery clears poor history');
 for(const role of ['anon','authenticated'])assert.equal((await db.query("SELECT has_function_privilege($1,'public.get_sms_provider_routing_state(text)','EXECUTE') allowed",[role])).rows[0].allowed,false);

 await db.exec(`ALTER TABLE public.sms_orders ADD COLUMN messages jsonb DEFAULT '[]',ADD COLUMN order_type text DEFAULT 'otp',ADD COLUMN cancelled_at timestamptz;
 INSERT INTO public.sms_orders(provider_request_id,service_id,created_at,status,updated_at,refunded_at,cancelled_at) VALUES
 ('p1:getatext:historical-quick','wa',now()-interval '25 minutes','cancelled',now()-interval '24 minutes',now()-interval '24 minutes',now()-interval '24 minutes'),
 ('p1:getatext:historical-unconfirmed','wa',now()-interval '25 minutes','cancelled',now()-interval '24 minutes',NULL,NULL);
 INSERT INTO public.sms_orders(provider_request_id,service_id,created_at,status,updated_at,completed_at,messages) VALUES
 ('p1:getatext:historical-delivered','wa',now()-interval '25 minutes','completed',now()-interval '24 minutes',now()-interval '24 minutes','[{"code":"123456"}]');
 INSERT INTO public.sms_provider_delivery_receipts(activation_ref,provider,product_key,allocated_at) SELECT provider_request_id,'getatext','wa',created_at FROM public.sms_orders WHERE provider_request_id LIKE 'p1:getatext:historical-%';`);
 const repair=readFileSync(new URL('../supabase/migrations/20261204003000_sms_terminal_delivery_receipts.sql',import.meta.url),'utf8');await db.exec(repair);
 const historical=(await db.query("SELECT activation_ref,delivered_at IS NOT NULL delivered,cancelled_at IS NOT NULL cancelled,cancelled_at<allocated_at+interval '2 minutes' quick FROM public.sms_provider_delivery_receipts WHERE activation_ref LIKE 'p1:getatext:historical-%' ORDER BY activation_ref")).rows;
 assert.equal(historical[0].delivered,true);assert.equal(historical[1].quick,true);assert.equal(historical[2].cancelled,false);
 await db.exec(repair);assert.equal((await db.query("SELECT count(*)::int n FROM public.sms_provider_delivery_receipts WHERE activation_ref LIKE 'p1:getatext:historical-%'")).rows[0].n,3,'Backfill is idempotent');
 console.log('Delivery routing cooldown: exact route, quick-cancel exclusion, bounded window, recovery and browser denial passed.');
 console.log('Provider operations SQL: staff-only controls/audit, idempotent delivery telemetry, maturity/quick-cancel rules, sync lease, unchanged-row suppression, disabled imports, atomic batches, vaulted cron and browser denial passed.');
}finally{await db.close()}
