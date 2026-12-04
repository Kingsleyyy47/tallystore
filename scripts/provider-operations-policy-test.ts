import {rankedSmsOffers,smsRoutingState} from '../supabase/functions/_shared/sms-provider-policy.ts';
import {smsBuy,smsPurchasePreflight,smsCatalogue,smsStatus,smsCancel,smsReference,smsProvidersConfigured} from '../supabase/functions/_shared/sms-provider-router.ts';
import {providerBalances,parseAccountBalances} from '../supabase/functions/_shared/provider-balances.ts';
import {invalidateProviderRead} from '../supabase/functions/_shared/provider-read-cache.ts';
const assert=(value:unknown,message='Assertion failed')=>{if(!value)throw new Error(message)};
const equal=(a:unknown,b:unknown)=>assert(JSON.stringify(a)===JSON.stringify(b),`Expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
const rejects=async(task:()=>Promise<unknown>)=>{let failed=false;try{await task()}catch{failed=true}assert(failed)};
const json=(value:unknown,status=200)=>new Response(JSON.stringify(value),{status,headers:{'Content-Type':'application/json'}});
const health=(provider:string,product_key:string,delivered:number,failed:number,mean_delivery_ms=30000)=>({provider,product_key,accepted:delivered+failed,delivered,failed,mean_delivery_ms,no_stock:0,declined:0,unknown:0});
Deno.test('SMS routing selects cheapest eligible offers before delivery-score tie breakers',()=>{
  const offers=[{provider:'getatext',price:0.4},{provider:'daisysms_io',price:0.6}];
  const state={controls:{},metrics:[health('getatext','wa',20,0),health('daisysms_io','wa',5,10),health('getatext','go',2,10),health('daisysms_io','go',25,0)]};
  equal(rankedSmsOffers(offers,state,'wa')[0].provider,'getatext');equal(rankedSmsOffers(offers,state,'go')[0].provider,'getatext');
  equal(rankedSmsOffers(offers,{controls:{},metrics:[]},'wa')[0].provider,'getatext');
  equal(rankedSmsOffers(offers,{controls:{getatext:false},metrics:state.metrics},'wa')[0].provider,'daisysms_io');
  const circuit={...health('getatext','wa',25,0),circuit_until:new Date(Date.now()+60000).toISOString()};
  equal(rankedSmsOffers(offers,{controls:{},metrics:[circuit]},'wa')[0].provider,'daisysms_io');
  const speed={controls:{},metrics:[health('getatext','wa',25,0,240000),health('daisysms_io','wa',25,0,15000)]};
  equal(rankedSmsOffers(offers,speed,'wa')[0].provider,'getatext');
});
const keyNames=['HEROSMS_CURRENCY','GETATEXT_API_KEY','DAISYSMS_API_KEY','DAISYSMS_IO_API_KEY','DAISYSMS_COM_API_KEY','DAISYSMS_BASE_URL','DAISYSIM_API_KEY','HEROSMS_API_KEY','SMSACTIVATE_API_KEY','TEXTVERIFY_API_KEY','SMSBUS_API_KEY','LORDOFPANELS_API_KEY','SMM_PANEL_API_KEY','BULKFOLLOWS_API_KEY','BITREFILL_API_KEY','ISTAR_API_KEY','FRAGMENTAPI_API_KEY','KORAPAY_SECRET_KEY','NOWPAYMENTS_API_KEY','POCKETFI_SECRET_KEY','POCKETFI_PUBLIC_KEY','ERCASPAY_SECRET_KEY','SAGECLOUD_SECRET_KEY','MUABANVIA_API_KEY','SHOPCLONE_API_KEY','SHOPVIACLONE_API_KEY','ANTHROPIC_API_KEY'];
Deno.test('TextVerify can rejoin cheapest-first routing after a temporary availability circuit clears',()=>{
  const offers=[{provider:'textverify',price:0.4},{provider:'daisysms_io',price:0.6},{provider:'getatext',price:0.7}];
  const degraded={controls:{},metrics:[{...health('textverify','wa',2,30,240000),circuit_until:new Date(Date.now()+60000).toISOString()}]};
  equal(rankedSmsOffers(offers,degraded,'wa').some(offer=>offer.provider==='textverify'),false);
  const recovered={controls:{},metrics:[health('textverify','wa',300,0,1000)]};
  equal(rankedSmsOffers(offers,recovered,'wa')[0].provider,'textverify');
  equal(rankedSmsOffers(offers,{controls:{textverify:false},metrics:recovered.metrics},'wa').some(offer=>offer.provider==='textverify'),false);
});
Deno.test('US and international both automatically consider all matching active suppliers',()=>{
  const offers=[{provider:'herosms',price:0.4},{provider:'smsbus',price:0.6}];
  const state={controls:{},international_provider:'smsbus',metrics:[]};
  equal(rankedSmsOffers(offers,state,'c-CA~wa').map(offer=>offer.provider),['herosms','smsbus']);
  equal(rankedSmsOffers(offers,state,'wa').map(offer=>offer.provider),['herosms','smsbus']);
  equal(rankedSmsOffers(offers,{...state,international_provider:'herosms'},'c-CA~wa').map(offer=>offer.provider),['herosms','smsbus']);
  equal(rankedSmsOffers(offers,{...state,controls:{smsbus:false}},'c-CA~wa').map(offer=>offer.provider),['herosms']);
});
async function mock(keys:Record<string,string>,fetcher:typeof fetch,task:()=>Promise<void>){
  const saved=keyNames.map(key=>Deno.env.get(key)),original=globalThis.fetch;invalidateProviderRead('');
  keyNames.forEach(key=>Deno.env.delete(key));Object.entries(keys).forEach(([key,value])=>Deno.env.set(key,value));globalThis.fetch=fetcher;
  try{await task()}finally{globalThis.fetch=original;keyNames.forEach((key,i)=>saved[i]===undefined?Deno.env.delete(key):Deno.env.set(key,saved[i]!));invalidateProviderRead('')}
}
Deno.test('country/service cards group matching offers without combining variants, countries or supplier stock pools',async()=>{
  let disabled=false,paid=0;
  const admin={rpc:async(name:string)=>({data:name==='get_sms_provider_routing_state'?{controls:{smsbus:!disabled},metrics:[]}:true,error:null})};
  await mock({GETATEXT_API_KEY:'synthetic-getatext',SMSBUS_API_KEY:'synthetic-smsbus'},async(input)=>{
    const url=new URL(String(input));
    if(url.hostname==='getatext.com')return json({prices:[{api_name:'whatsapp',service_name:'WhatsApp',price:0.5,stock:3,multiple_sms:true},{api_name:'igthreads',service_name:'Instagram / Threads',price:0.7,stock:7,multiple_sms:true},{api_name:'instagram',service_name:'Instagram',price:0.6,stock:5,multiple_sms:false}]});
    if(url.pathname.endsWith('/list/countries'))return json({code:200,data:[{id:1,code:'us',title:'United States'},{id:7,code:'ca',title:'Canada'}]});
    if(url.pathname.endsWith('/list/projects'))return json({code:200,data:[{id:55,title:'WhatsApp'}]});
    if(url.pathname.endsWith('/list/prices'))return json({code:200,data:[{project_id:55,cost:0.3,total_count:2}]});
    paid++;throw new Error('No paid request expected');
  },async()=>{
    const us=await smsCatalogue(true,admin,'US'),wa=us.products.find(product=>product.code==='wa')!;
    equal(wa.offers.length,2);equal(wa.count,2);equal(wa.priceUsd,0.3);
    assert(us.products.some(product=>product.name==='Instagram / Threads'));assert(us.products.some(product=>product.name==='Instagram'));
    const canada=await smsCatalogue(true,admin,'CA');equal(canada.products.length,1);equal(canada.products[0].code,'c-CA~wa');equal(canada.products[0].offers.map(offer=>offer.provider),['smsbus']);
    disabled=true;await rejects(()=>smsBuy('c-CA~wa',1,admin));equal(paid,0);
  });
});
Deno.test('disabled SMS provider is excluded at purchase even with a warm catalogue; accepted status remains pinned',async()=>{
  let enabled=true;const paid:string[]=[],events:any[]=[];
  const admin={rpc:async(name:string,args:any)=>{
    if(name==='get_sms_provider_routing_state')return {data:{controls:{daisysms_io:enabled},metrics:[]},error:null};
    equal(name,'record_sms_provider_delivery');events.push(args);return {data:true,error:null};
  }};
  await mock({GETATEXT_API_KEY:'synthetic-getatext',DAISYSMS_IO_API_KEY:'synthetic-daisy'},async(input,init={})=>{
    const url=new URL(String(input));
    if(url.hostname==='daisysms.io'){
      const action=url.searchParams.get('action');
      if(action==='getPricesVerification')return json({wa:{187:{price:0.4,count:10}}});
      if(action==='getStatus')return new Response('STATUS_OK:123456');
      paid.push('daisysms_io');return new Response('ACCESS_NUMBER:1:15550000001',{headers:{'X-Price':'0.4'}});
    }
    if(url.pathname.endsWith('prices-info'))return json({status:'success',errors:null,prices:[{api_name:'whatsapp',service_name:'WhatsApp',price:0.6,stock:10,multiple_sms:true}]});
    paid.push('getatext');return json({id:123,number:'15550000001',price:'0.6',status:'success'},201);
  },async()=>{
    equal((await smsCatalogue(true,admin)).products.find(row=>row.code==='wa')?.offers.length,2);
    enabled=false;const receipt=await smsBuy('wa',1,admin);equal(paid,['getatext']);assert(receipt.activationId.includes('getatext'));
    equal(await smsStatus('p1:daisysms_io:1',12000,admin),{status:'ok',code:'123456'});
    assert(events.some(event=>event.p_kind==='accepted'));assert(events.some(event=>event.p_kind==='delivered'&&event.p_provider==='daisysms_io'));
  });
});
Deno.test('a policy read failure stops allocation and uncertain supplier replies never send a second purchase',async()=>{
  let purchases=0;
  await mock({GETATEXT_API_KEY:'synthetic-getatext'},async(input)=>{
    const url=new URL(String(input));
    if(url.pathname.endsWith('prices-info'))return json({prices:[{api_name:'whatsapp',service_name:'WhatsApp',price:0.5,stock:1}]});
    purchases++;return new Response('MALFORMED_PRIVATE_REPLY');
  },async()=>{
    await rejects(()=>smsBuy('wa',1,{rpc:async()=>({data:null,error:{code:'OFFLINE'}})}));equal(purchases,0);
    const events:any[]=[];const admin={rpc:async(name:string,args:any)=>{if(name==='get_sms_provider_routing_state')return {data:{controls:{},metrics:[]},error:null};events.push(args);return {data:true,error:null}}};
    await rejects(()=>smsBuy('wa',1,admin));equal(purchases,1);equal(events.at(-1).p_kind,'unknown');
  });
});
Deno.test('provider balances preserve zero and native currencies, cache reads, and never expose API credentials',async()=>{
  let calls=0;const secret='synthetic-account-key-never-return';
  await mock({GETATEXT_API_KEY:secret},async(input,init={})=>{
    calls++;assert(String(input).endsWith('/balance'));equal((init.headers as Record<string,string>).Auth,secret);
    return json({status:'success',balance:'0.00',api_key:secret});
  },async()=>{
    const first=await providerBalances(),second=await providerBalances();equal(calls,1);
    const account=first.find(row=>row.id==='getatext')!;equal(account.status,'ready');equal(account.balances,[{currency:'USD',available:'0.00'}]);
    assert(!JSON.stringify([first,second]).includes(secret));
  });
  equal(parseAccountBalances({data:{USD:{available_balance:'12.3456',pending_balance:'1'},TON:{amount:'0.123456789'}}}),[{currency:'USD',available:'12.3456',pending:'1'},{currency:'TON',available:'0.123456789'}]);
  equal(parseAccountBalances({btc:{amount:'0.5',pendingAmount:'0.1'}}),[{currency:'BTC',available:'0.5',pending:'0.1'}]);
});
Deno.test('provider access errors show unavailable balances instead of invented zero balances',async()=>{
  await mock({GETATEXT_API_KEY:'synthetic-getatext'},async()=>json({error:'denied'},403),async()=>{
    const account=(await providerBalances()).find(row=>row.id==='getatext')!;equal(account.status,'blocked');equal(account.balances,[]);
  });
});
Deno.test('store DaisySim account is one SMSBus connection without a duplicate account or cross-domain key reuse',async()=>{
  const requests:string[]=[];
  await mock({SMSBUS_API_KEY:'synthetic-store-daisysim-account'},async(input)=>{
    const url=new URL(String(input));requests.push(url.hostname);
    equal(url.hostname,'sms-bus.com');equal(url.pathname,'/api/control/get/balance');
    return json({code:200,data:{balance:'12.50',frozen:'0'}});
  },async()=>{
    equal(smsProvidersConfigured(),['smsbus']);
    const accounts=await providerBalances();
    assert(!accounts.some(account=>account.id==='daisysim'));
    const account=accounts.find(account=>account.id==='smsbus')!;
    equal(account.name,'DaisySim / SMSBus');equal(account.status,'ready');equal(requests,['sms-bus.com']);
  });
});
Deno.test('PocketFi, ErcasPay and Anthropic are absent from the balance panel and cause no balance calls',async()=>{
  let calls=0;
  await mock({POCKETFI_PUBLIC_KEY:'synthetic-pocket',ERCASPAY_SECRET_KEY:'synthetic-ercas',ANTHROPIC_API_KEY:'synthetic-anthropic'},async()=>{calls++;throw new Error('No hidden provider read expected')},async()=>{
    const accounts=await providerBalances();assert(!accounts.some(account=>['pocketfi','ercaspay','anthropic'].includes(account.id)));equal(calls,0);
  });
});
Deno.test('each card selects the cheapest affordable provider, skips depleted accounts, refreshes before allocation and never retries an unknown purchase',async()=>{
  let getFunds=0,daisyFunds=1,unknown=false;const paid:string[]=[];
  const admin={rpc:async(name:string)=>({data:name==='get_sms_provider_routing_state'?{controls:{},routing_strategy:'cheapest_funded',metrics:[]}:true,error:null})};
  await mock({GETATEXT_API_KEY:'synthetic-getatext',DAISYSMS_IO_API_KEY:'synthetic-daisy'},async(input)=>{
    const url=new URL(String(input));
    if(url.hostname==='daisysms.io'){
      const action=url.searchParams.get('action');
      if(action==='getBalance')return new Response(`ACCESS_BALANCE:${daisyFunds}`);
      if(action==='getPricesVerification')return json({wa:{187:{price:0.4,count:10}}});
      paid.push('daisysms_io');return new Response('ACCESS_NUMBER:1:15550000001',{headers:{'X-Price':'0.4'}});
    }
    if(url.pathname.endsWith('/balance'))return json({status:'success',balance:String(getFunds)});
    if(url.pathname.endsWith('/prices-info'))return json({prices:[{api_name:'whatsapp',service_name:'WhatsApp',price:0.2,stock:2,multiple_sms:true}]});
    paid.push('getatext');return unknown?new Response('UNRECOGNIZED_PAID_OUTCOME'):json({id:2,number:'15550000002',price:'0.2'},201);
  },async()=>{
    let product=(await smsCatalogue(true,admin)).products.find(product=>product.code==='wa')!;equal(product.priceUsd,0.4);equal(product.count,10);equal(product.routing?.selected_provider,'daisysms_io');
    await smsBuy('wa',0.4,admin);equal(paid,['daisysms_io']);
    daisyFunds=0;await rejects(()=>smsBuy('wa',0.4,admin));equal(paid,['daisysms_io']);
    getFunds=1;daisyFunds=1;invalidateProviderRead('provider-balance:');
    product=(await smsCatalogue(false,admin)).products.find(product=>product.code==='wa')!;equal(product.priceUsd,0.2);equal(product.count,2);equal(product.routing?.selected_provider,'getatext');
    await smsBuy('wa',0.2,admin);equal(paid,['daisysms_io','getatext']);
    unknown=true;await rejects(()=>smsBuy('wa',0.4,admin));equal(paid,['daisysms_io','getatext','getatext']);
  });
});

Deno.test('purchase preflight refreshes depleted balances and stock before any paid request',async()=>{
  let balance=1,stock=2,paid=0;
  const admin={rpc:async(name:string)=>({data:name==='get_sms_provider_routing_state'?{controls:{},routing_strategy:'cheapest_funded',metrics:[]}:true,error:null})};
  await mock({GETATEXT_API_KEY:'synthetic-getatext'},async(input)=>{
    const url=new URL(String(input));
    if(url.pathname.endsWith('/balance'))return json({status:'success',balance:String(balance)});
    if(url.pathname.endsWith('/prices-info'))return json({prices:[{api_name:'whatsapp',service_name:'WhatsApp',price:0.2,stock}]});
    paid++;throw new Error('Preflight must never purchase');
  },async()=>{
    await smsCatalogue(true,admin);balance=0;
    await rejects(()=>smsPurchasePreflight('wa',0.2,admin));equal(paid,0);
    balance=1;await smsPurchasePreflight('wa',0.2,admin);equal(paid,0);
    stock=0;await rejects(()=>smsPurchasePreflight('wa',0.2,admin));equal(paid,0);
    stock=2;await rejects(()=>smsPurchasePreflight('wa',0.1,admin));equal(paid,0);
  });
});
Deno.test('exact HTTP402 no-balance rejection permits matching fallback; ambiguous payment errors do not',async()=>{
  let ambiguous=false;const paid:string[]=[];
  await mock({DAISYSMS_IO_API_KEY:'synthetic-daisy',GETATEXT_API_KEY:'synthetic-getatext'},async(input)=>{
    const url=new URL(String(input));
    if(url.hostname==='daisysms.io'){
      if(url.searchParams.get('action')==='getPricesVerification')return json({wa:{187:{price:0.2,count:2}}});
      paid.push('daisy');return json({title:'NO_BALANCE',details:'Payment Required',...(ambiguous?{activation_id:'possibly-paid'}:{})},402);
    }
    if(url.pathname.endsWith('/prices-info'))return json({prices:[{api_name:'whatsapp',service_name:'WhatsApp',price:0.3,stock:2}]});
    paid.push('getatext');return json({id:2,number:'15550000002',price:'0.3'},201);
  },async()=>{
    await smsBuy('wa',0.3);equal(paid,['daisy','getatext']);
    ambiguous=true;await rejects(()=>smsBuy('wa',0.3));equal(paid,['daisy','getatext','daisy']);
  });
});

Deno.test('exact HeroSMS HTTP404 no-number rejection falls back, while extra receipt fields stop another paid send',async()=>{
 let ambiguous=false;const paid:string[]=[];const replies:any[]=[];
 await mock({HEROSMS_API_KEY:'synthetic-hero',HEROSMS_CURRENCY:'USD',DAISYSMS_IO_API_KEY:'synthetic-daisy'},async(input)=>{
  const u=new URL(String(input));const action=u.searchParams.get('action');
  if(u.hostname==='daisysms.io'){
   if(action==='getPricesVerification')return json({wa:{187:{price:0.3,count:4}}});
   paid.push('daisy');return new Response('ACCESS_NUMBER:1:15550000001',{headers:{'X-Price':'0.3'}});
  }
  if(action==='getCountries')return json([{id:187,eng:'United States'}]);
  if(action==='getServicesList')return json({services:[{code:'wa',name:'WhatsApp'}]});
  if(action==='getPrices')return json({'187':{wa:{cost:0.2,count:3}}});
  paid.push('hero');return json({title:'NO_NUMBERS',details:'Numbers Not Found. Try Later',...(ambiguous?{activationId:'possible-receipt'}:{})},404);
 },async()=>{
  await smsBuy('wa',0.3,undefined,async reply=>{replies.push(reply)});equal(paid,['hero','daisy']);equal(replies[0].provider,'herosms');
  ambiguous=true;await rejects(()=>smsBuy('wa',0.3));equal(paid,['hero','daisy','hero']);
 });
});

Deno.test('SMS fallback journals every paid send, binds each response, and stops when the second outcome is unknown',async()=>{
 const events:any[]=[];let uncertain=false;const paid:string[]=[];
 await mock({DAISYSMS_IO_API_KEY:'synthetic-daisy',GETATEXT_API_KEY:'synthetic-getatext'},async(input)=>{
  const u=new URL(String(input));
  if(u.hostname==='daisysms.io'){
   if(u.searchParams.get('action')==='getPricesVerification')return json({wa:{187:{price:0.2,count:3}}});
   paid.push('daisy');events.push('send:daisy');return new Response('NO_NUMBERS');
  }
  if(u.pathname.endsWith('/prices-info'))return json({prices:[{api_name:'whatsapp',service_name:'WhatsApp',price:0.3,stock:3}]});
  paid.push('getatext');events.push('send:getatext');if(uncertain)throw new Error('lost response');return json({id:42,number:'15550000001',price:'0.3'},201);
 },async()=>{
  const attempts:any[]=[],replies:any[]=[];
  await smsBuy('wa',0.3,undefined,async reply=>{replies.push(reply)},async attempt=>{attempts.push(attempt);events.push('journal:'+attempt.provider)});
  equal(paid,['daisy','getatext']);assert(attempts[0].attempt_id!==attempts[1].attempt_id);equal(replies.map(r=>r.attempt_id),attempts.map(a=>a.attempt_id));
  equal(events,['journal:daisysms_io','send:daisy','journal:getatext','send:getatext']);
  uncertain=true;await rejects(()=>smsBuy('wa',0.3,undefined,async()=>{},async()=>{}));equal(paid,['daisy','getatext','daisy','getatext']);
  const before=paid.length;await rejects(()=>smsBuy('wa',0.3,undefined,undefined,async()=>{throw new Error('journal unavailable')}));equal(paid.length,before);
 });
});
Deno.test('explicit local SMS service or key refusals fall back while ambiguous replies remain final',async()=>{
 for(const reply of ['BAD_SERVICE','BAD_KEY','TOO_MANY_ACTIVE_RENTALS']){
  const paid:string[]=[];
  await mock({DAISYSMS_IO_API_KEY:'synthetic-daisy',GETATEXT_API_KEY:'synthetic-getatext'},async(input)=>{
   const u=new URL(String(input));if(u.hostname==='daisysms.io'){if(u.searchParams.get('action')==='getPricesVerification')return json({wa:{187:{price:0.2,count:3}}});paid.push('daisy');return new Response(reply)}
   if(u.pathname.endsWith('/prices-info'))return json({prices:[{api_name:'whatsapp',service_name:'WhatsApp',price:0.3,stock:3}]});paid.push('getatext');return json({id:2,number:'15550000002',price:'0.3'},201);
  },async()=>{await smsBuy('wa',0.3);equal(paid,['daisy','getatext'])});
 }
});

Deno.test('GetAText code polling uses verified compatible endpoint and shares cache across timeout budgets',async()=>{
 let reads=0;
 await mock({GETATEXT_API_KEY:'synthetic-getatext'},async input=>{
  const u=new URL(String(input));equal(u.pathname,'/stubs/handler_api.php');equal(u.searchParams.get('action'),'getStatus');reads++;return new Response('STATUS_OK:123456');
 },async()=>{const ref=smsReference('getatext','111');equal(await smsStatus(ref,3000),{status:'ok',code:'123456'});equal(await smsStatus(ref,12000),{status:'ok',code:'123456'});equal(reads,1)});
});
Deno.test('GetAText handler expiry alone never authorizes a refund; explicit REST cancellation does',async()=>{
 let restStatus='expired';const paths:string[]=[];
 await mock({GETATEXT_API_KEY:'synthetic-getatext'},async input=>{
  const u=new URL(String(input));paths.push(u.pathname);return u.pathname==='/stubs/handler_api.php'?new Response('STATUS_CANCEL'):json({status:restStatus,code:null,codes:[],errors:null});
 },async()=>{const ref=smsReference('getatext','222');await rejects(()=>smsStatus(ref));restStatus='cancelled';equal(await smsStatus(ref),{status:'cancelled'});equal(paths,['/stubs/handler_api.php','/api/v1/rental-status','/stubs/handler_api.php','/api/v1/rental-status'])});
});
Deno.test('confirmed customer cancellation updates pinned supplier telemetry without another paid send',async()=>{
 const events:any[]=[];const admin={rpc:async(name:string,args:any)=>{equal(name,'record_sms_provider_delivery');events.push(args);return {data:true,error:null}}};
 await mock({GETATEXT_API_KEY:'synthetic-getatext'},async input=>{equal(new URL(String(input)).pathname,'/api/v1/cancel-rental');return json({status:'cancelled'})},async()=>{
  const ref=smsReference('getatext','333');equal((await smsCancel(ref,admin)).cancelled,true);equal(events.length,1);equal(events[0].p_provider,'getatext');equal(events[0].p_kind,'cancelled');equal(events[0].p_activation_ref,ref);
 });
});

Deno.test('GetAText documented account/service/maintenance refusals advance, but contradictory allocation fields stop fallback',async()=>{
 for(const [status,errors] of [[403,'Wrong Api Key or User is restricted'],[404,'Service not found'],[503,'Service is under maintenance']] as const){
  let ambiguous=false;const paid:string[]=[];
  await mock({GETATEXT_API_KEY:'synthetic-getatext',DAISYSMS_IO_API_KEY:'synthetic-daisy'},async input=>{
   const u=new URL(String(input));if(u.hostname==='daisysms.io'){if(u.searchParams.get('action')==='getPricesVerification')return json({wa:{187:{price:0.3,count:3}}});paid.push('daisy');return new Response('ACCESS_NUMBER:1:15550000001',{headers:{'X-Price':'0.3'}})}
   if(u.pathname.endsWith('/prices-info'))return json({prices:[{api_name:'whatsapp',service_name:'WhatsApp',price:0.2,stock:3}]});paid.push('getatext');return json({errors,...(ambiguous?{id:42}: {})},status);
  },async()=>{await smsBuy('wa',0.3);equal(paid,['getatext','daisy']);ambiguous=true;await rejects(()=>smsBuy('wa',0.3));equal(paid,['getatext','daisy','getatext'])});
 }
});
Deno.test('SMSBus documented stock, pending-limit and account refusals advance, while receipt-bearing errors stop',async()=>{
 for(const code of [50002,50104,50201,50208,50214,401]){
  let ambiguous=false;const paid:string[]=[];
  await mock({SMSBUS_API_KEY:'synthetic-bus',GETATEXT_API_KEY:'synthetic-getatext'},async input=>{
   const u=new URL(String(input));if(u.hostname==='getatext.com'){if(u.pathname.endsWith('/prices-info'))return json({prices:[{api_name:'whatsapp',service_name:'WhatsApp',price:0.3,stock:3}]});paid.push('getatext');return json({id:42,number:'15550000001',price:0.3},201)}
   if(u.pathname.endsWith('/list/countries'))return json({code:200,data:[{id:5,code:'us',title:'United States'}]});
   if(u.pathname.endsWith('/list/projects'))return json({code:200,data:[{id:55,title:'WhatsApp'}]});
   if(u.pathname.endsWith('/list/prices'))return json({code:200,data:[{project_id:55,cost:0.2,total_count:2}]});
   paid.push('smsbus');return json({code,message:'Documented refusal',...(ambiguous?{data:{request_id:4,number:'15550000004'}}:{})});
  },async()=>{await smsBuy('wa',0.3);equal(paid,['smsbus','getatext']);ambiguous=true;await rejects(()=>smsBuy('wa',0.3));equal(paid,['smsbus','getatext','smsbus'])});
 }
});
