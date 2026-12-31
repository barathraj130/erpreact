import * as db from "../database/pg.js";

const CUSTOMER_LEDGER_GROUP = "Sundry Debtors";

function toNumber(value, fallback = 0) {
  const num = Number(value);
  return Number.isFinite(num) ? num : fallback;
}

function safeJson(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return value;
}

function normalizeMethod(value) {
  return String(value || "").trim().toUpperCase();
}

function isReturnInvoice(invoiceType) {
  return normalizeMethod(invoiceType) === "SALES_RETURN";
}

// Idempotent — adds the column linking a customer to the "root" customer its
// ledger is merged into (same owner, separate company entities). Null means
// this customer is either standalone or is itself a root. Kept one level
// deep only (a root's own ledger_parent_id is always null) so the group for
// any member is simply COALESCE(ledger_parent_id, id).
let ledgerParentColumnEnsured = false;
export async function ensureLedgerParentColumn() {
  if (ledgerParentColumnEnsured) return;
  await db.pgRun(`ALTER TABLE users ADD COLUMN IF NOT EXISTS ledger_parent_id INTEGER REFERENCES users(id) ON DELETE SET NULL`).catch(() => {});
  ledgerParentColumnEnsured = true;
}

// Returns every customer sharing a merged ledger with customerId (including
// itself) — just [customerId] if it isn't merged with anything.
export async function getLedgerGroupMembers(companyId, customerId) {
  await ensureLedgerParentColumn();
  const self = await db.pgGet(
    `SELECT id, ledger_parent_id FROM users WHERE id = $1 AND company_id = $2 AND role IN ('user', 'customer')`,
    [customerId, companyId],
  );
  if (!self) return [];
  const rootId = self.ledger_parent_id || self.id;
  return db.pgAll(
    `SELECT id, username FROM users
     WHERE company_id = $1 AND role IN ('user', 'customer') AND (id = $2 OR ledger_parent_id = $2)
     ORDER BY id ASC`,
    [companyId, rootId],
  );
}

export async function getCustomerById(client, customerId, companyId) {
  const res = await client.query(
    `SELECT id, username, role, initial_balance, meta
     FROM users
     WHERE id = $1 AND company_id = $2 AND role IN ('user', 'customer')`,
    [customerId, companyId],
  );
  return res.rows[0];
}

export async function ensureCustomerLedgerGroup(client, companyId) {
  const existing = await client.query(
    `SELECT id FROM ledger_groups WHERE company_id = $1 AND name = $2 LIMIT 1`,
    [companyId, CUSTOMER_LEDGER_GROUP],
  );

  if (existing.rows[0]) return existing.rows[0].id;

  const created = await client.query(
    `INSERT INTO ledger_groups (company_id, name, nature, is_default)
     VALUES ($1, $2, 'Asset', TRUE)
     RETURNING id`,
    [companyId, CUSTOMER_LEDGER_GROUP],
  );

  return created.rows[0].id;
}

export async function ensureCustomerLedgerMetadata(client, customerId, companyId) {
  const customer = await getCustomerById(client, customerId, companyId);
  if (!customer) throw new Error("Customer not found");

  const meta = safeJson(customer.meta);
  const groupId = await ensureCustomerLedgerGroup(client, companyId);

  let ledgerId = toNumber(meta.customer_ledger_id, null);
  const ledgerName = `${customer.username} [Customer #${customer.id}]`;

  if (ledgerId) {
    await client.query(
      `UPDATE ledgers SET name = $1, group_id = $2 WHERE id = $3 AND company_id = $4`,
      [ledgerName, groupId, ledgerId, companyId],
    );
  } else {
    const existingLedger = await client.query(
      `SELECT id FROM ledgers WHERE company_id = $1 AND name = $2 LIMIT 1`,
      [companyId, ledgerName],
    );

    if (existingLedger.rows[0]) {
      ledgerId = existingLedger.rows[0].id;
    } else {
      const createdLedger = await client.query(
        `INSERT INTO ledgers (company_id, name, group_id, opening_balance, is_dr)
         VALUES ($1, $2, $3, 0, 1)
         RETURNING id`,
        [companyId, ledgerName, groupId],
      );
      ledgerId = createdLedger.rows[0].id;
    }
  }

  const openingBalance = toNumber(meta.customer_opening_balance, toNumber(customer.initial_balance));
  const nextMeta = {
    ...meta,
    customer_ledger_id: ledgerId,
    customer_opening_balance: openingBalance,
  };

  await client.query(`UPDATE users SET meta = $1 WHERE id = $2`, [JSON.stringify(nextMeta), customerId]);

  return { customer: { ...customer, meta: nextMeta }, ledgerId, openingBalance };
}

// ── Edit Outstanding changes ─────────────────────────────────────────────────
// Kept in users.meta: balance_adjustments (the log) and balance_adjustment_total
// (their sum). The sum is already INSIDE meta.customer_opening_balance, so every
// outstanding formula picks it up; the ledger takes it back out of the opening
// balance and shows each change on its own date instead.
export const BALANCE_ADJUSTMENT_ID_OFFSET = 10_000_000_000;
const round2 = (n) => Math.round(n * 100) / 100;

async function saveBalanceAdjustments(client, customer, companyId, list, amount) {
  const meta = {
    ...safeJson(customer.meta),
    customer_opening_balance: round2(
      toNumber(customer.meta?.customer_opening_balance, toNumber(customer.initial_balance)) + amount,
    ),
    balance_adjustments: list,
    balance_adjustment_total: round2(list.reduce((sum, a) => sum + toNumber(a.amount), 0)),
  };
  await client.query(`UPDATE users SET meta = $1 WHERE id = $2 AND company_id = $3`, [
    JSON.stringify(meta), customer.id, companyId,
  ]);
}

const getBalanceAdjustments = (meta) =>
  Array.isArray(safeJson(meta).balance_adjustments) ? meta.balance_adjustments : [];

export async function addBalanceAdjustment(
  client,
  { companyId, customerId, amount, previousBalance, newBalance, reason, userId, username },
) {
  const customer = await getCustomerById(client, customerId, companyId);
  const list = getBalanceAdjustments(customer.meta);
  const today = await client.query(`SELECT (NOW() AT TIME ZONE 'Asia/Kolkata')::date::text AS d`);
  const entry = {
    id: Date.now(),
    date: today.rows[0].d,
    amount,
    previous_balance: previousBalance,
    new_balance: newBalance,
    reason: reason || null,
    by_id: userId,
    by: username || null,
    at: new Date().toISOString(),
  };
  await saveBalanceAdjustments(client, customer, companyId, [...list, entry], amount);
}

export async function removeBalanceAdjustment(client, { companyId, customerId, adjustmentId }) {
  await client.query(`SELECT id FROM users WHERE id = $1 AND company_id = $2 FOR UPDATE`, [customerId, companyId]);
  const customer = await getCustomerById(client, customerId, companyId);
  const list = getBalanceAdjustments(customer?.meta);
  const entry = list.find((a) => Number(a.id) === Number(adjustmentId));
  if (!entry) return false;
  await saveBalanceAdjustments(client, customer, companyId, list.filter((a) => a !== entry), -toNumber(entry.amount));
  return true;
}

