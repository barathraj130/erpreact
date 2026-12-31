// backend/routes/userRoutes.js
import bcrypt from "bcryptjs";
import express from "express";
import * as db from "../database/pg.js";
import checkPermission from "../middlewares/checkPermission.js";
import authMiddleware from "../middlewares/jwtAuthMiddleware.js";
import {
    addBalanceAdjustment,
    BALANCE_ADJUSTMENT_ID_OFFSET,
    buildCustomerLedgerStatement,
    ensureCustomerLedgerMetadata,
    ensureLedgerParentColumn,
    recomputeCustomerBalance,
    removeBalanceAdjustment,
} from "../services/customerLedgerService.js";
import { invoiceOwed, isNominalBill } from '../utils/invoiceOwed.js';

const router = express.Router();

// Idempotent — adds the customer_type column ('company' | 'retail') the first
// time it's needed. Safe to call on every request that touches it.
let customerTypeColumnEnsured = false;
const ensureCustomerTypeColumn = async () => {
    if (customerTypeColumnEnsured) return;
    await db.pgRun(`ALTER TABLE users ADD COLUMN IF NOT EXISTS customer_type VARCHAR(20) DEFAULT 'company'`).catch(() => {});
    customerTypeColumnEnsured = true;
};

// Idempotent — adds the is_default flag customers can be marked with, so
// billing screens can surface/pre-select the ones used every day instead of
// searching the full list each time.
let customerDefaultColumnEnsured = false;
const ensureCustomerDefaultColumn = async () => {
    if (customerDefaultColumnEnsured) return;
    await db.pgRun(`ALTER TABLE users ADD COLUMN IF NOT EXISTS is_default BOOLEAN NOT NULL DEFAULT false`).catch(() => {});
    customerDefaultColumnEnsured = true;
};

// What a customer owes (positive) or has in advance (negative), as shown on the
// Customers list. Needs users aliased as u and the company id as $1. Shared so
// the list, Edit Outstanding and WhatsApp reminders always agree.
const CUSTOMER_BALANCE_SQL = `
    COALESCE((u.meta->>'customer_opening_balance')::NUMERIC, COALESCE(u.initial_balance, 0))
    + COALESCE((
        SELECT SUM(CASE WHEN UPPER(COALESCE(invoice_type,'')) != 'SALES_RETURN' THEN ${invoiceOwed('invoices')} ELSE -total_amount END)
        FROM invoices WHERE customer_id = u.id AND company_id = $1 AND COALESCE(is_deleted, false) = false
          AND COALESCE(bill_purpose, '') != 'name_only'
    ), 0)
    - COALESCE((
        SELECT SUM(ip.amount)
        FROM invoice_payments ip
        JOIN invoices i ON i.id = ip.invoice_id
        WHERE i.customer_id = u.id AND i.company_id = $1 AND COALESCE(i.is_deleted, false) = false
    ), 0)
    - COALESCE((
        SELECT SUM(amount)
        FROM transactions
        WHERE reference_id = u.id AND company_id = $1 AND type = 'CUSTOMER_PAYMENT'
    ), 0)
    + COALESCE((
        SELECT SUM(amount)
        FROM transactions
        WHERE reference_id = u.id AND company_id = $1 AND type = 'PAYMENT_TO_CUSTOMER'
    ), 0)
    + COALESCE((
        SELECT SUM(amount)
        FROM transactions
        WHERE reference_id = u.id AND company_id = $1 AND type = 'NSB_GST_TO_CUSTOMER'
    ), 0)
    - COALESCE((
        SELECT SUM(amount)
        FROM transactions
        WHERE user_id = u.id AND company_id = $1 AND type = 'GUIDELINE_TRANSFER'
    ), 0)
    - COALESCE((
        SELECT SUM(total_amount)
        FROM sales_returns
        WHERE customer_id = u.id AND company_id = $1
    ), 0)
    - COALESCE((
        SELECT SUM(amount)
        FROM transactions
        WHERE user_id = u.id AND company_id = $1 AND type = 'ROUND_OFF'
    ), 0)
    - COALESCE((
        SELECT SUM(COALESCE(discount_amount, 0))
        FROM invoices
        WHERE customer_id = u.id AND company_id = $1
          AND COALESCE(is_deleted, false) = false
          AND UPPER(COALESCE(invoice_type, '')) != 'SALES_RETURN'
          AND NOT (${isNominalBill('invoices')})
    ), 0)
    -- Backdated sale/payment entries linked to this customer — real
    -- regardless of when entered, so they belong in what's owed.
    + COALESCE((
        SELECT SUM(amount) FROM backdated_transactions
        WHERE party_type = 'customer' AND party_id = u.id AND company_id = $1
          AND is_reversed = false AND transaction_type IN ('sale', 'payment_made')
    ), 0)
    - COALESCE((
        SELECT SUM(amount) FROM backdated_transactions
        WHERE party_type = 'customer' AND party_id = u.id AND company_id = $1
          AND is_reversed = false AND transaction_type IN ('cash_in', 'bank_in', 'payment_received')
    ), 0)`;

/* ============================================================
   STAFF MANAGEMENT (Settings > Users)
   - Only Admins or those with 'access_settings' can manage staff
============================================================ */

// GET SYSTEM USERS (Staff/Admins) - Linked with HR Data
router.get("/staff", authMiddleware, checkPermission("Settings", "access_settings"), async (req, res) => {
    const companyId = req.user?.active_company_id || req.user?.company_id || 1;
    try {
        const sql = `
            SELECT
                u.id,
                u.username,
                u.email,
                u.role,
                u.branch_id,
                u.is_active,
                u.last_login,
                u.created_at,
                b.branch_name
            FROM users u
            LEFT JOIN branches b ON b.id = u.branch_id
            WHERE u.company_id = $1
              AND u.role IN ('admin', 'superadmin', 'branch_manager', 'accountant', 'staff', 'manager', 'viewer', 'purchase_team', 'segregation_team', 'sales_team')
            ORDER BY u.id ASC
        `;
        const staff = await db.pgAll(sql, [companyId]);
        res.json(staff);
    } catch (err) {
        console.error("Fetch staff error:", err);
        res.status(500).json({ error: "Failed to fetch staff" });
    }
});

