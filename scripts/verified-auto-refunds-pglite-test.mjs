import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { PGlite } from '@electric-sql/pglite'

const root = new URL('../', import.meta.url)
const migration = readFileSync(new URL('supabase/migrations/20261018001000_atomic_sms_cancellation_refund.sql', root), 'utf8')
const link = readFileSync(new URL('supabase/migrations/20260924012000_refund_link_precedence_in_financial_truth.sql', root), 'utf8').split('REVOKE ALL')[0]
const db = new PGlite()
const customer = '11111111-1111-4111-8111-111111111111'
const owner = 'c1396bda-86e2-4dfc-94bb-0d95469d1d36'
const other = '22222222-2222-4222-8222-222222222222'
const oid = (n) => `33333333-3333-4333-8333-${String(n).padStart(12, '0')}`
let checks = 0
let stage = 'setup'

async function call(n, evidence, override = false, actor = null, reason = 'reviewed_cancellation') {
  const q = await db.query('SELECT public.cancel_sms_order_and_refund($1,$2,$3::jsonb,$4,$5) result',
    [oid(n), reason, JSON.stringify(evidence), actor, override])
  return q.rows[0].result
}
async function rows(n) {
  const q = await db.query(`SELECT o.status,o.refunded_at,o.refund_amount_ngn,o.refund_reference,
    p.wallet_balance,(SELECT count(*)::int FROM public.transactions t WHERE t.user_id=o.user_id
    AND t.type='refund') refunds FROM public.sms_orders o JOIN public.profiles p ON p.id=o.user_id WHERE o.id=$1`, [oid(n)])
  return q.rows[0]
}
async function seed(n, options = {}) {
  const ref = `SMS-FIXTURE-${n}`
  await db.query(`INSERT INTO public.sms_orders
    (id,user_id,reference,order_type,provider,status,messages,price_ngn,provider_request_id,
      provider_order_id,phone_number,raw_phone_number,created_at,expires_at,last_provider_response,provider_payload)
    VALUES ($1,$2,$3,'otp','smsbus',$4,$5::jsonb,100,$6,NULL,$7,$8,now()-interval '2 days',now()-interval '1 day','{}',$9::jsonb)`,
    [oid(n), customer, ref, options.status || 'waiting', JSON.stringify(options.messages || []),
      options.activation === undefined ? `activation-${n}` : options.activation,
      options.phone === undefined ? '+15550000000' : options.phone,
      options.phone === undefined ? '15550000000' : options.phone,
      JSON.stringify(options.activation === null ? {pending_provider_allocation:true} : {})])
  await db.query(`INSERT INTO public.transactions
    (id,user_id,type,amount,status,currency,balance_type,reference,idempotency_key,metadata)
    VALUES ($1,$2,'purchase',-100,'completed','NGN','wallet',$3,$4,$5::jsonb)`,
    [oid(n + 100), customer, ref, options.legacy ? null : `sms:purchase:${n}`,
      JSON.stringify(options.untrusted ? {} : {trusted_principal_authorized:'true',trusted_principal_debit_amount:'100'})])
}
const confirmed = (n) => ({provider_response:'ACCESS_CANCEL',activation_id:`activation-${n}`})
const noActivation = (n) => ({kind:'OWNER_UNDELIVERED_NO_ACTIVATION',provider_response:'NO_ACTIVATION',probe_source:'daisysms_status',activation_id:`activation-${n}`,probed_at:new Date().toISOString()})