// Moves the changes out of the opening balance into dated rows + totals.
function applyBalanceAdjustments({ meta, openingBalance, totals, rows, filters }) {
  const list = getBalanceAdjustments(meta);
  if (list.length === 0) return { openingBalance, totals, rows };

  const added = list.reduce((sum, a) => sum + Math.max(0, toNumber(a.amount)), 0);
  const reduced = list.reduce((sum, a) => sum + Math.max(0, -toNumber(a.amount)), 0);
  const adjustmentRows = filters.payment_method ? [] : list
    .filter((a) => (!filters.start_date || a.date >= filters.start_date) && (!filters.end_date || a.date <= filters.end_date))
    .map((a) => ({
      id: BALANCE_ADJUSTMENT_ID_OFFSET + Number(a.id),
      date: a.date,
      type: "BALANCE_ADJUSTMENT",
      category: "ADJUSTMENT",
      is_debit: toNumber(a.amount) > 0,
      amount: Math.abs(toNumber(a.amount)),
      description: `Outstanding edited${a.reason ? ` — ${a.reason}` : ""}`,
      related_invoice_id: null,
      invoice_number: null,
      sort_created_at: a.at,
    }));

  return {
    openingBalance: round2(openingBalance - added + reduced),
    totals: { ...totals, total_billed: totals.total_billed + added, total_paid: totals.total_paid + reduced },
    rows: [...rows, ...adjustmentRows].sort((a, b) =>
      new Date(a.date) - new Date(b.date) || new Date(a.sort_created_at) - new Date(b.sort_created_at)),
  };
}

const isDebitRow = (row) =>
  row.type === "INVOICE" || row.type === "PAYMENT_TO_CUSTOMER" || row.type === "NSB_GST_TO_CUSTOMER" || row.is_debit === true;

async function getSalesReturnRows(companyId, customerId) {
  try {
    return await db.pgAll(
      `SELECT
         3000000000 + sr.id AS id,
         sr.return_date            AS date,
         'RETURN'                  AS type,
         'CREDIT_NOTE'             AS category,
         sr.total_amount           AS amount,
         'Sales Return ' || sr.return_number ||
           CASE WHEN sr.original_invoice_number IS NOT NULL
                THEN ' (against ' || sr.original_invoice_number || ')'
                ELSE '' END       AS description,
         sr.original_invoice_id   AS related_invoice_id,
         sr.original_invoice_number AS invoice_number,
         NULL::TEXT               AS payment_method,
         NULL::TEXT               AS bank_name,
         NULL::TEXT               AS bank_transaction_id,
         NULL::TIMESTAMP          AS bank_timestamp,
         sr.created_at            AS sort_created_at
       FROM sales_returns sr
       WHERE sr.company_id = $1 AND sr.customer_id = $2`,
      [companyId, customerId],
    );
  } catch (e) {
    return []; // table may not exist yet
  }
}

