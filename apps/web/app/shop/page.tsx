"use client";
import Link from "next/link";
import { Suspense, useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import { call, money } from "../../lib/api";
import Swatch from "../../components/Swatch";
function Shop() {
  const sp = useSearchParams(); const col = sp.get("collection");
  const [items, setItems] = useState<any[] | null>(null); const [cols, setCols] = useState<any[]>([]); const [err, setErr] = useState("");
  useEffect(() => { call("GET", "/catalog/collections").then(setCols).catch(() => undefined); }, []);
  useEffect(() => { setItems(null); call("GET", "/catalog/products" + (col ? `?collection=${encodeURIComponent(col)}` : "")).then(setItems).catch(() => setErr("Could not load products")); }, [col]);
  return <><h1>{col ? cols.find((c) => c.slug === col)?.name ?? "Shop" : "All products"}</h1>
    <div className="chips"><Link href="/shop"><button className={!col ? "on" : ""}>All</button></Link>{cols.map((c) => <Link key={c.id} href={`/shop?collection=${c.slug}`}><button className={col === c.slug ? "on" : ""}>{c.name}</button></Link>)}</div>
    {err && <p className="err">{err}</p>}{!items && !err && <p>Loading...</p>}
    <div className="grid">{items?.map((p) => <Link key={p.id} href={`/products/${p.slug}`} className="card"><Swatch name={p.name} /><h3>{p.name}</h3><p>From {money(p.fromCents)}</p></Link>)}</div></>;
}
export default function Page() { return <Suspense><Shop /></Suspense>; }
