// Cash note count, shared by every bill page. The server refuses a cash payment
// whose notes do not contain the "Denomination:" text built here.
export type DenomCount = Record<number, string>;

export const DENOMINATIONS = [500, 200, 100, 50, 20, 10, 5, 2, 1];

export const denomTotalFor = (denom?: DenomCount) =>
  DENOMINATIONS.reduce((sum, d) => sum + (Number(denom?.[d]) || 0) * d, 0);

export const denomNotesFor = (denom?: DenomCount, amount?: number) => {
  const parts = DENOMINATIONS.filter((d) => Number(denom?.[d]) > 0).map((d) => `₹${d}×${denom?.[d]}`);
  if (!parts.length) return "";
  const counted = denomTotalFor(denom);
  const change = amount != null ? Math.round((counted - amount) * 100) / 100 : 0;
  const changeNote = change > 0 ? ` (Received ₹${counted}, change given ₹${change})` : "";
  return `Denomination: ${parts.join(", ")}${changeNote}`;
};