try {
  await db.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
    CREATE SCHEMA auth;
    CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$
      SELECT current_setting('request.jwt.claim.role', true) $$;
    CREATE TABLE public.profiles(id uuid PRIMARY KEY,is_admin boolean DEFAULT false,
      account_suspended boolean DEFAULT false,wallet_balance numeric DEFAULT 0);
    CREATE TABLE public.sms_orders(
      id uuid PRIMARY KEY,user_id uuid NOT NULL REFERENCES public.profiles(id),reference text UNIQUE,
      order_type text,provider text,status text,messages jsonb,price_ngn numeric,
      provider_request_id text,provider_order_id text,phone_number text,raw_phone_number text,
      created_at timestamptz,expires_at timestamptz,completed_at timestamptz,cancelled_at timestamptz,
      provider_payload jsonb,
      refunded_at timestamptz,refund_amount_ngn numeric,refund_reference text,last_provider_response jsonb);
    CREATE TABLE public.transactions(
      id uuid PRIMARY KEY,user_id uuid NOT NULL,type text,amount numeric,status text,
      currency text,balance_type text,reference text,idempotency_key text UNIQUE,
      metadata jsonb,created_at timestamptz DEFAULT now());
    INSERT INTO public.profiles(id,is_admin,wallet_balance) VALUES
      ('${customer}',false,0),('${owner}',true,0),('${other}',true,0);
  `)
  stage = 'link function'
  await db.exec(link)
  // The real wallet engine is independently protected and tested. This small
  // stub enforces its refund proof/idempotency contract, allowing this test to
  // exercise actual SQL transaction rollback and exactly-once order writes.
  await db.exec(`
    CREATE FUNCTION public.apply_wallet_transaction(
      p_user_id uuid,p_type text,p_amount numeric,p_reference text,p_description text,
      p_idempotency_key text,p_metadata jsonb,p_currency text,p_balance_type text,
      p_external_payment_id text,p_created_by uuid) RETURNS jsonb
    LANGUAGE plpgsql AS $$
    DECLARE d public.transactions%ROWTYPE; existing public.transactions%ROWTYPE;
    BEGIN
      IF current_setting('test.wallet_failure',true)='true' THEN
        RETURN jsonb_build_object('success',false,'code','WALLET_REJECTED');
      END IF;
      SELECT * INTO existing FROM public.transactions WHERE idempotency_key=p_idempotency_key;
      IF FOUND THEN RETURN jsonb_build_object('success',true,'idempotent_replay',true); END IF;
      SELECT * INTO d FROM public.transactions WHERE id=(p_metadata->>'source_debit_transaction_id')::uuid;
      IF NOT FOUND OR d.user_id<>p_user_id OR d.amount> -p_amount
        OR d.metadata->>'trusted_principal_authorized' IS DISTINCT FROM 'true'
        OR COALESCE((d.metadata->>'trusted_principal_debit_amount')::numeric,0)<p_amount
        OR NOT public.wallet_refund_links_debit(p_metadata,d.id,d.idempotency_key,d.metadata,d.reference)
      THEN RETURN jsonb_build_object('success',false,'code','UNTRUSTED_DEBIT'); END IF;
      INSERT INTO public.transactions(id,user_id,type,amount,status,currency,balance_type,
        reference,idempotency_key,metadata)
      VALUES(gen_random_uuid(),p_user_id,p_type,p_amount,'completed',p_currency,p_balance_type,
        p_reference,p_idempotency_key,p_metadata);
      UPDATE public.profiles SET wallet_balance=wallet_balance+p_amount WHERE id=p_user_id;
      RETURN jsonb_build_object('success',true);
    END $$;
  `)
  stage = 'migration'
  await db.exec(migration)
  await db.exec(readFileSync(new URL('supabase/migrations/20261123003000_sms_saved_no_balance_recovery.sql',root),'utf8'))
  await db.exec(readFileSync(new URL('supabase/migrations/20261203003000_sms_saved_decline_provider_identity.sql',root),'utf8'))

  await db.exec(`CREATE TABLE public.smm_orders(id uuid PRIMARY KEY,user_id uuid,reference text,external_order_id integer,status text,quantity integer,amount_ngn numeric,panel_response jsonb,created_at timestamptz,completed_at timestamptz,updated_at timestamptz);
  CREATE TABLE public.smm_delivery_observations(id uuid PRIMARY KEY,external_order_id integer,provider text,supplier_status text,snapshot jsonb,legacy_held boolean DEFAULT false,observed_at timestamptz DEFAULT now());`)
  await db.exec(readFileSync('supabase/migrations/20261203004000_verified_sms_smm_auto_refunds.sql','utf8'))
  await db.exec(readFileSync('supabase/migrations/20261204001000_sms_attempt_bound_recovery.sql','utf8'))
  const seedBoost=async(n,opts={})=>{
    await db.query(`INSERT INTO public.smm_orders VALUES($1,$2,$3,123,'processing',10,100,'{}',now()-interval '1 day',NULL,now())`,[oid(2000+n),customer,`SMM-TEST-${n}`]);
    await db.query(`INSERT INTO public.transactions(id,user_id,type,amount,status,currency,balance_type,reference,idempotency_key,metadata) VALUES($1,$2,'purchase',-100,'completed','NGN','wallet',$3,$4,$5::jsonb)`,[oid(3000+n),customer,`SMM-TEST-${n}`,`smm:purchase:${n}`,JSON.stringify(opts.untrusted?{}:{trusted_principal_authorized:'true',trusted_principal_debit_amount:'100'})]);
    await db.query(`INSERT INTO public.smm_delivery_observations VALUES($1,123,'lordofpanels',$2,$3::jsonb,$4,now())`,[oid(2000+n),opts.partial?'Partial':'Canceled',JSON.stringify({currency:'USD',charge:'0',remains:opts.partial?'3':'10',refund_review_required:true,...opts.snapshot}),!!opts.held]);
  }
  const refund=async n=>(await db.query('SELECT public.refund_smm_verified_delivery($1) result',[oid(2000+n)])).rows[0].result
  const totalRefunds=async n=>(await db.query(`SELECT count(*)::int n,coalesce(sum(amount),0) amount FROM public.transactions WHERE type='refund' AND reference=$1`,[`REFUND-SMM-TEST-${n}`])).rows[0]
  const balance=async()=>Number((await db.query('SELECT wallet_balance FROM public.profiles WHERE id=$1',[customer])).rows[0].wallet_balance)
  const grants=(await db.query(`SELECT has_function_privilege('anon','public.auto_refund_verified_orders(uuid[],uuid[])','EXECUTE') a,has_function_privilege('authenticated','public.refund_smm_verified_delivery(uuid)','EXECUTE') u,has_function_privilege('service_role','public.auto_refund_verified_orders(uuid[],uuid[])','EXECUTE') s`)).rows[0]
  assert.deepEqual(grants,{a:false,u:false,s:true});checks++
  await seedBoost(1);const originalBalance=await balance();let r=await refund(1);assert.equal(r.success,true);assert.equal(r.refund_amount_ngn,100)
  const replays=await Promise.all([refund(1),refund(1)]);assert.ok(replays.every(r=>r.idempotent_replay));assert.equal((await totalRefunds(1)).n,1);assert.equal(await balance(),originalBalance+100);checks++
  await seedBoost(2,{partial:true});r=await refund(2);assert.equal(r.refund_amount_ngn,30);assert.equal((await refund(2)).idempotent_replay,true);assert.equal((await totalRefunds(2)).n,1);checks++
  await db.query(`UPDATE public.smm_delivery_observations SET supplier_status='Canceled' WHERE id=$1`,[oid(2002)]);assert.equal((await refund(2)).code,'REFUND_LEDGER_REVIEW_REQUIRED');assert.equal((await totalRefunds(2)).n,1);checks++
  for(const [n,opts,code] of [[3,{partial:true,snapshot:{remains:'11'}},'PARTIAL_REVIEW_REQUIRED'],[4,{snapshot:{currency:'RUB'}},'CURRENCY_REVIEW_REQUIRED'],[5,{snapshot:{charge:'0.01'}},'SUPPLIER_CHARGE_REVIEW_REQUIRED'],[6,{held:true},'DELIVERY_REVIEW_REQUIRED'],[7,{untrusted:true},'FUNDING_REVIEW_REQUIRED']]){
   await seedBoost(n,opts);assert.equal((await refund(n)).code,code);assert.equal((await totalRefunds(n)).n,0);checks++
  }
  await seedBoost(8);await db.query(`UPDATE public.smm_delivery_observations SET observed_at=now()-interval '2 hours' WHERE id=$1`,[oid(2008)]);assert.equal((await refund(8)).code,'FRESH_DELIVERY_CHECK_REQUIRED');checks++
  await seedBoost(9);await db.query(`UPDATE public.smm_delivery_observations SET external_order_id=999 WHERE id=$1`,[oid(2009)]);assert.equal((await refund(9)).success,false);checks++
  await seedBoost(10);await db.query(`SET test.wallet_failure='true'`);await assert.rejects(()=>refund(10),/smm_wallet_refund_rejected/);assert.equal((await totalRefunds(10)).n,0);await db.query(`SET test.wallet_failure='false'`);checks++
  await seedBoost(11);await db.exec(`CREATE FUNCTION public.test_refund_quarantine() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN IF NEW.id='${oid(2011)}' THEN RAISE EXCEPTION 'LEGACY_FINANCIAL_OBLIGATION_QUARANTINED' USING ERRCODE='55000';END IF;RETURN NEW;END $$;CREATE TRIGGER test_guard BEFORE UPDATE ON public.smm_orders FOR EACH ROW EXECUTE FUNCTION public.test_refund_quarantine();`)
  const beforeFailure=await balance();await assert.rejects(()=>refund(11),/LEGACY_FINANCIAL_OBLIGATION_QUARANTINED/);assert.equal((await totalRefunds(11)).n,0);assert.equal(await balance(),beforeFailure);checks++
  await seed(50,{status:'processing',activation:null,phone:null});
  const stamp=(await db.query('SELECT created_at FROM public.sms_orders WHERE id=$1',[oid(50)])).rows[0].created_at
  const reply={provider:'herosms',attempt_id:'current-proof',action:'getNumber',body_complete:true,http_status:404,observed_at:new Date(new Date(stamp).getTime()+1000).toISOString(),body:JSON.stringify({title:'NO_NUMBERS',details:'Numbers Not Found. Try Later'})}
  await db.query(`UPDATE public.sms_orders SET last_provider_response=$2::jsonb WHERE id=$1`,[oid(50),JSON.stringify({allocation_reply:reply})]);
  await db.query(`UPDATE public.sms_orders SET provider_payload=provider_payload||$2::jsonb WHERE id=$1`,[oid(50),JSON.stringify({current_attempt:{attempt_id:'current-proof',provider:'herosms'}})]);
  const smsRefund=async n=>(await db.query('SELECT public.refund_sms_saved_rejection($1) result',[oid(n)])).rows[0].result
  assert.equal((await smsRefund(50)).refunded,true);assert.equal((await smsRefund(50)).idempotent_replay,true);checks++
  await seed(51,{status:'processing',activation:null,phone:null});await db.query(`UPDATE public.sms_orders SET last_provider_response=$2::jsonb WHERE id=$1`,[oid(51),JSON.stringify({allocation_reply:{...reply,body:JSON.stringify({title:'NO_NUMBERS',details:'Numbers Not Found. Try Later',activation_id:'possible-paid-receipt'})}})]);assert.equal((await smsRefund(51)).success,false);checks++
  await seed(52,{status:'processing',activation:null,phone:null});await db.query(`UPDATE public.sms_orders SET last_provider_response=$2::jsonb WHERE id=$1`,[oid(52),JSON.stringify({allocation_reply:{...reply,http_status:200,body:'Please try again later'}})]);assert.equal((await smsRefund(52)).success,false);checks++
  await seedBoost(12);await seedBoost(13,{held:true});
  const batch=(await db.query('SELECT public.auto_refund_verified_orders($1,$2) result',[[oid(50)],[oid(2012),oid(2013),oid(2011)]])).rows[0].result
  assert.equal(batch.refunds_issued,1);assert.equal(batch.idempotent_replays,1);assert.equal(batch.review_count,2);assert.equal((await totalRefunds(11)).n,0);assert.equal((await totalRefunds(12)).n,1);checks++
  const repeat=(await db.query('SELECT public.auto_refund_verified_orders($1,$2) result',[[],[oid(2012)]])).rows[0].result;assert.equal(repeat.refunds_issued,0);assert.equal(repeat.idempotent_replays,1);checks++
  await seedBoost(14);
  await db.query(`INSERT INTO public.transactions(id,user_id,type,amount,status,currency,balance_type,reference,idempotency_key,metadata) VALUES($1,$2,'refund',100,'completed','NGN','wallet','REFUND-SMM-TEST-14',$3,$4::jsonb)`,[oid(4014),customer,`smm:refund:${oid(2014)}:cancelled`,JSON.stringify({source_order_id:oid(2014),source_order_table:'smm_orders',original_reference:'SMM-TEST-14'})]);
  const beforeLegacy=await balance();assert.equal((await refund(14)).idempotent_replay,true);assert.equal((await totalRefunds(14)).n,1);assert.equal(await balance(),beforeLegacy);checks++
  await seedBoost(15);
  await db.query(`INSERT INTO public.transactions(id,user_id,type,amount,status,currency,balance_type,reference,idempotency_key,metadata) VALUES($1,$2,'refund',100,'completed','NGN','wallet','REFUND-SMM-TEST-15','conflicting-credit',$3::jsonb)`,[oid(4015),customer,JSON.stringify({source_debit_transaction_id:oid(3001)})]);
  assert.equal((await refund(15)).code,'REFUND_LEDGER_REVIEW_REQUIRED');assert.equal((await totalRefunds(15)).n,1);checks++
  await seed(56,{status:'processing',activation:null,phone:null});
  await db.query(`UPDATE public.sms_orders SET provider_payload=provider_payload||$2::jsonb,last_provider_response=$3::jsonb WHERE id=$1`,[oid(56),JSON.stringify({current_attempt:{attempt_id:'later-paid-request',provider:'getatext'}}),JSON.stringify({allocation_reply:reply,allocation_failure:{phase:'allocation',activation_id:'',response:'UNKNOWN'}})]);
  assert.equal((await smsRefund(56)).code,'LATEST_ATTEMPT_NOT_CONFIRMED');assert.equal((await rows(56)).refunded_at,null);checks++
  await seed(57,{status:'processing',activation:null,phone:null});
  const noSendStamp=(await db.query('SELECT created_at FROM public.sms_orders WHERE id=$1',[oid(57)])).rows[0].created_at;
  await db.query(`UPDATE public.sms_orders SET last_provider_response=$2::jsonb WHERE id=$1`,[oid(57),JSON.stringify({allocation_failure:{phase:'allocation',activation_id:'',response:'NO_MONEY',observed_at:new Date(new Date(noSendStamp).getTime()+1000).toISOString()}})]);
  assert.equal((await smsRefund(57)).refunded,true);checks++
  console.log(`Verified automatic refunds SQL: ${checks} proof, amount, replay, batch isolation, ownership grants and rollback scenarios passed`)
} catch(error){console.error(error.code||'',error.message);process.exitCode=1}finally{await db.close()}
