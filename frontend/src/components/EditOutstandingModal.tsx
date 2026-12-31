import React, { useState } from "react";
import { Customer, setCustomerOutstanding } from "../api/userApi";

interface Props {
  customer: Customer;
  onClose: () => void;
  onSaved: () => void;
}

const fmt = (n: number) => "₹" + Math.abs(n).toLocaleString("en-IN", { maximumFractionDigits: 2 });
const describe = (n: number) => (n > 0 ? `${fmt(n)} outstanding` : n < 0 ? `${fmt(n)} advance` : "₹0");

const inputStyle: React.CSSProperties = {
  width: "100%", boxSizing: "border-box", padding: "10px 12px", borderRadius: 8,
  border: "1px solid #cbd5e1", fontSize: 15, background: "#fff", color: "#0f172a",
};
const labelStyle: React.CSSProperties = { display: "block", fontSize: 12, fontWeight: 600, color: "#475569", margin: "14px 0 6px" };

const EditOutstandingModal: React.FC<Props> = ({ customer, onClose, onSaved }) => {
  const current = Math.round((Number(customer.remaining_balance) || 0) * 100) / 100;
  const [amount, setAmount] = useState("");
  const [isAdvance, setIsAdvance] = useState(false);
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const valid = /^\d+(\.\d{1,2})?$/.test(amount.trim());
  const typed = Number(amount);
  const target = valid ? (isAdvance && typed !== 0 ? -typed : typed) : null;
  const merged = (customer.group_size || 1) > 1;

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (target === null || saving) return;
    setSaving(true);
    setError("");
    try {
      const result = await setCustomerOutstanding(customer.id, {
        balance: target, expected_balance: current, reason: reason.trim(),
      });
      onSaved();
      if (result.ledger_balance != null && Math.abs(result.ledger_balance - target) >= 1) {
        setNotice(
          `Saved. The customer list now shows ${describe(target)}, but this customer's ledger shows ${describe(result.ledger_balance)}. ` +
          `The two were already calculated differently for this customer, so check their ledger.`
        );
      } else {
        onClose();
      }
    } catch (err: any) {
      setError(err.message || "Failed to update the outstanding balance.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Edit outstanding"
      style={{
        position: "fixed", inset: 0, background: "rgba(0,0,0,0.5)", zIndex: 2100,
        display: "flex", alignItems: "center", justifyContent: "center", padding: 16,
      }}
    >
      <form
        onSubmit={save}
        style={{
          background: "#fff", borderRadius: 14, width: "100%", maxWidth: 420, padding: 24,
          maxHeight: "90vh", overflowY: "auto", boxShadow: "0 20px 60px rgba(0,0,0,0.2)", color: "#0f172a",
        }}
      >
        <div style={{ fontWeight: 700, fontSize: 18 }}>Edit Outstanding</div>
        <div style={{ fontSize: 13, color: "#64748b", marginTop: 4 }}>
          {customer.nickname || customer.username} · now {describe(current)}
        </div>

        {notice ? (
          <>
            <div role="status" style={{ marginTop: 16, padding: 12, borderRadius: 8, background: "#fffbeb", color: "#92400e", fontSize: 13 }}>{notice}</div>
            <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 18 }}>
              <button type="button" className="page-btn-round" onClick={onClose}>Close</button>
            </div>
          </>
        ) : (
          <>
            {merged && (
              <div style={{ marginTop: 12, padding: 10, borderRadius: 8, background: "#eef2ff", color: "#4338ca", fontSize: 12 }}>
                This changes only this customer's own balance, not the others in the merged ledger.
              </div>
            )}

            <label style={labelStyle} htmlFor="eo-amount">New amount (₹)</label>
            <div style={{ display: "flex", gap: 8 }}>
              <input
                id="eo-amount" type="text" inputMode="decimal" autoFocus autoComplete="off" placeholder="0"
                value={amount} onChange={(e) => setAmount(e.target.value.replace(/[,\s₹]/g, ""))} style={inputStyle}
              />
              <button type="button" className="page-btn-round" style={{ whiteSpace: "nowrap" }} onClick={() => setAmount("0")}>
                Set to ₹0
              </button>
            </div>
            {amount !== "" && !valid && (
              <div style={{ color: "#dc2626", fontSize: 12, marginTop: 4 }}>Enter a number such as 5000 or 5000.50.</div>
            )}

            <label style={labelStyle} htmlFor="eo-kind">This amount is</label>
            <select id="eo-kind" value={isAdvance ? "advance" : "owes"} onChange={(e) => setIsAdvance(e.target.value === "advance")} style={inputStyle}>
              <option value="owes">Outstanding (customer owes us)</option>
              <option value="advance">Advance (customer has overpaid)</option>
            </select>

            <label style={labelStyle} htmlFor="eo-reason">Reason (optional)</label>
            <input
              id="eo-reason" type="text" maxLength={200} placeholder="e.g. New year fresh start"
              value={reason} onChange={(e) => setReason(e.target.value)} style={inputStyle}
            />

            <div style={{ fontSize: 12, color: "#64748b", marginTop: 14 }}>
              Old bills and payments stay as they are. The change is added to the ledger as its own line, and deleting that line undoes it.
            </div>
            {error && <div role="alert" style={{ marginTop: 12, color: "#dc2626", fontSize: 13 }}>{error}</div>}

            <div style={{ display: "flex", justifyContent: "flex-end", gap: 10, marginTop: 18 }}>
              <button type="button" className="page-btn-round" onClick={onClose} disabled={saving}>Cancel</button>
              <button
                type="submit" disabled={target === null || target === current || saving}
                style={{
                  padding: "9px 18px", borderRadius: 8, border: "none", color: "#fff", fontWeight: 700,
                  background: target === null || target === current || saving ? "#94a3b8" : "#4f46e5",
                  cursor: target === null || target === current || saving ? "not-allowed" : "pointer",
                }}
              >
                {saving ? "Saving…" : target === null ? "Save" : `Change to ${describe(target)}`}
              </button>
            </div>
          </>
        )}
      </form>
    </div>
  );
};

export default EditOutstandingModal;
