import { z } from "zod";
import type { PrismaClient } from "@prisma/client";
import type { AnyEvent } from "@platform/contracts";
import { HttpError, markProcessed, withTx, AuthError, type Pool, type Tx } from "@platform/kit";
import { emit, type ModuleDeps, type UserCtx } from "../common";

export const RESERVATION_TTL_MS = 15 * 60_000;
export const reserveInput = z.object({
  orderId: z.string().min(1),
  items: z.array(z.object({ variantId: z.string().uuid(), qty: z.number().int().min(1).max(10) })).min(1).max(50),
});
export type ReserveInput = z.infer<typeof reserveInput>;

export interface PricedVariant { id: string; sku: string; productName: string; size: string; colour: string; priceCents: number; currency: string }

/**
 * Catalog module. Owns the `catalog` schema ONLY (its DB role cannot see any other).
 * Other modules call the public methods below with a service token; the token is re-verified here.
 */
export class CatalogModule {
  /** `prisma` is connected as the catalog service role: it can only see the catalog schema. Hot paths that need row locks stay on raw SQL. */
  constructor(private pool: Pool, private d: ModuleDeps, private prisma: PrismaClient) {}

  private async guard(token: string, scope: string): Promise<UserCtx> {
    const c = await this.d.auth.verify(token, { aud: "catalog", scope });
    return { userId: c.userId, role: c.role, mfa: c.mfa, correlationId: c.correlationId };
  }

  /* ---------------- admin CRUD ---------------- */
  async createCollection(name: string, slug: string) { return this.prisma.collections.create({ data: { name, slug } }); }
  async createProduct(i: { name: string; slug: string; description?: string; collectionId?: string; imageUrl?: string }) {
    return this.prisma.products.create({ data: { name: i.name, slug: i.slug, description: i.description ?? "", collection_id: i.collectionId ?? null, image_url: i.imageUrl ?? null } });
  }
  async createVariant(i: { productId: string; sku: string; size: string; colour: string; priceCents: number; currency?: string; stock: number; lowThreshold?: number }) {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { inventory: _inv, ...v } = await this.prisma.variants.create({
      data: { product_id: i.productId, sku: i.sku, size: i.size, colour: i.colour, price_cents: i.priceCents, currency: i.currency ?? "USD", inventory: { create: { on_hand: i.stock, low_threshold: i.lowThreshold ?? 5 } } }, // one nested write = one transaction
      include: { inventory: true },
    });
    return v;
  }
  async setStock(variantId: string, onHand: number) {
    const r = await this.pool.query("UPDATE inventory SET on_hand = $2 WHERE variant_id = $1 AND $2 >= reserved", [variantId, onHand]);
    if (r.rowCount === 0) throw new HttpError(409, "stock_below_reserved");
  }
  async updateProduct(id: string, i: { name?: string; description?: string; active?: boolean }) {
    const r = await this.pool.query("UPDATE products SET name = COALESCE($2,name), description = COALESCE($3,description), active = COALESCE($4,active) WHERE id = $1 RETURNING *", [id, i.name ?? null, i.description ?? null, i.active ?? null]);
    if (!r.rows[0]) throw new HttpError(404, "not_found"); return r.rows[0];
  }
  async deleteProduct(id: string) { await this.pool.query("DELETE FROM products WHERE id = $1", [id]); }

