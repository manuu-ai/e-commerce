import "./globals.css";
import Header from "../components/Header";
export const metadata = { title: "Atelier - considered clothing", description: "Premium essentials, made to last." };
export default function RootLayout({ children }: { children: React.ReactNode }) {
  return <html lang="en"><body><Header /><main className="wrap">{children}</main><footer><div className="wrap">Atelier. Demo storefront. Payments run in test mode.</div></footer></body></html>;
}
