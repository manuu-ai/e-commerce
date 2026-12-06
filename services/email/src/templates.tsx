import React from "react";
import { Html, Head, Body, Container, Heading, Text, Hr } from "@react-email/components";
import { render } from "@react-email/render";

const Layout = ({ title, children }: { title: string; children: React.ReactNode }) => (
  <Html><Head /><Body style={{ fontFamily: "Helvetica, Arial, sans-serif", background: "#faf7f2", color: "#1c1917" }}>
    <Container style={{ maxWidth: 520, padding: 24 }}><Heading as="h1" style={{ fontSize: 22 }}>{title}</Heading>{children}<Hr /><Text style={{ fontSize: 12, color: "#78716c" }}>Atelier</Text></Container>
  </Body></Html>
);
const money = (a: number, c: string) => `${(a / 100).toFixed(2)} ${c}`;

export type TemplateName = "order-confirmation" | "order-cancelled" | "refund-issued" | "stock-low";

export async function renderTemplate(name: TemplateName, d: Record<string, unknown>): Promise<{ subject: string; html: string }> {
  switch (name) {
    case "order-confirmation": {
      const html = await render(<Layout title="Thank you for your order"><Text>Order {String(d.orderId)} is confirmed.</Text><Text>Total: {money(Number(d.amount), String(d.currency))}</Text></Layout>);
      return { subject: `Order confirmed (${String(d.orderId).slice(0, 8)})`, html };
    }
    case "order-cancelled": {
      const html = await render(<Layout title="Your order was cancelled"><Text>Order {String(d.orderId)} has been cancelled. Any payment will be refunded.</Text></Layout>);
      return { subject: "Order cancelled", html };
    }
    case "refund-issued": {
      const html = await render(<Layout title="Refund issued"><Text>We refunded {money(Number(d.amount), String(d.currency))} for order {String(d.orderId)}.</Text></Layout>);
      return { subject: "Your refund is on its way", html };
    }
    case "stock-low": {
      const html = await render(<Layout title="Low stock"><Text>Variant {String(d.variantId)} has {String(d.available)} left (threshold {String(d.threshold)}).</Text></Layout>);
      return { subject: "Low stock alert", html };
    }
  }
}
