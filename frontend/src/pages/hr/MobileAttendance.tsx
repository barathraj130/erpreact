// frontend/src/pages/hr/MobileAttendance.tsx
// This page is accessed when employee scans QR code on their phone
// URL format: /mark-attendance?token=EMP_1_SECRET

import React, { useEffect, useState } from "react";
import {
  FaBriefcase,
  FaCheckCircle,
  FaClipboardList,
  FaMapMarkerAlt,
  FaSpinner,
  FaTimesCircle,
  FaUserClock,
} from "react-icons/fa";
import { useParams, useSearchParams } from "react-router-dom";
import { printFilledHubForm } from "../../utils/hubFormPrint";

interface AttendanceResponse {
  success?: boolean;
  message?: string;
  error?: string;
  employee_name?: string;
  type?: string;
  status?: string;
  request_id?: number;
  form_data?: { leave_type: string; from_date: string; to_date: string; total_days: number | null; reason: string };
}

// Same request types the logged-in Team Hub chat supports (minus Leave,
// which already has its own dedicated button/flow above) — same form_type
// strings and form_data field names, so they show up identically in the
// admin's Team Hub review queue either way.
const REQUEST_TYPES: { type: string; icon: string; label: string }[] = [
  { type: "advance_request", icon: "💰", label: "Advance Request" },
  { type: "expense_claim", icon: "🧾", label: "Expense Claim" },
  { type: "asset_request", icon: "💼", label: "Asset Request" },
  { type: "work_from_home", icon: "🏠", label: "Work From Home" },
  { type: "overtime_request", icon: "⏰", label: "Overtime Request" },
  { type: "complaint", icon: "📢", label: "Complaint" },
  { type: "suggestion", icon: "💡", label: "Suggestion" },
  { type: "other", icon: "📝", label: "Other Request" },
];

