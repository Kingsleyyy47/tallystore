import assert from 'node:assert/strict';
import ts from 'typescript';import vm from 'node:vm';import {readFileSync} from 'node:fs';
const text=readFileSync('supabase/functions/telegram-stars/index.ts','utf8');const ast=ts.createSourceFile('handler.ts',text,ts.ScriptTarget.ES2022,true);
const fn=ast.statements.find(n=>ts.isFunctionDeclaration(n)&&n.name?.text==='handleCreateStarsOrder');
const js=ts.transpileModule(fn.getText(ast),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.None}}).outputText;
const id='11111111-1111-4111-8111-111111111111';class FragmentDefinitiveDecline extends Error{constructor(code){super(code);this.code=code}}
function fixture(options={}){
 const events=[],orders=[];let debit=0,paid=0,refunds=0;
 const admin={from(table){let mode='read',update,pred=[];return{select(){return this},eq(k,v){pred.push([k,v]);return this},is(){return this},in(){return this},async limit(){return {data:[],error:null}},async maybeSingle(){return {data:table==='telegram_orders'?orders.find(o=>pred.every(([k,v])=>o[k]===v))||null:null,error:null}},
 insert(data){mode='insert';orders.push({id,user_id:'customer',...data});events.push('insert');return this},update(data){mode='update';update=data;return this},async single(){return {data:orders.at(-1),error:null}},then(resolve){if(mode==='update')Object.assign(orders.at(-1),update);return Promise.resolve({error:null}).then(resolve)}}},
 async rpc(name){assert.equal(name,'begin_fragment_dispatch');assert.equal(debit,1);events.push('journal');return {data:{success:true},error:null}}};
 const globals={Date,Number,String,Error,FragmentDefinitiveDecline,Request,
 getWalletRequestForensics:async()=>({}),normalizeIdempotencyKey:x=>x,
 getStarPricingConfig:async()=>({wallet_type:'USDT',cost_per_star_usdt:0.02}),calculateStarPriceNgn:()=>1000,
 assertPurchasingCustomer:async()=>{},assertNoUnresolvedFragmentOrder:async()=>{},
 verifyFragmentCheckout:async()=>{events.push('preflight');if(options.preflight)throw new Error('recipient/balance unavailable')},
 deductWallet:async()=>{events.push('debit');if(options.debit)throw new Error('unfunded');debit++},
 istarPost:async(path,body,key)=>{assert.equal(key,id);assert.equal(path,'/orders/star');assert.equal(body.recipient_hash,'opaque+/=hash');events.push('paid');paid++;if(options.unknown)throw new Error('timeout');if(options.declined)throw new FragmentDefinitiveDecline('NO_BALANCE');return {order_id:'provider-1',amount:1,status:'pending'}},
 applyFragmentRead:async(_a,order,_raw,source)=>{assert.equal(source,'create');events.push('persist');Object.assign(order,{status:'processing',istar_order_id:'provider-1'})},
 refundFragmentDecline:async()=>{refunds++;Object.assign(orders.at(-1),{status:'failed',refunded_at:new Date().toISOString()})},
 publicTelegramOrder:o=>o,json:(body,status=200)=>({body,status})};
 const handle=vm.runInNewContext(js+';handleCreateStarsOrder',globals);
 return{events,orders,counts:()=>({debit,paid,refunds}),invoke:()=>handle(admin,'customer',{idempotency_key:'logical-order',username:'alexdev',recipient_hash:'opaque+/=hash',quantity:50},new Request('https://store.invalid'))};
}
{
 const f=fixture();assert.equal((await f.invoke()).body.success,true);assert.deepEqual(f.events,['preflight','insert','debit','journal','paid','persist']);assert.deepEqual(f.counts(),{debit:1,paid:1,refunds:0});await f.invoke();assert.equal(f.counts().paid,1);
}
for(const options of [{preflight:true},{debit:true}]){const f=fixture(options);await assert.rejects(f.invoke());assert.equal(f.counts().paid,0);assert.equal(f.counts().refunds,0)}
{const f=fixture({unknown:true});const r=await f.invoke();assert.equal(r.status,202);assert.equal(f.counts().refunds,0);await f.invoke();assert.equal(f.counts().paid,1)}
{const f=fixture({declined:true});const r=await f.invoke();assert.equal(r.body.code,'TELEGRAM_PURCHASE_REFUNDED');assert.equal(f.counts().refunds,1);await f.invoke();assert.equal(f.counts().paid,1);assert.equal(f.counts().refunds,1)}
console.log('Actual Fragment checkout: fresh recipient/funds before debit, durable UUID before send, acceptance persisted, replay without a new debit, explicit rejection refund and unknown outcome hold passed');
