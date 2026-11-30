// Pure mapping helpers shared by the EPROLO importer, snapshot and order push.
//
// Deliberately free of DB and network access so they can be unit-tested directly
// (see map.test.ts) — they hold the logic most likely to break on odd supplier data:
// missing variants, missing images, zero costs, HTML descriptions, overlong titles.

import type { EproloOrderLine, EproloSourceProduct, EproloSourceVariant } from "./types";

/** EPROLO descriptions may be HTML; the storefront renders descriptions as plain text (like CJ/BigBuy). */
export function htmlToText(html: string): string {
  return html
    .replace(/<\s*br\s*\/?>/gi, "\n")
    .replace(/<\/\s*(p|div|li|tr|h[1-6])\s*>/gi, "\n")
    .replace(/<\s*li[^>]*>/gi, "• ")
    .replace(/<\s*img[^>]*>/gi, "")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#3[49];/g, "'")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Keep only usable absolute image URLs, preserving order (cover first) and dropping duplicates. */
export function cleanImages(urls: (string | null | undefined)[]): string[] {
  const out: string[] = [];
  for (const u of urls) {
    const url = u?.trim();
    if (!url || !/^https?:\/\//i.test(url)) continue;
    if (!out.includes(url)) out.push(url);
  }
  return out;
}

/** Total stock across variants, or the product's own stock for a single-variant product. */
export function totalStock(p: Pick<EproloSourceProduct, "stock" | "variants">): number {
  if (p.variants.length === 0) return Math.max(0, p.stock);
  return p.variants.reduce((sum, v) => sum + Math.max(0, v.stock), 0);
}

/**
 * Base cost of a product: the cheapest non-zero variant cost, falling back to the
 * product's own cost. Taking the cheapest keeps the advertised "from" price honest
 * and matches how the BigBuy importer picks a base cost.
 */
export function baseCostCents(p: Pick<EproloSourceProduct, "costCents" | "variants">): number {
  const costs = p.variants.map((v) => v.costCents).filter((c) => c > 0);
  if (costs.length === 0) return Math.max(0, p.costCents);
  const cheapest = Math.min(...costs);
  return p.costCents > 0 ? Math.min(cheapest, p.costCents) : cheapest;
}

/** Row shape for Prisma's `ProductVariant` create, derived from a normalised EPROLO product. */
export type VariantRow = { name: string; sku: string; costPrice: number; stock: number; position: number };

/**
 * Variant rows for an import. Single-variant EPROLO products get one "Default" row, so
 * the resulting Olozzo product looks exactly like a manual supplier's single-variant
 * product and the existing cart/checkout need no special case.
 */
export function variantRows(p: EproloSourceProduct): VariantRow[] {
  const base = baseCostCents(p);
  if (p.variants.length === 0) {
    return [{ name: "Default", sku: p.epSku, costPrice: base, stock: Math.max(0, p.stock), position: 0 }];
  }
  return p.variants.map((v, i) => ({
    name: v.name?.trim() || v.epSku || `Variant ${i + 1}`,
    sku: v.epSku || `${p.epSku}-${i + 1}`,
    costPrice: v.costCents > 0 ? v.costCents : base,
    stock: Math.max(0, v.stock),
    position: i,
  }));
}

/** Variant rows and EPROLO variants travel in the same order, so an import can zip them. */
export function variantPairs(p: EproloSourceProduct): { row: VariantRow; source: EproloSourceVariant | null }[] {
  const rows = variantRows(p);
  return rows.map((row, i) => ({ row, source: p.variants[i] ?? null }));
}

/** Split a full name into the first/last parts most supplier APIs ask for. */
export function splitName(full: string): { firstName: string; lastName: string } {
  const parts = full.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return { firstName: "Customer", lastName: "Customer" };
  if (parts.length === 1) return { firstName: parts[0], lastName: parts[0] };
  return { firstName: parts[0], lastName: parts.slice(1).join(" ") };
}

/**
 * Order lines for a submission: one per order item that has a mapped EPROLO variant.
 * Items with no mapping are returned separately so the caller can refuse to submit a
 * partial order rather than silently shipping less than the customer bought.
 */
export function orderLines(
  items: { variantId: string | null; quantity: number; title: string }[],
  mapping: Map<string, { epSku: string; epVariantId: string }>,
): { lines: EproloOrderLine[]; unmapped: string[] } {
  const lines: EproloOrderLine[] = [];
  const unmapped: string[] = [];
  for (const item of items) {
    const map = item.variantId ? mapping.get(item.variantId) : undefined;
    if (!map || item.quantity <= 0) {
      unmapped.push(item.title);
      continue;
    }
    lines.push({ epSku: map.epSku, epVariantId: map.epVariantId, quantity: item.quantity });
  }
  return { lines, unmapped };
}
