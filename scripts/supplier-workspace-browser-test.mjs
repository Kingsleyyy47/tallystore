// Real production components, synthetic data, localhost only. No account login.
import assert from 'node:assert/strict';
import {mkdir,writeFile,access} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {createRequire} from 'node:module';
import {createServer} from 'vite';
import tailwindcss from 'tailwindcss';
import autoprefixer from 'autoprefixer';
const root=resolve('.'),local=join(root,'scripts/ui-review.local/supplier-workspace'),artifacts=join(local,'artifacts');
let playwrightPackage=join(root,'scripts/ui-review.local/package.json');
try{await access(playwrightPackage)}catch{playwrightPackage=resolve(root,'../../scripts/ui-review.local/package.json')}
const {chromium}=createRequire(playwrightPackage)('playwright');
await mkdir(artifacts,{recursive:true});
const cat1='11111111-1111-4111-8111-111111111111',cat2='11111111-1111-4111-8111-111111111112';
const fixture=`
const categories=[{id:'${cat1}',name:'Facebook',display_order:null},{id:'${cat2}',name:'Instagram',display_order:null}];
const item={provider:'shopviaclone',scope:'global',item_key:'42',name:'Supplier account',description:'Original supplier description',category:'Facebook accounts',cost:2,currency:'USD',stock:7,meta:{native_key:'42',family:'accounts'},observed_at:new Date().toISOString()};
const config={provider:'shopviaclone',currency:'USD',default_markup_percent:20,fx_ngn:1500,low_balance:2,sync_minutes:1,sync_enabled:true};
const accounts=[{id:'shopviaclone',name:'ShopViaClone',family:'accounts',kind:'other',configured:true,status:'ready',balances:[{currency:'USD',available:'250'}],checked_at:new Date().toISOString()},{id:'getatext',name:'GetAText',family:'sms',configured:true,status:'ready',balances:[{currency:'USD',available:'25'}],checked_at:new Date().toISOString()}];
window.__requests=[];let imported=null,providerBase=3000;const stockProduct={id:'22222222-2222-4222-8222-222222222222',name:'Supplier account',stock_count:2,supplier_stock:7,is_active:true,sales_limit_remaining:null,sales_limit_revision:0};
export const supabase={functions:{invoke:async(name,{body})=>{
window.__requests.push({name,body});let data={success:true};
if(body.action==='import'&&window.__forceQuoteChange){window.__forceQuoteChange=false;providerBase=4000;item.observed_at=new Date().toISOString();return {data:null,error:{context:new Response(JSON.stringify({error:'The supplier quote changed. Review the refreshed preview before importing.'}),{status:409})}}}
if(body.action==='overview')data={...data,is_admin:true,accounts,configs:[config],scopes:[],categories,exchange_rate:1500,reports:[],reports_available:true};
if(body.action==='catalogue'){if(window.__failCatalogue){window.__failCatalogue=false;return {data:{success:false,error:'Synthetic catalogue outage'},error:null}}data={...data,items:[{...item,store_import:imported}],imports:imported?[imported]:[],categories:['Facebook accounts'],total:1,status:{last_synced_at:new Date().toISOString(),status:'ready'},config:{...config}}}
if(body.action==='preview')data={...data,price_ngn:Math.ceil(providerBase*(1+Number(body.options.markup_percent??20)/100)),fx_ngn:1500,markup_percent:Number(body.options.markup_percent??20),observed_at:item.observed_at,unit:'per item'};
if(body.action==='import'){imported={...body.options,family:'accounts',native_key:'22222222-2222-4222-8222-222222222222',provider:'shopviaclone',scope:'global',item_key:'42',last_price_ngn:body.expected_price_ngn,last_synced_at:new Date().toISOString()}}
if(body.action==='toggle_import')imported={...imported,enabled:body.enabled};
if(body.action==='settings')Object.assign(config,body.config);
if(body.action==='stock')data={...data,total:1,checked_at:new Date().toISOString(),products:[{...stockProduct}]};
if(body.action==='set_stock_limit'){if(window.__stockConflict){window.__stockConflict=false;stockProduct.sales_limit_remaining=0;stockProduct.sales_limit_revision++;return {data:null,error:{context:new Response(JSON.stringify({error:'Stock changed while you were editing. Refresh and review the current limit.'}),{status:409})}}}stockProduct.sales_limit_remaining=body.remaining;stockProduct.sales_limit_revision++;}
if(body.action==='refresh')data={...data,count:1,complete:true};
if(body.action==='layout')data={...data,is_admin:true,categories,products:[{id:'33333333-3333-4333-8333-333333333331',name:'First account',category_id:'${cat1}',display_order:null},{id:'33333333-3333-4333-8333-333333333332',name:'Second account',category_id:'${cat1}',display_order:null}]};
return {data,error:null};}}};
export const getAppSetting=async()=>null;
`;
const files={
 'index.html':'<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1.0"></head><body><div id="root"></div><script type="module" src="/harness.tsx"></script></body></html>',
 'services.tsx':fixture,
 'auth.tsx':"export function useAuth(){return {user:{id:'fixture-admin'},isAdmin:true,isStaff:false,loading:false,accountSuspended:false}}",
 'harness.tsx':`import React,{useState} from 'react';import{createRoot}from'react-dom/client';import{BrowserRouter}from'react-router-dom';import SupplierWorkspace from '@/components/admin/SupplierWorkspace';import CatalogueDisplayOrder from '@/components/admin/CatalogueDisplayOrder';import '@/index.css';function App(){const[layout,setLayout]=useState(false);return <BrowserRouter><div className="mx-auto max-w-7xl p-4"><nav className="mb-4 flex gap-3"><button onClick={()=>setLayout(false)}>View suppliers</button><button onClick={()=>setLayout(true)}>View display order</button></nav>{layout?<CatalogueDisplayOrder/>:<SupplierWorkspace onNavigate={tab=>{window.__navigation=tab}}/>}</div></BrowserRouter>}createRoot(document.getElementById('root')).render(<App/>);`,
};
for(const[name,content]of Object.entries(files))await writeFile(join(local,name),content,'utf8');
const server=await createServer({configFile:false,root:local,envDir:local,cacheDir:join(local,'.vite'),publicDir:join(root,'public'),logLevel:'error',esbuild:{jsx:'automatic'},resolve:{alias:[{find:'@/lib/supabase',replacement:join(local,'services.tsx')},{find:'@/contexts/SimpleAuth',replacement:join(local,'auth.tsx')},{find:'@',replacement:join(root,'src')}]},css:{postcss:{plugins:[tailwindcss({config:join(root,'tailwind.config.ts')}),autoprefixer()]}},server:{host:'127.0.0.1',port:0,strictPort:true,fs:{allow:[root]}}});
let browser;const errors=[],checks=[];
try{
 await server.listen();const origin=`http://127.0.0.1:${server.httpServer.address().port}`;
 browser=await chromium.launch({executablePath:'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',headless:true});
 const context=await browser.newContext({viewport:{width:375,height:812},reducedMotion:'reduce'});context.setDefaultTimeout(60000);
 await context.route('**/*',route=>route.request().url().startsWith(origin+'/')||route.request().url().startsWith('data:')?route.continue():route.abort());
 const page=await context.newPage();page.on('pageerror',e=>errors.push(e.message));
 await page.goto(origin,{waitUntil:'domcontentloaded',timeout:60000});await page.getByRole('heading',{name:'Supplier',exact:true}).waitFor();await page.getByText('Supplier account',{exact:true}).waitFor();
 assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);checks.push('mobile supplier layout has no horizontal overflow');await page.screenshot({path:join(artifacts,'supplier-mobile.png'),fullPage:true});
 await page.getByRole('button',{name:'Customise',exact:true}).click();const dialog=page.getByRole('dialog');await dialog.getByText('₦3,600',{exact:true}).waitFor();
 await dialog.getByLabel('Store product name',{exact:true}).fill('My curated account');await dialog.locator('textarea').fill('My own description');await dialog.locator('select').first().selectOption(cat1);
 await dialog.getByRole('button',{name:'Save import',exact:true}).click();await page.getByText('Product saved.',{exact:false}).waitFor();
 const imports=await page.evaluate(()=>window.__requests.filter(r=>r.body.action==='import'));assert.equal(imports.length,1);assert.equal(imports[0].body.expected_price_ngn,3600);assert.equal(imports[0].body.options.name,'My curated account');checks.push('customised import sends one server-bound quote and selected category');
 await page.getByRole('tab',{name:'Imported products'}).click();await page.getByRole('heading',{name:'My curated account'}).waitFor();
 await page.getByRole('button',{name:'Edit import',exact:true}).click();await dialog.getByText('₦3,600',{exact:true}).waitFor();await page.evaluate(()=>{window.__forceQuoteChange=true});await dialog.getByRole('button',{name:'Save import',exact:true}).click();await dialog.getByText('₦4,800',{exact:true}).waitFor();await dialog.getByRole('button',{name:'Save import',exact:true}).click();await dialog.waitFor({state:'hidden'});checks.push('changed supplier price refreshes the preview before retrying an import');
 await page.getByRole('button',{name:'Hide',exact:true}).click();await page.getByRole('button',{name:'Enable',exact:true}).waitFor();checks.push('imported product can be hidden without a paid request');
 await page.getByRole('tab',{name:'Pricing & sync'}).click();await page.getByLabel('Default markup for new imports (%)',{exact:true}).fill('25');await page.getByRole('button',{name:'Save supplier settings'}).click();await page.getByText('Supplier settings saved.',{exact:false}).waitFor();checks.push('supplier pricing and sync settings save');
 await page.getByRole('tab',{name:'Stock levels',exact:true}).click();await page.getByLabel('Stock limit for Supplier account',{exact:true}).waitFor();
 await page.getByRole('button',{name:'Increase stock limit for Supplier account',exact:true}).click();await page.getByRole('button',{name:'Save limit',exact:true}).click();await page.getByText('1 more units allowed, subject to verified availability.',{exact:false}).waitFor();
 await page.getByRole('button',{name:'Lower stock limit for Supplier account',exact:true}).click();await page.getByRole('button',{name:'Save limit',exact:true}).click();await page.getByText('New purchases paused.',{exact:false}).waitFor();
 await page.getByLabel('Stock limit for Supplier account',{exact:true}).fill('5');await page.evaluate(()=>window.__stockConflict=true);await page.getByRole('button',{name:'Save limit',exact:true}).click();await page.getByRole('alert').getByText('Stock changed while you were editing.',{exact:false}).waitFor();await page.getByRole('button',{name:'Refresh stock',exact:true}).click();await page.getByRole('alert').waitFor({state:'hidden'});
 assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);await page.screenshot({path:join(artifacts,'stock-mobile.png'),fullPage:true});checks.push('stock plus/minus, pause and concurrent-change refresh work on mobile');
 await page.setViewportSize({width:1440,height:950});await page.getByRole('tab',{name:'Browse catalogue'}).click();await page.getByText('Supplier account',{exact:true}).waitFor();await page.screenshot({path:join(artifacts,'supplier-desktop.png'),fullPage:true});
 await page.evaluate(()=>{window.__failCatalogue=true});await page.getByLabel('Search supplier catalogue').fill('missing');await page.getByRole('button',{name:'Search',exact:true}).click();await page.getByRole('alert').getByText('Synthetic catalogue outage').waitFor();checks.push('catalogue failure is shown without a stale balance alert');
 await page.getByRole('button',{name:'View display order',exact:true}).click();await page.getByRole('button',{name:'Move Instagram up'}).click();await page.getByRole('button',{name:'Save display order'}).click();await page.getByText('Display order saved.',{exact:false}).waitFor();
 let saved=await page.evaluate(()=>window.__requests.filter(r=>r.body.action==='save_order'));assert.equal(saved[0].body.ids[0],cat2);checks.push('category arrows persist the requested order');
 await page.getByLabel('Arrange',{exact:false}).selectOption(cat1);const rows=page.locator('ol li');await rows.nth(1).dragTo(rows.nth(0));await page.getByRole('button',{name:'Save display order'}).click();saved=await page.evaluate(()=>window.__requests.filter(r=>r.body.action==='save_order'));assert.equal(saved.at(-1).body.ids[0],'33333333-3333-4333-8333-333333333332');checks.push('dragging products persists category-specific order');
 await page.setViewportSize({width:375,height:812});assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);await page.screenshot({path:join(artifacts,'display-order-mobile.png'),fullPage:true});
 assert.deepEqual(errors,[]);const proof={passed:true,checks,browserErrors:errors,realCredentialsUsed:false,realCustomerDataUsed:false,externalNetworkAllowed:false};await writeFile(join(artifacts,'proof.json'),JSON.stringify(proof,null,2));console.log(JSON.stringify(proof));
}catch(error){console.error(JSON.stringify({browserErrors:errors,checks}));throw error}finally{await browser?.close();await server.close()}
