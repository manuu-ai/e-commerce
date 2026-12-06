"use client";
import Link from "next/link";
import { useEffect, useState } from "react";
import { call, money } from "../../lib/api";
export default function Orders() {
  const [o, setO] = useState<any[] | null>(null); const [err, setErr] = useState("");
  useEffect(() => { call("GET", "/orders").then(setO).catch(() => setErr("Please sign in to see your orders.")); }, []);
  if (err) return <p className="err">{err}</p>; if (!o) return <p>Loading...</p>;
  return <><h1>Your orders</h1>{!o.length ? <p>No orders yet.</p> : <table><thead><tr><th>Order</th><th>Date</th><th>Status</th><th>Total</th></tr></thead><tbody>{o.map((x) => <tr key={x.id}><td><Link href={`/orders/${x.id}`}>{x.id.slice(0, 8)}</Link></td><td>{new Date(x.createdAt).toLocaleDateString()}</td><td><span className="pill">{x.status}</span></td><td>{money(x.totalCents, x.currency)}</td></tr>)}</tbody></table>}</>;
}
