import type { Product } from "../api/productApi";

export const NEW_STOCK_DAYS = 7;

/** Stock came in (purchase or opening stock) within the last week. */
export const isNewStock = (p: Product) =>
  !!p.last_stock_in && Date.now() - new Date(p.last_stock_in).getTime() < NEW_STOCK_DAYS * 86400000;

export const stockInDate = (p: Product) =>
  p.last_stock_in
    ? new Date(p.last_stock_in).toLocaleDateString("en-IN", { day: "2-digit", month: "short" })
    : "";

/**
 * Stock in the branch a sale will be deducted from: the branch the bill is
 * made in, otherwise the product's own branch or the main branch (the order
 * the server uses). null = unknown, or a Set, which holds no stock itself.
 */
export function stockForSale(p: Product, billBranchId: number | null) {
  if (p.is_set || !p.branch_stock) return null;
  const branchId = billBranchId || p.sale_branch_id || null;
  const here = p.branch_stock.find((b) => b.branch_id === branchId)?.stock ?? 0;
  const elsewhere = p.branch_stock.filter((b) => b.branch_id !== branchId && b.stock > 0);
  return { here, elsewhere };
}

const qty = (n: number) => n.toLocaleString("en-IN", { maximumFractionDigits: 2 });

export function stockNote(p: Product, billBranchId: number | null): { text: string; tone: "ok" | "warn" | "bad" } | null {
  const s = stockForSale(p, billBranchId);
  if (!s) return null;
  const other = s.elsewhere.map((b) => `${qty(b.stock)} in ${b.branch_name || `branch #${b.branch_id}`}`).join(", ");
  if (s.here > 0) return { text: `${qty(s.here)} in stock`, tone: "ok" };
  if (!other && p.is_auto_created && !p.last_stock_in) {
    return { text: "0 in stock · typed on a bill, never purchased", tone: "bad" };
  }
  return other ? { text: `0 here · ${other}`, tone: "warn" } : { text: "0 in stock", tone: "bad" };
}
