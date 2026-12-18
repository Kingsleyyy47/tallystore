import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {PGlite} from '@electric-sql/pglite';
const db=new PGlite();const oid=n=>`11111111-1111-4111-8111-${String(n).padStart(12,'0')}`;
const uid='22222222-2222-4222-8222-222222222222';
const call=async(name,args=[])=> (await db.query('SELECT public.'+name+'('+args.map((_,i)=>'$'+(i+1)).join(',')+') result',args)).rows[0].result;
const seed=async(n,trusted=true)=>{
 await db.query(`INSERT INTO public.telegram_orders(id,user_id,reference,order_type,username,recipient_hash,quantity,price_ngn,wallet_type,status,idempotency_key,created_at)
 VALUES($1,$2,$3,'stars','alexdev','opaque+/=hash',50,100,'USDT','pending',$4,now())`,[oid(n),uid,'TG-'+n,oid(n+100)]);
 await db.query(`INSERT INTO public.transactions(id,user_id,reference,type,amount,status,currency,idempotency_key,metadata)
 VALUES($1,$2,$3,'purchase',-100,'completed','NGN',$4,$5::jsonb)`,[oid(n+200),uid,'TG-'+n,'telegram:purchase:'+oid(n+100),JSON.stringify({trusted_principal_authorized:String(trusted),source_order_id:oid(n),source_order_table:'telegram_orders'})]);
};
const receipt=(n,status='pending',extra={})=>({order_id:oid(n+500),status,amount:'1',username:'alexdev',recipient_hash:'opaque+/=hash',order_type:'stars',wallet_type:'USDT',quantity:50,months:null,...extra});
const apply=(n,r,source='poll')=>call('apply_fragment_order_receipt',[oid(n),JSON.stringify(r),source]);
const balance=async()=>Number((await db.query('SELECT wallet_balance FROM public.profiles')).rows[0].wallet_balance);
try{
 await db.exec(`CREATE ROLE anon;CREATE ROLE authenticated;CREATE ROLE service_role;CREATE SCHEMA private;CREATE SCHEMA auth;
 CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql AS $$SELECT 'service_role'::text$$;
 CREATE TABLE public.profiles(id uuid PRIMARY KEY,wallet_balance numeric DEFAULT 0);INSERT INTO public.profiles VALUES('${uid}',0);
 CREATE TABLE public.telegram_orders(id uuid PRIMARY KEY,user_id uuid,reference text,istar_order_id text,order_type text,username text,recipient_hash text,quantity integer,months integer,price_ngn numeric,wallet_type text,status text,idempotency_key text,created_at timestamptz,updated_at timestamptz,istar_amount numeric,completed_at timestamptz,refunded_at timestamptz,refund_amount_ngn numeric,refund_reference text,error_message text);
 CREATE TABLE public.transactions(id uuid PRIMARY KEY,user_id uuid,reference text,type text,amount numeric,status text,currency text,idempotency_key text UNIQUE,metadata jsonb);
 CREATE FUNCTION public.wallet_refund_links_debit(m jsonb,d uuid,k text,dm jsonb,r text) RETURNS boolean LANGUAGE sql AS $$SELECT m->>'source_debit_transaction_id'=d::text$$;
 CREATE FUNCTION public.apply_wallet_transaction(p_user_id uuid,p_type text,p_amount numeric,p_reference text,p_description text,p_idempotency_key text,p_metadata jsonb,p_currency text,p_balance_type text,p_external_payment_id text,p_created_by uuid) RETURNS jsonb LANGUAGE plpgsql AS $$
 BEGIN
 IF current_setting('test.fail_wallet',true)='true' THEN RETURN jsonb_build_object('success',false);END IF;
 IF EXISTS(SELECT 1 FROM public.transactions WHERE idempotency_key=p_idempotency_key)THEN RETURN jsonb_build_object('success',true);END IF;
 IF NOT EXISTS(SELECT 1 FROM public.transactions WHERE id=(p_metadata->>'source_debit_transaction_id')::uuid AND user_id=p_user_id AND amount=-p_amount AND metadata->>'trusted_principal_authorized'='true')THEN RAISE EXCEPTION 'untrusted_debit';END IF;
 INSERT INTO public.transactions VALUES(gen_random_uuid(),p_user_id,p_reference,p_type,p_amount,'completed',p_currency,p_idempotency_key,p_metadata);
 UPDATE public.profiles SET wallet_balance=wallet_balance+p_amount WHERE id=p_user_id;RETURN jsonb_build_object('success',true);END$$;`);
 await db.exec(readFileSync('supabase/migrations/20261217001000_fragment_v1_delivery.sql','utf8'));
 await db.exec('ALTER TABLE public.telegram_orders ALTER COLUMN fragment_v1 SET DEFAULT true');
 await seed(1);assert.equal((await call('begin_fragment_dispatch',[oid(1)])).success,true);assert.equal((await call('begin_fragment_dispatch',[oid(1)])).success,false);
 await apply(1,receipt(1,'completed'),'create');assert.equal((await db.query('SELECT status FROM public.telegram_orders WHERE id=$1',[oid(1)])).rows[0].status,'processing');
 for(const extra of [{username:'wrong'},{quantity:51},{wallet_type:'TON'},{order_id:oid(999)},{amount:'2'}])await assert.rejects(apply(1,receipt(1,'completed',extra)));
 await apply(1,receipt(1,'completed'));assert.equal((await db.query('SELECT status FROM public.telegram_orders WHERE id=$1',[oid(1)])).rows[0].status,'completed');assert.equal(await balance(),0);
 assert.equal((await apply(1,receipt(1,'failed'))).idempotent_replay,true);assert.equal(await balance(),0);
 await seed(2);await call('begin_fragment_dispatch',[oid(2)]);await apply(2,receipt(2),'create');
 await apply(2,receipt(2,'failed'));assert.equal(await balance(),0);
 const refunded={refunded:true,refund_amount:'1',refund_transaction_id:'4821'};
 await apply(2,receipt(2,'failed',refunded));assert.equal(await balance(),100);
 await apply(2,receipt(2,'failed',refunded));assert.equal(await balance(),100);assert.equal((await db.query("SELECT count(*)::int n FROM public.transactions WHERE type='refund'")).rows[0].n,1);
 await seed(3);await call('begin_fragment_dispatch',[oid(3)]);await apply(3,receipt(3),'create');
 await assert.rejects(apply(3,receipt(3,'failed',refunded)));assert.equal(await balance(),100,'Repeated supplier refund ID rolls back credit');
 await db.exec("SET test.fail_wallet='true'");await assert.rejects(apply(3,receipt(3,'failed',{...refunded,refund_transaction_id:'4822'})));assert.equal(await balance(),100);await db.exec("SET test.fail_wallet='false'");
 await seed(4,false);assert.equal((await call('begin_fragment_dispatch',[oid(4)])).success,false);
 await seed(5);assert.equal((await apply(5,receipt(5,'completed'))).code,'FRAGMENT_TRACKING_REQUIRED');
 assert.equal((await db.query("SELECT count(*)::int n FROM public.claim_fragment_order_checks(3)")).rows[0].n,0,'Dispatch holds lease against simultaneous recovery');
 await db.exec("UPDATE private.fragment_order_tracking SET lease_until=now()-interval '1 second',next_check_at=now()-interval '1 second' WHERE state='accepted'");
 assert.equal((await db.query("SELECT count(*)::int n FROM public.claim_fragment_order_checks(3)")).rows[0].n,1);assert.equal((await db.query("SELECT count(*)::int n FROM public.claim_fragment_order_checks(3)")).rows[0].n,0);
 await call('notify_fragment_order',['a'.repeat(64),'17',oid(503),'order.completed']);await call('notify_fragment_order',['a'.repeat(64),'17',oid(503),'order.completed']);
 await assert.rejects(call('notify_fragment_order',['b'.repeat(64),'17',oid(503),'order.failed']));assert.equal((await db.query('SELECT count(*)::int n FROM private.fragment_webhook_notifications')).rows[0].n,1);
 for(const name of ['begin_fragment_dispatch(uuid)','claim_fragment_order_checks(integer)','apply_fragment_order_receipt(uuid,jsonb,text)','notify_fragment_order(text,text,text,text)'])for(const role of ['anon','authenticated'])assert.equal((await db.query('SELECT has_function_privilege($1,$2,$3) allowed',[role,'public.'+name,'EXECUTE'])).rows[0].allowed,false);
 await seed(6);await call('begin_fragment_dispatch',[oid(6)]);assert.equal((await call('record_fragment_dispatch_decline',[oid(6),'NO_BALANCE'])).success,true);
 await db.exec("SET test.fail_wallet='true'");await assert.rejects(call('refund_fragment_dispatch_decline',[oid(6)]));assert.equal(await balance(),100);await db.exec("SET test.fail_wallet='false'");
 await call('refund_fragment_dispatch_decline',[oid(6)]);assert.equal(await balance(),200);assert.equal((await call('refund_fragment_dispatch_decline',[oid(6)])).idempotent_replay,true);assert.equal(await balance(),200);
 await seed(7);await call('begin_fragment_dispatch',[oid(7)]);await db.exec("UPDATE private.fragment_order_tracking SET attempts=1 WHERE order_id='"+oid(7)+"'");
 assert.equal((await call('record_fragment_dispatch_decline',[oid(7),'NO_BALANCE'])).success,false,'A replay refusal cannot establish what an earlier uncertain send did');await assert.rejects(call('refund_fragment_dispatch_decline',[oid(7)]));
 await seed(8);await db.exec("UPDATE public.telegram_orders SET created_at=now()-interval '2 minutes' WHERE id='"+oid(8)+"'; UPDATE public.telegram_orders SET fragment_v1=false,created_at=now()-interval '2 minutes' WHERE id='"+oid(5)+"'");
 const recovered=(await db.query('SELECT public.claim_fragment_order_checks(3) row')).rows.map(r=>r.row);assert.ok(recovered.some(r=>r.id===oid(8)),'A newly funded undispatched order is recovered');assert.equal(recovered.some(r=>r.id===oid(5)),false,'Legacy orders are never adopted or resent');
 console.log('Fragment SQL: funded one-use dispatch, create remains processing, identity/amount pins, terminal conflicts, exact-once refund, wallet-failure rollback, unique supplier refund, leases, notification replay and browser denial passed');
}catch(e){console.error(e.message,e.where);process.exitCode=1}finally{await db.close()}
