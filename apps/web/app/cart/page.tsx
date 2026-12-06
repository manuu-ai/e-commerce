"use client";
import Link from "next/link";
import { useEffect, useState } from "react";
import { cart, money, type CartLine } from "../../lib/api";
export default function Cart() {
  const [lines, setLines] = useState<CartLine[]>([]); useEffect(() => { const f = () => setLines(cart.read()); f(); window.addEventListener("cart", f); return () => window.removeEventListener("cart", f); }, []);
  const total = lines.reduce((a, l) => a + l.priceCents * l.qty, 0);
  if (!lines.length) return <><h1>Your bag is empty</h1><Link className="btn" href="/shop">Continue shopping</Link></>;
  return <><h1>Your bag</h1><table><thead><tr><th>Item</th><th>Qty</th><th>Price</th><th /></tr></thead><tbody>{lines.map((l) => <tr key={l.variantId}><td>{l.name} / {l.colour} / {l.size}</td>
    <td><select style={{ width: 70, margin: 0 }} value={l.qty} onChange={(e) => cart.write(lines.map((x) => x.variantId === l.variantId ? { ...x, qty: Number(e.target.value) } : x))}>{Array.from({ length: 10 }, (_, i) => <option key={i}>{i + 1}</option>)}</select></td>
    <td>{money(l.priceCents * l.qty)}</td><td><a href="#" onClick={(e) => { e.preventDefault(); cart.write(lines.filter((x) => x.variantId !== l.variantId)); }}>Remove</a></td></tr>)}</tbody></table>
    <p style={{ textAlign: "right" }}>Subtotal <b>{money(total)}</b> <small style={{ color: "var(--mute)" }}>(final prices are recalculated by the server)</small></p><p style={{ textAlign: "right" }}><Link className="btn" href="/checkout">Checkout</Link></p></>;
}
