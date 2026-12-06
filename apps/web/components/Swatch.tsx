const PAL: Record<string, string> = { Olive: "#5b5f3a", Black: "#1b1b1b", Charcoal: "#3b3d40", Camel: "#b58a54", White: "#d9d6cf", Sand: "#c9b79c", Blue: "#3d5a80", Navy: "#1e2a44", Grey: "#7b7d80", Indigo: "#2b3a67", Stone: "#a89f91" };
export const colourHex = (c: string) => PAL[c] ?? "#888";

/** Local product artwork: no remote image host or Next image domain configuration is required. */
export default function Swatch({ name, colour }: { name: string; colour?: string }) {
  const fill = colourHex(colour ?? "Sand");
  const isShirt = /shirt|tee|top/i.test(name);
  const isTrouser = /trouser|pant|short|denim/i.test(name);
  const id = `fabric-${name.replace(/[^a-z0-9]/gi, "")}`;
  return <div className="swatch" role="img" aria-label={`${name} product image`} style={{ background: `linear-gradient(145deg, ${fill}, #171717)` }}>
    <svg viewBox="0 0 320 360" aria-hidden="true" focusable="false">
      <defs><linearGradient id={id} x1="0" x2="1" y1="0" y2="1"><stop offset="0" stopColor="#fff" stopOpacity=".26" /><stop offset=".55" stopColor={fill} /><stop offset="1" stopColor="#000" stopOpacity=".38" /></linearGradient></defs>
      {isTrouser ? <><path d="M92 42h136l17 116-38 15-24-75-3 214h-48l-9-194-24 55-38-15z" fill={`url(#${id})`} stroke="#fff" strokeOpacity=".25" strokeWidth="3" /><path d="M102 54h116M132 116h56" stroke="#fff" strokeOpacity=".25" strokeWidth="4" /></> : isShirt ? <><path d="M108 48 70 72 30 148l45 26 25-42v170h120V132l25 42 45-26-40-76-38-24-26 26h-52z" fill={`url(#${id})`} stroke="#fff" strokeOpacity=".25" strokeWidth="3" /><path d="m133 48 27 28 27-28M160 76v122M100 202h120" stroke="#fff" strokeOpacity=".3" strokeWidth="4" /></> : <><path d="M100 48h120l20 105-37 12-15-45-4 188h-48l-4-188-15 45-37-12z" fill={`url(#${id})`} stroke="#fff" strokeOpacity=".25" strokeWidth="3" /><path d="M126 48q34 34 68 0M100 125h120" stroke="#fff" strokeOpacity=".3" strokeWidth="4" /></>}
    </svg>
    <span>{name}</span>
  </div>;
}
