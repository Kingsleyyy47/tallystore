export type SupplierBalanceReport = { provider: string; alert_code: string; last_seen_at: string }

const names: Record<string, string> = {
  muabanvia: 'MuaBanVia', shopclone: 'ShopClone', shopviaclone: 'ShopViaClone',
  bitrefill: 'Bitrefill', daisysms: 'DaisySMS',
}

// Purchase failures are observations, never a current account balance check.
// Render only inside the authorized provider accounts panel, without a popup.
export default function SupplierBalanceReports({ reports, available }: {
  reports?: SupplierBalanceReport[]; available?: boolean
}) {
  if (available === false) return <p className="text-xs text-muted-foreground">Recent supplier purchase reports could not be checked. Refresh balances to retry.</p>
  const now = Date.now()
  const recent = (Array.isArray(reports) ? reports : []).filter(report => {
    const observed = Date.parse(report?.last_seen_at)
    return names[report?.provider] && report.alert_code === 'insufficient_balance' &&
      Number.isFinite(observed) && observed <= now && now - observed <= 24 * 60 * 60 * 1000
  })
  if (!recent.length) return null
  return <section className="rounded-lg border border-amber-500/30 p-3" aria-label="Recent supplier purchase reports">
    <h3 className="text-sm font-semibold">Recent supplier purchase reports</h3>
    <p className="mt-1 text-xs text-muted-foreground">Failed purchase reports from the past 24 hours. These do not confirm the supplier's current balance; check the supplier account before topping up.</p>
    <ul className="mt-2 space-y-1 text-xs">{recent.map(report => <li key={report.provider}>
      {names[report.provider]} reported insufficient funds on a purchase. Last reported: <time dateTime={report.last_seen_at}>{new Date(report.last_seen_at).toLocaleString()}</time>.
    </li>)}</ul>
  </section>
}
