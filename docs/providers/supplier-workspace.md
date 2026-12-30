# Supplier workspace and display order

Open **Admin → Supplier**. The mobile supplier picker and desktop supplier list use the same authenticated workspace.

## Supplier workflow

- **Browse catalogue:** sync a selected supplier, search its catalogue, filter categories, inspect supplier stock and prices, and recognise products already in the store. Supplier IDs remain the identity; customised names never change routing or merge variants.
- **Customise → Save import:** choose the store name, description, category, optional image and optional product markup. Review the server-calculated price before saving. Imports reuse an existing exact supplier link. SMS keeps the existing fixed US/Canada/international markups. Bitrefill product IDs, dictionary denominations and offset pagination are normalised. Catalogue browsing continues in bounded batches; live supplier search caches its results separately. Gift cards preview a selected denomination; Telegram uses its existing live package/Stars quotes.
- **Imported products:** review both existing native imports and workspace imports. Edit an import or hide it without buying stock. Products removed from a supplier remain manageable here.
- **Pricing & sync:** set confirmed currency, conversion rate for non-USD suppliers, default markup for new imports, a low-balance threshold, and the interval for linked imports. Default cadence is one minute. Existing account products are not silently repriced; adopt them through Edit import after confirming currency and price.
- **Supplier orders:** inspect stored order outcomes without replaying purchases or initiating refunds. Provider identity stays attached to the original order. SMS routing and provider configuration are separate sub-sections.

Payment integrations have connection/balance controls rather than product import actions. Missing keys and unavailable APIs remain visible as their actual status. A successful balance read is not proof of stock. Account APIs that return `money` without a currency are labelled **account units** until the account currency is confirmed; `money` is never treated as a currency code.

## Updates and costs

The private scheduler checks once a minute and invokes the worker only when a linked import is due. Per-supplier leases and a minimum 55-second spacing prevent overlapping refreshes. Intervals can be increased. Failed reads retain the last successful catalogue and do not invent zero stock or prices. A full, successful catalogue removes missing items; partial searches never delete unrelated items.

Snapshots are fingerprinted. An unchanged catalogue only updates its sync record; it does not resend or rewrite thousands of product rows. Changed snapshots update changed data only. Availability checks are batched in groups of up to 250 through the existing canonical inventory function. Automatically managed single-supplier products pause supplier fallback if their catalogue stock is stale or exhausted, while local inventory and existing additional fallback routes remain protected. Local account stock is derived from actual inventory, not copied from the supplier's stock count. Store descriptions and images survive supplier changes.

Catalogues, original costs, imports, settings and audit records are service-only. Admins can change settings, imports and display order; supplier order tracking remains read-only. Staff can read the workspace and retain the established SMS website switches. Images are validated PNG/JPEG/WebP files up to 2 MB, uploaded server-side to immutable public image paths. Browser requests never contain supplier keys.

## Stock levels

For account suppliers, open **Stock levels**. Each linked product shows actual local inventory, the last supplier stock snapshot, and an optional remaining sales allowance. Use minus/plus or enter a whole quantity, then **Save limit**. Set zero to pause new purchases; clear the field to remove the manual allowance. Increasing the allowance never creates account credentials or overrides supplier availability. Checkout reserves units atomically, retries reuse the same reservation, and verified failed orders release their allowance once. Completed orders remain consumed. Manual edits replace the allowance for new orders; a later failure cannot undo that edit. If another sale or edit changes the value while it is being edited, saving requires a refresh. Existing orders continue through their original fulfilment and refund engines. No historic orders are backfilled or changed.

MuaBanVia, ShopClone and ShopViaClone account currencies were confirmed as USD by the owner on 30 December 2026. Customer prices remain NGN using the configured USD conversion rate; existing products are not bulk repriced.

## Display order

Open **Admin → Display order**. Select Categories or the products in a category. Drag rows on desktop or use the arrow buttons, then save once. The database validates the complete set of active IDs and saves atomically. Customer default browsing honours the saved order, including category chips and product lists; customer-selected price/name sorting and search relevance remain available. Region grouping does not override an explicit product order.

## Purchase boundaries

Import, sync, quote, image upload and display-order actions never purchase supplier inventory or debit/refund a customer wallet. Existing checkout engines continue to validate live offers and funds, retain unknown paid outcomes for reconciliation, and use their canonical capture/refund and duplicate-prevention rules. Account and gift-card capture remains tied to verified delivery. SMS/boosting retain their existing allocation, delivery and confirmed-refund flows.

## Validation

`npm run providers:check` includes workspace SQL, actor/role boundaries, price/version binding, inspection of disabled SMS suppliers, customer catalogue privacy and the existing provider/refund tests. `node scripts/supplier-workspace-browser-test.mjs` exercises the production components with synthetic services in headless Edge, with all external traffic blocked. It checks mobile overflow, import customisation, hide/settings actions, error handling, category arrows and product dragging. The test uses the existing local Playwright installation under `scripts/ui-review.local`.
