// PlanUsage: shown with the result of get_my_plan (step 20).
//   - the company's plan and this month's usage against its limit
//   - when the count resets, and whether imports and reports are included
//
// NO CHECKOUT INSIDE. The widget shows no card field, no payment button and
// no checkout link: payment happens only on Stripe's own page, which the
// server opens outside the chat (upgrade_plan). The widget only suggests
// asking for the upgrade in the chat, and only when the server says the
// user may (can_upgrade).
import { createRoot } from "react-dom/client";
import { useWidget } from "../shared/useWidget";
import { KpiCard } from "../shared/ui";
import "../shared/stockroom.css";

type Plan = {
  plan: "free" | "pro" | "team";
  plan_name: string;
  status: "active" | "past_due" | "canceled";
  period: string;
  used: number;
  limit: number;
  remaining: number;
  resets_at: string;
  background_jobs: boolean;
  plans: { id: string; name: string; price_usd_per_month: number; monthly_units: number; background_jobs: boolean }[];
  can_upgrade: boolean;
};

function PlanUsage() {
  const { isConnected, connectError, data, error } = useWidget<Plan>("Stockroom PlanUsage");
  if (connectError) return <p className="error widget">Could not connect to the chat: {connectError.message}</p>;
  if (!isConnected || (!data && !error)) return <p className="muted widget">Loading your plan…</p>;
  if (error || !data) return <p className="error widget" role="alert">{error}</p>;

  const pct = data.limit > 0 ? Math.min(100, Math.round((data.used / data.limit) * 100)) : 100;
  const tone = pct >= 100 ? "var(--color-text-danger, #b42318)" : pct >= 80 ? "var(--color-text-warning, #b54708)" : "var(--color-text-info, #2457d6)";

  return (
    <div className="widget">
      <h1>
        {data.plan_name} plan{data.status !== "active" ? ` (${data.status.replace("_", " ")})` : ""}
      </h1>
      <p className="sub">
        Usage in {data.period}, resets {data.resets_at.slice(0, 10)} (UTC)
      </p>
      <div
        role="progressbar"
        aria-label="Units used this month"
        aria-valuemin={0}
        aria-valuemax={data.limit}
        aria-valuenow={data.used}
        style={{ height: 12, borderRadius: 6, background: "var(--color-border-primary, #d9dde5)", overflow: "hidden", margin: "8px 0 12px" }}
      >
        <div style={{ width: `${pct}%`, height: "100%", background: tone }} />
      </div>
      <div className="kpis">
        <KpiCard label="Used" value={data.used} format="count" />
        <KpiCard label="Limit" value={data.limit} format="count" />
        <KpiCard label="Left" value={data.remaining} format="count" />
      </div>
      <p className="muted">Imports and sales reports: {data.background_jobs ? "included" : "not included on this plan"}.</p>
      {data.plans.length > 0 && (
        <table aria-label="Plans">
          <thead>
            <tr>
              <th>Plan</th>
              <th>Units a month</th>
              <th>Imports and reports</th>
              <th>Price</th>
            </tr>
          </thead>
          <tbody>
            {data.plans.map((p) => (
              <tr key={p.id} style={p.id === data.plan ? { fontWeight: 600 } : undefined}>
                <td>
                  {p.name}
                  {p.id === data.plan ? " (yours)" : ""}
                </td>
                <td>{p.monthly_units.toLocaleString("en-US")}</td>
                <td>{p.background_jobs ? "Yes" : "No"}</td>
                <td>{p.price_usd_per_month === 0 ? "Free" : `$${p.price_usd_per_month}/month`}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {data.can_upgrade && <p className="muted">To upgrade, ask in the chat ("upgrade to Pro"). Payment happens on Stripe's page, outside the chat.</p>}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<PlanUsage />);