  /* ---------------- public reads ---------------- */
  async listProducts(collectionSlug?: string) {
    const rows = await this.prisma.products.findMany({
      where: { active: true, variants: { some: {} }, ...(collectionSlug ? { collections: { slug: collectionSlug } } : {}) },
      include: { variants: { select: { price_cents: true } } }, orderBy: { created_at: "desc" },
    });
    return rows.map((p) => ({ id: p.id, name: p.name, slug: p.slug, description: p.description, imageUrl: p.image_url, fromCents: Math.min(...p.variants.map((v) => v.price_cents)) }));
  }
  async listCollections() { return this.prisma.collections.findMany({ select: { id: true, name: true, slug: true }, orderBy: { name: "asc" } }); }
  async getProduct(slug: string) {
    const p = await this.prisma.products.findFirst({
      where: { slug, active: true },
      include: { variants: { include: { inventory: true }, where: { inventory: { isNot: null } }, orderBy: [{ size: "asc" }, { colour: "asc" }] } },
    });
    if (!p) throw new HttpError(404, "not_found");
    return {
      id: p.id, name: p.name, slug: p.slug, description: p.description, imageUrl: p.image_url,
      variants: p.variants.map((v) => ({ id: v.id, sku: v.sku, size: v.size, colour: v.colour, priceCents: v.price_cents, currency: v.currency, available: Math.max(v.inventory!.on_hand - v.inventory!.reserved, 0) })),
    };
  }
  async findVariant(productSlug: string, size: string, colour: string) {
    const r = await this.pool.query(`SELECT v.* FROM variants v JOIN products p ON p.id = v.product_id WHERE p.slug = $1 AND v.size = $2 AND v.colour = $3`, [productSlug, size, colour]);
    if (!r.rows[0]) throw new HttpError(404, "variant_not_found"); return r.rows[0];
  }
  async available(variantId: string) {
    const r = await this.pool.query("SELECT on_hand - reserved AS a FROM inventory WHERE variant_id = $1", [variantId]); return r.rows[0] ? Number(r.rows[0].a) : null;
  }

  /* ---------------- module interface used by Order ---------------- */
  /** Server-side prices: the only source of truth for money amounts. */
  async priceVariants(token: string, ids: string[]): Promise<PricedVariant[]> {
    await this.guard(token, "catalog:price");
    if (!ids.length) return [];
    const { rows } = await this.pool.query(
      `SELECT v.id, v.sku, p.name AS "productName", v.size, v.colour, v.price_cents AS "priceCents", v.currency FROM variants v JOIN products p ON p.id = v.product_id WHERE v.id = ANY($1::uuid[]) AND p.active`, [ids]);
    return rows;
  }

  /**
   * Atomic reservation. `UPDATE ... WHERE on_hand - reserved >= n` makes overselling impossible
   * even with 100 concurrent callers. All-or-nothing across items; rows locked in sorted order to avoid deadlocks.
   */
  async reserve(token: string, raw: ReserveInput) {
    const ctx = await this.guard(token, "catalog:reserve");
    if (!ctx.userId) throw new AuthError(403, "user_required");
    const input = reserveInput.parse(raw);
    const items = [...input.items].sort((a, b) => a.variantId.localeCompare(b.variantId));
    const now = this.d.clock(); const expires = new Date(now.getTime() + RESERVATION_TTL_MS);
    return withTx(this.pool, async (c) => {
      for (const it of items) {
        const upd = await c.query("UPDATE inventory SET reserved = reserved + $2 WHERE variant_id = $1 AND on_hand - reserved >= $2 RETURNING on_hand - reserved AS available, low_threshold", [it.variantId, it.qty]);
        if (upd.rowCount === 0) {
          const exists = await c.query("SELECT 1 FROM inventory WHERE variant_id = $1", [it.variantId]);
          throw exists.rowCount ? new HttpError(409, "out_of_stock", `insufficient stock for ${it.variantId}`) : new HttpError(404, "variant_not_found");
        }
        try {
          await c.query("SAVEPOINT r");
          await c.query("INSERT INTO reservations(order_id, user_id, variant_id, qty, status, expires_at) VALUES ($1,$2,$3,$4,'active',$5)", [input.orderId, ctx.userId, it.variantId, it.qty, expires]);
        } catch (e) {
          if ((e as { code?: string }).code === "23505") throw new HttpError(409, "reservation_exists", "a reservation already exists for this order"); // cannot be taken or extended
          throw e;
        }
        const { available, low_threshold } = upd.rows[0];
        if (Number(available) <= Number(low_threshold))
          await emit(c, "catalog", this.d.eventKey, "stock.low", { orderId: input.orderId, correlationId: ctx.correlationId, payload: { variantId: it.variantId, available: Number(available), threshold: Number(low_threshold) }, now });
      }
      return { orderId: input.orderId, expiresAt: expires.toISOString() };
    });
  }

