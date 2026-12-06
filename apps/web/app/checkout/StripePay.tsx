"use client";
import { useState } from "react";
import { loadStripe } from "@stripe/stripe-js";
import { Elements, PaymentElement, useElements, useStripe } from "@stripe/react-stripe-js";
const pk = process.env.NEXT_PUBLIC_STRIPE_PK;
export const stripeEnabled = !!pk;
const stripePromise = pk ? loadStripe(pk) : null;
function Form({ orderId, onDone }: { orderId: string; onDone: () => void }) {
  const stripe = useStripe(); const elements = useElements(); const [err, setErr] = useState(""); const [busy, setBusy] = useState(false);
  async function submit(e: React.FormEvent) {
    e.preventDefault(); if (!stripe || !elements || busy) return; setBusy(true); setErr("");
    // Card data goes straight from Stripe's iframe to Stripe; it never touches our servers. The order turns PAID only when Stripe's signed webhook reaches us, never from this redirect.
    const r = await stripe.confirmPayment({ elements, confirmParams: { return_url: `${window.location.origin}/orders/${orderId}` }, redirect: "if_required" });
    if (r.error) { setErr(r.error.message ?? "Payment failed"); setBusy(false); return; }
    onDone();
  }
  return <form onSubmit={submit}><PaymentElement /><button className="btn" disabled={!stripe || busy} style={{ marginTop: 16 }}>{busy ? "Processing..." : "Pay now"}</button>{err && <p className="err" role="alert">{err}</p>}</form>;
}
export function StripePay({ clientSecret, orderId, onDone }: { clientSecret: string; orderId: string; onDone: () => void }) {
  return <Elements stripe={stripePromise} options={{ clientSecret, appearance: { theme: "flat" } }}><Form orderId={orderId} onDone={onDone} /></Elements>;
}