// CREATE STAFF LOGIN (Links to Employee ID)
router.post("/staff", authMiddleware, checkPermission("Settings", "access_settings"), async (req, res) => {
    const { username, password, role, employee_id, email, branch_id } = req.body;

    if(!username || !password || !role)
        return res.status(400).json({ error: "Username, Password, and Role are required." });

    try {
        const hashed = await bcrypt.hash(password, 10);

        // Resolve email: use provided email, or pull from linked employee
        let emailToUse = email || null;
        if (!emailToUse && employee_id) {
            const emp = await db.pgGet("SELECT email FROM employees WHERE id = $1", [employee_id]);
            if (emp) emailToUse = emp.email;
        }

        const companyId = req.user?.active_company_id || req.user?.company_id || 1;

        await db.pgRun(
            `INSERT INTO users (company_id, username, email, password_hash, role, employee_id, active_company_id, branch_id, is_active)
             VALUES ($1, $2, $3, $4, $5, $6, $1, $7, true)`,
            [companyId, username, emailToUse, hashed, role, employee_id || null, branch_id || null]
        );
        res.json({ success: true, message: "Login created successfully" });
    } catch (err) {
        console.error("Create staff error:", err);
        res.status(500).json({ error: "Username already taken or database error." });
    }
});

// UPDATE STAFF USER
router.put("/staff/:id", authMiddleware, checkPermission("Settings", "access_settings"), async (req, res) => {
    const { username, email, role, branch_id, is_active } = req.body;
    const companyId = req.user?.active_company_id || req.user?.company_id || 1;
    try {
        await db.pgRun(
            `UPDATE users SET
               username   = COALESCE($1, username),
               email      = COALESCE($2, email),
               role       = COALESCE($3, role),
               branch_id  = $4,
               is_active  = COALESCE($5, is_active)
             WHERE id = $6 AND company_id = $7`,
            [username || null, email || null, role || null, branch_id || null, is_active ?? null, req.params.id, companyId]
        );
        res.json({ success: true });
    } catch (err) {
        console.error("Update staff error:", err);
        res.status(500).json({ error: err.message });
    }
});

