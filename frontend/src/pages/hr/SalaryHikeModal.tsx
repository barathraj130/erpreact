import React, { useState } from "react";
import { FaTimes } from "react-icons/fa";
import { apiFetch } from "../../utils/api";

interface Props {
  employeeId: number;
  employeeName: string;
  currentSalary: number;
  salaryType: "Monthly" | "Weekly" | "Daily";
  onClose: () => void;
  onSuccess: () => void;
}

const fmt = (n: number) =>
  Number(n || 0).toLocaleString("en-IN", { minimumFractionDigits: 2 });

const SalaryHikeModal: React.FC<Props> = ({
  employeeId,
  employeeName,
  currentSalary,
  salaryType,
  onClose,
  onSuccess,
}) => {
  const [entryMode, setEntryMode] = useState<"new" | "hike">("new");
  const [newSalary, setNewSalary] = useState(String(currentSalary || ""));
  const [hikeInput, setHikeInput] = useState("");
  const [effectiveDate, setEffectiveDate] = useState(new Date().toISOString().substring(0, 10));
  const [reason, setReason] = useState("");
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");

  const newSalaryNum = entryMode === "new"
    ? (Number(newSalary) || 0)
    : (currentSalary || 0) + (Number(hikeInput) || 0);
  const hikeAmount = newSalaryNum - (currentSalary || 0);
  const hikePercent = currentSalary > 0 ? (hikeAmount / currentSalary) * 100 : null;

  const pillBtn = (active: boolean): React.CSSProperties => ({
    flex: 1, padding: "8px 0", border: `1.5px solid ${active ? "#2563eb" : "#e2e8f0"}`,
    borderRadius: "8px", background: active ? "#eff6ff" : "white",
    color: active ? "#2563eb" : "#64748b", fontWeight: active ? 700 : 500,
    fontSize: "0.82rem", cursor: "pointer",
  });

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg("");
    if (entryMode === "new" && (!newSalary || newSalaryNum <= 0)) return alert("Enter a valid new salary");
    if (entryMode === "hike" && !hikeInput) return alert("Enter a hike amount");
    if (newSalaryNum <= 0) return alert("Resulting salary must be greater than 0");
    if (newSalaryNum === currentSalary) return alert("New salary is the same as the current salary");
    setLoading(true);
    try {
      const res = await apiFetch(`/employees/${employeeId}/hike`, {
        method: "POST",
        body: {
          new_salary: newSalaryNum,
          effective_date: effectiveDate,
          reason: reason || null,
        },
      });
      const data = await res.json();
      if (!res.ok) {
        setErrorMsg(data.error || "Failed to record salary hike");
        return;
      }
      onSuccess();
      onClose();
    } catch {
      setErrorMsg("Network error — please try again");
    } finally {
      setLoading(false);
    }
  };

  const label: React.CSSProperties = {
    display: "block", fontSize: "0.85rem", fontWeight: 600, marginBottom: "5px",
  };
  const input: React.CSSProperties = {
    width: "100%", padding: "10px", border: "1px solid #cbd5e1",
    borderRadius: "6px", boxSizing: "border-box",
  };

  return (
    <div style={{
      position: "fixed", top: 0, left: 0, width: "100%", height: "100%",
      background: "rgba(0,0,0,0.5)", display: "flex",
      alignItems: "center", justifyContent: "center", zIndex: 1000,
    }}>
      <div style={{
        background: "white", width: "460px", maxHeight: "90vh",
        overflowY: "auto", borderRadius: "16px", padding: "28px",
        boxShadow: "0 20px 40px rgba(0,0,0,0.2)",
      }}>
        <div style={{ display: "flex", justifyContent: "space-between", marginBottom: "22px" }}>
          <div>
            <h3 style={{ margin: 0, fontSize: "1.1rem" }}>Salary Hike</h3>
            <p style={{ margin: "2px 0 0", color: "#64748b", fontSize: "0.85rem" }}>{employeeName}</p>
          </div>
          <button onClick={onClose} style={{ border: "none", background: "none", cursor: "pointer", fontSize: "1.1rem" }}>
            <FaTimes />
          </button>
        </div>

        <div style={{
          display: "flex", justifyContent: "space-between", alignItems: "center",
          marginBottom: "18px", padding: "10px 14px",
          background: "#f8fafc", borderRadius: "10px", border: "1px solid #e2e8f0",
          fontSize: "0.85rem",
        }}>
          <span style={{ color: "#64748b", fontWeight: 600 }}>Current Salary</span>
          <strong>₹{fmt(currentSalary)} / {salaryType}</strong>
        </div>

        <form onSubmit={handleSubmit}>
          <div style={{ marginBottom: "12px" }}>
            <label style={label}>Enter As</label>
            <div style={{ display: "flex", gap: "8px" }}>
              <button type="button" style={pillBtn(entryMode === "new")} onClick={() => setEntryMode("new")}>
                New Salary (₹)
              </button>
              <button type="button" style={pillBtn(entryMode === "hike")} onClick={() => setEntryMode("hike")}>
                Hike Amount (₹)
              </button>
            </div>
          </div>

          {entryMode === "new" ? (
            <div style={{ marginBottom: "16px" }}>
              <label style={label}>New Salary (₹) *</label>
              <input
                type="number" required min="0.01" step="0.01" value={newSalary}
                onChange={(e) => { setNewSalary(e.target.value); setErrorMsg(""); }}
                style={input}
              />
            </div>
          ) : (
            <div style={{ marginBottom: "16px" }}>
              <label style={label}>Hike Amount (₹) *</label>
              <input
                type="number" required step="0.01" value={hikeInput}
                onChange={(e) => { setHikeInput(e.target.value); setErrorMsg(""); }}
                style={input}
                placeholder="e.g. 100"
              />
              <p style={{ margin: "4px 0 0", fontSize: "0.78rem", color: "#94a3b8" }}>
                Negative values record a reduction.
              </p>
            </div>
          )}

          <div style={{ marginBottom: "16px" }}>
            <label style={label}>Effective Date *</label>
            <input type="date" required value={effectiveDate}
              onChange={(e) => setEffectiveDate(e.target.value)} style={input} />
          </div>

          <div style={{ marginBottom: "20px" }}>
            <label style={label}>Reason / Notes</label>
            <textarea value={reason} onChange={(e) => setReason(e.target.value)}
              style={{ ...input, resize: "none" }} rows={2}
              placeholder="e.g. Annual appraisal, performance hike..." />
          </div>

          {newSalaryNum > 0 && newSalaryNum !== currentSalary && (
            <div style={{
              marginBottom: "16px", padding: "12px 16px",
              background: hikeAmount >= 0 ? "#f0fdf4" : "#fff5f5",
              borderRadius: "10px",
              border: `1px solid ${hikeAmount >= 0 ? "#bbf7d0" : "#fca5a5"}`,
              fontSize: "0.88rem", color: "#334155",
            }}>
              <div style={{ display: "flex", justifyContent: "space-between", marginBottom: "4px" }}>
                <span>New Salary</span>
                <strong>₹{fmt(newSalaryNum)} / {salaryType}</strong>
              </div>
              <div style={{ display: "flex", justifyContent: "space-between", marginBottom: "4px" }}>
                <span>{hikeAmount >= 0 ? "Hike Amount" : "Reduction Amount"}</span>
                <strong style={{ color: hikeAmount >= 0 ? "#16a34a" : "#dc2626" }}>
                  {hikeAmount >= 0 ? "+" : ""}₹{fmt(hikeAmount)}
                </strong>
              </div>
              {hikePercent !== null && (
                <div style={{ display: "flex", justifyContent: "space-between" }}>
                  <span>Change</span>
                  <strong style={{ color: hikeAmount >= 0 ? "#16a34a" : "#dc2626" }}>
                    {hikeAmount >= 0 ? "+" : ""}{hikePercent.toFixed(1)}%
                  </strong>
                </div>
              )}
            </div>
          )}

          {errorMsg && (
            <div style={{
              marginBottom: "12px", padding: "10px 14px",
              background: "#fee2e2", borderRadius: "8px",
              color: "#dc2626", fontSize: "0.88rem", fontWeight: 600,
            }}>
              ❌ {errorMsg}
            </div>
          )}

          <button
            type="submit"
            disabled={loading}
            style={{
              width: "100%", padding: "13px",
              background: loading ? "#94a3b8" : "#2563eb",
              color: "white", border: "none", borderRadius: "10px",
              cursor: loading ? "not-allowed" : "pointer",
              fontWeight: 700, fontSize: "1rem",
            }}
          >
            {loading ? "Saving..." : "Save Salary Hike"}
          </button>
        </form>
      </div>
    </div>
  );
};

export default SalaryHikeModal;