  /** Ownership check: customers can only touch their own reservations. */
  private async assertOwner(c: Tx, ctx: UserCtx, orderId: string) {
    if (ctx.role === "system" || ctx.role === "admin") return;
    const r = await c.query("SELECT 1 FROM reservations WHERE order_id = $1 AND user_id = $2 LIMIT 1", [orderId, ctx.userId ?? ""]);
    if (!r.rowCount) throw new HttpError(403, "not_your_reservation");
  }

  /** Release active reservations (idempotent: second call finds nothing active, so stock is not added twice). */
  async release(token: string, orderId: string, status: "released" | "expired" = "released") {
    const ctx = await this.guard(token, "catalog:release");
    return withTx(this.pool, async (c) => { await this.assertOwner(c, ctx, orderId); return this.releaseTx(c, orderId, status); });
  }
  private async releaseTx(c: Tx, orderId: string, status: string) {
    const { rows } = await c.query("UPDATE reservations SET status = $2 WHERE order_id = $1 AND status = 'active' RETURNING variant_id, qty", [orderId, status]);
    for (const r of rows) await c.query("UPDATE inventory SET reserved = reserved - $2 WHERE variant_id = $1", [r.variant_id, r.qty]);
    return rows.length;
  }

  /** Turns an active reservation into a sale. Returns "expired" if the TTL elapsed / it was released (caller must refund). */
  async commit(token: string, orderId: string): Promise<"ok" | "expired"> {
    const ctx = await this.guard(token, "catalog:commit");
    const now = this.d.clock();
    return withTx(this.pool, async (c) => {
      await this.assertOwner(c, ctx, orderId);
      const { rows } = await c.query("SELECT variant_id, qty, status, expires_at FROM reservations WHERE order_id = $1 FOR UPDATE", [orderId]);
      if (!rows.length) return "expired";
      if (rows.every((r) => r.status === "committed")) return "ok"; // idempotent
      if (rows.some((r) => r.status !== "active" || new Date(r.expires_at) <= now)) {
        await this.releaseTx(c, orderId, "expired"); return "expired";
      }
      for (const r of rows) await c.query("UPDATE inventory SET on_hand = on_hand - $2, reserved = reserved - $2 WHERE variant_id = $1", [r.variant_id, r.qty]);
      await c.query("UPDATE reservations SET status = 'committed' WHERE order_id = $1", [orderId]);
      return "ok";
    });
  }

  /** TTL job: frees stock of reservations past expiry. Safe to run on every node, any number of times. */
  async expireDue(): Promise<number> {
    const now = this.d.clock();
    return withTx(this.pool, async (c) => {
      const { rows } = await c.query("SELECT order_id FROM reservations WHERE status = 'active' AND expires_at <= $1 FOR UPDATE SKIP LOCKED", [now]);
      let n = 0; for (const id of new Set(rows.map((r) => r.order_id as string))) n += await this.releaseTx(c, id, "expired"); return n;
    });
  }

  /* ---------------- event consumers ---------------- */
  async handle(e: AnyEvent) {
    if (e.topic === "order.cancelled") {
      await withTx(this.pool, async (c) => { if (await markProcessed(c, e.eventId)) await this.releaseTx(c, e.orderId, "released"); });
    } else if (e.topic === "refund.succeeded") {
      await withTx(this.pool, async (c) => {
        if (!(await markProcessed(c, e.eventId))) return;
        if (!e.payload.restock) return;
        const { rows } = await c.query("UPDATE reservations SET status = 'restocked' WHERE order_id = $1 AND status = 'committed' RETURNING variant_id, qty", [e.orderId]);
        for (const r of rows) await c.query("UPDATE inventory SET on_hand = on_hand + $2 WHERE variant_id = $1", [r.variant_id, r.qty]);
      });
    }
  }
}