async function getCustomerDerivedRows(companyId, customerId, filters = {}) {
  const params = [companyId, customerId];
  const invoiceConditions = ["i.company_id = $1", "i.customer_id = $2", "COALESCE(i.is_deleted, false) = false"];
  const paymentConditions = ["i.company_id = $1", "i.customer_id = $2", "COALESCE(i.is_deleted, false) = false"];
  let idx = 3;

  if (filters.start_date) {
    invoiceConditions.push(`i.invoice_date >= $${idx}`);
    paymentConditions.push(`p.payment_date >= $${idx}`);
    params.push(filters.start_date);
    idx += 1;
  }

  if (filters.end_date) {
    invoiceConditions.push(`i.invoice_date <= $${idx}`);
    paymentConditions.push(`p.payment_date <= $${idx}`);
    params.push(filters.end_date);
    idx += 1;
  }

  if (filters.payment_method) {
    paymentConditions.push(`UPPER(COALESCE(p.payment_method, '')) = $${idx}`);
    params.push(normalizeMethod(filters.payment_method));
    idx += 1;
  }

  // Settlement-sourced invoice payments are excluded here — they're shown as one
  // consolidated row per settlement (see the debt_settlements branch below)
  // instead of one row per invoice it happened to touch.
  paymentConditions.push(`UPPER(COALESCE(p.payment_method, '')) != 'SETTLEMENT'`);

  // Direct customer payments recorded via Transactions page
  // bill_purpose != 'excluded' — DELETE /transactions/:id marks the source row
  // excluded instead of removing it, so a deleted payment must stay excluded
  // here too or it keeps showing in this party's ledger after deletion.
  const txConditions = ["t.company_id = $1", "t.reference_id = $2", "t.type = 'CUSTOMER_PAYMENT'", "COALESCE(t.reference_type, '') != 'SETTLEMENT'", "COALESCE(t.bill_purpose, 'real') != 'excluded'"];
  if (filters.start_date) txConditions.push(`t.transaction_date >= $3`);
  if (filters.end_date)   txConditions.push(`t.transaction_date <= $${filters.start_date ? 4 : 3}`);

  // Settlements: shown as one row per approved settlement — the excess-beyond-invoices
  // CUSTOMER_PAYMENT transaction above is excluded from display (reference_type =
  // 'SETTLEMENT') since this row already represents the settlement's full total_value.
  const settlementConditions = ["ds.company_id = $1", "ds.customer_id = $2", "ds.status = 'approved'"];
  if (filters.start_date) settlementConditions.push(`ds.settlement_date >= $3`);
  if (filters.end_date)   settlementConditions.push(`ds.settlement_date <= $${filters.start_date ? 4 : 3}`);

  // Payments made TO the customer, recorded via Transactions page (general purpose —
  // refunds, advances, goodwill payments — not tied to a settlement)
  const p2cConditions = ["t.company_id = $1", "t.reference_id = $2", "t.type = 'PAYMENT_TO_CUSTOMER'", "COALESCE(t.bill_purpose, 'real') != 'excluded'"];
  if (filters.start_date) p2cConditions.push(`t.transaction_date >= $3`);
  if (filters.end_date)   p2cConditions.push(`t.transaction_date <= $${filters.start_date ? 4 : 3}`);

  // GST portion of a Nominal Tax Invoice, optionally charged to the customer
  const nsbGstConditions = ["t.company_id = $1", "t.reference_id = $2", "t.type = 'NSB_GST_TO_CUSTOMER'", "COALESCE(t.bill_purpose, 'real') != 'excluded'"];
  if (filters.start_date) nsbGstConditions.push(`t.transaction_date >= $3`);
  if (filters.end_date)   nsbGstConditions.push(`t.transaction_date <= $${filters.start_date ? 4 : 3}`);

  // Round-off / discount adjustments (stored as type='ROUND_OFF' with user_id = customerId)
  const roConditions = ["t.company_id = $1", "t.user_id = $2", "t.type = 'ROUND_OFF'", "COALESCE(t.bill_purpose, 'real') != 'excluded'"];
  if (filters.start_date) roConditions.push(`COALESCE(t.transaction_date, t.date) >= $3`);
  if (filters.end_date)   roConditions.push(`COALESCE(t.transaction_date, t.date) <= $${filters.start_date ? 4 : 3}`);

  // Payments made TO the customer (e.g. land-settlement guideline value transfers)
  const gtConditions = ["t.company_id = $1", "t.user_id = $2", "t.type = 'GUIDELINE_TRANSFER'", "COALESCE(t.bill_purpose, 'real') != 'excluded'"];
  if (filters.start_date) gtConditions.push(`COALESCE(t.transaction_date, t.date) >= $3`);
  if (filters.end_date)   gtConditions.push(`COALESCE(t.transaction_date, t.date) <= $${filters.start_date ? 4 : 3}`);

  const rows = await db.pgAll(
    `SELECT * FROM (
       SELECT
         i.id,
         i.invoice_date AS date,
         CASE WHEN UPPER(COALESCE(i.invoice_type, '')) = 'SALES_RETURN' THEN 'RETURN' ELSE 'INVOICE' END AS type,
         CASE WHEN UPPER(COALESCE(i.invoice_type, '')) = 'SALES_RETURN' THEN 'CREDIT_NOTE' ELSE 'SALES' END AS category,
         CASE
           WHEN UPPER(COALESCE(i.invoice_type,'')) IN ('NON_TAX_INVOICE','RETAIL_SALE','GIFTED_ITEM','NSB_INVOICE')
              OR i.invoice_number LIKE 'INV/%'
           THEN COALESCE(
             (SELECT SUM(li.taxable_value) FROM invoice_line_items li WHERE li.invoice_id = i.id AND COALESCE(li.is_return, false) = false) + COALESCE(i.bundle_charges, 0),
             i.sub_total + COALESCE(i.bundle_charges, 0),
             i.total_amount
           )
           ELSE COALESCE(
             (SELECT SUM(li.line_total) FROM invoice_line_items li WHERE li.invoice_id = i.id AND COALESCE(li.is_return, false) = false) + COALESCE(i.bundle_charges, 0),
             i.total_amount
           )
         END AS amount,
         CASE
           WHEN UPPER(COALESCE(i.invoice_type, '')) = 'SALES_RETURN' THEN 'Credit note #' || i.invoice_number
           ELSE 'Invoice #' || i.invoice_number
         END AS description,
         i.id AS related_invoice_id,
         i.invoice_number,
         NULL::TEXT AS payment_method,
         NULL::TEXT AS bank_name,
         NULL::TEXT AS bank_transaction_id,
         NULL::TIMESTAMP AS bank_timestamp,
         i.created_at AS sort_created_at
       FROM invoices i
       WHERE ${invoiceConditions.join(" AND ")}

       UNION ALL

       SELECT
         1000000000 + p.id AS id,
         p.payment_date AS date,
         'RECEIPT' AS type,
         'PAYMENT' AS category,
         p.amount AS amount,
         'Payment for Invoice #' || i.invoice_number ||
           CASE WHEN UPPER(COALESCE(p.payment_method, '')) = 'SETTLEMENT' AND p.notes IS NOT NULL
                THEN ' — ' || p.notes
                ELSE '' END AS description,
         i.id AS related_invoice_id,
         i.invoice_number,
         UPPER(COALESCE(p.payment_method, '')) AS payment_method,
         CASE WHEN UPPER(COALESCE(p.payment_method, '')) = 'BANK' THEN COALESCE(NULLIF(split_part(COALESCE(p.notes, ''), 'bank_name:', 2), ''), NULL) ELSE NULL END AS bank_name,
         CASE WHEN UPPER(COALESCE(p.payment_method, '')) = 'BANK' THEN COALESCE(NULLIF(split_part(COALESCE(p.notes, ''), 'bank_txn:', 2), ''), p.reference_no) ELSE NULL END AS bank_transaction_id,
         NULL::TIMESTAMP AS bank_timestamp,
         p.created_at AS sort_created_at
       FROM invoice_payments p
       JOIN invoices i ON i.id = p.invoice_id
       WHERE ${paymentConditions.join(" AND ")}

       UNION ALL

       SELECT
         2000000000 + t.id AS id,
         COALESCE(t.transaction_date, t.date) AS date,
         'RECEIPT' AS type,
         'PAYMENT' AS category,
         t.amount AS amount,
         COALESCE(t.description, 'Direct Payment') AS description,
         NULL::INTEGER AS related_invoice_id,
         NULL::TEXT AS invoice_number,
         NULL::TEXT AS payment_method,
         NULL::TEXT AS bank_name,
         NULL::TEXT AS bank_transaction_id,
         NULL::TIMESTAMP AS bank_timestamp,
         t.created_at AS sort_created_at
       FROM transactions t
       WHERE ${txConditions.join(" AND ")}

       UNION ALL

       SELECT
         7000000000 + t.id AS id,
         COALESCE(t.transaction_date, t.date) AS date,
         'PAYMENT_TO_CUSTOMER' AS type,
         'PAYMENT_TO_CUSTOMER' AS category,
         t.amount AS amount,
         COALESCE(t.description, 'Payment to Customer') AS description,
         NULL::INTEGER AS related_invoice_id,
         NULL::TEXT AS invoice_number,
         NULL::TEXT AS payment_method,
         NULL::TEXT AS bank_name,
         NULL::TEXT AS bank_transaction_id,
         NULL::TIMESTAMP AS bank_timestamp,
         t.created_at AS sort_created_at
       FROM transactions t
       WHERE ${p2cConditions.join(" AND ")}

       UNION ALL

       SELECT
         9000000000 + t.id AS id,
         COALESCE(t.transaction_date, t.date) AS date,
         'NSB_GST_TO_CUSTOMER' AS type,
         'NSB_GST_TO_CUSTOMER' AS category,
         t.amount AS amount,
         COALESCE(t.description, 'GST liability charged to customer') AS description,
         NULL::INTEGER AS related_invoice_id,
         NULL::TEXT AS invoice_number,
         NULL::TEXT AS payment_method,
         NULL::TEXT AS bank_name,
         NULL::TEXT AS bank_transaction_id,
         NULL::TIMESTAMP AS bank_timestamp,
         t.created_at AS sort_created_at
       FROM transactions t
       WHERE ${nsbGstConditions.join(" AND ")}

       UNION ALL

       SELECT
         3000000000 + t.id AS id,
         COALESCE(t.transaction_date::date, t.date::date, CURRENT_DATE) AS date,
         'ROUND_OFF' AS type,
         'ROUND_OFF' AS category,
         t.amount AS amount,
         COALESCE(t.description, 'Round Off Adjustment') AS description,
         NULL::INTEGER AS related_invoice_id,
         NULL::TEXT AS invoice_number,
         NULL::TEXT AS payment_method,
         NULL::TEXT AS bank_name,
         NULL::TEXT AS bank_transaction_id,
         NULL::TIMESTAMP AS bank_timestamp,
         t.created_at AS sort_created_at
       FROM transactions t
       WHERE ${roConditions.join(" AND ")}

       UNION ALL

       SELECT
         6000000000 + t.id AS id,
         COALESCE(t.transaction_date::date, t.date::date, CURRENT_DATE) AS date,
         'GUIDELINE_TRANSFER' AS type,
         'PAYMENT_TO_CUSTOMER' AS category,
         t.amount AS amount,
         COALESCE(t.description, 'Guideline Value Transfer') AS description,
         NULL::INTEGER AS related_invoice_id,
         NULL::TEXT AS invoice_number,
         NULL::TEXT AS payment_method,
         NULL::TEXT AS bank_name,
         NULL::TEXT AS bank_transaction_id,
         NULL::TIMESTAMP AS bank_timestamp,
         t.created_at AS sort_created_at
       FROM transactions t
       WHERE ${gtConditions.join(" AND ")}

       UNION ALL

       SELECT
         4000000000 + i.id AS id,
         i.invoice_date AS date,
         'DISCOUNT' AS type,
         'DISCOUNT' AS category,
         COALESCE(i.discount_amount, 0) AS amount,
         'Discount / Waiver on Invoice #' || i.invoice_number AS description,
         i.id AS related_invoice_id,
         i.invoice_number,
         NULL::TEXT AS payment_method,
         NULL::TEXT AS bank_name,
         NULL::TEXT AS bank_transaction_id,
         NULL::TIMESTAMP AS bank_timestamp,
         i.created_at AS sort_created_at
       FROM invoices i
       WHERE i.company_id = $1 AND i.customer_id = $2
         AND COALESCE(i.is_deleted, false) = false
         AND COALESCE(i.discount_amount, 0) > 0
         AND UPPER(COALESCE(i.invoice_type, '')) <> 'SALES_RETURN'

       UNION ALL

       SELECT
         5000000000 + ds.id AS id,
         ds.settlement_date AS date,
         'SETTLEMENT' AS type,
         'PAYMENT' AS category,
         ds.total_value AS amount,
         'Debt Settlement ' || ds.settlement_number || ' — ' || COALESCE(
           (SELECT string_agg(item, ', ') FROM (
             SELECT sa.asset_name || ' (' || sa.asset_type || ') ₹' || to_char(sa.agreed_value, 'FM999,999,999') AS item
             FROM settlement_assets_items sa WHERE sa.settlement_id = ds.id
             UNION ALL
             SELECT sg.description || ' ₹' || to_char(sg.total_value, 'FM999,999,999')
             FROM settlement_goods_items sg WHERE sg.settlement_id = ds.id
             UNION ALL
             SELECT 'Cheque #' || sc.cheque_number || ' ₹' || to_char(sc.amount, 'FM999,999,999')
             FROM settlement_cheque_items sc WHERE sc.settlement_id = ds.id
             UNION ALL
             SELECT 'Cash ₹' || to_char(ds.cash_amount, 'FM999,999,999') WHERE ds.cash_amount > 0
           ) items),
           '₹' || to_char(ds.total_value, 'FM999,999,999')
         ) AS description,
         NULL::INTEGER AS related_invoice_id,
         NULL::TEXT AS invoice_number,
         'SETTLEMENT' AS payment_method,
         NULL::TEXT AS bank_name,
         NULL::TEXT AS bank_transaction_id,
         NULL::TIMESTAMP AS bank_timestamp,
         COALESCE(ds.approved_at, ds.created_at) AS sort_created_at
       FROM debt_settlements ds
       WHERE ${settlementConditions.join(" AND ")}
     ) ledger_rows
     ORDER BY date ASC, sort_created_at ASC, id ASC`,
    params,
  );

  // Also fetch from sales_returns table (may not exist on older DBs)
  const srRows = await getSalesReturnRows(companyId, customerId);

  // Backdated entries linked to this customer that represent a real sale or a
  // real payment. What a specific customer owes is a running total of real
  // invoices and real payments, and a backdated payment/sale is real
  // regardless of when it was entered — unlike overall cash/bank balance,
  // which backdated entries never touch. Only unambiguous types are folded
  // in; the rest stay reference-only (see backdated_entries in
  // buildCustomerLedgerStatement).
  let backdatedRows = [];
  try {
    const bd = await db.pgAll(
      `SELECT
         4000000000 + bt.id AS id,
         bt.transaction_date AS date,
         CASE
           WHEN bt.transaction_type = 'sale' THEN 'INVOICE'
           WHEN bt.transaction_type = 'payment_made' THEN 'PAYMENT_TO_CUSTOMER'
           ELSE 'RECEIPT'
         END AS type,
         'BACKDATED' AS category,
         bt.amount AS amount,
         bt.description AS description,
         NULL::INTEGER AS related_invoice_id,
         NULL::TEXT AS invoice_number,
         NULL::TEXT AS payment_method,
         NULL::TEXT AS bank_name,
         NULL::TEXT AS bank_transaction_id,
         NULL::TIMESTAMP AS bank_timestamp,
         bt.created_at AS sort_created_at
       FROM backdated_transactions bt
       WHERE bt.company_id = $1 AND bt.party_type = 'customer' AND bt.party_id = $2
         AND bt.is_reversed = false
         AND bt.transaction_type IN ('sale', 'payment_made', 'cash_in', 'bank_in', 'payment_received')`,
      [companyId, customerId],
    );
    backdatedRows = bd.map(r => ({ ...r, is_backdated: true }));
  } catch (e) { /* table may not exist yet */ }

  // Merge and sort by date
  const all = [...rows, ...srRows, ...backdatedRows].sort((a, b) => {
    const da = new Date(a.date), db2 = new Date(b.date);
    if (da - db2 !== 0) return da - db2;
    return (new Date(a.sort_created_at) - new Date(b.sort_created_at));
  });
  return all;
}

