"use client";
import Link from "next/link";
import { useEffect, useState } from "react";
import { cart, session } from "../lib/api";
export default function Header() {
  const [n, setN] = useState(0); const [authed, setAuthed] = useState(false);
  useEffect(() => { const f = () => { setN(cart.read().reduce((a, l) => a + l.qty, 0)); setAuthed(!!session.access); }; f(); window.addEventListener("cart", f); window.addEventListener("session", f); return () => { window.removeEventListener("cart", f); window.removeEventListener("session", f); }; }, []);
  return <header className="top"><div className="wrap"><Link href="/" className="logo">Atelier</Link>
    <nav><Link href="/shop">Shop</Link><Link href="/cart">Bag ({n})</Link>{authed ? <><Link href="/orders">Orders</Link><a href="#" onClick={(e) => { e.preventDefault(); session.clear(); location.href = "/"; }}>Sign out</a></> : <Link href="/login">Sign in</Link>}</nav></div></header>;
}
