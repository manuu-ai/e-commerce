"use client";
import { useEffect, useState } from "react";
import { useParams } from "next/navigation";
import { call, money, watchOrder } from "../../../lib/api";
const FLOW = ["PENDING", "PAID", "PROCESSING", "SHIPPED", "DELIVERED"];
export default function Order() {
  const { id } = useParams<{ id: string }>(); const [o, setO] = useState<any>(null); const [err, setErr] = useState(""); const [msg, setMsg] = useState("");
  const load = () => call("GET", `/orders/${id}`).then(setO).catch(() => setErr("Order not found"));
  useEffect(() => { load(); return watchOrder(id, () => load()); }, [id]); // eslint-disable-line react-hooks/exhaustive-deps
  async function act(path: string) { try { await call("POST", `/orders/${id}/${path}`); setMsg("Request received."); load(); } catch (x: any) { setMsg("Not possible right now: " + x.code); } }
  if (err) return <p className="err">{err}</p>; if (!o) return <p>Loading...</p>;
  const idx = FLOW.indexOf(o.status); const dead = ["CANCELLED", "REFUND_REQUESTED", "REFUNDED"].includes(o.status);
  return <><h1>Order {o.id.slice(0, 8)} <span className="pill">{o.status}</span></h1>
    {!dead && <div className="steps">{FLOW.map((s, i) => <div key={s} className={i <= idx ? "done" : ""}>{s}</div>)}</div>}
    {o.status === "PENDING" && <p>Waiting for payment confirmation. This page updates automatically.</p>}
    <table><thead><tr><th>Item</th><th>Qty</th><th>Price</th></tr></thead><tbody>{o.items.map((i: any, k: number) => <tr key={k}><td>{i.name ?? i.sku ?? i.variantId}</td><td>{i.qty}</td><td>{money(i.unitPriceCents * i.qty, o.currency)}</td></tr>)}</tbody></table>
    <p style={{ textAlign: "right" }}>Total <b>{money(o.totalCents, o.currency)}</b></p>
    {["PENDING", "PAID", "PROCESSING"].includes(o.status) && <button className="btn alt" onClick={() => act("cancel")}>Cancel order</button>}
    {o.status === "DELIVERED" && <button className="btn alt" onClick={() => act("return")}>Request return</button>} {msg && <p>{msg}</p>}
    <h3>History</h3><ul style={{ font: "14px system-ui" }}>{o.events.map((e: any, k: number) => <li key={k}>{new Date(e.createdAt ?? e.at ?? Date.now()).toLocaleString()} - {e.from ?? ""} {e.from ? "→" : ""} {e.to ?? e.status}</li>)}</ul></>;
}