async function getCustomerTotals(companyId, customerId) {
  const invoiceTotals = await db.pgGet(
    `SELECT
       COALESCE(SUM(CASE WHEN UPPER(COALESCE(i.invoice_type, '')) <> 'SALES_RETURN'
         THEN (CASE
           WHEN UPPER(COALESCE(i.invoice_type,'')) IN ('NON_TAX_INVOICE','RETAIL_SALE','GIFTED_ITEM','NSB_INVOICE')
              OR i.invoice_number LIKE 'INV/%'
           THEN COALESCE(
             (SELECT SUM(li.taxable_value) FROM invoice_line_items li WHERE li.invoice_id = i.id AND COALESCE(li.is_return, false) = false) + COALESCE(i.bundle_charges, 0),
             i.sub_total + COALESCE(i.bundle_charges, 0), i.total_amount
           )
           ELSE COALESCE(
             (SELECT SUM(li.line_total) FROM invoice_line_items li WHERE li.invoice_id = i.id AND COALESCE(li.is_return, false) = false) + COALESCE(i.bundle_charges, 0),
             i.total_amount
           )
         END) ELSE 0 END), 0) AS total_billed,
       COALESCE(SUM(CASE WHEN UPPER(COALESCE(i.invoice_type, '')) = 'SALES_RETURN'
         THEN COALESCE((SELECT SUM(li.line_total) FROM invoice_line_items li WHERE li.invoice_id = i.id), i.total_amount)
         ELSE 0 END), 0) AS total_returns,
       COALESCE(SUM(CASE WHEN UPPER(COALESCE(i.invoice_type, '')) <> 'SALES_RETURN'
         THEN COALESCE(i.discount_amount, 0) ELSE 0 END), 0) AS total_discount
     FROM invoices i
     WHERE i.company_id = $1 AND i.customer_id = $2 AND COALESCE(i.is_deleted, false) = false`,
    [companyId, customerId],
  );

  const paymentTotals = await db.pgGet(
    `SELECT COALESCE(SUM(p.amount), 0) AS total_paid
     FROM invoice_payments p
     JOIN invoices i ON i.id = p.invoice_id
     WHERE i.company_id = $1 AND i.customer_id = $2 AND COALESCE(i.is_deleted, false) = false`,
    [companyId, customerId],
  );

  // bill_purpose != 'excluded' on all four queries below — DELETE /transactions/:id
  // marks a deleted transaction excluded instead of removing it, so leaving this
  // filter out means a deleted payment/round-off/transfer keeps counting toward
  // the customer's stored balance forever.
  const directPaymentTotals = await db.pgGet(
    `SELECT COALESCE(SUM(amount), 0) AS total_direct
     FROM transactions
     WHERE company_id = $1 AND reference_id = $2 AND type = 'CUSTOMER_PAYMENT'
       AND COALESCE(bill_purpose, 'real') != 'excluded'`,
    [companyId, customerId],
  );

  // Payments made TO the customer via the Transactions page (refunds, advances,
  // goodwill payments — not tied to a settlement). Reduces outstanding, same as a payment received.
  const paymentToCustomerTotals = await db.pgGet(
    `SELECT COALESCE(SUM(amount), 0) AS total_p2c
     FROM transactions
     WHERE company_id = $1 AND reference_id = $2 AND type = 'PAYMENT_TO_CUSTOMER'
       AND COALESCE(bill_purpose, 'real') != 'excluded'`,
    [companyId, customerId],
  );

  // GST portion of a Nominal Tax Invoice (NSB), optionally charged to the
  // customer separately — a debit, same direction as PAYMENT_TO_CUSTOMER.
  const nsbGstTotals = await db.pgGet(
    `SELECT COALESCE(SUM(amount), 0) AS total_nsb_gst
     FROM transactions
     WHERE company_id = $1 AND reference_id = $2 AND type = 'NSB_GST_TO_CUSTOMER'
       AND COALESCE(bill_purpose, 'real') != 'excluded'`,
    [companyId, customerId],
  );

  // Also sum from sales_returns table
  let srReturnsTotal = 0;
  try {
    const srTotals = await db.pgGet(
      `SELECT COALESCE(SUM(total_amount), 0) AS sr_total FROM sales_returns WHERE company_id = $1 AND customer_id = $2`,
      [companyId, customerId],
    );
    srReturnsTotal = toNumber(srTotals?.sr_total);
  } catch (e) { /* table may not exist yet */ }

  // Round-off / discount adjustments
  let roundOffTotal = 0;
  try {
    const roTotals = await db.pgGet(
      `SELECT COALESCE(SUM(amount), 0) AS total_round_off
       FROM transactions
       WHERE company_id = $1 AND user_id = $2 AND type = 'ROUND_OFF'
         AND COALESCE(bill_purpose, 'real') != 'excluded'`,
      [companyId, customerId],
    );
    roundOffTotal = toNumber(roTotals?.total_round_off);
  } catch (e) { /* ignore */ }

  // Payments made TO the customer (e.g. land-settlement guideline value transfers) —
  // these reduce what the customer owes, same direction as a payment received.
  let guidelineTransferTotal = 0;
  try {
    const gtTotals = await db.pgGet(
      `SELECT COALESCE(SUM(amount), 0) AS total_guideline
       FROM transactions
       WHERE company_id = $1 AND user_id = $2 AND type = 'GUIDELINE_TRANSFER'
         AND COALESCE(bill_purpose, 'real') != 'excluded'`,
      [companyId, customerId],
    );
    guidelineTransferTotal = toNumber(gtTotals?.total_guideline);
  } catch (e) { /* ignore */ }

  // Backdated sale/payment entries linked to this customer — a real sale or
  // real payment regardless of when it was entered, so it belongs in what
  // this customer owes right now (unlike overall cash/bank balance, which
  // backdated entries never touch). Only unambiguous types count here.
  let backdatedBilled = 0;
  let backdatedPaid = 0;
  try {
    const bd = await db.pgGet(
      `SELECT
         COALESCE(SUM(CASE WHEN transaction_type IN ('sale', 'payment_made') THEN amount ELSE 0 END), 0) AS billed,
         COALESCE(SUM(CASE WHEN transaction_type IN ('cash_in', 'bank_in', 'payment_received') THEN amount ELSE 0 END), 0) AS paid
       FROM backdated_transactions
       WHERE company_id = $1 AND party_type = 'customer' AND party_id = $2 AND is_reversed = false`,
      [companyId, customerId],
    );
    backdatedBilled = toNumber(bd?.billed);
    backdatedPaid = toNumber(bd?.paid);
  } catch (e) { /* table may not exist yet */ }

  return {
    // Payment to Customer is money advanced to them — it's an amount they now owe
    // back, same direction as a bill, so it adds to total_billed (not a credit).
    total_billed: toNumber(invoiceTotals?.total_billed) + toNumber(paymentToCustomerTotals?.total_p2c) + toNumber(nsbGstTotals?.total_nsb_gst) + backdatedBilled,
    total_returns: toNumber(invoiceTotals?.total_returns) + srReturnsTotal,
    // Discount/waiver reduces what the customer owes — treated as a credit alongside payments
    total_paid: toNumber(paymentTotals?.total_paid) + toNumber(directPaymentTotals?.total_direct) + roundOffTotal + toNumber(invoiceTotals?.total_discount) + guidelineTransferTotal + backdatedPaid,
  };
}