const MobileAttendance: React.FC = () => {
  // Support both /mark-attendance/:token (path param) and ?token= (query param)
  // Path param is preferred — query params get stripped by some redirects.
  const { token: pathToken } = useParams<{ token?: string }>();
  const [searchParams] = useSearchParams();
  const token = pathToken || searchParams.get("token");

  // States
  const [step, setStep] = useState<
    "SELECT" | "REASON" | "REQUEST_TYPE" | "REQUEST_FORM" | "SUBMITTING" | "SUCCESS" | "ERROR"
  >("SELECT");
  const [selectedStatus, setSelectedStatus] = useState<string>("");
  const [reason, setReason] = useState<string>("");
  const [leaveType, setLeaveType] = useState<string>("Casual");
  const [leaveFrom, setLeaveFrom] = useState<string>("");
  const [leaveTo, setLeaveTo] = useState<string>("");
  const [requestType, setRequestType] = useState<string>("");
  const [requestFields, setRequestFields] = useState<Record<string, any>>({});
  const [result, setResult] = useState<AttendanceResponse | null>(null);
  const [location, setLocation] = useState<{ lat: number; lng: number } | null>(
    null,
  );
  const [currentTime] = useState(new Date());

  // Use the same backend URL as the rest of the app (VITE_API_URL env var).
  // Fallback: same-origin at port 3000, matching the pattern in utils/api.ts.
  // Do NOT use window.location.origin — the frontend and backend may be on different URLs.
  const API_BASE = (import.meta.env.VITE_API_URL as string | undefined)
    ? (import.meta.env.VITE_API_URL as string).replace(/\/api$/, '')
    : `http://${window.location.hostname}:3000`;

  // Get user location on mount
  useEffect(() => {
    if (navigator.geolocation) {
      navigator.geolocation.getCurrentPosition(
        (position) => {
          setLocation({
            lat: position.coords.latitude,
            lng: position.coords.longitude,
          });
        },
        (error) => {
          console.log("Location not available:", error);
        },
      );
    }
  }, []);

  // Validate token exists
  if (!token) {
    return (
      <div style={containerStyle}>
        <div style={cardStyle}>
          <FaTimesCircle size={60} color="#ef4444" />
          <h2 style={{ color: "#ef4444", marginTop: "20px" }}>
            Invalid QR Code
          </h2>
          <p style={{ color: "#64748b" }}>
            Please scan a valid employee QR code.
          </p>
        </div>
      </div>
    );
  }

  const handleStatusSelect = (status: string) => {
    setSelectedStatus(status);
    if (status === "OD" || status === "LEAVE") {
      setStep("REASON");
    } else if (status === "REQUEST") {
      setStep("REQUEST_TYPE");
    } else {
      submitAttendance(status, "");
    }
  };

  const setRequestField = (k: string, v: any) => setRequestFields((f) => ({ ...f, [k]: v }));

  const submitRequest = async () => {
    setStep("SUBMITTING");
    try {
      const response = await fetch(`${API_BASE}/api/hr/request/mobile`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          qr_token: token,
          request_type: requestType,
          form_data: requestFields,
        }),
      });
      const data = await response.json();
      if (response.ok) {
        setResult(data);
        setStep("SUCCESS");
      } else {
        setResult({ error: data.error || "Failed to submit request" });
        setStep("ERROR");
      }
    } catch (error) {
      setResult({ error: "Network error. Please try again." });
      setStep("ERROR");
    }
  };

  const requestRequiredFieldMissing = () => {
    if (requestType === "complaint" || requestType === "other") return !requestFields.description?.trim();
    if (requestType === "suggestion") return !requestFields.title?.trim();
    if (requestType === "asset_request") return !requestFields.asset_name?.trim() || !requestFields.reason?.trim();
    if (requestType === "work_from_home") return !requestFields.from_date || !requestFields.to_date || !requestFields.reason?.trim();
    if (requestType === "overtime_request") return !requestFields.date || !requestFields.extra_hours;
    if (requestType === "advance_request") return !requestFields.amount || !requestFields.reason?.trim();
    if (requestType === "expense_claim") return !requestFields.amount || !requestFields.description?.trim();
    return false;
  };

  const submitAttendance = async (status: string, workReason: string, leaveDetails?: { leave_type: string; from_date: string; to_date: string; reason: string }) => {
    setStep("SUBMITTING");

    try {
      const response = await fetch(`${API_BASE}/api/hr/attendance/mobile`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          qr_token: token,
          status: status,
          work_assigned: workReason,
          leave_details: leaveDetails,
          latitude: location?.lat,
          longitude: location?.lng,
        }),
      });

      const data = await response.json();

      if (response.ok) {
        setResult(data);
        setStep("SUCCESS");
      } else {
        setResult({ error: data.error || "Failed to mark attendance" });
        setStep("ERROR");
      }
    } catch (error) {
      console.error("Attendance error:", error);
      setResult({ error: "Network error. Please try again." });
      setStep("ERROR");
    }
  };

  const handleReasonSubmit = () => {
    if (selectedStatus === "LEAVE") {
      if (!leaveFrom || !leaveTo) { alert("Please select from and to dates."); return; }
      if (leaveTo < leaveFrom) { alert("To date can't be before the from date."); return; }
      if (!reason.trim()) { alert("Please enter a reason for your leave."); return; }
      const details = `Leave Type: ${leaveType} | From: ${leaveFrom} | To: ${leaveTo} | Reason: ${reason.trim()}`;
      submitAttendance(selectedStatus, details, { leave_type: leaveType, from_date: leaveFrom, to_date: leaveTo, reason: reason.trim() });
      return;
    }
    if (!reason.trim() && selectedStatus !== "PRESENT") {
      alert("Please enter a reason");
      return;
    }
    submitAttendance(selectedStatus, reason);
  };

  const resetForm = () => {
    setStep("SELECT");
    setSelectedStatus("");
    setReason("");
    setLeaveType("Casual");
    setLeaveFrom("");
    setLeaveTo("");
    setRequestType("");
    setRequestFields({});
    setResult(null);
  };

  // Attendance Options
  const attendanceOptions = [
    {
      id: "PRESENT",
      label: "Present",
      sublabel: "Working from office",
      icon: <FaCheckCircle size={32} />,
      color: "#22c55e",
      bgColor: "#dcfce7",
    },
    {
      id: "OD",
      label: "On Duty",
      sublabel: "Field work / Client visit",
      icon: <FaBriefcase size={32} />,
      color: "#3b82f6",
      bgColor: "#dbeafe",
    },
    {
      id: "LEAVE",
      label: "Leave",
      sublabel: "Taking day off",
      icon: <FaUserClock size={32} />,
      color: "#f59e0b",
      bgColor: "#fef3c7",
    },
    {
      id: "REQUEST",
      label: "Submit a Request",
      sublabel: "Advance, expense, complaint & more",
      icon: <FaClipboardList size={32} />,
      color: "#7c3aed",
      bgColor: "#ede9fe",
    },
  ];

  return (
    <div style={containerStyle}>
      {/* Header */}
      <div style={headerStyle}>
        <h1 style={{ margin: 0, fontSize: "1.5rem" }}>📋 Attendance</h1>
        <p style={{ margin: "5px 0 0", opacity: 0.9, fontSize: "0.9rem" }}>
          {currentTime.toLocaleDateString("en-IN", {
            weekday: "long",
            day: "numeric",
            month: "long",
            year: "numeric",
          })}
        </p>
        <p style={{ margin: "5px 0 0", fontSize: "1.2rem", fontWeight: 600 }}>
          {currentTime.toLocaleTimeString("en-IN", {
            hour: "2-digit",
            minute: "2-digit",
          })}
        </p>
      </div>

      {/* Main Card */}
      <div style={cardStyle}>
        {/* Step 1: Select Status */}
        {step === "SELECT" && (
          <>
            <h2
              style={{
                textAlign: "center",
                color: "#1e293b",
                marginBottom: "24px",
              }}
            >
              Mark Your Attendance
            </h2>

            <div
              style={{ display: "flex", flexDirection: "column", gap: "16px" }}
            >
              {attendanceOptions.map((option) => (
                <button
                  key={option.id}
                  onClick={() => handleStatusSelect(option.id)}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: "16px",
                    padding: "20px",
                    border: "2px solid #e2e8f0",
                    borderRadius: "16px",
                    background: "white",
                    cursor: "pointer",
                    transition: "all 0.2s",
                    textAlign: "left",
                  }}
                >
                  <div
                    style={{
                      width: "60px",
                      height: "60px",
                      borderRadius: "12px",
                      background: option.bgColor,
                      color: option.color,
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                  >
                    {option.icon}
                  </div>
                  <div>
                    <div
                      style={{
                        fontSize: "1.1rem",
                        fontWeight: 600,
                        color: "#1e293b",
                      }}
                    >
                      {option.label}
                    </div>
                    <div
                      style={{
                        fontSize: "0.85rem",
                        color: "#64748b",
                        marginTop: "4px",
                      }}
                    >
                      {option.sublabel}
                    </div>
                  </div>
                </button>
              ))}
            </div>

            {location && (
              <div
                style={{
                  marginTop: "20px",
                  padding: "12px",
                  background: "#f0fdf4",
                  borderRadius: "8px",
                  display: "flex",
                  alignItems: "center",
                  gap: "8px",
                  fontSize: "0.85rem",
                  color: "#166534",
                }}
              >
                <FaMapMarkerAlt />
                Location captured
              </div>
            )}
          </>
        )}

        {/* Step 2: Enter Reason */}
        {step === "REASON" && (
          <>
            <h2
              style={{
                textAlign: "center",
                color: "#1e293b",
                marginBottom: "8px",
              }}
            >
              {selectedStatus === "OD"
                ? "📍 On Duty Details"
                : "📝 Leave Request"}
            </h2>
            <p
              style={{
                textAlign: "center",
                color: "#64748b",
                marginBottom: "24px",
              }}
            >
              {selectedStatus === "OD"
                ? "Where are you working from today?"
                : "Fill in your leave details"}
            </p>

            {selectedStatus === "LEAVE" && (
              <>
                <div style={{ marginBottom: "14px" }}>
                  <label style={{ display: "block", fontSize: "0.85rem", fontWeight: 600, color: "#475569", marginBottom: "6px" }}>Leave Type</label>
                  <select
                    value={leaveType}
                    onChange={(e) => setLeaveType(e.target.value)}
                    style={{ width: "100%", padding: "14px", border: "2px solid #e2e8f0", borderRadius: "12px", fontSize: "1rem", fontFamily: "inherit", boxSizing: "border-box", background: "white" }}
                  >
                    <option value="Casual">Casual Leave</option>
                    <option value="Sick">Sick Leave</option>
                    <option value="Earned">Earned Leave</option>
                    <option value="Unpaid">Unpaid Leave</option>
                  </select>
                </div>
                <div style={{ display: "flex", gap: "12px", marginBottom: "14px" }}>
                  <div style={{ flex: 1 }}>
                    <label style={{ display: "block", fontSize: "0.85rem", fontWeight: 600, color: "#475569", marginBottom: "6px" }}>From Date</label>
                    <input
                      type="date"
                      value={leaveFrom}
                      onChange={(e) => setLeaveFrom(e.target.value)}
                      style={{ width: "100%", padding: "14px", border: "2px solid #e2e8f0", borderRadius: "12px", fontSize: "1rem", fontFamily: "inherit", boxSizing: "border-box" }}
                    />
                  </div>
                  <div style={{ flex: 1 }}>
                    <label style={{ display: "block", fontSize: "0.85rem", fontWeight: 600, color: "#475569", marginBottom: "6px" }}>To Date</label>
                    <input
                      type="date"
                      value={leaveTo}
                      onChange={(e) => setLeaveTo(e.target.value)}
                      style={{ width: "100%", padding: "14px", border: "2px solid #e2e8f0", borderRadius: "12px", fontSize: "1rem", fontFamily: "inherit", boxSizing: "border-box" }}
                    />
                  </div>
                </div>
                <label style={{ display: "block", fontSize: "0.85rem", fontWeight: 600, color: "#475569", marginBottom: "6px" }}>Reason</label>
              </>
            )}

            <textarea
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder={
                selectedStatus === "OD"
                  ? "e.g., Client meeting at XYZ Company, Trichy..."
                  : "e.g., Personal work, Medical appointment..."
              }
              style={{
                width: "100%",
                padding: "16px",
                border: "2px solid #e2e8f0",
                borderRadius: "12px",
                fontSize: "1rem",
                minHeight: selectedStatus === "LEAVE" ? "80px" : "120px",
                resize: "none",
                outline: "none",
                fontFamily: "inherit",
                boxSizing: "border-box",
              }}
              autoFocus
            />

            <div style={{ display: "flex", gap: "12px", marginTop: "20px" }}>
              <button
                onClick={() => setStep("SELECT")}
                style={{
                  flex: 1,
                  padding: "14px",
                  border: "2px solid #e2e8f0",
                  borderRadius: "12px",
                  background: "white",
                  fontSize: "1rem",
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                Back
              </button>
              <button
                onClick={handleReasonSubmit}
                style={{
                  flex: 2,
                  padding: "14px",
                  border: "none",
                  borderRadius: "12px",
                  background: "#3b82f6",
                  color: "white",
                  fontSize: "1rem",
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                Submit
              </button>
            </div>
          </>
        )}

        {/* Step: Pick a request type */}
        {step === "REQUEST_TYPE" && (
          <>
            <h2 style={{ textAlign: "center", color: "#1e293b", marginBottom: "8px" }}>
              📝 Submit a Request
            </h2>
            <p style={{ textAlign: "center", color: "#64748b", marginBottom: "20px" }}>
              What do you need?
            </p>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "12px" }}>
              {REQUEST_TYPES.map((rt) => (
                <button
                  key={rt.type}
                  onClick={() => { setRequestType(rt.type); setRequestFields({}); setStep("REQUEST_FORM"); }}
                  style={{
                    display: "flex", flexDirection: "column", alignItems: "center", gap: "6px",
                    padding: "16px 8px", border: "2px solid #e2e8f0", borderRadius: "14px",
                    background: "white", cursor: "pointer", textAlign: "center",
                  }}
                >
                  <span style={{ fontSize: "1.6rem" }}>{rt.icon}</span>
                  <span style={{ fontSize: "0.82rem", fontWeight: 600, color: "#1e293b" }}>{rt.label}</span>
                </button>
              ))}
            </div>
            <button
              onClick={() => setStep("SELECT")}
              style={{
                width: "100%", marginTop: "20px", padding: "14px",
                border: "2px solid #e2e8f0", borderRadius: "12px", background: "white",
                fontSize: "1rem", fontWeight: 600, cursor: "pointer",
              }}
            >
              Back
            </button>
          </>
        )}

        {/* Step: Fill the selected request's form */}
        {step === "REQUEST_FORM" && (
          <>
            <h2 style={{ textAlign: "center", color: "#1e293b", marginBottom: "20px" }}>
              {REQUEST_TYPES.find((rt) => rt.type === requestType)?.icon}{" "}
              {REQUEST_TYPES.find((rt) => rt.type === requestType)?.label}
            </h2>

            <div style={{ display: "grid", gap: "14px" }}>
              {requestType === "advance_request" && (
                <>
                  <ReqField label="Amount Needed (₹)"><input type="number" style={reqInputStyle} value={requestFields.amount || ""} onChange={(e) => setRequestField("amount", Number(e.target.value))} /></ReqField>
                  <ReqField label="Reason (required)"><textarea style={{ ...reqInputStyle, minHeight: "70px", resize: "none" }} value={requestFields.reason || ""} onChange={(e) => setRequestField("reason", e.target.value)} /></ReqField>
                  <ReqField label="When Needed By"><input type="date" style={reqInputStyle} value={requestFields.needed_by || ""} onChange={(e) => setRequestField("needed_by", e.target.value)} /></ReqField>
                </>
              )}
              {requestType === "expense_claim" && (
                <>
                  <ReqField label="Expense Type">
                    <select style={reqInputStyle} value={requestFields.expense_type || ""} onChange={(e) => setRequestField("expense_type", e.target.value)}>
                      <option value="">Select…</option>
                      <option>Travel</option><option>Food</option><option>Communication</option><option>Stationery</option><option>Other</option>
                    </select>
                  </ReqField>
                  <ReqField label="Amount (₹)"><input type="number" style={reqInputStyle} value={requestFields.amount || ""} onChange={(e) => setRequestField("amount", Number(e.target.value))} /></ReqField>
                  <ReqField label="Date of Expense"><input type="date" style={reqInputStyle} value={requestFields.expense_date || ""} onChange={(e) => setRequestField("expense_date", e.target.value)} /></ReqField>
                  <ReqField label="Description (required)"><textarea style={{ ...reqInputStyle, minHeight: "70px", resize: "none" }} value={requestFields.description || ""} onChange={(e) => setRequestField("description", e.target.value)} /></ReqField>
                </>
              )}
              {requestType === "asset_request" && (
                <>
                  <ReqField label="Asset Needed"><input style={reqInputStyle} value={requestFields.asset_name || ""} onChange={(e) => setRequestField("asset_name", e.target.value)} /></ReqField>
                  <ReqField label="Reason (required)"><textarea style={{ ...reqInputStyle, minHeight: "70px", resize: "none" }} value={requestFields.reason || ""} onChange={(e) => setRequestField("reason", e.target.value)} /></ReqField>
                </>
              )}
              {requestType === "work_from_home" && (
                <>
                  <div style={{ display: "flex", gap: "12px" }}>
                    <div style={{ flex: 1 }}><ReqField label="From Date"><input type="date" style={reqInputStyle} value={requestFields.from_date || ""} onChange={(e) => setRequestField("from_date", e.target.value)} /></ReqField></div>
                    <div style={{ flex: 1 }}><ReqField label="To Date"><input type="date" style={reqInputStyle} value={requestFields.to_date || ""} onChange={(e) => setRequestField("to_date", e.target.value)} /></ReqField></div>
                  </div>
                  <ReqField label="Reason (required)"><textarea style={{ ...reqInputStyle, minHeight: "70px", resize: "none" }} value={requestFields.reason || ""} onChange={(e) => setRequestField("reason", e.target.value)} /></ReqField>
                </>
              )}
              {requestType === "overtime_request" && (
                <>
                  <ReqField label="Date"><input type="date" style={reqInputStyle} value={requestFields.date || ""} onChange={(e) => setRequestField("date", e.target.value)} /></ReqField>
                  <ReqField label="Extra Hours"><input type="number" style={reqInputStyle} value={requestFields.extra_hours || ""} onChange={(e) => setRequestField("extra_hours", Number(e.target.value))} /></ReqField>
                  <ReqField label="Reason"><textarea style={{ ...reqInputStyle, minHeight: "70px", resize: "none" }} value={requestFields.reason || ""} onChange={(e) => setRequestField("reason", e.target.value)} /></ReqField>
                </>
              )}
              {requestType === "complaint" && (
                <>
                  <ReqField label="Category">
                    <select style={reqInputStyle} value={requestFields.category || ""} onChange={(e) => setRequestField("category", e.target.value)}>
                      <option value="">Select…</option>
                      <option>Harassment</option><option>Salary Issue</option><option>Work Conditions</option><option>Management</option><option>Other</option>
                    </select>
                  </ReqField>
                  <ReqField label="Description (required)"><textarea style={{ ...reqInputStyle, minHeight: "70px", resize: "none" }} value={requestFields.description || ""} onChange={(e) => setRequestField("description", e.target.value)} /></ReqField>
                  <label style={{ display: "flex", alignItems: "center", gap: "8px", fontSize: "0.85rem", color: "#475569" }}>
                    <input type="checkbox" checked={!!requestFields.anonymous} onChange={(e) => setRequestField("anonymous", e.target.checked)} /> Submit anonymously
                  </label>
                </>
              )}
              {requestType === "suggestion" && (
                <>
                  <ReqField label="Title"><input style={reqInputStyle} value={requestFields.title || ""} onChange={(e) => setRequestField("title", e.target.value)} /></ReqField>
                  <ReqField label="Description"><textarea style={{ ...reqInputStyle, minHeight: "70px", resize: "none" }} value={requestFields.description || ""} onChange={(e) => setRequestField("description", e.target.value)} /></ReqField>
                </>
              )}
              {requestType === "other" && (
                <ReqField label="Description"><textarea style={{ ...reqInputStyle, minHeight: "100px", resize: "none" }} value={requestFields.description || ""} onChange={(e) => setRequestField("description", e.target.value)} placeholder="Tell us what you need..." /></ReqField>
              )}
            </div>

            <div style={{ display: "flex", gap: "12px", marginTop: "20px" }}>
              <button
                onClick={() => setStep("REQUEST_TYPE")}
                style={{ flex: 1, padding: "14px", border: "2px solid #e2e8f0", borderRadius: "12px", background: "white", fontSize: "1rem", fontWeight: 600, cursor: "pointer" }}
              >
                Back
              </button>
              <button
                onClick={() => {
                  if (requestRequiredFieldMissing()) { alert("Please fill the required fields."); return; }
                  submitRequest();
                }}
                style={{ flex: 2, padding: "14px", border: "none", borderRadius: "12px", background: "#7c3aed", color: "white", fontSize: "1rem", fontWeight: 600, cursor: "pointer" }}
              >
                Submit
              </button>
            </div>
          </>
        )}

        {/* Step 3: Submitting */}
        {step === "SUBMITTING" && (
          <div style={{ textAlign: "center", padding: "40px 0" }}>
            <FaSpinner
              size={50}
              color="#3b82f6"
              style={{ animation: "spin 1s linear infinite" }}
            />
            <p
              style={{
                marginTop: "20px",
                color: "#64748b",
                fontSize: "1.1rem",
              }}
            >
              Marking attendance...
            </p>
            <style>{`
                            @keyframes spin {
                                from { transform: rotate(0deg); }
                                to { transform: rotate(360deg); }
                            }
                        `}</style>
          </div>
        )}

        {/* Step 4: Success */}
        {step === "SUCCESS" && (
          <div style={{ textAlign: "center", padding: "20px 0" }}>
            <div
              style={{
                width: "80px",
                height: "80px",
                borderRadius: "50%",
                background: result?.status === "PENDING" ? "#fef3c7" : result?.status === "LATE" ? "#ffedd5" : "#dcfce7",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                margin: "0 auto 20px",
              }}
            >
              <FaCheckCircle size={40} color={result?.status === "PENDING" ? "#b45309" : result?.status === "LATE" ? "#f97316" : "#22c55e"} />
            </div>
            <h2 style={{ color: result?.status === "PENDING" ? "#92400e" : result?.status === "LATE" ? "#c2410c" : "#166534", marginBottom: "8px" }}>
              {result?.status === "PENDING" ? "Submitted — Awaiting Approval" : result?.status === "LATE" ? "Marked Late" : "Success!"}
            </h2>
            <p
              style={{
                color: "#64748b",
                fontSize: "1rem",
                marginBottom: "8px",
              }}
            >
              {result?.message || "Attendance marked successfully"}
            </p>
            {result?.employee_name && selectedStatus !== "LEAVE" && selectedStatus !== "REQUEST" && (
              <p
                style={{
                  color: "#1e293b",
                  fontSize: "1.2rem",
                  fontWeight: 600,
                  marginTop: "16px",
                }}
              >
                Welcome, {result.employee_name}!
              </p>
            )}
            <p
              style={{
                color: "#64748b",
                fontSize: "0.9rem",
                marginTop: "8px",
              }}
            >
              {currentTime.toLocaleTimeString("en-IN")}
            </p>

            {selectedStatus === "LEAVE" && (
              <button
                onClick={() => printFilledHubForm({
                  form_type: "leave_request",
                  status: "pending",
                  form_data: result?.form_data || { leave_type: leaveType, from_date: leaveFrom, to_date: leaveTo, reason },
                  submitted_by_name: result?.employee_name,
                  created_at: new Date().toISOString(),
                })}
                style={{
                  marginTop: "24px",
                  marginRight: "12px",
                  padding: "12px 24px",
                  border: "none",
                  borderRadius: "12px",
                  background: "#3b82f6",
                  color: "white",
                  fontSize: "1rem",
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                🖨️ Print Leave Form
              </button>
            )}
            <button
              onClick={resetForm}
              style={{
                marginTop: "24px",
                padding: "12px 32px",
                border: "2px solid #e2e8f0",
                borderRadius: "12px",
                background: "white",
                fontSize: "1rem",
                cursor: "pointer",
              }}
            >
              Done
            </button>
          </div>
        )}

        {/* Step 5: Error */}
        {step === "ERROR" && (
          <div style={{ textAlign: "center", padding: "20px 0" }}>
            <div
              style={{
                width: "80px",
                height: "80px",
                borderRadius: "50%",
                background: "#fee2e2",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                margin: "0 auto 20px",
              }}
            >
              <FaTimesCircle size={40} color="#ef4444" />
            </div>
            <h2 style={{ color: "#dc2626", marginBottom: "8px" }}>Error</h2>
            <p style={{ color: "#64748b", fontSize: "1rem" }}>
              {result?.error || "Something went wrong"}
            </p>

            <button
              onClick={resetForm}
              style={{
                marginTop: "24px",
                padding: "12px 32px",
                border: "none",
                borderRadius: "12px",
                background: "#3b82f6",
                color: "white",
                fontSize: "1rem",
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              Try Again
            </button>
          </div>
        )}
      </div>

      {/* Footer */}
      <p
        style={{
          textAlign: "center",
          color: "rgba(255,255,255,0.7)",
          fontSize: "0.8rem",
          marginTop: "20px",
        }}
      >
        ERP Attendance System
      </p>
    </div>
  );
};

// Styles
const reqInputStyle: React.CSSProperties = {
  width: "100%", padding: "14px", border: "2px solid #e2e8f0", borderRadius: "12px",
  fontSize: "1rem", fontFamily: "inherit", boxSizing: "border-box", background: "white",
};

const ReqField: React.FC<{ label: string; children: React.ReactNode }> = ({ label, children }) => (
  <div>
    <label style={{ display: "block", fontSize: "0.85rem", fontWeight: 600, color: "#475569", marginBottom: "6px" }}>{label}</label>
    {children}
  </div>
);

const containerStyle: React.CSSProperties = {
  minHeight: "100vh",
  background: "linear-gradient(135deg, #1e3a8a 0%, #3b82f6 100%)",
  padding: "20px",
  display: "flex",
  flexDirection: "column",
  alignItems: "center",
};

const headerStyle: React.CSSProperties = {
  color: "white",
  textAlign: "center",
  marginBottom: "24px",
  paddingTop: "20px",
};

const cardStyle: React.CSSProperties = {
  background: "white",
  borderRadius: "24px",
  padding: "32px 24px",
  width: "100%",
  maxWidth: "400px",
  boxShadow: "0 20px 40px rgba(0,0,0,0.2)",
};

export default MobileAttendance;
