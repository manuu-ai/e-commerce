import Link from "next/link";
export default function Home() {
  return <><section className="hero"><h1>Clothes built to be worn for a decade.</h1><p style={{ maxWidth: 520, color: "var(--mute)" }}>Heavyweight cotton, Italian wool and Japanese denim. Small runs, honest prices, free returns for 30 days.</p><p><Link className="btn" href="/shop">Shop the collection</Link></p></section>
    <section className="grid">{[["outerwear", "Outerwear"], ["tops", "Tops"], ["bottoms", "Bottoms"]].map(([s, n]) => <Link key={s} className="card" href={`/shop?collection=${s}`}><div className="swatch" style={{ background: "linear-gradient(160deg,#5b5f3a,#000a)" }}>{n}</div><h3>{n}</h3></Link>)}</section></>;
}