// RESET STAFF PASSWORD
router.post("/staff/:id/reset-password", authMiddleware, checkPermission("Settings", "access_settings"), async (req, res) => {
    const { new_password } = req.body;
    if (!new_password || new_password.length < 6)
        return res.status(400).json({ error: "Password must be at least 6 characters" });
    const companyId = req.user?.active_company_id || req.user?.company_id || 1;
    try {
        const hash = await bcrypt.hash(new_password, 10);
        const result = await db.pgRun(
            `UPDATE users SET password_hash = $1 WHERE id = $2 AND company_id = $3`,
            [hash, req.params.id, companyId]
        );
        if (!result || result.rowCount === 0) return res.status(404).json({ error: "User not found" });
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// GET SINGLE CUSTOMER
router.get("/:id", authMiddleware, checkPermission("Sales", "view_invoices"), async (req, res) => {
    try {
        await ensureCustomerTypeColumn();
        const user = await db.pgGet(`
            SELECT
                id, username, nickname, email, phone, role, gstin,
                address_line1, city_pincode, state, state_code,
                COALESCE(customer_type, 'company') AS customer_type, branch_id,
                initial_balance, bank_name, bank_account_no, bank_ifsc_code, created_at,
                COALESCE((meta->>'customer_opening_balance')::NUMERIC, COALESCE(initial_balance, 0))
                + COALESCE((
                    SELECT SUM(CASE WHEN UPPER(COALESCE(invoice_type,'')) != 'SALES_RETURN' THEN ${invoiceOwed('invoices')} ELSE -total_amount END)
                    FROM invoices WHERE customer_id = $1 AND company_id = $2
                      AND COALESCE(is_deleted, false) = false AND COALESCE(bill_purpose, '') != 'name_only'
                ), 0)
                - COALESCE((
                    SELECT SUM(ip.amount)
                    FROM invoice_payments ip
                    JOIN invoices i ON i.id = ip.invoice_id
                    WHERE i.customer_id = $1 AND i.company_id = $2
                ), 0)
                - COALESCE((
                    SELECT SUM(amount)
                    FROM transactions
                    WHERE reference_id = $1 AND company_id = $2 AND type = 'CUSTOMER_PAYMENT'
                ), 0)
                + COALESCE((
                    SELECT SUM(amount)
                    FROM transactions
                    WHERE reference_id = $1 AND company_id = $2 AND type = 'PAYMENT_TO_CUSTOMER'
                ), 0)
                + COALESCE((
                    SELECT SUM(amount)
                    FROM transactions
                    WHERE reference_id = $1 AND company_id = $2 AND type = 'NSB_GST_TO_CUSTOMER'
                ), 0)
                - COALESCE((
                    SELECT SUM(amount)
                    FROM transactions
                    WHERE user_id = $1 AND company_id = $2 AND type = 'GUIDELINE_TRANSFER'
                ), 0)
                - COALESCE((
                    SELECT SUM(total_amount)
                    FROM sales_returns
                    WHERE customer_id = $1 AND company_id = $2
                ), 0)
                - COALESCE((
                    SELECT SUM(amount)
                    FROM transactions
                    WHERE user_id = $1 AND company_id = $2 AND type = 'ROUND_OFF'
                ), 0)
                - COALESCE((
                    SELECT SUM(COALESCE(discount_amount, 0))
                    FROM invoices
                    WHERE customer_id = $1 AND company_id = $2
                      AND COALESCE(is_deleted, false) = false
                      AND UPPER(COALESCE(invoice_type, '')) != 'SALES_RETURN'
                      AND NOT (${isNominalBill('invoices')})
                ), 0) as remaining_balance
            FROM users
            WHERE id = $1 AND company_id = $2
        `, [req.params.id, req.user.active_company_id]);
        
        if (!user) return res.status(404).json({ error: "Customer not found" });
        
        const stats = await db.pgGet(`
            SELECT COALESCE(SUM(${invoiceOwed('invoices', { gstEntriesCounted: false })} - paid_amount), 0) as pending_balance
            FROM invoices WHERE customer_id = $1 AND company_id = $2
        `, [req.params.id, req.user.active_company_id]);

        res.json({ ...user, pending_balance: parseFloat(stats.pending_balance || 0) });
    } catch (err) {
        res.status(500).json({ error: "Failed to fetch customer" });
    }
});

/* ============================================================
   CUSTOMER MANAGEMENT (Sales > Customers)
   - Accessed by Sales staff
   - Includes Password Creation for Customer Portal
============================================================ */

// CUSTOMER QUICK SEARCH (for billing)
// Scoped to the requester's active branch: branch staff only see their own branch's
// walk-in customers, company-level users (no active branch) only see company customers.
router.get("/search", authMiddleware, async (req, res) => {
    const companyId = req.user.active_company_id || req.user.company_id;
    const branchId = req.user.branch_id || null;
    const q = (req.query.q || '').trim();
    if (!q) return res.json([]);
    // Rule 4 (strict branch billing): billing_staff can search by name only and
    // must never see phone/GSTIN/outstanding balance — branch_manager and admin
    // still get full detail. Filtered server-side so it can't be bypassed by
    // reading the network response.
    const isBillingStaff = req.user.role === 'billing_staff';
    try {
        const rows = await db.pgAll(`
            SELECT u.id,
                   COALESCE(u.nickname, u.username) AS name,
                   CASE WHEN $5 THEN NULL ELSE u.phone END AS phone,
                   CASE WHEN $5 THEN NULL ELSE u.gstin END AS gstin,
                   u.state_code, u.branch_id,
                   CASE WHEN $5 THEN 0 ELSE COALESCE((
                     SELECT SUM(total_amount) - SUM(COALESCE(paid_amount, 0))
                     FROM invoices WHERE customer_id = u.id AND company_id = $1 AND COALESCE(is_deleted,false)=false
                   ), 0) END AS outstanding_balance
            FROM users u
            WHERE u.company_id = $1
              AND u.role IN ('user','customer')
              AND (
                LOWER(COALESCE(u.nickname, u.username,'')) LIKE $2
                OR ($5 = false AND u.phone LIKE $3)
              )
              AND ($4::INTEGER IS NOT DISTINCT FROM u.branch_id)
            ORDER BY u.username ASC LIMIT 10
        `, [companyId, `%${q.toLowerCase()}%`, `%${q}%`, branchId, isBillingStaff]);
        res.json(rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// CREATE CUSTOMER from billing screen (no permission gate — any logged-in staff can create a walk-in customer)
// Customer inherits the creator's active branch — walk-in/retail customers created from
// branch billing get branch_id set; customers created from the main (no-branch) admin context
// get branch_id = NULL and stay company-wide.
router.post("/create-customer", authMiddleware, async (req, res) => {
    const companyId = req.user?.active_company_id || req.user?.company_id;
    const branchId = req.user?.branch_id || null;
    const { username, phone, email, gstin, address_line1, state, state_code } = req.body;
    if (!username || !phone) return res.status(400).json({ error: "Name and phone are required" });
    try {
        const existing = await db.pgGet(
            `SELECT id FROM users WHERE company_id = $1 AND phone = $2 AND role IN ('user','customer') LIMIT 1`,
            [companyId, phone]
        );
        if (existing) return res.status(409).json({ error: `A customer with phone ${phone} already exists`, id: existing.id });

        const cleanPhone = phone.trim();
        const baseName  = username.trim();
        // Make username unique: try baseName first, then baseName_last4phone
        const suffix    = cleanPhone.slice(-4);
        const uniqueName = await db.pgGet(
            `SELECT id FROM users WHERE username = $1 LIMIT 1`, [baseName]
        ) ? `${baseName}_${suffix}` : baseName;

        // Walk-in customers get no portal login — store a disabled placeholder hash
        // (users.password_hash is NOT NULL on some environments; this keeps the insert
        // safe everywhere without granting an actual usable password).
        const password_hash = await bcrypt.hash(`disabled-${uniqueName}-${Date.now()}`, 10);

        const row = await db.pgGet(`
            INSERT INTO users (company_id, username, nickname, phone, email, gstin, address_line1, state, state_code, branch_id, role, is_active, created_at, password_hash)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'customer', true, NOW(), $11)
            RETURNING id, username, phone, email, gstin, state_code, branch_id
        `, [companyId, uniqueName, baseName, cleanPhone, email || null, gstin || null, address_line1 || null, state || 'Tamil Nadu', state_code || '33', branchId, password_hash]);

        res.json({ ...row, name: baseName, outstanding_balance: 0 });
    } catch (err) {
        console.error('[users/create-customer]', err.message);
        res.status(500).json({ error: err.message });
    }
});

// GET ALL CUSTOMERS
// Scope rules (matches /search and /create-customer branch isolation):
//   ?scope=all        -> every customer, company + all branches (admin/reporting use)
//   ?branch_id=X       -> only that branch's customers (used by Branch detail page)
//   ?customer_type=X   -> only customers of that type ('company' | 'retail')
//   (no params)         -> customers for the requester's active branch, or
//                          company-wide (branch_id IS NULL) if no branch is active
router.get("/", authMiddleware, checkPermission("Sales", "view_invoices"), async (req, res) => {
    const companyId = req.user.active_company_id || req.user.company_id;
    const { scope, branch_id: branchFilterRaw, customer_type: customerTypeFilter } = req.query;
    try {
        await ensureCustomerTypeColumn();
        await ensureCustomerDefaultColumn();
        await ensureLedgerParentColumn();
        const params = [companyId];
        let branchClause = '';
        if (scope === 'all') {
            // no filter — company-wide across every branch
        } else if (branchFilterRaw !== undefined) {
            params.push(parseInt(branchFilterRaw));
            branchClause = ` AND branch_id = $${params.length}`;
        } else if (req.user.branch_id) {
            params.push(req.user.branch_id);
            branchClause = ` AND branch_id = $${params.length}`;
        } else {
            branchClause = ` AND branch_id IS NULL`;
        }

        let customerTypeClause = '';
        if (customerTypeFilter === 'retail' || customerTypeFilter === 'company') {
            params.push(customerTypeFilter);
            customerTypeClause = ` AND customer_type = $${params.length}`;
        }

        // Merged-ledger group balance/members — computed from `base` (every
        // company customer, unfiltered) BEFORE the branch/customer_type filters
        // below, so a group is correct even when its members sit in different
        // branches or tabs. remaining_balance itself (per-row) is untouched —
        // top cards, Export Excel, Send Reminders and Sync Balances all keep
        // using it as-is and must never sum group_balance instead (that would
        // double-count every merged customer once per group member).
        const users = await db.pgAll(`
            WITH base AS (
            SELECT
                u.id, u.username, u.nickname, u.email, u.phone, u.role, u.gstin,
                u.address_line1, u.city_pincode, u.state, u.state_code,
                u.branch_id, b.branch_name, COALESCE(u.customer_type, 'company') AS customer_type,
                u.is_default, u.ledger_parent_id,
                COALESCE(u.ledger_parent_id, u.id) AS group_key,
                -- Use the effective opening balance (meta takes priority over raw column).
                -- This ensures the Edit Customer form shows the same value used in outstanding calculations.
                COALESCE((u.meta->>'customer_opening_balance')::NUMERIC, COALESCE(u.initial_balance, 0))
                - COALESCE((u.meta->>'balance_adjustment_total')::NUMERIC, 0) AS initial_balance,
                CASE WHEN u.meta IS NOT NULL AND (u.meta->>'customer_ledger_id') IS NOT NULL AND (u.meta->>'customer_ledger_id') != ''
                     THEN (u.meta->>'customer_ledger_id')::INTEGER ELSE NULL END as ledger_id,
                u.bank_name, u.bank_account_no, u.bank_ifsc_code, u.created_at,
                -- Positive = customer owes us (outstanding); Negative = we owe customer (advance/credit)
                ${CUSTOMER_BALANCE_SQL} as remaining_balance
            FROM users u
            LEFT JOIN branches b ON b.id = u.branch_id
            WHERE u.role IN ('user', 'customer') AND u.company_id = $1
            )
            SELECT base.*,
                SUM(remaining_balance) OVER (PARTITION BY group_key) AS group_balance,
                COUNT(*) OVER (PARTITION BY group_key) AS group_size,
                array_agg(json_build_object('id', id, 'name', COALESCE(nickname, username)))
                    OVER (PARTITION BY group_key ORDER BY id
                          ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING) AS group_members
            FROM base
            WHERE 1=1${branchClause}${customerTypeClause}
            ORDER BY is_default DESC, id ASC
        `, params);
        res.json(users);
    } catch (err) {
        console.error("Fetch customers error:", err);
        res.status(500).json({ error: "Error fetching customers: " + err.message });
    }
});

// CREATE CUSTOMER (With Optional Login)
router.post("/", authMiddleware, checkPermission("Sales", "create_invoices"), async (req, res) => {
    const {
        username, nickname, email, phone, gstin,
        address_line1, city_pincode, state, state_code,
        bank_name, bank_account_no, bank_ifsc_code,
        opening_balance,
        password, // ✅ New Field
        customer_type
    } = req.body;

    if (!username) {
        return res.status(400).json({ error: "Customer username/name is required." });
    }

    const custType = customer_type === "retail" ? "retail" : "company";

    let client;
    try {
        await ensureCustomerTypeColumn();
        client = await db.getClient();
        await client.query("BEGIN");

        const password_hash = (password && password.trim() !== "")
            ? await bcrypt.hash(password, 10)
            : await bcrypt.hash(`disabled-${username}-${Date.now()}`, 10);

        const companyId = req.user.active_company_id || req.user.company_id;
        const branchId = req.user.branch_id || null;

        // username has a global unique constraint — try up to 9 suffixed variants
        // so two customers named "BARATH" become "BARATH" and "BARATH_2" automatically.
        // CRITICAL: each attempt uses a SAVEPOINT so a failed INSERT doesn't abort
        // the parent transaction (PostgreSQL marks a txn aborted on any error unless
        // the error is caught via ROLLBACK TO SAVEPOINT before continuing).
        let insertedId = null;
        let usedUsername = username;
        for (let attempt = 1; attempt <= 9; attempt++) {
            usedUsername = attempt === 1 ? username : `${username}_${attempt}`;
            await client.query(`SAVEPOINT sp_username`);
            try {
                const result = await client.query(
                    `INSERT INTO users (
                        company_id, username, nickname, email, phone, gstin,
                        address_line1, city_pincode, state, state_code,
                        bank_name, bank_account_no, bank_ifsc_code,
                        initial_balance, role, active_company_id, password_hash, branch_id, customer_type
                    )
                     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,'customer',$15,$16,$17,$18)
                     RETURNING id`,
                    [
                        companyId,
                        usedUsername,
                        // always store the original name as nickname for display
                        nickname || username,
                        email || null, phone || null, gstin || null,
                        address_line1 || null, city_pincode || null,
                        state || null, state_code || null,
                        bank_name || null, bank_account_no || null, bank_ifsc_code || null,
                        opening_balance || 0,
                        companyId,
                        password_hash,
                        branchId,
                        custType
                    ]
                );
                await client.query(`RELEASE SAVEPOINT sp_username`);
                insertedId = result.rows[0].id;
                break; // success — exit retry loop
            } catch (insertErr) {
                // ROLLBACK TO SAVEPOINT restores the txn to a clean state so
                // subsequent queries (including the next loop iteration) can proceed
                await client.query(`ROLLBACK TO SAVEPOINT sp_username`);
                await client.query(`RELEASE SAVEPOINT sp_username`);
                if (insertErr.code === '23505' && attempt < 9) {
                    // duplicate username — try next suffix
                    continue;
                }
                throw insertErr; // re-throw non-duplicate or exhausted attempts
            }
        }

        if (!insertedId) {
            throw new Error(`A customer named "${username}" already exists (tried variants up to ${username}_9). Use a more specific name.`);
        }

        await ensureCustomerLedgerMetadata(client, insertedId, companyId);
        await recomputeCustomerBalance(client, insertedId, companyId);

        await client.query("COMMIT");
        res.status(201).json({ success: true, id: insertedId, username: usedUsername });

        // Welcome WhatsApp (non-blocking, after response sent)
        if (phone) {
            try {
                const { sendWelcomeWhatsApp } = await import('../utils/sendWelcomeWhatsApp.js');
                sendWelcomeWhatsApp('customer', { name: nickname || username, phone }).catch(() => {});
            } catch (_) {}
        }
    } catch (err) {
        if (client) await client.query("ROLLBACK");
        console.error("Create customer error:", err);
        // Return friendly message for any remaining constraint violations
        const msg = err.code === '23505'
            ? `A customer with this name already exists. Please use a more specific name (e.g. add a city or branch).`
            : `Failed to create customer: ${err.message}`;
        res.status(err.code === '23505' ? 409 : 500).json({ error: msg });
    } finally {
        if (client) client.release();
    }
});

// UPDATE CUSTOMER
router.put("/:id", authMiddleware, checkPermission("Sales", "edit_invoices"), async (req, res) => {
    const {
        username, nickname, email, phone, gstin,
        address_line1, city_pincode, state, state_code,
        bank_name, bank_account_no, bank_ifsc_code,
        opening_balance, // ✅ Editable opening balance
        password, // ✅ Optional Password Reset
        customer_type
    } = req.body;
    const companyId = req.user.active_company_id;
    const customerId = req.params.id;

    // Merge/unmerge ledger with another customer (same real-world owner,
    // separate company entities). Only touched when the key is present —
    // omitting it from the payload leaves the existing link untouched.
    // Kept one level deep (no chains): a target must not itself be a child,
    // and a customer with others already merged under it can't become a
    // child elsewhere, so COALESCE(ledger_parent_id, id) always identifies
    // the whole group from any member.
    if (Object.prototype.hasOwnProperty.call(req.body, "ledger_parent_id")) {
        await ensureLedgerParentColumn();
        const newParentId = req.body.ledger_parent_id ? Number(req.body.ledger_parent_id) : null;
        if (newParentId) {
            if (newParentId === Number(customerId)) {
                return res.status(400).json({ error: "A customer cannot be merged with itself." });
            }
            const parent = await db.pgGet(
                `SELECT id, ledger_parent_id FROM users WHERE id = $1 AND company_id = $2 AND role IN ('user','customer')`,
                [newParentId, companyId]
            );
            if (!parent) return res.status(404).json({ error: "The selected customer to merge with was not found." });
            if (parent.ledger_parent_id) return res.status(400).json({ error: "That customer is already merged under another customer. Unmerge it first." });

            const hasChildren = await db.pgGet(
                `SELECT id FROM users WHERE ledger_parent_id = $1 AND company_id = $2 LIMIT 1`,
                [customerId, companyId]
            );
            if (hasChildren) return res.status(400).json({ error: "This customer already has other customers merged under it. Unmerge those first." });
        }
    }

    let client;
    try {
        await ensureCustomerTypeColumn();
        client = await db.getClient();
        await client.query("BEGIN");

        // Base Update Query
        let sql = `UPDATE users SET
            username=$1, nickname=$2, email=$3, phone=$4, gstin=$5,
            address_line1=$6, city_pincode=$7, state=$8, state_code=$9,
            bank_name=$10, bank_account_no=$11, bank_ifsc_code=$12`;

        let params = [
            username, nickname || null, email || null, phone || null, gstin || null,
            address_line1 || null, city_pincode || null, state || null, state_code || null,
            bank_name || null, bank_account_no || null, bank_ifsc_code || null
        ];

        if (customer_type === "retail" || customer_type === "company") {
            sql += `, customer_type=$${params.length + 1}`;
            params.push(customer_type);
        }

        // If password is provided, update it too
        if (password && password.trim() !== "") {
            const hash = await bcrypt.hash(password, 10);
            sql += `, password_hash=$${params.length + 1}`;
            params.push(hash);
        }

        // Add WHERE clause
        sql += ` WHERE id=$${params.length + 1}`;
        params.push(req.params.id);

        sql += ` AND company_id=$${params.length + 1}`;
        params.push(req.user.active_company_id);

        await client.query(sql, params);

        // ✅ Update opening balance in meta if provided
        if (opening_balance !== undefined && opening_balance !== null) {
            const newOpeningBalance = parseFloat(opening_balance) || 0;
            const userRow = await client.query(
                `SELECT meta FROM users WHERE id = $1 AND company_id = $2`,
                [req.params.id, req.user.active_company_id]
            );
            if (userRow.rows.length > 0) {
                const currentMeta = userRow.rows[0].meta || {};
                // The form shows the opening balance without Edit Outstanding
                // changes, so add them back or saving the form would undo them.
                const adjustmentTotal = Number(currentMeta.balance_adjustment_total) || 0;
                const updatedMeta = {
                    ...currentMeta,
                    customer_opening_balance: newOpeningBalance + adjustmentTotal
                };
                await client.query(
                    `UPDATE users SET meta = $1 WHERE id = $2 AND company_id = $3`,
                    [JSON.stringify(updatedMeta), req.params.id, req.user.active_company_id]
                );
            }
        }

        if (Object.prototype.hasOwnProperty.call(req.body, "ledger_parent_id")) {
            const newParentId = req.body.ledger_parent_id ? Number(req.body.ledger_parent_id) : null;
            await client.query(
                `UPDATE users SET ledger_parent_id = $1 WHERE id = $2 AND company_id = $3`,
                [newParentId, customerId, companyId]
            );
        }

        await ensureCustomerLedgerMetadata(client, req.params.id, req.user.active_company_id);
        await recomputeCustomerBalance(client, req.params.id, req.user.active_company_id);

        await client.query("COMMIT");
        res.json({ success: true });
    } catch (err) {
        if (client) await client.query("ROLLBACK");
        console.error("Update customer error:", err);
        res.status(500).json({ error: "Failed to update customer" });
    } finally {
        if (client) client.release();
    }
});

// ── PATCH /users/:id/outstanding — set what a customer owes right now ──
// Shifts the opening balance (the one term every outstanding formula shares) and
// logs the change, which the ledger shows as its own dated line. Invoices and
// payments are never touched. balance: positive = owes us, negative = advance.
router.patch("/:id/outstanding", authMiddleware, checkPermission("Sales", "edit_invoices"), async (req, res) => {
    const companyId = req.user.active_company_id;
    const customerId = Number(req.params.id);
    const { balance, expected_balance, reason } = req.body || {};

    // Strict on purpose: a blank or mistyped amount must never become 0.
    if (typeof balance !== "number" || !Number.isFinite(balance) || Math.abs(balance) >= 1e12) {
        return res.status(400).json({ error: "Enter a valid outstanding amount." });
    }
    const target = Math.round(balance * 100) / 100;

    let client;
    try {
        client = await db.getClient();
        await client.query("BEGIN");
        const locked = await client.query(
            `SELECT id FROM users WHERE id = $1 AND company_id = $2 AND role IN ('user', 'customer') FOR UPDATE`,
            [customerId, companyId]
        );
        if (locked.rows.length === 0) {
            await client.query("ROLLBACK");
            return res.status(404).json({ error: "Customer not found" });
        }

        const row = await client.query(
            `SELECT ROUND((${CUSTOMER_BALANCE_SQL})::NUMERIC, 2) AS balance FROM users u WHERE u.company_id = $1 AND u.id = $2`,
            [companyId, customerId]
        );
        const current = Number(row.rows[0].balance);
        if (typeof expected_balance === "number" && Math.abs(expected_balance - current) >= 0.01) {
            await client.query("ROLLBACK");
            return res.status(409).json({ error: "This customer's balance has just changed. Refresh the page and try again." });
        }

        const amount = Math.round((target - current) * 100) / 100;
        if (amount !== 0) {
            await addBalanceAdjustment(client, {
                companyId, customerId, amount,
                previousBalance: current, newBalance: target,
                reason: String(reason || "").trim().slice(0, 200),
                userId: req.user.id, username: req.user.username,
            });
            await recomputeCustomerBalance(client, customerId, companyId);
        }
        await client.query("COMMIT");

        const statement = await buildCustomerLedgerStatement(companyId, customerId).catch(() => null);
        res.json({
            success: true,
            previous_balance: current,
            balance: target,
            // Can already differ from the list for some customers (e.g. name-only
            // bills); returned so the page can say so.
            ledger_balance: statement ? Math.round(statement.summary.pending_amount * 100) / 100 : null,
        });
    } catch (err) {
        if (client) await client.query("ROLLBACK").catch(() => {});
        console.error("Edit outstanding error:", err);
        res.status(500).json({ error: "Failed to update the outstanding balance" });
    } finally {
        if (client) client.release();
    }
});

// ── PATCH /users/:id/default — mark/unmark a customer as a default, so
// billing screens can surface the ones used every day without a search ──
router.patch("/:id/default", authMiddleware, checkPermission("Sales", "edit_invoices"), async (req, res) => {
    const companyId = req.user.active_company_id;
    try {
        await ensureCustomerDefaultColumn();
        const isDefault = req.body?.is_default !== false; // default true
        const result = await db.pgRun(
            `UPDATE users SET is_default = $1 WHERE id = $2 AND company_id = $3 AND role IN ('user', 'customer') RETURNING id, is_default`,
            [isDefault, req.params.id, companyId]
        );
        if (result.rowCount === 0) return res.status(404).json({ error: "Customer not found" });
        res.json({ success: true, customer: result.rows[0] });
    } catch (err) {
        console.error("Toggle default customer error:", err);
        res.status(500).json({ error: "Failed to update default status" });
    }
});

// ── POST /users/recompute-all-balances — fix all customer outstanding amounts ──
router.post("/recompute-all-balances", authMiddleware, async (req, res) => {
    const companyId = req.user.active_company_id;
    let fixed = 0, errors = 0;
    try {
        const customers = await db.pgAll(
            `SELECT id FROM users WHERE role = 'customer' AND company_id = $1`,
            [companyId]
        );
        for (const c of customers) {
            try {
                const client = await db.getClient();
                await client.query('BEGIN');
                await ensureCustomerLedgerMetadata(client, c.id, companyId);
                await recomputeCustomerBalance(client, c.id, companyId);
                await client.query('COMMIT');
                client.release();
                fixed++;
            } catch (e) { errors++; }
        }
        res.json({ success: true, fixed, errors });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.get("/:id/ledger", authMiddleware, checkPermission("Sales", "view_invoices"), async (req, res) => {
    try {
        // Unmerged (per-customer) by default — NewSettlement.tsx and the History
        // modal's round-off bound/post an amount against this one customer's own
        // balance, not a merged group's. Only a read-only view may opt in with
        // ?merged=1 (the History modal's "Combined" view, which disables round-off).
        const wantMerged = req.query.merged === '1' || req.query.merged === 'true';
        const statement = await buildCustomerLedgerStatement(req.user.active_company_id, Number(req.params.id), req.query, { merged: wantMerged });
        if (!statement) return res.status(404).json({ error: "Customer not found" });
        res.json(statement);
    } catch (err) {
        console.error("Fetch customer ledger error:", err);
        res.status(500).json({ error: "Failed to fetch customer ledger" });
    }
});

// ── Helper: fully cascade-delete an invoice and all linked records ────────────
async function cascadeDeleteInvoice(client, invoiceId, companyId) {
    // 1. Get all transaction IDs linked to this invoice
    const txRows = await client.query(
        `SELECT id FROM transactions WHERE reference_id = $1 AND reference_type = 'INVOICE' AND company_id = $2`,
        [invoiceId, companyId]
    );
    const txIds = txRows.rows.map(r => r.id);

    if (txIds.length > 0) {
        // 2. Delete ledger_entries for those transactions
        await client.query(`DELETE FROM ledger_entries WHERE transaction_id = ANY($1::int[])`, [txIds]);
        // 3. Remove from cash/bank ledger
        await client.query(`DELETE FROM cash_ledger WHERE reference_id = ANY($1::int[]) AND company_id = $2`, [txIds, companyId]).catch(() => {});
        await client.query(`DELETE FROM bank_ledger WHERE reference_id = ANY($1::int[]) AND company_id = $2`, [txIds, companyId]).catch(() => {});
        // 4. Delete the transactions themselves
        await client.query(`DELETE FROM transactions WHERE id = ANY($1::int[])`, [txIds]);
    }

    // 5. Delete all payments for this invoice + their linked transactions
    const pmtRows = await client.query(`SELECT id FROM invoice_payments WHERE invoice_id = $1`, [invoiceId]);
    const pmtIds = pmtRows.rows.map(r => r.id);
    if (pmtIds.length > 0) {
        // Also clean up any transactions that reference these payments
        const pmtTxRows = await client.query(
            `SELECT id FROM transactions WHERE reference_id = ANY($1::int[]) AND reference_type = 'PAYMENT' AND company_id = $2`,
            [pmtIds, companyId]
        );
        const pmtTxIds = pmtTxRows.rows.map(r => r.id);
        if (pmtTxIds.length > 0) {
            await client.query(`DELETE FROM ledger_entries WHERE transaction_id = ANY($1::int[])`, [pmtTxIds]);
            await client.query(`DELETE FROM cash_ledger WHERE reference_id = ANY($1::int[]) AND company_id = $2`, [pmtTxIds, companyId]).catch(() => {});
            await client.query(`DELETE FROM bank_ledger WHERE reference_id = ANY($1::int[]) AND company_id = $2`, [pmtTxIds, companyId]).catch(() => {});
            await client.query(`DELETE FROM transactions WHERE id = ANY($1::int[])`, [pmtTxIds]);
        }
        await client.query(`DELETE FROM invoice_payments WHERE invoice_id = $1`, [invoiceId]);
    }

    // 6. Delete line items
    await client.query(`DELETE FROM invoice_line_items WHERE invoice_id = $1`, [invoiceId]).catch(() => {});

    // 7. Hard-delete the invoice
    await client.query(`DELETE FROM invoices WHERE id = $1 AND company_id = $2`, [invoiceId, companyId]);
}

// DELETE a single customer ledger entry — full cascade
// entryId uses the same encoded offsets as the ledger service:
//   < 1 000 000 000  → invoice row  (cascade-delete invoice + payments + transactions + ledger entries)
//   1B – 2B          → invoice_payments row  (real id = entryId - 1B)
//   2B – 3B          → transactions CUSTOMER_PAYMENT/RECEIPT row (real id = entryId - 2B)
//   ≥ 3B             → ROUND_OFF transaction or sales_return (real id = entryId - 3B; type disambiguates)
router.delete("/:customerId/ledger-entry/:entryId", authMiddleware, checkPermission("Sales", "delete_invoices"), async (req, res) => {
    const companyId  = req.user.active_company_id;
    const customerId = Number(req.params.customerId);
    const entryId    = Number(req.params.entryId);
    const entryType  = req.query.type || '';  // 'INVOICE','RETURN','RECEIPT','ROUND_OFF' etc.
    let client;
    try {
        client = await db.getClient();
        await client.query('BEGIN');

        if (entryType === 'BALANCE_ADJUSTMENT') {
            const removed = await removeBalanceAdjustment(client, {
                companyId, customerId, adjustmentId: entryId - BALANCE_ADJUSTMENT_ID_OFFSET,
            });
            if (!removed) {
                await client.query('ROLLBACK');
                return res.status(404).json({ error: 'Balance adjustment not found' });
            }
            await recomputeCustomerBalance(client, customerId, companyId);
        } else if (entryId >= 3_000_000_000) {
            const realId = entryId - 3_000_000_000;
            if (entryType === 'RETURN') {
                await client.query(`DELETE FROM sales_returns WHERE id = $1 AND company_id = $2`, [realId, companyId]);
            } else {
                // ROUND_OFF transaction — remove ledger entries then transaction
                await client.query(`DELETE FROM ledger_entries WHERE transaction_id = $1 AND company_id = $2`, [realId, companyId]);
                await client.query(`DELETE FROM transactions WHERE id = $1 AND company_id = $2`, [realId, companyId]);
            }
        } else if (entryId >= 2_000_000_000) {
            const realId = entryId - 2_000_000_000;
            // Direct CUSTOMER_PAYMENT or RECEIPT transaction
            await client.query(`DELETE FROM ledger_entries WHERE transaction_id = $1 AND company_id = $2`, [realId, companyId]);
            await client.query(`DELETE FROM cash_ledger WHERE reference_id = $1 AND company_id = $2`, [realId, companyId]).catch(() => {});
            await client.query(`DELETE FROM bank_ledger WHERE reference_id = $1 AND company_id = $2`, [realId, companyId]).catch(() => {});
            await client.query(`DELETE FROM transactions WHERE id = $1 AND company_id = $2`, [realId, companyId]);
        } else if (entryId >= 1_000_000_000) {
            // Invoice payment row — delete payment + linked cash/bank entries
            const realId = entryId - 1_000_000_000;
            const pmtTxRows = await client.query(
                `SELECT id FROM transactions WHERE reference_id = $1 AND reference_type = 'PAYMENT' AND company_id = $2`,
                [realId, companyId]
            );
            for (const { id: txId } of pmtTxRows.rows) {
                await client.query(`DELETE FROM ledger_entries WHERE transaction_id = $1 AND company_id = $2`, [txId, companyId]);
                await client.query(`DELETE FROM cash_ledger WHERE reference_id = $1 AND company_id = $2`, [txId, companyId]).catch(() => {});
                await client.query(`DELETE FROM bank_ledger WHERE reference_id = $1 AND company_id = $2`, [txId, companyId]).catch(() => {});
                await client.query(`DELETE FROM transactions WHERE id = $1`, [txId]);
            }
            await client.query(`DELETE FROM invoice_payments WHERE id = $1`, [realId]);
        } else {
            // Invoice row — cascade-delete everything
            await cascadeDeleteInvoice(client, entryId, companyId);
        }

        await client.query('COMMIT');
        res.json({ success: true, message: 'Entry and all related records deleted' });
    } catch (err) {
        if (client) await client.query('ROLLBACK').catch(() => {});
        console.error('[customer ledger delete]', err.message);
        res.status(500).json({ error: 'Failed to delete entry: ' + err.message });
    } finally {
        if (client) client.release();
    }
});

// DELETE USER (Customer or Staff)
// Pass ?force=true to cascade-clear all related data before deleting
router.delete("/:id", authMiddleware, checkPermission("Sales", "delete_invoices"), async (req, res) => {
    const id = req.params.id;
    const companyId = req.user.active_company_id;
    const force = req.query.force === 'true';
    let client;
    try {
        client = await db.getClient();
        await client.query("BEGIN");

        if (force) {
            // 1. Soft-delete any remaining active invoices and clear their financials
            const activeInvoices = await client.query(
                `SELECT id FROM invoices WHERE customer_id = $1 AND company_id = $2 AND COALESCE(is_deleted, false) = false`,
                [id, companyId]
            );
            for (const inv of activeInvoices.rows) {
                await client.query(`UPDATE invoices SET is_deleted = true, deleted_at = NOW() WHERE id = $1`, [inv.id]);
                await client.query(`DELETE FROM ledger_entries WHERE transaction_id IN (SELECT id FROM transactions WHERE reference_type = 'INVOICE' AND reference_id = $1)`, [inv.id]);
                await client.query(`DELETE FROM transactions WHERE reference_type = 'INVOICE' AND reference_id = $1`, [inv.id]);
                await client.query(`DELETE FROM invoice_payments WHERE invoice_id = $1`, [inv.id]);
            }
            // 2. Delete all customer payment transactions
            await client.query(
                `DELETE FROM transactions WHERE reference_id = $1 AND company_id = $2 AND type = 'CUSTOMER_PAYMENT'`,
                [id, companyId]
            );
            // 3. Clear customer ledger entries
            await client.query(
                `DELETE FROM transactions WHERE user_id = $1 AND company_id = $2`,
                [id, companyId]
            );
        } else {
            // Soft-check: block if active invoices exist
            const invoiceCount = await client.query(
                `SELECT COUNT(*) AS cnt FROM invoices WHERE customer_id = $1 AND company_id = $2 AND COALESCE(is_deleted, false) = false`,
                [id, companyId]
            );
            if (Number(invoiceCount.rows[0]?.cnt) > 0) {
                await client.query("ROLLBACK");
                return res.status(409).json({
                    error: `Cannot delete: this customer has ${invoiceCount.rows[0].cnt} invoice(s). Cancel all invoices first, or use force delete.`
                });
            }
            const txCount = await client.query(
                `SELECT COUNT(*) AS cnt FROM transactions WHERE reference_id = $1 AND company_id = $2 AND type = 'CUSTOMER_PAYMENT'`,
                [id, companyId]
            );
            if (Number(txCount.rows[0]?.cnt) > 0) {
                await client.query("ROLLBACK");
                return res.status(409).json({
                    error: `Cannot delete: this customer has ${txCount.rows[0].cnt} payment record(s). Remove all transactions first.`
                });
            }
        }

        await client.query(`DELETE FROM users WHERE id=$1 AND company_id = $2`, [id, companyId]);
        await client.query("COMMIT");
        res.json({ success: true });
    } catch (err) {
        if (client) await client.query("ROLLBACK");
        console.error("Delete user error:", err);
        res.status(500).json({ error: "Failed to delete customer: " + err.message });
    } finally {
        if (client) client.release();
    }
});

// POST /users/send-reminders — send outstanding balance WhatsApp to customers
// Accepts optional { customer_ids: [id, ...] } to target specific customers
router.post("/send-reminders", authMiddleware, async (req, res) => {
    const companyId = req.user.active_company_id || req.user.company_id;
    const { customer_ids } = req.body || {};
    const filterByIds = Array.isArray(customer_ids) && customer_ids.length > 0;

    try {
        const { sendWhatsApp } = await import('../utils/whatsapp.js');
        const company = await db.pgGet(`SELECT company_name, phone FROM companies WHERE id = $1`, [companyId]);
        const companyName = company?.company_name || 'JBS Knit Wear';
        const companyPhone = company?.phone || '9791902205';

        // Build WHERE clause — optionally filter by specific customer IDs
        const idFilter = filterByIds
            ? `AND u.id = ANY($2::int[])`
            : '';
        const params = filterByIds ? [companyId, customer_ids] : [companyId];

        const customers = await db.pgAll(`
            SELECT
                u.id, COALESCE(u.nickname, u.username) as name, u.phone,
                ${CUSTOMER_BALANCE_SQL} as outstanding
            FROM users u
            WHERE u.role IN ('user','customer') AND u.company_id = $1
              AND u.phone IS NOT NULL AND u.phone != ''
              ${idFilter}
            ORDER BY u.id ASC
        `, params);

        let sent = 0, skipped = 0;
        const results = [];

        for (const c of customers) {
            const bal = Number(c.outstanding) || 0;
            if (bal <= 0) { skipped++; continue; }

            const fmt = (n) => '₹' + Number(n).toLocaleString('en-IN', { minimumFractionDigits: 2 });
            const msg =
`Dear ${c.name},

This is a gentle reminder from *${companyName}*.

📋 *Outstanding Balance: ${fmt(bal)}*

Kindly arrange the payment at your earliest convenience.

For queries, contact us:
📞 ${companyPhone}
*${companyName}*`;

            try {
                await sendWhatsApp(String(c.phone), msg);
                sent++;
                results.push({ name: c.name, phone: c.phone, outstanding: bal, status: 'sent' });
            } catch (e) {
                results.push({ name: c.name, phone: c.phone, outstanding: bal, status: 'failed', error: e.message });
            }
        }

        res.json({
            success: true,
            sent,
            skipped,
            message: `✅ Sent reminders to ${sent} customers. Skipped ${skipped} (no balance or no phone).`,
            results
        });
    } catch (err) {
        console.error('[send-reminders]', err.message);
        res.status(500).json({ error: err.message });
    }
});

export default router;
