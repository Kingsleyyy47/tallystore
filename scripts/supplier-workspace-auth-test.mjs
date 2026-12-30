import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import {supplierFamily,previewPrice,plainText} from '../supabase/functions/_shared/supplier-workspace-model.mjs';
const source=readFileSync('supabase/functions/supplier-workspace/index.ts','utf8');
const without=source.replace(/^import[^\n]*\n/gm,'');
const compiled=ts.transpileModule(without,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText;
let state,handler;
const item={provider:'shopviaclone',scope:'global',item_key:'42',name:'Product',description:'Source',currency:'USD',cost:2,stock:5,observed_at:new Date().toISOString(),meta:{family:'accounts',native_key:'42'}};
function chain(table){let query={};const c={
 select(){return c},eq(k,v){query[k]=v;return c},is(){return c},not(){return c},like(){return c},ilike(){return c},order(){return c},limit(){return c},range(){return c},
 insert(){state.writes++;return c},upsert(){state.writes++;return c},update(){state.writes++;return c},
 single:async()=>({data:table==='profiles'?state.profile:table==='supplier_catalog_items'||table==='supplier_workspace_catalogue'?item:null,error:null}),
 maybeSingle:async()=>({data:table==='supplier_workspace_config'?{default_markup_percent:20}:null,error:null}),
 then(resolve,reject){return Promise.resolve({data:[],count:0,error:null}).then(resolve,reject)},
};return c}
const admin={auth:{getUser:async()=>({data:{user:state.signedIn?{id:'11111111-1111-4111-8111-111111111111'}:null},error:null})},from:chain,
 rpc:async(name,args)=>{state.rpc.push({name,args});return {data:{success:true,native_key:'22222222-2222-4222-8222-222222222222'},error:null}}};
const context={Request,Response,Headers,URL,AbortSignal,TextEncoder,Uint8Array,crypto,Date,JSON,Number,String,Object,Promise,Error,atob,setTimeout,clearTimeout,
 Deno:{env:{get:k=>k==='SUPABASE_URL'?'https://fixture.invalid':k==='SUPABASE_SERVICE_ROLE_KEY'?'test-service':k==='PROVIDER_CATALOG_SYNC_SECRET'?'test-cron-secret':'test-anon'},serve:fn=>handler=fn},
 createClient:()=>admin,fetch:async()=>new Response('{}',{status:401}),supplierFamily,previewPrice,plainText,
 workspaceExchangeRate:async()=>({rate:1500}),refreshWorkspaceCatalogue:async()=>{state.refreshes++;return {success:true,count:1}},
 providerBalances:async()=>{state.balanceReads++;return []},recentSupplierBalanceReports:async()=>({reports:[],available:true}),
 providerRead:async(_key,_ttl,load)=>load(),
};
vm.runInNewContext(compiled,context);
async function request(action,body={},authorization='Bearer test-user'){
 const response=await handler(new Request('https://fixture.invalid/functions/v1/supplier-workspace',{method:'POST',headers:{Authorization:authorization,'Content-Type':'application/json'},body:JSON.stringify({action,...body})}));return {status:response.status,body:await response.json()};
}
state={signedIn:false,profile:null,writes:0,rpc:[],refreshes:0,balanceReads:0};
assert.equal((await request('overview',{},'')).status,401);
state.signedIn=true;state.profile={is_admin:false,is_staff:false};assert.equal((await request('catalogue',{provider:'shopviaclone'})).status,403);
state.profile={is_staff:true,account_suspended:true};assert.equal((await request('overview')).status,403);
assert.equal(state.writes,0);assert.equal(state.rpc.length,0);assert.equal(state.balanceReads,0);
state.profile={is_staff:true,account_suspended:false};assert.equal((await request('overview')).status,200);
for(const action of ['import','settings','upload_image','save_order','toggle_import','refresh','set_stock_limit'])assert.equal((await request(action,{provider:'shopviaclone',actor:'forged-admin'})).status,403);
assert.equal(state.writes,0);assert.equal(state.refreshes,0);
assert.equal((await request('sync_due')).status,403);
state.profile={is_admin:true,account_suspended:false};
const quote=await request('preview',{provider:'shopviaclone',item_key:'42'});assert.equal(quote.status,200);assert.equal(quote.body.price_ngn,3600);
assert.equal((await request('import',{provider:'shopviaclone',item_key:'42',options:{name:'Store product'},observed_at:item.observed_at,expected_price_ngn:1})).status,409);
assert.equal(state.rpc.length,0);
assert.equal((await request('import',{provider:'shopviaclone',item_key:'42',options:{name:'Store product'},observed_at:'stale',expected_price_ngn:3600})).status,409);
const saved=await request('import',{provider:'shopviaclone',item_key:'42',options:{name:'Store product',category_id:'33333333-3333-4333-8333-333333333333'},observed_at:item.observed_at,expected_price_ngn:3600,actor:'forged-admin'});
assert.equal(saved.status,200);assert.equal(state.rpc[0].name,'import_supplier_workspace_item');assert.equal(state.rpc[0].args.p_actor,'11111111-1111-4111-8111-111111111111');assert.equal(state.rpc[0].args.p_price,3600);
assert.equal(state.writes,0);assert.ok(state.rpc.every(r=>['import_supplier_workspace_item','refresh_supplier_product_availability'].includes(r.name)));
assert.equal((await request('save_order',{ids:['not-a-uuid']})).status,400);
assert.equal((await request('upload_image',{mime:'image/svg+xml',base64:btoa('<svg/>')})).status,400);
assert.equal((await request('refresh',{provider:'shopviaclone'})).status,200);assert.equal(state.refreshes,1);
const stockUpdate=await request('set_stock_limit',{product_id:'22222222-2222-4222-8222-222222222222',remaining:2,revision:0,expected_remaining:null,actor:'forged-admin'});assert.equal(stockUpdate.status,200);assert.equal(state.rpc.at(-1).name,'set_product_sales_limit');assert.equal(state.rpc.at(-1).args.p_actor,'11111111-1111-4111-8111-111111111111');
assert.equal((await request('set_stock_limit',{product_id:'22222222-2222-4222-8222-222222222222',remaining:-1,revision:0,expected_remaining:null})).status,400);
console.log('Supplier workspace actual handler: authentication, suspended/customer denial, staff read-only access, admin-only writes, actor binding, price/version checks, image restrictions and no financial RPCs passed.');
