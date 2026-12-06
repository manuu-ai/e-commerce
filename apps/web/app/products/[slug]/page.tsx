"use client";
import { useEffect, useMemo, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import { call, cart, money } from "../../../lib/api";
import Swatch, { colourHex } from "../../../components/Swatch";
const SIZE_GUIDE = [["S", "92-98", "76-82"], ["M", "98-104", "82-88"], ["L", "104-112", "88-96"], ["XL", "112-120", "96-104"]];
export default function Product() {
  const { slug } = useParams<{ slug: string }>(); const router = useRouter();
  const [p, setP] = useState<any>(null); const [err, setErr] = useState(""); const [colour, setColour] = useState(""); const [size, setSize] = useState(""); const [added, setAdded] = useState(false);
  useEffect(() => { call("GET", `/catalog/products/${slug}`).then((d) => { setP(d); setColour(d.variants[0]?.colour ?? ""); }).catch(() => setErr("Product not found")); }, [slug]);
  const colours: string[] = useMemo(() => [...new Set<string>((p?.variants ?? []).map((v: any) => v.colour))], [p]);
  const sizes = ["S", "M", "L", "XL"]; const variant = p?.variants.find((v: any) => v.colour === colour && v.size === size);
  if (err) return <p className="err">{err}</p>; if (!p) return <p>Loading...</p>;
  return <div className="two"><Swatch name={p.name} colour={colour} /><div>
    <h1 style={{ marginTop: 0 }}>{p.name}</h1><p style={{ color: "var(--mute)" }}>{p.description}</p>
    <h2>{variant ? money(variant.priceCents, variant.currency) : money(p.variants[0].priceCents)}</h2>
    <label>Colour: {colour}</label><div className="chips">{colours.map((c) => <button key={c} className={c === colour ? "on" : ""} onClick={() => { setColour(c); setSize(""); }}><span style={{ display: "inline-block", width: 10, height: 10, background: colourHex(c), marginRight: 6 }} />{c}</button>)}</div>
    <label>Size</label><div className="chips">{sizes.map((s) => { const v = p.variants.find((x: any) => x.colour === colour && x.size === s); const out = !v || v.available <= 0; return <button key={s} disabled={out} className={s === size ? "on" : ""} onClick={() => setSize(s)}>{s}</button>; })}</div>
    {variant && variant.available <= 3 && <p className="err">Only {variant.available} left</p>}
    <button className="btn" disabled={!variant || variant.available <= 0} onClick={() => { cart.add({ variantId: variant.id, qty: 1, name: p.name, slug: p.slug, size, colour, priceCents: variant.priceCents }); setAdded(true); }}>{variant ? "Add to bag" : "Select a size"}</button>
    {added && <p className="ok">Added. <a href="#" onClick={(e) => { e.preventDefault(); router.push("/cart"); }}>View bag</a></p>}
    <details className="size"><summary>Size guide (cm)</summary><table><thead><tr><th>Size</th><th>Chest</th><th>Waist</th></tr></thead><tbody>{SIZE_GUIDE.map((r) => <tr key={r[0]}>{r.map((c) => <td key={c}>{c}</td>)}</tr>)}</tbody></table></details>
  </div></div>;
}
