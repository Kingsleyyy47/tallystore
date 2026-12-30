import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {PGlite} from '@electric-sql/pglite'
import ts from 'typescript'
const availability={}
new Function('exports',ts.transpileModule(readFileSync('src/lib/productAvailability.ts','utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText)(availability)
const customerProduct={is_active:true,price:100,is_sellable:true,availability_status:'UNLIMITED',stock_count:0,sales_limit_remaining:1}
assert.equal(availability.isCustomerSellableProduct(customerProduct),true)
assert.equal(availability.isCustomerSellableProduct({...customerProduct,sales_limit_remaining:0}),false)
assert.equal(availability.canAutoFulfillProduct({...customerProduct,sales_limit_remaining:0}),false)
assert.equal(availability.isCustomerSellableProduct({...customerProduct,is_sellable:false,sales_limit_remaining:100}),false)
const db=new PGlite()
const userId='10000000-0000-4000-8000-000000000001',productId='20000000-0000-4000-8000-000000000001',localId='30000000-0000-4000-8000-000000000001',owner='10000000-0000-4000-8000-000000000099'
const scaffold=readFileSync('scripts/catalog/supplier-purchase-journal-pglite-test.mjs','utf8').match(/await db\.exec\(`([\s\S]*?)`\)/)[1].replaceAll('${userId}',userId).replaceAll('${productId}',productId).replaceAll('${localId}',localId)
const migration=name=>readFileSync(`supabase/migrations/${name}.sql`,'utf8')
async function call(name,args){return (await db.query(`SELECT public.${name}(${args.map((_,i)=>`$${i+1}`).join(',')}) result`,args)).rows[0].result}
const stock=async()=>(await db.query('SELECT sales_limit_remaining,sales_limit_revision,stock_count FROM product_groups WHERE id=$1',[productId])).rows[0]
async function setLimit(value,actor=owner){const s=await stock();return call('set_product_sales_limit',[actor,productId,value,s.sales_limit_revision,s.sales_limit_remaining])}
const authorize=(key,quantity=2)=>call('authorize_supplier_product_purchase',[userId,productId,quantity,quantity*100,key,JSON.stringify({supplier_configured_providers:['muabanvia']}),1])
try{
 await db.exec(scaffold)
 await db.exec(migration('20260919028000_migrate_product_purchase_reserve_capture'))
 await db.exec(migration('20261005002000_supplier_purchase_journal'))
 await db.exec(migration('20261005003000_authoritative_inventory_projection'))
 await db.exec(migration('20261005017000_supplier_paid_send_readiness'))
 await db.exec(`CREATE TABLE public.supplier_workspace_audit(actor uuid,action text,target text);INSERT INTO profiles(id,is_admin) VALUES('${owner}',true)`)
 await db.exec(migration('20261230006000_product_sales_limits'))
 await call('refresh_supplier_product_availability',[productId,true])
 await assert.rejects(setLimit(3,userId),/admin_required/)
 await assert.rejects(setLimit(-1),/invalid_sales_limit/)
 await setLimit(2)
 // Two queued purchase requests compete for one allowance; only one gets a hold.
 const orders=await Promise.all([authorize('sales-limit-first-order'),authorize('sales-limit-other-order')])
 assert.equal(orders.filter(o=>o.success).length,1);assert.equal(orders[1].code,'PRODUCT_UNAVAILABLE')
 const first=orders[0];assert.equal((await stock()).sales_limit_remaining,0)
 assert.equal((await db.query('SELECT count(*)::int n FROM wallet_reservations')).rows[0].n,1)
 assert.equal((await authorize('sales-limit-first-order')).idempotent_replay,true)
 assert.equal((await stock()).sales_limit_remaining,0)
 // The final reserved allowance must NOT block the existing supplier dispatch.
 const attempt=await call('begin_supplier_purchase_attempt',[first.order_id,first.reservation_id,'muabanvia','supplier-42','sales-limit-attempt'])
 assert.equal(attempt.success,true);assert.equal((await call('mark_supplier_purchase_sending',[attempt.attempt_id])).send_allowed,true)
 await call('record_supplier_purchase_outcome',[attempt.attempt_id,'rejected',null,null,'no_stock'])
 // Canonical cancellation releases both funding and allowance exactly once.
 await call('begin_supplier_purchase_attempt',[first.order_id,first.reservation_id,'muabanvia','supplier-42','sales-limit-attempt-2']).then(async a=>{await call('mark_supplier_purchase_sending',[a.attempt_id]);await call('record_supplier_purchase_outcome',[a.attempt_id,'rejected',null,null,'insufficient_balance'])})
 assert.equal((await call('cancel_exhausted_supplier_purchase',[first.order_id,first.reservation_id])).success,true)
 assert.equal((await stock()).sales_limit_remaining,2)
 await db.query("UPDATE orders SET status='cancelled',financial_authorization_status='released' WHERE id=$1",[first.order_id]);assert.equal((await stock()).sales_limit_remaining,2)
 await db.query('UPDATE product_groups SET supplier_fallback_blocked=false WHERE id=$1',[productId]);await call('refresh_supplier_product_availability',[productId,true])
 // A newer manual pause wins over a later release from an older reservation.
 const second=await authorize('sales-limit-manual-pause');assert.equal(second.success,true)
 const beforeEdit=await stock();await setLimit(0)
 await assert.rejects(call('set_product_sales_limit',[owner,productId,5,beforeEdit.sales_limit_revision,beforeEdit.sales_limit_remaining]),/stock_changed_refresh/)
 await db.query("UPDATE orders SET status='cancelled',financial_authorization_status='released' WHERE id=$1",[second.order_id]);assert.equal((await stock()).sales_limit_remaining,0)
 // Failed status alone or an unknown outcome is not evidence to release stock.
 await setLimit(4);const third=await authorize('sales-limit-unknown-order');assert.equal(third.success,true)
 const stale=await stock();await db.query("UPDATE orders SET status='failed',financial_authorization_status='outcome_unknown' WHERE id=$1",[third.order_id]);assert.equal((await stock()).sales_limit_remaining,2)
 await db.query("UPDATE orders SET financial_authorization_status='released' WHERE id=$1",[third.order_id]);assert.equal((await stock()).sales_limit_remaining,4)
 await assert.rejects(call('set_product_sales_limit',[owner,productId,8,stale.sales_limit_revision,stale.sales_limit_remaining]),/stock_changed_refresh/)
 // Delivered units remain consumed even if a later refund is recorded.
 await db.query("INSERT INTO orders(id,user_id,product_group_id,status,account_details) VALUES(gen_random_uuid(),$1,$2,'completed','{\"quantity\":1}')",[userId,productId])
 const delivered=(await db.query("SELECT order_id FROM product_sales_limit_reservations WHERE state='consumed'")).rows[0].order_id
 await db.query("UPDATE orders SET status='refunded',financial_authorization_status='released' WHERE id=$1",[delivered]);assert.equal((await stock()).sales_limit_remaining,3)
 // Local route is also gated before another wallet reservation is created.
 await setLimit(0);const local=await call('authorize_product_purchase',[userId,productId,1,100,'local-sales-limit-order','{}',null,1]);assert.equal(local.code,'PRODUCT_UNAVAILABLE')
 await setLimit(null);assert.equal((await stock()).sales_limit_remaining,null)
 await db.exec('GRANT UPDATE ON product_groups TO authenticated;GRANT SELECT(id) ON product_groups TO authenticated;SET ROLE authenticated');await assert.rejects(db.query('UPDATE product_groups SET sales_limit_remaining=50 WHERE id=$1',[productId]),/sales_limit_requires_admin_service/);await assert.rejects(db.query('SELECT * FROM product_sales_limit_reservations'),/permission denied/);await assert.rejects(call('set_product_sales_limit',[owner,productId,1,0,null]),/permission denied/);await db.exec('RESET ROLE')
 console.log('Sales limits: canonical local/supplier pre-funding gates, competing requests, replay, last-unit dispatch, canonical release, unknown retention, single restore, manual pause, stale edits, delivered stock and service-only grants passed.')
}finally{await db.close()}
