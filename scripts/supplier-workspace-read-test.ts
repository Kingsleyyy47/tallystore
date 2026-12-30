import {smsCatalogue} from '../supabase/functions/_shared/sms-provider-router.ts'
import {invalidateProviderRead} from '../supabase/functions/_shared/provider-read-cache.ts'
import {accountSupplierRead,accountSupplierBalance} from '../supabase/functions/_shared/account-supplier-read.ts'
import {BitrefillClient} from '../supabase/functions/_shared/bitrefill-client.ts'
const assert=(condition:unknown,message='assertion failed')=>{if(!condition)throw new Error(message)}
Deno.test('supplier inspection can read a disabled SMS account without enabling customer routing',async()=>{
 const names=['GETATEXT_API_KEY','DAISYSMS_API_KEY','DAISYSMS_IO_API_KEY','DAISYSMS_COM_API_KEY','DAISYSIM_API_KEY','HEROSMS_API_KEY','SMSACTIVATE_API_KEY','TEXTVERIFY_API_KEY','SMSBUS_API_KEY']
 const saved=names.map(n=>Deno.env.get(n)),original=globalThis.fetch;const paths:string[]=[]
 try{
  names.forEach(n=>Deno.env.delete(n));Deno.env.set('GETATEXT_API_KEY','synthetic-inspection');invalidateProviderRead('')
  globalThis.fetch=async(input,init)=>{
   const url=new URL(String(input));paths.push(url.pathname);assert((init?.method||'GET')==='GET','inspection cannot POST a purchase')
   return new Response(JSON.stringify(url.pathname.endsWith('/balance')?{balance:100,currency:'USD'}:{prices:[{api_name:'whatsapp',service_name:'WhatsApp',price:1,stock:7}]}),{headers:{'Content-Type':'application/json'}})
  }
  const admin={rpc:async()=>({data:{controls:{getatext:false},metrics:[],routing_strategy:'cheapest_funded'},error:null})}
  const normal=await smsCatalogue(true,admin,'US');assert(normal.products.length===0)
  const inspection=await smsCatalogue(true,admin,'US',{includeDisabled:true});assert(inspection.products.length===1)
  assert(inspection.products[0].offers[0].provider==='getatext');assert(inspection.products[0].routing?.selected_provider===null)
  assert((await smsCatalogue(true,admin,'US')).products.length===0,'inspection cannot populate a customer cache with disabled offers')
  assert(paths.every(path=>['/api/v1/prices-info','/api/v1/balance'].includes(path)))
 }finally{globalThis.fetch=original;names.forEach((name,index)=>saved[index]===undefined?Deno.env.delete(name):Deno.env.set(name,saved[index]!));invalidateProviderRead('')}
})
Deno.test('Bitrefill catalogue next links become bounded offsets on the fixed API host',async()=>{
 const original=globalThis.fetch;const urls:URL[]=[]
 try{
  globalThis.fetch=async(input,init)=>{const url=new URL(String(input));urls.push(url);assert(url.origin==='https://api.bitrefill.com');assert((init?.method||'GET')==='GET');return new Response(JSON.stringify({data:[],meta:{}}))}
  const client=new BitrefillClient({apiKey:'synthetic-catalogue-only'})
  await client.listProducts(100,'https://api.bitrefill.com/v2/products?start=50&limit=50')
  assert(urls[0].searchParams.get('limit')==='50');assert(urls[0].searchParams.get('start')==='50');assert(!urls[0].searchParams.has('cursor'))
  await client.searchProducts('Amazon',50,'100');assert(urls[1].searchParams.get('start')==='100');assert(urls[1].searchParams.get('q')==='Amazon')
 }finally{globalThis.fetch=original}
})
Deno.test('account supplier reads pin the host and never mislabel the money field as currency',async()=>{
 const key=Deno.env.get('SHOPVIACLONE_API_KEY'),currency=Deno.env.get('SHOPVIACLONE_CURRENCY'),original=globalThis.fetch
 try{
  Deno.env.set('SHOPVIACLONE_API_KEY','synthetic-profile-only');Deno.env.delete('SHOPVIACLONE_CURRENCY')
  globalThis.fetch=async(input,init)=>{
   const url=new URL(String(input));assert(url.hostname==='shopviaclone22.com');assert(url.searchParams.get('api_key')==='synthetic-profile-only');assert(init?.redirect==='error');assert((init?.method||'GET')==='GET')
   return new Response(JSON.stringify(url.pathname==='/api/profile.php'?{status:'success',data:{money:'12.50'}}:{categories:[]}))
  }
  await accountSupplierRead('shopviaclone','products')
  const balance=await accountSupplierBalance('shopviaclone');assert(balance.currency==='account units');assert(balance.available==='12.50');Deno.env.set('SHOPVIACLONE_CURRENCY','USD');assert((await accountSupplierBalance('shopviaclone')).currency==='USD')
 }finally{globalThis.fetch=original;if(key===undefined)Deno.env.delete('SHOPVIACLONE_API_KEY');else Deno.env.set('SHOPVIACLONE_API_KEY',key);if(currency===undefined)Deno.env.delete('SHOPVIACLONE_CURRENCY');else Deno.env.set('SHOPVIACLONE_CURRENCY',currency)}
})
