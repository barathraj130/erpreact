import React, { useEffect, useState } from "react";
import {
    FaCalendarAlt,
    FaCheckCircle,
    FaDownload,
    FaFileInvoiceDollar,
    FaInfoCircle,
    FaPrint,
    FaReceipt,
    FaTimesCircle,
    FaTimes,
    FaTrash,
    FaUndo,
    FaWallet,
} from "react-icons/fa";
import {
    CustomerLedgerEntry,
    CustomerLedgerResponse,
    fetchCustomerLedger,
} from "../api/userApi";
import { apiFetch } from "../utils/api";

interface TransactionHistoryModalProps {
  isOpen: boolean;
  onClose: () => void;
  entityType: "supplier" | "customer";
  entityId: number;
  entityName: string;
  /** Called after a round-off is successfully applied, so parent can refresh its list */
  onRoundOffApplied?: () => void;
  // Merged-ledger context (same owner, separate company entities) — purely
  // informational here. The ledger/round-off data above always stays this
  // one customer's own (never the group's), so round-off can never be
  // posted in excess of what this specific company actually owes.
  groupBalance?: number;
  groupMembers?: { id: number; name: string }[];
  groupSize?: number;
}

function formatDate(value?: string | null) {
  if (!value) return "—";
  return new Date(value).toLocaleDateString("en-GB", {
    day: "2-digit",
    month: "short",
    year: "numeric",
  });
}

function formatDateTime(value?: string | null) {
  if (!value) return "—";
  return new Date(value).toLocaleString("en-GB", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function fmt(amount: number) {
  return new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    minimumFractionDigits: 0,
    maximumFractionDigits: 2,
  }).format(Number(amount || 0));
}

function exportCustomerLedgerCsv(
  name: string,
  summary: CustomerLedgerResponse["summary"],
  rows: CustomerLedgerEntry[],
) {
  const csvRows = [
    ["Customer", name],
    ["Opening Balance", summary.opening_balance],
    ["Total Billed", summary.total_billed],
    ["Total Paid", summary.total_paid],
    ["Total Returns", summary.total_returns],
    ["Pending", summary.pending_amount],
    [],
    [
      "Date",
      "Particulars",
      "Type",
      "Invoice",
      "Payment Method",
      "Bank Name",
      "Bank Transaction ID",
      "Debit",
      "Credit",
      "Running Balance",
    ],
    ...rows.map((row) => [
      formatDate(row.date),
      row.description,
      row.type,
      row.invoice_number || "",
      row.payment_method || "",
      row.bank_name || "",
      row.bank_transaction_id || "",
      row.debit,
      row.credit,
      row.running_balance,
    ]),
  ];

  const csv = csvRows
    .map((row) =>
      row
        .map((cell) => `"${String(cell ?? "").replace(/"/g, '""')}"`)
        .join(","),
    )
    .join("\n");

  const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `${name.replace(/\s+/g, "_")}_ledger.csv`;
  link.click();
  URL.revokeObjectURL(url);
}

interface RoundOffForm {
  amount: string;
  date: string;
  notes: string;
}

