// frontend/src/utils/deliveryChallanPrint.ts
//
// Delivery orders in this app track bundle-wise quantities only (no price —
// see delivery_order_items, which has no rate/amount column), and until now
// the only printable document tied to one was the tax invoice generated
// after "Convert to Invoice". But goods often need to physically move with
// a Delivery Challan alone — samples, job-work, branch transfers, or any
// shipment where the invoice isn't ready yet (or never happens). This opens
// a plain, non-tax printable challan for any delivery order regardless of
// its status, reusing the same client-side print pattern already used for
// HR forms (open a blank window, write the HTML, print) rather than adding
// a new backend PDF route for a document with no pricing to compute.
import { fetchProfile } from "../api/companyApi";

interface BundleLine {
  bundles: number;
  pieces_per_bundle: number;
  total: number;
}

interface DOItemForPrint {
  product_name: string;
  bundle_lines: BundleLine[];
  total_bundles: number;
  total_pieces: number;
  uom?: string; // bills only
}

interface DOForPrint {
  order_number: string;
  order_date: string;
  customer_name: string;
  items: DOItemForPrint[];
  // Set when the challan is made from a bill. A bill has no per-item bundles,
  // so the table shows quantity and unit, with the bill's bundle count on top.
  against_bill?: string;
  customer_address?: string;
  customer_gstin?: string;
  vehicle_number?: string;
  bundles_count?: number;
}

