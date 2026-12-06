"use client";
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { StripePay, stripeEnabled } from "./StripePay";
import { call, cart, money, session, API, type CartLine } from "../../lib/api";
export default function Checkout() {
  const r = useRouter(); const [lines, setLines] = useState<CartLine[]>([]); const [f, setF] = useState({ email: "", name: "", line1: "", city: "", postalCode: "", country: "IN", couponCode: "" });
  const [err, setErr] = useState(""); const [busy, setBusy] = useState(false); const [pending, setPending] = useState<any>(null);
  const [idem] = useState(() => crypto.randomUUID()); // one key per checkout attempt: double-click / retry cannot create a second order
  useEffect(() => { setLines(cart.read()); if (!session.access) r.replace("/login"); }, [r]);
  const total = lines.reduce((a, l) => a + l.priceCents * l.qty, 0); const set = (k: string) => (e: React.ChangeEvent<HTMLInputElement>) => setF({ ...f, [k]: e.target.value });
  async function place(e: React.FormEvent) {
    e.preventDefault(); if (busy) return; setBusy(true); setErr("");
    try {
      await call("PUT", "/cart", { items: lines.map((l) => ({ variantId: l.variantId, qty: l.qty })) });
      const res = await call("POST", "/checkout", { email: f.email, address: { name: f.name, line1: f.line1, city: f.city, postalCode: f.postalCode, country: f.country.toUpperCase() }, ...(f.couponCode ? { couponCode: f.couponCode } : {}) }, { "idempotency-key": idem });
      setPending(res);
    } catch (x: any) { setErr(x.code === "out_of_stock" || x.status === 409 ? "Some items just sold out or are no longer available. Please review your bag." : x.status === 401 ? "Please sign in again." : "Checkout failed: " + x.code); } finally { setBusy(false); }
  }
  async function simulate(outcome: "succeeded" | "failed") {
    // TEST MODE ONLY: asks the dev stack to deliver the signed provider webhook. In production Stripe Elements confirms the payment and Stripe calls our webhook.
    await fetch(`${API}/dev/pay`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ paymentId: pending.paymentId, outcome }) });
    cart.clear(); r.push(`/orders/${pending.orderId}`);
  }
  if (pending) return <div style={{ maxWidth: 520, margin: "48px auto" }}><h1>Pay {money(pending.totalCents, pending.currency)}</h1><p>Stock is reserved until {new Date(pending.expiresAt).toLocaleTimeString()}.</p>
    {stripeEnabled && pending.clientSecret ? <StripePay clientSecret={pending.clientSecret} orderId={pending.orderId} onDone={() => { cart.clear(); r.push(`/orders/${pending.orderId}`); }} /> : <>
    <p style={{ color: "var(--mute)" }}>Test mode (no NEXT_PUBLIC_STRIPE_PK set): the card form is replaced by simulated outcomes.</p><button className="btn" onClick={() => simulate("succeeded")}>Pay (test card succeeds)</button> <button className="btn alt" onClick={() => simulate("failed")}>Pay (card declined)</button></>}</div>;
  return <form onSubmit={place} className="two"><div><h1 style={{ marginTop: 0 }}>Delivery</h1>
    <label>Email</label><input aria-label="Email" required type="email" value={f.email} onChange={set("email")} /><label>Full name</label><input aria-label="Full name" required value={f.name} onChange={set("name")} />
    <label>Address</label><input aria-label="Address" required value={f.line1} onChange={set("line1")} /><label>City</label><input aria-label="City" required value={f.city} onChange={set("city")} />
    <label>Postal code</label><input aria-label="Postal code" required minLength={2} maxLength={12} value={f.postalCode} onChange={set("postalCode")} /><label>Country (2-letter code)</label><input aria-label="Country" required minLength={2} maxLength={2} value={f.country} onChange={set("country")} />
    <label>Coupon (optional)</label><input aria-label="Coupon" value={f.couponCode} onChange={set("couponCode")} /></div>
    <div><h2>Order summary</h2><table><tbody>{lines.map((l) => <tr key={l.variantId}><td>{l.name} ({l.colour}/{l.size}) x {l.qty}</td><td>{money(l.priceCents * l.qty)}</td></tr>)}</tbody></table>
    <p>Subtotal <b>{money(total)}</b></p>{err && <p className="err">{err}</p>}<button className="btn" disabled={busy || !lines.length}>{busy ? "Reserving stock..." : "Place order"}</button></div></form>;
}