const TransactionHistoryModal: React.FC<TransactionHistoryModalProps> = ({
  isOpen,
  onClose,
  entityType,
  entityId,
  entityName,
  onRoundOffApplied,
  groupBalance,
  groupMembers,
  groupSize,
}) => {
  const isMergedGroup = entityType === "customer" && (groupSize || 1) > 1;
  const [supplierLedger, setSupplierLedger] = useState<any>(null);
  const [customerLedger, setCustomerLedger] = useState<CustomerLedgerResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [filters, setFilters] = useState({ start_date: "", end_date: "", payment_method: "" });
  const [isMobile, setIsMobile] = useState(window.innerWidth <= 768);
  const [showRoundOff, setShowRoundOff] = useState(false);
  const [roundOffForm, setRoundOffForm] = useState<RoundOffForm>({ amount: "", date: new Date().toISOString().split("T")[0], notes: "" });
  const [roundOffLoading, setRoundOffLoading] = useState(false);
  const [roundOffMsg, setRoundOffMsg] = useState<{ type: "success" | "error"; text: string } | null>(null);
  // Merged-ledger groups open on the combined view (every member company's
  // entries, one running balance). "This company" switches back to the
  // per-customer statement — the only view round-off is allowed from.
  const [combinedView, setCombinedView] = useState(true);
  const showCombined = isMergedGroup && combinedView;

  useEffect(() => {
    const onResize = () => setIsMobile(window.innerWidth <= 768);
    window.addEventListener("resize", onResize);
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("resize", onResize);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [onClose]);

  const loadData = async () => {
    if (!isOpen) return;
    setLoading(true);
    try {
      if (entityType === "customer") {
        const ledger = await fetchCustomerLedger(entityId, {
          start_date: filters.start_date || undefined,
          end_date: filters.end_date || undefined,
          payment_method: filters.payment_method || undefined,
          merged: showCombined,
        });
        setCustomerLedger(ledger);
      } else {
        const response = await apiFetch(`/ledger/supplier/${entityId}?start_date=${filters.start_date || ""}&end_date=${filters.end_date || ""}`);
        const data = await response.json();
        setSupplierLedger(data);
      }
    } catch (error) {
      console.error("Failed to fetch ledger data", error);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { loadData(); }, [isOpen, entityId, entityType, filters.start_date, filters.end_date, filters.payment_method, showCombined]);
  
  useEffect(() => {
    if (!isOpen || entityType !== "customer") return;
    const interval = window.setInterval(loadData, 15000);
    return () => window.clearInterval(interval);
  }, [isOpen, entityType, entityId, filters.start_date, filters.end_date, filters.payment_method, showCombined]);

  const supplierTransactions = supplierLedger?.transactions || [];
  const customerRows = customerLedger?.transactions || [];
  const customerSummary = customerLedger?.summary;
  // Informational only — never affects the summary cards or running balance
  // above (backdated entries never touch the live balance by design).
  const backdatedEntries: { id: number; transaction_date: string; amount: number; description: string; backdated_reason: string }[] =
    (entityType === "customer" ? customerLedger?.backdated_entries : supplierLedger?.backdated_entries) || [];
  const initials = entityName ? entityName.charAt(0).toUpperCase() : "?";
  const hasFilters = filters.start_date || filters.end_date || filters.payment_method;

  const pendingAmount = customerSummary?.pending_amount || 0;
  const isAdvance = pendingAmount < 0;

  const handleRoundOffSubmit = async () => {
    const amt = parseFloat(roundOffForm.amount);
    if (!amt || amt <= 0) { setRoundOffMsg({ type: "error", text: "Enter a valid positive amount" }); return; }
    if (amt > pendingAmount) { setRoundOffMsg({ type: "error", text: `Cannot exceed pending balance of ${fmt(pendingAmount)}` }); return; }
    setRoundOffLoading(true);
    setRoundOffMsg(null);
    try {
      const res = await apiFetch("/payments/round-off", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ customer_id: entityId, amount: amt, date: roundOffForm.date, notes: roundOffForm.notes }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed");
      setRoundOffMsg({ type: "success", text: `Round off of ${fmt(amt)} applied! New pending: ${fmt(data.new_pending ?? 0)}` });
      setRoundOffForm({ amount: "", date: new Date().toISOString().split("T")[0], notes: "" });
      await loadData();            // refresh ledger entries inside modal
      onRoundOffApplied?.();       // tell parent to refresh customer list
    } catch (e: any) {
      setRoundOffMsg({ type: "error", text: e.message });
    } finally {
      setRoundOffLoading(false);
    }
  };

  const handlePrint = async () => {
    // Open the window synchronously (before any await) so popup blockers still
    // treat this as a direct result of the click.
    const printWindow = window.open("", "_blank", "width=900,height=700");
    if (!printWindow) return;

    let letterhead = { business_name: "", address: "", gstin: "", phone: "", email: "" };
    try {
      const res = await apiFetch("/billing-config/format");
      if (res.ok) letterhead = await res.json();
    } catch {
      // fall back to blank letterhead rather than blocking the print
    }

    const summary = customerSummary;
    const rows = entityType === "customer" ? customerRows : supplierTransactions;
    const ob = entityType === "customer"
      ? (summary?.opening_balance || 0)
      : (supplierLedger?.summary?.opening_balance || 0);

    const rowsHtml = rows.map((row: any) => `
      <tr>
        <td>${formatDate(row.date)}</td>
        <td>
          <div style="font-weight:600">${row.description || row.type || "—"}</div>
          ${row.invoice_number ? `<div style="font-size:11px;color:#64748b">${row.invoice_number}</div>` : ""}
          ${showCombined && row.billed_to ? `<div style="font-size:11px;color:#4f46e5;font-weight:600">${row.billed_to}</div>` : ""}
        </td>
        <td>${row.reference_no || row.bank_transaction_id || "—"}</td>
        <td style="text-align:right;color:#dc2626">${row.debit ? fmt(row.debit) : "—"}</td>
        <td style="text-align:right;color:#059669">${row.credit ? fmt(row.credit) : "—"}</td>
        <td style="text-align:right;font-weight:700">${row.running_balance !== undefined ? fmt(row.running_balance) : "—"}</td>
      </tr>
    `).join("");

    printWindow.document.write(`
      <!DOCTYPE html>
      <html>
      <head>
        <title>Account Ledger — ${showCombined ? (customerLedger?.group_members || groupMembers || []).map((g: any) => g.name).join(' + ') : entityName}</title>
        <meta charset="utf-8"/>
        <style>
          * { box-sizing: border-box; margin: 0; padding: 0; }
          body { font-family: 'Segoe UI', Arial, sans-serif; font-size: 13px; color: #1e293b; padding: 32px; }
          .letterhead { text-align: center; border-bottom: 3px double #0f172a; padding-bottom: 14px; margin-bottom: 16px; }
          .lh-company { font-size: 26px; font-weight: 800; color: #0f172a; letter-spacing: 0.5px; }
          .lh-address { font-size: 11.5px; color: #475569; margin-top: 4px; }
          .lh-contact { font-size: 11px; color: #64748b; margin-top: 2px; }
          .lh-gstin { font-size: 11.5px; font-weight: 700; color: #0f172a; margin-top: 4px; }
          .header { display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: 24px; padding-bottom: 16px; border-bottom: 2px solid #0f172a; }
          .doc-title { font-size: 15px; font-weight: 700; color: #0f172a; letter-spacing: 0.06em; text-transform: uppercase; }
          .doc-subtitle { font-size: 12px; font-weight: 600; color: #64748b; margin-top: 2px; }
          .customer-block { text-align: right; }
          .customer-name { font-size: 16px; font-weight: 700; }
          .print-date { font-size: 11px; color: #64748b; margin-top: 4px; }
          .summary { display: grid; grid-template-columns: repeat(5, 1fr); gap: 12px; margin-bottom: 24px; }
          .summary-card { border: 1px solid #e2e8f0; border-radius: 8px; padding: 10px 14px; }
          .summary-label { font-size: 10px; font-weight: 700; color: #64748b; text-transform: uppercase; letter-spacing: 0.05em; margin-bottom: 4px; }
          .summary-value { font-size: 15px; font-weight: 800; }
          table { width: 100%; border-collapse: collapse; font-size: 12px; }
          th { background: #f8fafc; padding: 10px 12px; text-align: left; font-size: 10px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.06em; color: #64748b; border-bottom: 1px solid #e2e8f0; }
          td { padding: 9px 12px; border-bottom: 1px solid #f1f5f9; vertical-align: top; }
          tr:last-child td { border-bottom: none; }
          .ob-row td { background: #f0fdf4; font-weight: 600; }
          .footer { margin-top: 32px; padding-top: 16px; border-top: 1px solid #e2e8f0; display: flex; justify-content: space-between; font-size: 11px; color: #94a3b8; }
          @media print { body { padding: 16px; } @page { margin: 12mm; } }
        </style>
      </head>
      <body>
        <div class="letterhead">
          <div class="lh-company">${letterhead.business_name || "JBS KNIT WEAR"}</div>
          ${letterhead.address ? `<div class="lh-address">${letterhead.address}</div>` : ""}
          ${(letterhead.phone || letterhead.email) ? `<div class="lh-contact">${[letterhead.phone ? `Ph: ${letterhead.phone}` : "", letterhead.email || ""].filter(Boolean).join(" &nbsp;|&nbsp; ")}</div>` : ""}
          ${letterhead.gstin ? `<div class="lh-gstin">GSTIN: ${letterhead.gstin}</div>` : ""}
        </div>

        <div class="header">
          <div>
            <div class="doc-title">Account Statement</div>
            <div class="doc-subtitle">Customer Ledger</div>
          </div>
          <div class="customer-block">
            <div class="customer-name">${entityName}</div>
            <div class="customer-block" style="text-transform:uppercase;font-size:11px;color:#64748b;margin-top:2px">${entityType}</div>
            <div class="print-date">Printed: ${new Date().toLocaleString("en-IN")}</div>
          </div>
        </div>

        ${isMergedGroup ? `
        <div style="background:#eef2ff;border:1px solid #c7d2fe;border-radius:8px;padding:8px 14px;margin-bottom:16px;font-size:11.5px;color:#312e81;">
          🔗 Merged ledger — combined balance ${fmt(groupBalance || 0)} across: ${(groupMembers || []).map((m) => m.name).join(", ")}.
          Figures below are this company's own balance only.
        </div>` : ""}

        <div class="summary">
          ${ob !== 0 ? `<div class="summary-card"><div class="summary-label">Opening Balance</div><div class="summary-value" style="color:#6366f1">${fmt(ob)}</div></div>` : ""}
          ${summary ? `
            <div class="summary-card"><div class="summary-label">Total Billed</div><div class="summary-value" style="color:#0f766e">${fmt(summary.total_billed)}</div></div>
            <div class="summary-card"><div class="summary-label">Total Paid</div><div class="summary-value" style="color:#2563eb">${fmt(summary.total_paid)}</div></div>
            <div class="summary-card"><div class="summary-label">Total Returns</div><div class="summary-value" style="color:#d97706">${fmt(summary.total_returns || 0)}</div></div>
            <div class="summary-card"><div class="summary-label">${(summary.pending_amount || 0) < 0 ? "Advance Balance" : "Pending Amount"}</div>
              <div class="summary-value" style="color:${(summary.pending_amount || 0) < 0 ? "#059669" : "#dc2626"}">${fmt(Math.abs(summary.pending_amount || 0))}</div></div>
          ` : ""}
        </div>

        <table>
          <thead>
            <tr>
              <th>Date</th>
              <th>Particulars</th>
              <th>Reference</th>
              <th style="text-align:right">Debit (₹)</th>
              <th style="text-align:right">Credit (₹)</th>
              <th style="text-align:right">Balance (₹)</th>
            </tr>
          </thead>
          <tbody>
            ${ob !== 0 ? `<tr class="ob-row"><td>—</td><td><div style="font-weight:700;color:#15803d">Opening Balance</div><div style="font-size:11px;color:#64748b">Balance brought forward</div></td><td>—</td><td style="text-align:right">—</td><td style="text-align:right">—</td><td style="text-align:right;color:#15803d;font-weight:700">${fmt(ob)}</td></tr>` : ""}
            ${rowsHtml}
          </tbody>
        </table>

        <div class="footer">
          <span>${rows.length} entries · Formula: Opening + Bills − Payments − Returns − Round Offs</span>
          <span>Generated by Fluxora ERP</span>
        </div>

        <script>window.onload = () => { window.print(); }<\/script>
      </body>
      </html>
    `);
    printWindow.document.close();
  };

  const handleDeleteEntry = async (entryId: number, entryType: string, description: string, ownerCustomerId?: number | null) => {
    if (!window.confirm(`Delete "${description}" entry? This cannot be undone.`)) return;
    try {
      const ownerId = ownerCustomerId || entityId;
      const res = await apiFetch(`/users/${ownerId}/ledger-entry/${entryId}?type=${encodeURIComponent(entryType)}`, { method: 'DELETE' });
      const json = await res.json();
      if (!res.ok) { alert(json.error || 'Failed to delete entry'); return; }
      await loadData();
      if (entryType === 'BALANCE_ADJUSTMENT') onRoundOffApplied?.(); // refresh the customer list
    } catch {
      alert('Failed to delete entry');
    }
  };

  const summaryCards = entityType === "customer" ? [
    { label: "Opening Balance", value: customerSummary?.opening_balance || 0, color: "#6366f1", bg: "#eef2ff", icon: <FaInfoCircle size={14} /> },
    { label: "Total Billed", value: customerSummary?.total_billed || 0, color: "#0f766e", bg: "#f0fdfa", icon: <FaFileInvoiceDollar size={14} /> },
    { label: "Total Paid", value: customerSummary?.total_paid || 0, color: "#2563eb", bg: "#eff6ff", icon: <FaCheckCircle size={14} /> },
    { label: "Total Returns", value: customerSummary?.total_returns || 0, color: "#d97706", bg: "#fffbeb", icon: <FaUndo size={14} /> },
    {
      label: isAdvance ? "Advance Balance" : "Pending Amount",
      value: Math.abs(pendingAmount),
      color: isAdvance ? "#059669" : "#dc2626",
      bg: isAdvance ? "#f0fdf4" : "#fef2f2",
      icon: <FaWallet size={14} />,
    },
  ] : [
    { label: "Total Bills", value: supplierLedger?.summary?.total_billed || 0, color: "#dc2626", bg: "#fef2f2", icon: <FaFileInvoiceDollar size={14} /> },
    { label: "Total Paid", value: supplierLedger?.summary?.total_paid || 0, color: "#0f766e", bg: "#f0fdfa", icon: <FaCheckCircle size={14} /> },
    { label: "Opening Bal", value: supplierLedger?.summary?.opening_balance || 0, color: "#94a3b8", bg: "#f8fafc", icon: <FaInfoCircle size={14} /> },
    { label: "Current Payable", value: supplierLedger?.summary?.pending_amount || 0, color: "#dc2626", bg: "#fff1f1", icon: <FaWallet size={14} /> },
  ];

  if (!isOpen) return null;

  return (
    <>
      <style>{`
        .thm-overlay {
          position: fixed;
          inset: 0;
          background: rgba(15, 23, 42, 0.5);
          backdrop-filter: blur(12px);
          -webkit-backdrop-filter: blur(12px);
          z-index: 9999;
          display: flex;
          align-items: center;
          justify-content: center;
          padding: ${isMobile ? "0" : "24px"};
        }
        .thm-modal {
          width: ${isMobile ? "100%" : "min(1120px, calc(100vw - 48px))"};
          max-height: ${isMobile ? "100dvh" : "calc(100vh - 48px)"};
          background: #ffffff;
          border-radius: ${isMobile ? "0" : "20px"};
          border: 1px solid #e2e8f0;
          box-shadow: 0 32px 96px rgba(15, 23, 42, 0.22);
          display: flex;
          flex-direction: column;
          overflow: hidden;
        }
        .thm-header {
          padding: 16px 24px;
          border-bottom: 1px solid #f1f5f9;
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 12px;
        }
        .thm-avatar {
          width: 44px; height: 44px;
          border-radius: 12px;
          background: #dbeafe;
          color: #2563eb;
          display: grid; place-items: center;
          font-weight: 800;
        }
        .thm-title { font-size: 20px; font-weight: 800; color: #0f172a; margin: 0; }
        .thm-meta { display: flex; gap: 8px; align-items: center; margin-top: 4px; }
        .thm-badge { font-size: 10px; font-weight: 700; background: #dbeafe; color: #1d4ed8; padding: 2px 8px; border-radius: 999px; text-transform: uppercase; }
        
        .thm-body { flex: 1; overflow: hidden; padding: 24px; display: flex; flex-direction: column; gap: 20px; min-height: 0; }
        .thm-info-bar { background: #f0f9ff; border: 1px solid #bae6fd; border-radius: 12px; padding: 12px 16px; display: flex; align-items: center; gap: 10px; font-size: 13px; }
        .thm-summary-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(130px, 1fr)); gap: 12px; }
        .thm-stat-card { background: #fff; border: 1px solid #e2e8f0; border-radius: 14px; padding: 16px; }
        .thm-stat-label { font-size: 11px; font-weight: 700; color: #64748b; text-transform: uppercase; }
        .thm-stat-value { font-size: 22px; font-weight: 900; margin-top: 4px; }
        
        .thm-content-grid { display: grid; grid-template-columns: 1fr 280px; gap: 20px; flex: 1; min-height: 0; }
        .thm-card { border: 1px solid #e2e8f0; border-radius: 14px; background: #fff; overflow: hidden; display: flex; flex-direction: column; min-height: 0; }
        .thm-filters-row { padding: 16px; border-bottom: 1px solid #f1f5f9; background: #fafafa; display: grid; grid-template-columns: 1fr 1fr 1fr auto; gap: 12px; align-items: end; }
        .thm-input { width: 100%; height: 38px; border: 1px solid #e2e8f0; border-radius: 8px; padding: 0 10px; font-size: 13px; }
        .thm-reset-btn { height: 38px; border-radius: 8px; border: 1px solid #e2e8f0; background: #fff; font-weight: 700; font-size: 12px; padding: 0 12px; cursor: pointer; }
        
        .thm-table-wrap { overflow-x: auto; overflow-y: auto; flex: 1; min-height: 0; }
        .thm-table { width: 100%; border-collapse: collapse; }
        .thm-table th { background: #f8fafc; padding: 12px 16px; text-align: left; font-size: 11px; color: #94a3b8; text-transform: uppercase; }
        .thm-table td { padding: 14px 16px; border-bottom: 1px solid #f1f5f9; font-size: 13px; }
        .thm-table th.right, .thm-table td.right { text-align: right; }
        
        .thm-sidebar { border: 1px solid #e2e8f0; border-radius: 14px; overflow: hidden; height: fit-content; }
        .thm-sidebar-header { padding: 14px 16px; background: #f8fafc; border-bottom: 1px solid #f1f5f9; font-weight: 800; font-size: 13px; display: flex; align-items: center; gap: 8px; }
        .thm-sidebar-desc { padding: 16px; font-size: 12px; color: #64748b; line-height: 1.6; border-bottom: 1px solid #f1f5f9; }
        .thm-info-items { padding: 16px; display: grid; gap: 12px; }
        .thm-info-item { background: #fafafa; border: 1px solid #f1f5f9; border-radius: 10px; padding: 12px; }
        .thm-info-item-title { font-weight: 800; font-size: 12px; margin-bottom: 4px; display: flex; align-items: center; gap: 6px; }
        .thm-info-item-text { font-size: 11.5px; color: #64748b; }
        .thm-opening-bal { padding: 16px; border-top: 1px solid #f1f5f9; background: #f0fdf4; }
        
        .thm-footer { padding: 16px 24px; border-top: 1px solid #f1f5f9; display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; }
        .thm-btn-done { height: 40px; padding: 0 24px; border-radius: 8px; background: #0f172a; color: #fff; font-weight: 700; border: none; cursor: pointer; }
        .thm-btn-close { width: 36px; height: 36px; border-radius: 8px; border: 1px solid #e2e8f0; background: #fff; color: #94a3b8; cursor: pointer; display: grid; place-items: center; }
        .thm-btn-roundoff { height: 40px; padding: 0 18px; border-radius: 8px; background: #fff7ed; color: #c2410c; font-weight: 700; border: 1px solid #fed7aa; cursor: pointer; font-size: 13px; display: flex; align-items: center; gap: 6px; }
        .thm-btn-roundoff:hover { background: #ffedd5; }
        .thm-roundoff-panel { background: #fff7ed; border: 1px solid #fed7aa; border-radius: 14px; padding: 18px 20px; margin: 0 24px 0 24px; display: flex; flex-direction: column; gap: 14px; }
        .thm-roundoff-title { font-weight: 800; font-size: 14px; color: #7c2d12; display: flex; align-items: center; gap: 8px; }
        .thm-roundoff-grid { display: grid; grid-template-columns: 1fr 1fr 2fr; gap: 12px; align-items: end; }
        .thm-roundoff-label { font-size: 11px; font-weight: 700; color: #9a3412; margin-bottom: 4px; text-transform: uppercase; }
        .thm-roundoff-input { width: 100%; height: 38px; border: 1px solid #fdba74; border-radius: 8px; padding: 0 10px; font-size: 13px; background: #fff; box-sizing: border-box; }
        .thm-roundoff-input:focus { outline: none; border-color: #f97316; }
        .thm-btn-apply { height: 38px; padding: 0 20px; border-radius: 8px; background: #ea580c; color: #fff; font-weight: 700; border: none; cursor: pointer; font-size: 13px; white-space: nowrap; }
        .thm-btn-apply:disabled { opacity: 0.6; cursor: not-allowed; }
        .thm-roundoff-info { font-size: 12px; color: #9a3412; background: #ffedd5; border-radius: 8px; padding: 8px 12px; }
        @media (max-width: 768px) { .thm-roundoff-grid { grid-template-columns: 1fr 1fr; } }
        
        .thm-row-type-badge { padding: 2px 6px; border-radius: 4px; font-size: 10px; font-weight: 700; text-transform: uppercase; margin-right: 6px; }
        .thm-skeleton { height: 40px; background: #f1f5f9; border-radius: 8px; animation: thmPulse 1.5s infinite; }
        @keyframes thmPulse { 0% { opacity: 0.6 } 50% { opacity: 1 } 100% { opacity: 0.6 } }

        @media (max-width: 768px) {
          .thm-content-grid { grid-template-columns: 1fr; }
          .thm-summary-grid { grid-template-columns: 1fr 1fr; }
          .thm-filters-row { grid-template-columns: 1fr 1fr; }
          .thm-modal { border-radius: 0; max-height: 100dvh; }
        }
      `}</style>

      <div className="thm-overlay" onClick={onClose}>
        <div className="thm-modal" onClick={(e) => e.stopPropagation()}>
          <div className="thm-header">
            <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
              <div className="thm-avatar">{initials}</div>
              <div>
                <h2 className="thm-title">Account Ledger</h2>
                <div className="thm-meta">
                  <span style={{ fontWeight: 700 }}>{entityName}</span>
                  <span className="thm-badge">{entityType}</span>
                </div>
              </div>
            </div>
            <button className="thm-btn-close" onClick={onClose}><FaTimes /></button>
          </div>

          <div className="thm-body">
            <div className="thm-info-bar">
              <FaInfoCircle color="#0ea5e9" size={14} />
              <div>
                {entityType === "customer" ? (
                  <span>Formula: <strong>Opening + Bills − Payments − Returns − Round Offs</strong></span>
                ) : (
                  <span>Formula: <strong>Opening + Bills − Payments</strong></span>
                )}
              </div>
            </div>

            {isMergedGroup && (
              <div className="thm-info-bar" style={{ background: "#eef2ff", borderColor: "#c7d2fe" }}>
                <span style={{ fontSize: 14 }}>🔗</span>
                <div>
                  <span>Merged ledger — combined balance <strong>{fmt(groupBalance || 0)}</strong> across: {(groupMembers || []).map((m) => m.name).join(", ")}.</span>{" "}
                  <span style={{ color: "#64748b" }}>
                    {showCombined
                      ? "Showing every company's entries below, tagged with the company billed. Switch to “This company” to round off."
                      : "Showing this company's own entries and balance only."}
                  </span>
                  <div style={{ display: "inline-flex", gap: 6, marginTop: 8 }}>
                    {[{ v: true, label: "Combined" }, { v: false, label: "This company" }].map((opt) => (
                      <button
                        key={opt.label}
                        onClick={() => { setCombinedView(opt.v); setShowRoundOff(false); setRoundOffMsg(null); }}
                        style={{
                          padding: "4px 12px", borderRadius: 999, fontSize: 12, fontWeight: 700, cursor: "pointer",
                          border: "1px solid #a5b4fc",
                          background: combinedView === opt.v ? "#4f46e5" : "#fff",
                          color: combinedView === opt.v ? "#fff" : "#4f46e5",
                        }}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            )}

            <div className="thm-summary-grid">
              {summaryCards.map((card) => (
                <div key={card.label} className="thm-stat-card" style={{ borderLeft: `3px solid ${card.color}` }}>
                  <div className="thm-stat-label">{card.label}</div>
                  <div className="thm-stat-value" style={{ color: card.color }}>{fmt(card.value)}</div>
                </div>
              ))}
            </div>

            {/* TEMPORARY diagnostic — remove once the list/ledger pending-amount mismatch is confirmed root-caused */}
            {entityType === "customer" && (customerSummary as any)?.debug && (
              <div style={{ fontSize: "0.65rem", color: "#94a3b8", fontFamily: "monospace", padding: "4px 24px 0" }}>
                debug: list_style_total={fmt((customerSummary as any).debug.list_style_total_amount_sum)} | name_only_excluded_by_list={fmt((customerSummary as any).debug.name_only_total_amount_excluded_by_list)} | discount_sum={fmt((customerSummary as any).debug.discount_sum)} | bundle_sum={fmt((customerSummary as any).debug.bundle_sum)} | ledger_total_billed={fmt((customerSummary as any).debug.ledger_total_billed)} | ledger_total_paid={fmt((customerSummary as any).debug.ledger_total_paid)} | ledger_total_returns={fmt((customerSummary as any).debug.ledger_total_returns)}
              </div>
            )}

            <div className="thm-content-grid">
              <div className="thm-card">
                <div className="thm-filters-row">
                  <div className="thm-filter-group">
                    <label>From</label>
                    <input type="date" className="thm-input" value={filters.start_date} onChange={e => setFilters(f => ({...f, start_date: e.target.value}))} />
                  </div>
                  <div className="thm-filter-group">
                    <label>To</label>
                    <input type="date" className="thm-input" value={filters.end_date} onChange={e => setFilters(f => ({...f, end_date: e.target.value}))} />
                  </div>
                  <div className="thm-filter-group">
                    <label>Method</label>
                    <select className="thm-input" value={filters.payment_method} onChange={e => setFilters(f => ({...f, payment_method: e.target.value}))}>
                      <option value="">All</option>
                      <option value="CASH">Cash</option>
                      <option value="BANK">Bank</option>
                    </select>
                  </div>
                  <button className="thm-reset-btn" onClick={() => setFilters({start_date: '', end_date: '', payment_method: ''})}>Reset</button>
                </div>

                <div className="thm-table-wrap">
                  {loading ? (
                    <div style={{ padding: 20, display: 'grid', gap: 12 }}>
                      {[1, 2, 3, 4].map(n => <div key={n} className="thm-skeleton" />)}
                    </div>
                  ) : (entityType === "customer" ? customerRows : supplierTransactions).length === 0 ? (
                    <div style={{ padding: 40, textAlign: 'center', color: '#94a3b8' }}>No entries found.</div>
                  ) : (
                    <table className="thm-table">
                      <thead>
                        <tr>
                          <th>Date</th>
                          <th>Particulars</th>
                          <th>Ref</th>
                          <th className="right">Debit</th>
                          <th className="right">Credit</th>
                          <th className="right">Balance</th>
                          <th></th>
                        </tr>
                      </thead>
                      <tbody>
                        {/* Opening Balance row — always pinned first */}
                        {(() => {
                          const ob = entityType === "customer"
                            ? (customerSummary?.opening_balance || 0)
                            : (supplierLedger?.summary?.opening_balance || 0);
                          if (ob === 0) return null;
                          return (
                            <tr key="opening-balance" style={{ background: "#f0fdf4", borderBottom: "2px solid #bbf7d0" }}>
                              <td style={{ whiteSpace: "nowrap", color: "#64748b", fontSize: 12 }}>—</td>
                              <td>
                                <div style={{ fontWeight: 700, color: "#15803d" }}>Opening Balance</div>
                                <div style={{ fontSize: 10, color: "#86efac", marginTop: 2 }}>
                                  <span className="thm-row-type-badge" style={{ background: "#dcfce7", color: "#15803d" }}>OPENING</span>
                                  Balance brought forward
                                </div>
                              </td>
                              <td>—</td>
                              <td className="right" style={{ color: "#cbd5e1" }}>—</td>
                              <td className="right" style={{ color: "#cbd5e1" }}>—</td>
                              <td className="right" style={{ fontWeight: 800, color: "#15803d" }}>{fmt(ob)}</td>
                              {entityType === "customer" && <td />}
                            </tr>
                          );
                        })()}
                        {(entityType === "customer" ? customerRows : supplierTransactions).map((row: any) => (
                          <tr key={`${row.billed_to_id ?? ""}-${row.type}-${row.id}`}>
                            <td style={{ whiteSpace: 'nowrap' }}><FaCalendarAlt size={10} style={{marginRight: 6, color: '#cbd5e1'}} />{formatDate(row.date)}</td>
                            <td>
                              <div style={{ fontWeight: 700 }}>{row.description}</div>
                              <div style={{ fontSize: 10, color: '#94a3b8', marginTop: 2 }}>
                                <span className="thm-row-type-badge" style={{
                                  background: row.type === 'ROUND_OFF' ? '#fff7ed' : (row.type === 'BILL' || row.type === 'INVOICE') ? '#eff6ff' : '#f0fdf4',
                                  color: row.type === 'ROUND_OFF' ? '#c2410c' : (row.type === 'BILL' || row.type === 'INVOICE') ? '#2563eb' : '#16a34a'
                                }}>{row.type === 'ROUND_OFF' ? 'ROUND OFF' : row.type === 'BALANCE_ADJUSTMENT' ? 'ADJUSTMENT' : row.type}</span>
                                {row.category === 'ROUND_OFF' ? 'Discount/Write-off' : row.category}
                                {row.payment_method && <span style={{ marginLeft: 6 }}>via {row.payment_method}</span>}
                                {showCombined && row.billed_to && (
                                  <span style={{ marginLeft: 6, color: "#4f46e5", fontWeight: 700 }}>· {row.billed_to}</span>
                                )}
                              </div>
                            </td>
                            <td>{row.invoice_number || row.reference_number || "—"}</td>
                            <td className="right" style={{ color: row.debit > 0 ? (entityType === 'customer' ? '#dc2626' : '#059669') : '#cbd5e1' }}>
                              {row.debit > 0 ? fmt(row.debit) : "—"}
                            </td>
                            <td className="right" style={{ color: row.credit > 0 ? (entityType === 'customer' ? '#059669' : '#dc2626') : '#cbd5e1' }}>
                              {row.credit > 0 ? fmt(row.credit) : "—"}
                            </td>
                            <td className="right" style={{ fontWeight: 800 }}>
                              {row.running_balance < 0 ? (
                                <span style={{ color: "#059669" }}>
                                  <span style={{ fontSize: 9, fontWeight: 700, background: "#dcfce7", color: "#059669", borderRadius: 4, padding: "1px 5px", marginRight: 4 }}>ADV</span>
                                  {fmt(Math.abs(row.running_balance))}
                                </span>
                              ) : fmt(row.running_balance)}
                            </td>
                            {entityType === 'customer' && (
                              <td style={{ textAlign: 'center', width: 32, padding: '4px 8px' }}>
                                <button
                                  onClick={() => handleDeleteEntry(row.id, row.type, row.description, row.billed_to_id)}
                                  title="Delete entry"
                                  style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#cbd5e1', padding: '4px', borderRadius: '4px', lineHeight: 1 }}
                                  onMouseEnter={e => (e.currentTarget.style.color = '#ef4444')}
                                  onMouseLeave={e => (e.currentTarget.style.color = '#cbd5e1')}
                                >
                                  <FaTrash size={11} />
                                </button>
                              </td>
                            )}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>
              </div>

              {!isMobile && (
                <div className="thm-sidebar">
                  <div className="thm-sidebar-header"><FaReceipt /> <span>Ledger Guide</span></div>
                  <div className="thm-sidebar-desc">
                    This statement tracks all {entityType === 'customer' ? 'sales and receipts' : 'purchases and payments'} for this account.
                  </div>
                  <div className="thm-info-items">
                    <div className="thm-info-item">
                      <div className="thm-info-item-title"><FaFileInvoiceDollar color="#2563eb" /> {entityType === 'customer' ? 'Invoices' : 'Bills'}</div>
                      <div className="thm-info-item-text">Entries that increase the outstanding balance.</div>
                    </div>
                    <div className="thm-info-item">
                      <div className="thm-info-item-title"><FaCheckCircle color="#16a34a" /> Payments</div>
                      <div className="thm-info-item-text">Cash or bank transfers that reduce the balance.</div>
                    </div>
                    {entityType === 'customer' && (
                      <div className="thm-info-item" style={{ background: "#f0fdf4", borderColor: "#bbf7d0" }}>
                        <div className="thm-info-item-title"><FaWallet color="#059669" /> Advance</div>
                        <div className="thm-info-item-text">When balance goes negative, the customer has overpaid — shown as Advance credit.</div>
                      </div>
                    )}
                    {entityType === 'customer' && (
                      <div className="thm-info-item" style={{ background: "#fff7ed", borderColor: "#fed7aa" }}>
                        <div className="thm-info-item-title"><span>⚖️</span> Round Off</div>
                        <div className="thm-info-item-text">Small balance write-offs agreed with the customer. Reduces pending without cash receipt.</div>
                      </div>
                    )}
                  </div>
                  <div className="thm-opening-bal">
                    <div className="thm-stat-label">Opening Balance</div>
                    <div className="thm-stat-value">{fmt(entityType === 'customer' ? (customerSummary?.opening_balance || 0) : (supplierLedger?.summary?.opening_balance || 0))}</div>
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* Round-Off Panel */}
          {showRoundOff && !showCombined && entityType === "customer" && pendingAmount > 0 && (
            <div className="thm-roundoff-panel">
              <div className="thm-roundoff-title">
                <span>⚖️</span> Round Off Pending Balance
              </div>
              <div className="thm-roundoff-info">
                Current pending: <strong>{fmt(pendingAmount)}</strong> — enter the amount to write off/discount. The difference will be settled.
              </div>
              <div className="thm-roundoff-grid">
                <div>
                  <div className="thm-roundoff-label">Amount to Write Off (₹)</div>
                  <input
                    type="number"
                    className="thm-roundoff-input"
                    placeholder="e.g. 995"
                    min="0.01"
                    step="0.01"
                    value={roundOffForm.amount}
                    onChange={e => {
                      setRoundOffForm(f => ({ ...f, amount: e.target.value }));
                      setRoundOffMsg(null);
                    }}
                  />
                  {roundOffForm.amount && parseFloat(roundOffForm.amount) > 0 && parseFloat(roundOffForm.amount) <= pendingAmount && (
                    <div style={{ fontSize: 11, color: "#15803d", marginTop: 3 }}>
                      After: <strong>{fmt(pendingAmount - parseFloat(roundOffForm.amount))}</strong>
                    </div>
                  )}
                </div>
                <div>
                  <div className="thm-roundoff-label">Date</div>
                  <input
                    type="date"
                    className="thm-roundoff-input"
                    value={roundOffForm.date}
                    onChange={e => setRoundOffForm(f => ({ ...f, date: e.target.value }))}
                  />
                </div>
                <div>
                  <div className="thm-roundoff-label">Reason / Notes</div>
                  <div style={{ display: "flex", gap: 8 }}>
                    <input
                      type="text"
                      className="thm-roundoff-input"
                      placeholder="e.g. Round off agreed with customer"
                      value={roundOffForm.notes}
                      onChange={e => setRoundOffForm(f => ({ ...f, notes: e.target.value }))}
                    />
                    <button className="thm-btn-apply" disabled={roundOffLoading} onClick={handleRoundOffSubmit}>
                      {roundOffLoading ? "…" : "Apply"}
                    </button>
                  </div>
                </div>
              </div>
              {roundOffMsg && (
                <div style={{
                  fontSize: 13, fontWeight: 600, padding: "8px 12px", borderRadius: 8,
                  background: roundOffMsg.type === "success" ? "#f0fdf4" : "#fef2f2",
                  color: roundOffMsg.type === "success" ? "#15803d" : "#dc2626",
                  border: `1px solid ${roundOffMsg.type === "success" ? "#bbf7d0" : "#fca5a5"}`
                }}>
                  {roundOffMsg.type === "success" ? "✓ " : "✗ "}{roundOffMsg.text}
                </div>
              )}
            </div>
          )}

          {backdatedEntries.length > 0 && (
            <div style={{ margin: "0 0 16px 0", border: "1px solid #fde68a", borderRadius: 10, background: "#fffbeb", padding: "14px 16px" }}>
              <div style={{ fontSize: 12, fontWeight: 800, color: "#92400e", textTransform: "uppercase", letterSpacing: "0.04em", marginBottom: 10 }}>
                📅 Backdated Entries — for reference only, not included in the balance above
              </div>
              <div style={{ display: "grid", gap: 8 }}>
                {backdatedEntries.map((e) => (
                  <div key={e.id} style={{ fontSize: 12, background: "#fff", border: "1px solid #fde68a", borderRadius: 8, padding: "8px 10px" }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                      <div>
                        <span style={{ fontWeight: 700, color: "#92400e" }}>{new Date(e.transaction_date).toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" })}</span>
                        <span style={{ marginLeft: 8, color: "#374151" }}>{e.description}</span>
                      </div>
                      <div style={{ fontWeight: 800, color: "#92400e" }}>₹{Number(e.amount).toLocaleString("en-IN", { minimumFractionDigits: 2 })}</div>
                    </div>
                    {e.backdated_reason && (
                      <div style={{ marginTop: 4, color: "#a16207", fontSize: 11, fontStyle: "italic" }}>
                        Why not entered: {e.backdated_reason}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="thm-footer">
            <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
              <div className="thm-footer-info">
                {entityType === 'customer' ? customerRows.length : supplierTransactions.length} entries recorded
              </div>
              {entityType === "customer" && !showCombined && pendingAmount > 0 && (
                <button
                  className="thm-btn-roundoff"
                  onClick={() => { setShowRoundOff(v => !v); setRoundOffMsg(null); }}
                >
                  <span>⚖️</span>
                  {showRoundOff ? "Cancel Round Off" : "Round Off"}
                </button>
              )}
            </div>
            <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
              <button
                onClick={handlePrint}
                style={{
                  display: "flex", alignItems: "center", gap: 6,
                  padding: "8px 16px", borderRadius: 8, border: "1px solid #e2e8f0",
                  background: "#f8fafc", color: "#374151", fontSize: 13, fontWeight: 600,
                  cursor: "pointer"
                }}
              >
                <FaPrint size={13} /> Print Statement
              </button>
              <button className="thm-btn-done" onClick={onClose}>Done</button>
            </div>
          </div>
        </div>
      </div>
    </>
  );
};

export default TransactionHistoryModal;