const escapeHtml = (s: string) =>
  (s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const fmtDate = (d: string) => {
  if (!d) return "-";
  const dt = new Date(d);
  return isNaN(dt.getTime()) ? d : dt.toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" });
};

export async function printDeliveryChallan(order: DOForPrint) {
  // Open the window synchronously, before any await — Chrome only allows
  // window.open() to bypass the popup blocker while it's still tied to the
  // click's user-activation window. Opening it after an awaited fetchProfile()
  // call below used to get silently blocked (printWindow === null, no error),
  // so the whole challan just never appeared even though the vehicle-number
  // prompt worked fine.
  const printWindow = window.open("", "_blank", "width=794,height=1123");
  if (!printWindow) {
    alert("The challan window was blocked. Allow pop-ups for this site and try again.");
    return;
  }
  printWindow.document.write("<p style=\"font-family:sans-serif;padding:24px;color:#64748b;\">Preparing challan…</p>");

  // Not every delivery needs a vehicle recorded (e.g. hand delivery, courier)
  // — asking each time and letting it be left blank keeps the challan
  // useful for both cases without a separate settings toggle.
  const vehicleNumber = (window.prompt("Vehicle number (optional) — leave blank if not applicable:", order.vehicle_number || "") || "").trim();

  let companyName = "Company Name";
  let addressLine = "";
  try {
    const p = await fetchProfile();
    addressLine = [p.address_line1, p.city_pincode, p.state].filter(Boolean).join(", ");
    companyName = p.company_name || companyName;
  } catch {
    // Best-effort — print with a blank header rather than failing entirely.
  }

  const totalBundles = order.items.reduce((s, i) => s + (Number(i.total_bundles) || 0), 0);
  const totalPieces = order.items.reduce((s, i) => s + (Number(i.total_pieces) || 0), 0);

  const fromBill = !!order.against_bill;
  const fmtQty = (n: number) => (Number(n) || 0).toLocaleString("en-IN", { maximumFractionDigits: 2 });

  const rowsHtml = order.items.map((item, idx) => {
    if (fromBill) {
      return `
      <tr>
        <td>${idx + 1}</td>
        <td>${escapeHtml(item.product_name || "-")}</td>
        <td class="text-center">${fmtQty(item.total_pieces)}</td>
        <td class="text-center">${escapeHtml(item.uom || "Pcs")}</td>
      </tr>`;
    }
    const bundleDetail = (item.bundle_lines || [])
      .map((b) => `${b.bundles}×${b.pieces_per_bundle}`)
      .join(", ");
    return `
      <tr>
        <td>${idx + 1}</td>
        <td>${escapeHtml(item.product_name || "-")}</td>
        <td style="font-size:10px;color:#555;">${escapeHtml(bundleDetail)}</td>
        <td class="text-center">${item.total_bundles || 0}</td>
        <td class="text-center">${item.total_pieces || 0}</td>
      </tr>`;
  }).join("");

  const html = `
<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
<title>Delivery Challan ${escapeHtml(order.order_number)}</title>
<style>
  * { margin:0; padding:0; box-sizing:border-box; }
  body { font-family: 'Arial', sans-serif; background: white; color: #000; padding: 32px; max-width: 794px; margin: 0 auto; }
  .header { border: 3px solid #000; padding: 16px 20px; margin-bottom: 20px; display: flex; justify-content: space-between; align-items: center; }
  .company-name { font-size: 20px; font-weight: 900; letter-spacing: -0.5px; }
  .company-sub { font-size: 10px; color: #333; margin-top: 2px; }
  .title-block { text-align: right; }
  .title { font-size: 16px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.5px; }
  .not-tax-invoice { font-size: 10px; color: #b45309; font-weight: 700; margin-top: 2px; }
  .meta-row { display: grid; grid-template-columns: 1fr 1fr 1fr 1fr; gap: 12px; margin-bottom: 20px; }
  .meta-label { font-size: 10px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.5px; color: #333; margin-bottom: 4px; }
  .meta-value { font-size: 13px; font-weight: 600; }
  table { width: 100%; border-collapse: collapse; margin-bottom: 20px; }
  th, td { border: 1px solid #000; padding: 8px 10px; font-size: 12px; text-align: left; }
  th { background: #f1f1f1; font-size: 10px; text-transform: uppercase; letter-spacing: 0.4px; }
  .text-center { text-align: center; }
  tfoot td { font-weight: 800; background: #f8f8f8; }
  .signature-row { display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 20px; margin-top: 48px; align-items: end; }
  .signature-block { text-align: center; }
  .signature-line { border-top: 1.5px solid #000; margin-bottom: 6px; padding-top: 48px; }
  .signature-label { font-size: 11px; font-weight: 700; text-transform: uppercase; }
  .seal-stamp { height: 84px; display: flex; align-items: center; justify-content: center; margin-bottom: 6px; transform: rotate(-7deg); }
  .footer-note { margin-top: 20px; font-size: 9px; color: #666; text-align: center; }
  @media print { body { padding: 20px; } .no-print { display: none; } @page { size: A4; margin: 15mm; } }
</style>
</head>
<body>
  <div class="header">
    <div>
      <div class="company-name">${escapeHtml(companyName)}</div>
      ${addressLine ? `<div class="company-sub">${escapeHtml(addressLine)}</div>` : ""}
    </div>
    <div class="title-block">
      <div class="title">Delivery Challan</div>
      <div class="not-tax-invoice">Not a Tax Invoice — for goods movement only</div>
    </div>
  </div>

  <div class="meta-row">
    <div>
      <div class="meta-label">Challan No.</div>
      <div class="meta-value">${escapeHtml(order.order_number)}</div>
    </div>
    <div>
      <div class="meta-label">Date</div>
      <div class="meta-value">${fmtDate(order.order_date)}</div>
    </div>
    <div>
      <div class="meta-label">Delivered To</div>
      <div class="meta-value">${escapeHtml(order.customer_name || "-")}</div>
      ${order.customer_address ? `<div class="company-sub">${escapeHtml(order.customer_address)}</div>` : ""}
      ${order.customer_gstin ? `<div class="company-sub">GSTIN: ${escapeHtml(order.customer_gstin)}</div>` : ""}
    </div>
    <div>
      <div class="meta-label">Vehicle No.</div>
      <div class="meta-value">${escapeHtml(vehicleNumber || "-")}</div>
    </div>${fromBill ? `
    <div>
      <div class="meta-label">Against Bill No.</div>
      <div class="meta-value">${escapeHtml(order.against_bill || "")}</div>
    </div>
    <div>
      <div class="meta-label">Bundles</div>
      <div class="meta-value">${Number(order.bundles_count) || "-"}</div>
    </div>` : ""}
  </div>

  <table>
    ${fromBill ? `<thead>
      <tr><th style="width:32px;">#</th><th>Product</th><th class="text-center">Quantity</th><th class="text-center">Unit</th></tr>
    </thead>
    <tbody>${rowsHtml}</tbody>
    <tfoot>
      <tr><td colspan="2" style="text-align:right;">TOTAL</td><td class="text-center">${fmtQty(totalPieces)}</td><td></td></tr>
    </tfoot>` : `<thead>
      <tr><th style="width:32px;">#</th><th>Product</th><th>Bundle Breakdown</th><th class="text-center">Bundles</th><th class="text-center">Pieces</th></tr>
    </thead>
    <tbody>${rowsHtml}</tbody>
    <tfoot>
      <tr><td colspan="3" style="text-align:right;">TOTAL</td><td class="text-center">${totalBundles}</td><td class="text-center">${totalPieces}</td></tr>
    </tfoot>`}
  </table>

  <div class="signature-row">
    <div class="signature-block"><div class="signature-line"></div><div class="signature-label">Dispatched By</div></div>
    <div class="signature-block">
      <div class="seal-stamp">
        <svg viewBox="0 0 120 120" width="92" height="92">
          <defs>
            <path id="sealTopCurve" d="M 12,64 A 48,48 0 0 1 108,64" fill="none" />
            <path id="sealBottomCurve" d="M 22,72 A 38,38 0 0 0 98,72" fill="none" />
          </defs>
          <circle cx="60" cy="60" r="53" fill="none" stroke="#1d4ed8" stroke-width="2.5" />
          <circle cx="60" cy="60" r="45" fill="none" stroke="#1d4ed8" stroke-width="1" />
          <text font-size="9.5" font-weight="700" letter-spacing="1.2" fill="#1d4ed8">
            <textPath href="#sealTopCurve" startOffset="50%" text-anchor="middle">${escapeHtml(companyName.toUpperCase())}</textPath>
          </text>
          <text font-size="7" font-weight="700" letter-spacing="1.5" fill="#1d4ed8">
            <textPath href="#sealBottomCurve" startOffset="50%" text-anchor="middle">AUTHORIZED SEAL</textPath>
          </text>
          <text x="60" y="58" font-size="10" font-weight="800" fill="#1d4ed8" text-anchor="middle">DISPATCHED</text>
          <text x="60" y="70" font-size="8" font-weight="600" fill="#1d4ed8" text-anchor="middle">${fmtDate(order.order_date)}</text>
        </svg>
      </div>
      <div class="signature-label">${escapeHtml(companyName)}</div>
    </div>
    <div class="signature-block"><div class="signature-line"></div><div class="signature-label">Received By</div></div>
  </div>

  <div class="footer-note">Goods received in good condition as per the quantities listed above.</div>
</body>
</html>`;

  printWindow.document.open();
  printWindow.document.write(html);
  printWindow.document.close();
  setTimeout(() => printWindow.print(), 500);
}
