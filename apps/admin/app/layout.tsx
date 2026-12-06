export const metadata = { title: "Atelier Admin", robots: "noindex,nofollow" };
export default function L({ children }: { children: React.ReactNode }) {
  return <html lang="en"><body style={{ margin: 0, font: "14px system-ui", background: "#f4f4f2" }}><style>{`table{width:100%;border-collapse:collapse;background:#fff}th,td{padding:8px;border-bottom:1px solid #eee;text-align:left}button{padding:6px 12px;margin:2px;cursor:pointer}input{padding:8px;margin:4px 0;width:100%}.tab{border:0;background:none;font-size:15px}.on{border-bottom:2px solid #000}`}</style>{children}</body></html>;
}