export async function recomputeCustomerBalance(client, customerId, companyId) {
  const snapshot = await ensureCustomerLedgerMetadata(client, customerId, companyId);
  const openingBalance = toNumber(snapshot.openingBalance);

  const invoiceTotals = await client.query(
    `SELECT
       COALESCE(SUM(CASE WHEN UPPER(COALESCE(i.invoice_type, '')) <> 'SALES_RETURN'
         THEN (CASE
           WHEN UPPER(COALESCE(i.invoice_type,'')) IN ('NON_TAX_INVOICE','RETAIL_SALE','GIFTED_ITEM','NSB_INVOICE')
              OR i.invoice_number LIKE 'INV/%'
           THEN COALESCE(
             (SELECT SUM(li.taxable_value) FROM invoice_line_items li WHERE li.invoice_id = i.id AND COALESCE(li.is_return, false) = false) + COALESCE(i.bundle_charges, 0),
             i.sub_total + COALESCE(i.bundle_charges, 0), i.total_amount
           )
           ELSE COALESCE(
             (SELECT SUM(li.line_total) FROM invoice_line_items li WHERE li.invoice_id = i.id AND COALESCE(li.is_return, false) = false) + COALESCE(i.bundle_charges, 0),
             i.total_amount
           )
         END) ELSE 0 END), 0) AS total_billed,
       COALESCE(SUM(CASE WHEN UPPER(COALESCE(i.invoice_type, '')) = 'SALES_RETURN'
         THEN COALESCE((SELECT SUM(li.line_total) FROM invoice_line_items li WHERE li.invoice_id = i.id), i.total_amount)
         ELSE 0 END), 0) AS total_returns,
       COALESCE(SUM(CASE WHEN UPPER(COALESCE(i.invoice_type, '')) <> 'SALES_RETURN'
         THEN COALESCE(i.discount_amount, 0) ELSE 0 END), 0) AS total_discount
     FROM invoices i
     WHERE i.company_id = $1 AND i.customer_id = $2 AND COALESCE(i.is_deleted, false) = false`,
    [companyId, customerId],
  );

  const paymentTotals = await client.query(
    `SELECT COALESCE(SUM(p.amount), 0) AS total_paid
     FROM invoice_payments p
     JOIN invoices i ON i.id = p.invoice_id
     WHERE i.company_id = $1 AND i.customer_id = $2 AND COALESCE(i.is_deleted, false) = false`,
    [companyId, customerId],
  );

  // GST portion of a Nominal Tax Invoice (NSB), optionally charged to the
  // customer separately from the (excluded) nominal invoice itself — a debit,
  // same direction as PAYMENT_TO_CUSTOMER (money now owed back to the business).
  let nsbGstToCustomer = 0;
  try {
    const nsbTotals = await client.query(
      `SELECT COALESCE(SUM(amount), 0) AS total_nsb_gst
       FROM transactions
       WHERE company_id = $1 AND reference_id = $2 AND type = 'NSB_GST_TO_CUSTOMER'
         AND COALESCE(bill_purpose, 'real') != 'excluded'`,
      [companyId, customerId],
    );
    nsbGstToCustomer = toNumber(nsbTotals.rows[0]?.total_nsb_gst);
  } catch (e) { /* none yet */ }

  const billed = toNumber(invoiceTotals.rows[0]?.total_billed) + nsbGstToCustomer;
  let returned = toNumber(invoiceTotals.rows[0]?.total_returns);
  const paid = toNumber(paymentTotals.rows[0]?.total_paid);
  const discount = toNumber(invoiceTotals.rows[0]?.total_discount);

  // Add sales_returns table totals
  try {
    const srTotals = await client.query(
      `SELECT COALESCE(SUM(total_amount), 0) AS sr_total FROM sales_returns WHERE company_id = $1 AND customer_id = $2`,
      [companyId, customerId],
    );
    returned += toNumber(srTotals.rows[0]?.sr_total);
  } catch (e) { /* table may not exist yet */ }

  // Add round-off / discount adjustments from transactions table
  let roundOff = 0;
  try {
    const roTotals = await client.query(
      `SELECT COALESCE(SUM(amount), 0) AS total_round_off
       FROM transactions
       WHERE company_id = $1 AND user_id = $2 AND type = 'ROUND_OFF'
         AND COALESCE(bill_purpose, 'real') != 'excluded'`,
      [companyId, customerId],
    );
    roundOff = toNumber(roTotals.rows[0]?.total_round_off);
  } catch (e) { /* no round-offs yet */ }

  // Payments made TO the customer (e.g. land-settlement guideline value transfers) —
  // reduce outstanding the same way a payment received does.
  let guidelineTransfer = 0;
  try {
    const gtTotals = await client.query(
      `SELECT COALESCE(SUM(amount), 0) AS total_guideline
       FROM transactions
       WHERE company_id = $1 AND user_id = $2 AND type = 'GUIDELINE_TRANSFER'
         AND COALESCE(bill_purpose, 'real') != 'excluded'`,
      [companyId, customerId],
    );
    guidelineTransfer = toNumber(gtTotals.rows[0]?.total_guideline);
  } catch (e) { /* none yet */ }

  // Direct customer payments recorded via the Transactions page — money received
  // FROM the customer reduces outstanding, same as an invoice payment.
  let directPaid = 0;
  try {
    const directTotals = await client.query(
      `SELECT COALESCE(SUM(amount), 0) AS total_direct
       FROM transactions
       WHERE company_id = $1 AND reference_id = $2 AND type = 'CUSTOMER_PAYMENT'
         AND COALESCE(bill_purpose, 'real') != 'excluded'`,
      [companyId, customerId],
    );
    directPaid = toNumber(directTotals.rows[0]?.total_direct);
  } catch (e) { /* none yet */ }

  // Payments made TO the customer via the Transactions page (refunds, advances,
  // goodwill payments) — money advanced to them, so it INCREASES what they owe,
  // same direction as a bill.
  let paidToCustomer = 0;
  try {
    const p2cTotals = await client.query(
      `SELECT COALESCE(SUM(amount), 0) AS total_p2c
       FROM transactions
       WHERE company_id = $1 AND reference_id = $2 AND type = 'PAYMENT_TO_CUSTOMER'
         AND COALESCE(bill_purpose, 'real') != 'excluded'`,
      [companyId, customerId],
    );
    paidToCustomer = toNumber(p2cTotals.rows[0]?.total_p2c);
  } catch (e) { /* none yet */ }

  // Backdated sale/payment entries linked to this customer — real regardless
  // of when entered, so they belong in the persisted balance too (unlike
  // overall cash/bank balance, which backdated entries never touch).
  let backdatedBilled = 0;
  let backdatedPaid = 0;
  try {
    const bdTotals = await client.query(
      `SELECT
         COALESCE(SUM(CASE WHEN transaction_type IN ('sale', 'payment_made') THEN amount ELSE 0 END), 0) AS billed,
         COALESCE(SUM(CASE WHEN transaction_type IN ('cash_in', 'bank_in', 'payment_received') THEN amount ELSE 0 END), 0) AS paid
       FROM backdated_transactions
       WHERE company_id = $1 AND party_type = 'customer' AND party_id = $2 AND is_reversed = false`,
      [companyId, customerId],
    );
    backdatedBilled = toNumber(bdTotals.rows[0]?.billed);
    backdatedPaid = toNumber(bdTotals.rows[0]?.paid);
  } catch (e) { /* table may not exist yet */ }

  // Discount/waiver from invoices.discount_amount reduces outstanding balance
  const outstanding = openingBalance + billed + paidToCustomer + backdatedBilled - paid - returned - roundOff - discount - guidelineTransfer - directPaid - backdatedPaid;

  await client.query(`UPDATE users SET initial_balance = $1 WHERE id = $2`, [outstanding, customerId]);

  return {
    opening_balance: openingBalance,
    total_billed: billed,
    total_paid: paid + roundOff + discount,  // surface discounts inside total_paid for display
    total_returns: returned,
    pending_amount: outstanding,
    ledger_id: snapshot.ledgerId,
  };
}

