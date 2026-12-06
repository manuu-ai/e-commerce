"use client";
import { useCallback, useEffect, useState } from "react";
const API = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000";
const NEXT: Record<string, string[]> = { PAID: ["PROCESSING"], PROCESSING: ["SHIPPED"], SHIPPED: ["DELIVERED"] };
const DLQ = ["order.success", "payment.success", "payment.failed", "refund.requested", "refund.succeeded", "order.cancelled"];
export default function Admin() {
  const [tok, setTok] = useState<string | null>(null); const [f, setF] = useState({ email: "", password: "", totp: "" }); const [err, setErr] = useState("");
  const [tab, setTab] = useState("orders"); const [data, setData] = useState<any>(null); const [topic, setTopic] = useState(DLQ[0]!);
  const call = useCallback(async (m: string, p: string, b?: unknown) => {
    const r = await fetch(API + p, { method: m, headers: { "content-type": "application/json", authorization: `Bearer ${tok}` }, body: b ? JSON.stringify(b) : undefined });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error ?? String(r.status)); return r.json();
  }, [tok]);
  const load = useCallback(async () => {
    if (!tok) return; setErr("");
    try {
      const day = new Date().toISOString().slice(0, 10);
      setData(tab === "orders" ? await call("GET", "/admin/orders") : tab === "analytics" ? { daily: await call("GET", `/admin/analytics/daily?from=${day}&to=${day}`), top: await call("GET", `/admin/analytics/top-products?from=${day}&to=${day}`) } : tab === "dlq" ? await call("GET", `/admin/dlq/${topic}`) : await call("GET", "/admin/audit"));
    } catch (e: any) { setErr(e.message); }
  }, [tok, tab, topic, call]);
  useEffect(() => { void load(); }, [load]);
  if (!tok) return <form style={{ maxWidth: 340, margin: "80px auto" }} onSubmit={async (e) => { e.preventDefault(); const r = await fetch(API + "/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: f.email, password: f.password, totp: f.totp }) }); const j = await r.json(); r.ok ? setTok(j.accessToken) : setErr("Login failed"); }}>
    <h2>Admin sign in</h2><input aria-label="Email" placeholder="Email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} /><input aria-label="Password" type="password" placeholder="Password" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} /><input aria-label="TOTP" placeholder="6-digit MFA code" value={f.totp} onChange={(e) => setF({ ...f, totp: e.target.value })} /><button>Sign in</button><p style={{ color: "#a11" }}>{err}</p></form>;
  const act = async (fn: () => Promise<unknown>) => { try { await fn(); await load(); } catch (e: any) { setErr(e.message); } };
  return <div style={{ maxWidth: 1000, margin: "0 auto", padding: 24 }}><h2>Atelier admin</h2>
    <div>{["orders", "analytics", "dlq", "audit"].map((t) => <button key={t} className={"tab " + (tab === t ? "on" : "")} onClick={() => setTab(t)}>{t.toUpperCase()}</button>)}<button onClick={() => act(async () => alert(JSON.stringify((await call("POST", "/admin/reconcile")).mismatches ?? [], null, 1)))}>Run reconciliation</button></div>
    {err && <p style={{ color: "#a11" }}>{err}</p>}
    {tab === "orders" && Array.isArray(data) && <table><thead><tr><th>Order</th><th>Status</th><th>Total</th><th>Actions</th></tr></thead><tbody>{data.map((o: any) => <tr key={o.id}><td>{o.id.slice(0, 8)}</td><td>{o.status}</td><td>{(o.totalCents / 100).toFixed(2)} {o.currency}</td><td>{(NEXT[o.status] ?? []).map((n) => <button key={n} onClick={() => act(() => call("POST", `/admin/orders/${o.id}/advance`, { to: n }))}>{n}</button>)}{o.status === "REFUND_REQUESTED" && <><button onClick={() => act(() => call("POST", `/admin/orders/${o.id}/approve-return`, { itemReceived: true }))}>Approve (received)</button><button onClick={() => act(() => call("POST", `/admin/orders/${o.id}/approve-return`, { itemReceived: false }))}>Approve (not received)</button></>}</td></tr>)}</tbody></table>}
    {tab === "analytics" && data && <><h3>Today</h3><table><tbody>{(Array.isArray(data.daily) ? data.daily : []).map((r: any, i: number) => <tr key={`${r.metric ?? "metric"}-${r.dim ?? ""}-${i}`}><td>{r.metric}</td><td>{r.dim}</td><td>{r.value}</td></tr>)}</tbody></table><h3>Top products</h3><table><tbody>{(Array.isArray(data.top) ? data.top : []).map((r: any, i: number) => <tr key={`${r.productId ?? r.name ?? "product"}-${i}`}><td>{r.name ?? r.productId}</td><td>{r.units}</td></tr>)}</tbody></table></>}
    {tab === "dlq" && <><select value={topic} onChange={(e) => setTopic(e.target.value)}>{DLQ.map((t) => <option key={t}>{t}</option>)}</select><button onClick={() => act(() => call("POST", `/admin/dlq/${topic}/replay`, {}))}>Replay all</button><table><tbody>{Array.isArray(data) && data.map((d: any, i: number) => <tr key={`${topic}-${d.offset ?? "unknown"}-${i}`}><td>{d.offset ?? "—"}</td><td style={{ wordBreak: "break-all" }}>{String(d.value).slice(0, 200)}</td></tr>)}</tbody></table></>}
    {tab === "audit" && Array.isArray(data) && <table><tbody>{data.map((a: any, i: number) => <tr key={i}><td>{a.at ?? a.created_at}</td><td>{a.action}</td><td>{a.target}</td></tr>)}</tbody></table>}
  </div>;
}