export async function createCustomerLedgerEvent(
  client,
  {
    companyId,
    branchId,
    customerId,
    type,
    category,
    amount,
    date,
    description,
    relatedInvoiceId = null,
    referenceType = null,
    referenceId = null,
    createdBy = null,
    ledgerId = null,
    meta = {},
    bill_purpose = 'real',
  },
) {
  const resolved = ledgerId ? { ledgerId } : await ensureCustomerLedgerMetadata(client, customerId, companyId);
  const eventDate = date || new Date().toISOString().split("T")[0];
  const payload = JSON.stringify(safeJson(meta));

  const result = await client.query(
    `INSERT INTO transactions (
       company_id, branch_id, transaction_date, reference_type, reference_id,
       description, created_by, user_id, ledger_id, amount, type, category,
       date, related_invoice_id, meta, bill_purpose, created_at
     ) VALUES (
       $1, $2, $3, $4, $5,
       $6, $7, $8, $9, $10, $11, $12,
       $13, $14, $15, $16, NOW()
     )
     RETURNING *`,
    [
      companyId,
      branchId || 1,
      eventDate,
      referenceType,
      referenceId,
      description,
      createdBy,
      customerId,
      resolved.ledgerId,
      amount,
      type,
      category,
      eventDate,
      relatedInvoiceId,
      payload,
      bill_purpose || 'real'
    ],
  );

  return result.rows[0];
}

export async function deleteCustomerLedgerEvents(client, filters) {
  const clauses = ["company_id = $1", "user_id = $2"];
  const params = [filters.companyId, filters.customerId];
  let idx = 3;

  if (filters.type) {
    clauses.push(`type = $${idx++}`);
    params.push(filters.type);
  }
  if (filters.category) {
    clauses.push(`category = $${idx++}`);
    params.push(filters.category);
  }
  if (filters.relatedInvoiceId !== undefined) {
    if (filters.relatedInvoiceId === null) {
      clauses.push("related_invoice_id IS NULL");
    } else {
      clauses.push(`related_invoice_id = $${idx++}`);
      params.push(filters.relatedInvoiceId);
    }
  }
  if (filters.referenceId !== undefined) {
    if (filters.referenceId === null) {
      clauses.push("reference_id IS NULL");
    } else {
      clauses.push(`reference_id = $${idx++}`);
      params.push(filters.referenceId);
    }
  }

  await client.query(`DELETE FROM transactions WHERE ${clauses.join(" AND ")}`, params);
}

// One member's rows/opening-balance/backdated-entries, tagged with who the
// bill was actually raised to — the building block buildMergedCustomerLedgerStatement
// combines across every customer in a merged ledger group.
async function getMemberLedgerPieces(companyId, member, filters) {
  const customer = await db.pgGet(
    `SELECT id, username, email, phone, initial_balance, meta
     FROM users WHERE id = $1 AND company_id = $2 AND role IN ('user', 'customer')`,
    [member.id, companyId],
  );
  if (!customer) return null;

  const meta = safeJson(customer.meta);
  const { openingBalance, totals, rows: ownRows } = applyBalanceAdjustments({
    meta,
    openingBalance: toNumber(meta.customer_opening_balance, toNumber(customer.initial_balance)),
    totals: await getCustomerTotals(companyId, customer.id),
    rows: await getCustomerDerivedRows(companyId, customer.id, filters),
    filters,
  });
  const rows = ownRows.map((row) => ({
    ...row,
    billed_to: customer.username,
    billed_to_id: customer.id,
  }));

  let backdatedEntries = [];
  try {
    const bd = await db.pgAll(
      `SELECT id, transaction_date, transaction_type, amount, description, backdated_reason
       FROM backdated_transactions
       WHERE company_id = $1 AND party_type = 'customer' AND party_id = $2 AND is_reversed = false
         AND transaction_type NOT IN ('sale', 'payment_made', 'cash_in', 'bank_in', 'payment_received')
       ORDER BY transaction_date DESC`,
      [companyId, customer.id],
    );
    backdatedEntries = bd.map((e) => ({ ...e, billed_to: customer.username, billed_to_id: customer.id }));
  } catch (e) { /* table may not exist yet */ }

  return { customer, openingBalance, totals, rows, backdatedEntries };
}

// Combined ledger across every customer merged into the same group (same
// real-world owner, separate company entities) — one running balance, each
// row carrying billed_to/billed_to_id so it's still clear which company the
// bill was actually raised under. filters (start_date/end_date/payment_method)
// are applied per-member, same as the single-customer path.
async function buildMergedCustomerLedgerStatement(companyId, customerId, members, filters) {
  let combinedOpening = 0, combinedBilled = 0, combinedPaid = 0, combinedReturns = 0;
  let allRows = [], allBackdated = [];
  let primary = null;

  for (const member of members) {
    const piece = await getMemberLedgerPieces(companyId, member, filters);
    if (!piece) continue;
    combinedOpening += piece.openingBalance;
    combinedBilled += piece.totals.total_billed;
    combinedPaid += piece.totals.total_paid;
    combinedReturns += piece.totals.total_returns;
    allRows = allRows.concat(piece.rows);
    allBackdated = allBackdated.concat(piece.backdatedEntries);
    if (Number(piece.customer.id) === Number(customerId)) primary = piece.customer;
  }
  if (!primary) return null;

  allRows.sort((a, b) => {
    const da = new Date(a.date), dbd = new Date(b.date);
    if (da - dbd !== 0) return da - dbd;
    return new Date(a.sort_created_at) - new Date(b.sort_created_at);
  });

  let runningBalance = combinedOpening;
  const statement = allRows.map((row) => {
    const amount = toNumber(row.amount);
    const returnEntry = row.type === "RETURN";
    const debitEntry = isDebitRow(row);
    const debit = debitEntry ? amount : 0;
    const credit = debitEntry ? 0 : amount;
    runningBalance += debit;
    runningBalance -= credit;

    return {
      ...row,
      amount,
      debit,
      credit,
      running_balance: runningBalance,
      payment_method: row.payment_method || null,
      bank_name:
        row.payment_method === "BANK" && row.bank_name
          ? row.bank_name.split("|")[0].trim() || null
          : null,
      bank_transaction_id:
        row.payment_method === "BANK" && row.bank_transaction_id
          ? row.bank_transaction_id.split("|")[0].trim() || null
          : null,
      bank_timestamp: row.bank_timestamp || null,
      description: returnEntry && row.invoice_number
        ? `Return / Credit note for Invoice #${row.invoice_number}`
        : row.type === 'DISCOUNT' && row.invoice_number
        ? `Discount / Waiver on Invoice #${row.invoice_number}`
        : row.description,
    };
  });

  return {
    customer: {
      id: primary.id,
      name: primary.username,
      email: primary.email,
      phone: primary.phone,
      ledger_id: null,
    },
    is_merged: true,
    group_members: members.map((m) => ({ id: m.id, name: m.username })),
    summary: {
      opening_balance: combinedOpening,
      total_billed: combinedBilled,
      total_paid: combinedPaid,
      total_returns: combinedReturns,
      pending_amount: combinedOpening + combinedBilled - combinedPaid - combinedReturns,
    },
    transactions: statement,
    backdated_entries: allBackdated,
  };
}

// `merged` defaults to false — merging must be opt-in. Several callers (debt
// settlements' outstanding-before snapshot, export-all-ledgers-PDF iterating
// every customer) need THIS customer's own statement regardless of any group
// it belongs to; only a human reading one customer's ledger/PDF should ever
// see the combined view. Pass { merged: true } there, and only there.
export async function buildCustomerLedgerStatement(companyId, customerId, filters = {}, { merged = false } = {}) {
  if (merged) {
    const groupMembers = await getLedgerGroupMembers(companyId, customerId);
    if (groupMembers.length > 1) {
      return buildMergedCustomerLedgerStatement(companyId, customerId, groupMembers, filters);
    }
  }

  const customer = await db.pgGet(
    `SELECT id, username, email, phone, initial_balance, meta
     FROM users
     WHERE id = $1 AND company_id = $2 AND role IN ('user', 'customer')`,
    [customerId, companyId],
  );

  if (!customer) return null;

  const meta = safeJson(customer.meta);
  const { openingBalance, totals, rows } = applyBalanceAdjustments({
    meta,
    openingBalance: toNumber(meta.customer_opening_balance, toNumber(customer.initial_balance)),
    totals: await getCustomerTotals(companyId, customerId),
    rows: await getCustomerDerivedRows(companyId, customerId, filters),
    filters,
  });

  let runningBalance = openingBalance;
  const statement = rows.map((row) => {
    const amount = toNumber(row.amount);
    const returnEntry = row.type === "RETURN";
    // INVOICE and PAYMENT_TO_CUSTOMER = debit (increases what customer owes — money
    // paid to them is money they now owe back, same direction as a bill)
    // RECEIPT, ROUND_OFF, DISCOUNT, GUIDELINE_TRANSFER = credit (reduces what customer owes)
    const debitEntry = isDebitRow(row);
    const debit = debitEntry ? amount : 0;
    const credit = debitEntry ? 0 : amount;

    runningBalance += debit;
    runningBalance -= credit;

    return {
      ...row,
      amount,
      debit,
      credit,
      running_balance: runningBalance,
      payment_method: row.payment_method || null,
      bank_name:
        row.payment_method === "BANK" && row.bank_name
          ? row.bank_name.split("|")[0].trim() || null
          : null,
      bank_transaction_id:
        row.payment_method === "BANK" && row.bank_transaction_id
          ? row.bank_transaction_id.split("|")[0].trim() || null
          : null,
      bank_timestamp: row.bank_timestamp || null,
      description: returnEntry && row.invoice_number
        ? `Return / Credit note for Invoice #${row.invoice_number}`
        : row.type === 'DISCOUNT' && row.invoice_number
        ? `Discount / Waiver on Invoice #${row.invoice_number}`
        : row.description,
    };
  });

  // Backdated entries for this customer that AREN'T one of the sale/payment
  // types already folded into statement/totals/running_balance above (those
  // are shown inline in the main table with an is_backdated badge instead).
  // These remaining ones (opening_balance, adjustment, other, …) are too
  // ambiguous to safely count toward what's owed, so they stay reference-only.
  let backdatedEntries = [];
  try {
    backdatedEntries = await db.pgAll(
      `SELECT id, transaction_date, transaction_type, amount, description, backdated_reason
       FROM backdated_transactions
       WHERE company_id = $1 AND party_type = 'customer' AND party_id = $2 AND is_reversed = false
         AND transaction_type NOT IN ('sale', 'payment_made', 'cash_in', 'bank_in', 'payment_received')
       ORDER BY transaction_date DESC`,
      [companyId, customerId],
    );
  } catch (e) { /* table may not exist yet */ }

  // TEMPORARY diagnostic — isolates exactly which term diverges between this
  // statement's pending_amount and the Customers list's remaining_balance,
  // which have been observed to disagree for the same customer. Remove once
  // the discrepancy is confirmed root-caused and fixed.
  let debug = null;
  try {
    const listStyle = await db.pgGet(
      `SELECT COALESCE(SUM(CASE WHEN UPPER(COALESCE(invoice_type,'')) != 'SALES_RETURN' THEN total_amount ELSE -total_amount END), 0) AS list_style_total_amount_sum
       FROM invoices WHERE customer_id = $1 AND company_id = $2 AND COALESCE(is_deleted, false) = false
         AND COALESCE(bill_purpose, '') != 'name_only'`,
      [customerId, companyId],
    );
    const nameOnly = await db.pgGet(
      `SELECT COALESCE(SUM(total_amount), 0) AS name_only_total_amount
       FROM invoices WHERE customer_id = $1 AND company_id = $2 AND COALESCE(is_deleted, false) = false
         AND COALESCE(bill_purpose, '') = 'name_only' AND UPPER(COALESCE(invoice_type,'')) != 'SALES_RETURN'`,
      [customerId, companyId],
    );
    const discountSum = await db.pgGet(
      `SELECT COALESCE(SUM(discount_amount), 0) AS discount_sum
       FROM invoices WHERE customer_id = $1 AND company_id = $2 AND COALESCE(is_deleted, false) = false
         AND UPPER(COALESCE(invoice_type,'')) != 'SALES_RETURN'`,
      [customerId, companyId],
    );
    const bundleSum = await db.pgGet(
      `SELECT COALESCE(SUM(bundle_charges), 0) AS bundle_sum
       FROM invoices WHERE customer_id = $1 AND company_id = $2 AND COALESCE(is_deleted, false) = false
         AND UPPER(COALESCE(invoice_type,'')) != 'SALES_RETURN'`,
      [customerId, companyId],
    );
    debug = {
      list_style_total_amount_sum: toNumber(listStyle?.list_style_total_amount_sum),
      name_only_total_amount_excluded_by_list: toNumber(nameOnly?.name_only_total_amount),
      discount_sum: toNumber(discountSum?.discount_sum),
      bundle_sum: toNumber(bundleSum?.bundle_sum),
      ledger_total_billed: totals.total_billed,
      ledger_total_paid: totals.total_paid,
      ledger_total_returns: totals.total_returns,
    };
  } catch (e) { /* diagnostic only — never block the real statement */ }

  return {
    customer: {
      id: customer.id,
      name: customer.username,
      email: customer.email,
      phone: customer.phone,
      ledger_id: toNumber(meta.customer_ledger_id, null),
    },
    summary: {
      opening_balance: openingBalance,
      total_billed: totals.total_billed,
      total_paid: totals.total_paid,
      total_returns: totals.total_returns,
      pending_amount: openingBalance + totals.total_billed - totals.total_paid - totals.total_returns,
      debug,
    },
    transactions: statement,
    backdated_entries: backdatedEntries,
  };
}

// Charges a Nominal Tax Invoice's (NSB) GST amount to the customer's ledger —
// separate from the government-liability tracking (is_nominal/gst_liability_amount/
// gst_paid), which this does not touch. Used both for a brand-new NSB invoice
// (when the user opts in at billing time) and for an existing one (via the
// invoice detail page's "Add GST to Ledger" action). Idempotent: refuses if
// already added for this invoice.
export async function addNsbGstToCustomerLedger(client, { companyId, invoiceId, userId }) {
  await client.query(`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS gst_added_to_customer_ledger BOOLEAN DEFAULT false`).catch(() => {});
  await client.query(`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS gst_added_to_ledger_date TIMESTAMP`).catch(() => {});

  const invRes = await client.query(
    `SELECT id, invoice_number, invoice_date, customer_id, tax_total, gst_liability_amount,
            COALESCE(gst_added_to_customer_ledger, false) AS already_added
     FROM invoices
     WHERE id = $1 AND company_id = $2
       AND (COALESCE(is_nominal, false) = true OR bill_purpose = 'name_only' OR invoice_type = 'NOMINAL_TAX_INVOICE')`,
    [invoiceId, companyId],
  );
  const invoice = invRes.rows[0];
  if (!invoice) {
    return { ok: false, error: "Nominal Tax Invoice not found" };
  }
  if (!invoice.customer_id) {
    return { ok: false, error: "This invoice has no linked customer to charge" };
  }
  if (invoice.already_added) {
    return { ok: false, error: "GST for this invoice was already added to the customer's ledger" };
  }

  const gstAmount = toNumber(invoice.gst_liability_amount, toNumber(invoice.tax_total));
  if (gstAmount <= 0) {
    return { ok: false, error: "No GST amount found on this invoice" };
  }

  await client.query(
    `INSERT INTO transactions (company_id, reference_id, type, amount, description, transaction_date, bill_purpose, created_at)
     VALUES ($1, $2, 'NSB_GST_TO_CUSTOMER', $3, $4, $5, 'real', NOW())`,
    [companyId, invoice.customer_id, gstAmount, `GST liability — Invoice #${invoice.invoice_number}`, invoice.invoice_date],
  );

  await client.query(
    `UPDATE invoices SET gst_added_to_customer_ledger = true, gst_added_to_ledger_date = NOW() WHERE id = $1`,
    [invoiceId],
  );

  await recomputeCustomerBalance(client, invoice.customer_id, companyId);

  return { ok: true, gst_amount: gstAmount, customer_id: invoice.customer_id, invoice_number: invoice.invoice_number };
}
