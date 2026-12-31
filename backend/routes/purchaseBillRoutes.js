import express from "express";
import * as db from "../database/pg.js";
import authMiddleware from "../middlewares/jwtAuthMiddleware.js";
import { restrictTeamRole } from "../middlewares/restrictTeamRole.js";
import multer from "multer";
import path from "path";
import fs from "fs";
import * as brokerService from "../services/brokerService.js";
import { createTransaction, createTransactionInternal, getAccountByCode } from "../utils/accountingEngine.js";
import { triggerN8N } from "../utils/triggerN8N.js";
import { recordProprietorCapital } from "../utils/proprietorLedger.js";
import { checkSufficientBalance } from "../utils/balanceCheck.js";
import { createJourneyForPurchase } from "../utils/productJourneyEngine.js";
import { addStock } from "../utils/inventoryEngine.js";

const router = express.Router();

// ─── Auto-increment purchase bill number: PUR/YYYY/MM/NNN ────────────────────
async function generatePurchaseNumber(client) {
    const now = new Date();
    const year = now.getFullYear();
    const month = now.getMonth() + 1;
    const paddedMonth = String(month).padStart(2, '0');

    // Ensure the series table exists before using it (production may not have run migrations)
    await client.query(`SAVEPOINT sp_series_ddl`);
    try {
        await client.query(`
            CREATE TABLE IF NOT EXISTS invoice_number_series (
                id        SERIAL PRIMARY KEY,
                bill_type VARCHAR(50) NOT NULL,
                prefix    VARCHAR(20),
                year      INTEGER     NOT NULL,
                month     INTEGER     NOT NULL,
                last_number INTEGER   NOT NULL DEFAULT 0,
                UNIQUE (bill_type, year, month)
            )
        `);
        await client.query(`RELEASE SAVEPOINT sp_series_ddl`);
    } catch (e) {
        await client.query(`ROLLBACK TO SAVEPOINT sp_series_ddl`);
        await client.query(`RELEASE SAVEPOINT sp_series_ddl`);
        // Table creation failed — fall back to timestamp-based number
        const ts = Date.now().toString().slice(-6);
        console.warn(`[purchaseBill] invoice_number_series unavailable, using fallback: ${ts}`);
        return `PUR/${year}/${paddedMonth}/${ts}`;
    }

    // Wrap INSERT in its own SAVEPOINT so a failure doesn't abort the outer transaction
    await client.query(`SAVEPOINT sp_series_insert`);
    try {
        const result = await client.query(`
            INSERT INTO invoice_number_series (bill_type, prefix, year, month, last_number)
            VALUES ('purchase', 'PUR', $1, $2, 1)
            ON CONFLICT (bill_type, year, month)
            DO UPDATE SET last_number = invoice_number_series.last_number + 1
            RETURNING last_number
        `, [year, month]);
        await client.query(`RELEASE SAVEPOINT sp_series_insert`);
        const num = String(result.rows[0].last_number).padStart(3, '0');
        return `PUR/${year}/${paddedMonth}/${num}`;
    } catch (e) {
        await client.query(`ROLLBACK TO SAVEPOINT sp_series_insert`);
        await client.query(`RELEASE SAVEPOINT sp_series_insert`);
        const ts = Date.now().toString().slice(-6);
        console.warn(`[purchaseBill] series INSERT failed, fallback: ${ts}`);
        return `PUR/${year}/${paddedMonth}/${ts}`;
    }
}

// Adds a surplus line to its inventory row, creating the row if needed. A plain
// INSERT would hit inventory_unique_idx when the same product, branch, type and
// lot is bought twice. UPDATE-then-INSERT also works where that index is absent.
async function addSurplusInventory(client, { companyId, productId, branchId, lotId, stockType, qty, totalCost }) {
    const updated = await client.query(`
        UPDATE inventory SET
            quantity     = COALESCE(quantity, 0) + $5,
            total_cost   = COALESCE(total_cost, 0) + $6,
            avg_cost     = (COALESCE(total_cost, 0) + $6) / NULLIF(COALESCE(quantity, 0) + $5, 0),
            last_updated = NOW()
        WHERE id = (
            SELECT id FROM inventory
            WHERE product_id = $1 AND branch_id IS NOT DISTINCT FROM $2::int
              AND lot_id = $3 AND stock_type = $4
            ORDER BY id LIMIT 1
        )
    `, [productId, branchId, lotId, stockType, qty, totalCost]);
    if (updated.rowCount > 0) return;
    await client.query(`
        INSERT INTO inventory (company_id, product_id, branch_id, lot_id, stock_type, quantity, avg_cost, total_cost, last_updated)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())
    `, [companyId, productId, branchId, lotId, stockType, qty, qty > 0 ? totalCost / qty : 0, totalCost]);
}

const sanitizeInt = (val) => {
    const p = parseInt(val);
    return isNaN(p) ? null : p;
};

const storage = multer.diskStorage({
    destination: (req, file, cb) => {
        const dir = "uploads/purchase_bills/";
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        cb(null, dir);
    },
    filename: (req, file, cb) => {
        cb(null, `bill_${Date.now()}${path.extname(file.originalname)}`);
    }
});
const upload = multer({ storage });

// ─────────────────────────────────────────────────────────
// GET ALL BILLS
// ─────────────────────────────────────────────────────────
router.get("/", authMiddleware, async (req, res) => {
    const companyId = req.user.active_company_id;
    const { supplier, status, startDate, endDate } = req.query;

    try {
        let sql = `
            SELECT pb.*, s.name as supplier_name, s.gstin
            FROM purchase_bills pb
            JOIN suppliers s ON pb.supplier_id = s.id
            WHERE pb.company_id = $1 AND pb.is_deleted = false
        `;
        const params = [companyId];
        let pIndex = 2;

        if (supplier) {
            sql += ` AND (pb.supplier_name ILIKE $${pIndex} OR pb.supplier_id::text = $${pIndex})`;
            params.push(`%${supplier}%`);
            pIndex++;
        }
        if (status) {
            sql += ` AND pb.status = $${pIndex}`;
            params.push(status);
            pIndex++;
        }
        if (startDate) {
            sql += ` AND pb.bill_date >= $${pIndex}`;
            params.push(startDate);
            pIndex++;
        }
        if (endDate) {
            sql += ` AND pb.bill_date <= $${pIndex}`;
            params.push(endDate);
            pIndex++;
        }

        sql += ` ORDER BY pb.bill_date DESC`;
        const data = await db.pgAll(sql, params);
        res.json(data);
    } catch (err) {
        res.status(500).json({ error: "Failed to fetch purchase bills" });
    }
});

// ─────────────────────────────────────────────────────────
// GET /purchase-bills/missing-items — old bills stuck with zero recorded
// items (see the big comment above POST /:id/items: a retired bill-entry
// path that only ever saved a total amount, never products). Lets the
// Purchase Bills list surface "N bills need items added" instead of
// someone discovering each one individually by opening it. Must be
// registered before GET "/:id" or Express would try to match
// "missing-items" as a bill id.
// ─────────────────────────────────────────────────────────
router.get("/missing-items", authMiddleware, async (req, res) => {
    const companyId = req.user.active_company_id;
    try {
        const rows = await db.pgAll(`
            SELECT pb.id, pb.bill_number, pb.bill_date, pb.total_amount, s.name AS supplier_name
            FROM purchase_bills pb
            LEFT JOIN suppliers s ON s.id = pb.supplier_id
            WHERE pb.company_id = $1
              AND COALESCE(pb.is_deleted, false) = false
              AND COALESCE(pb.bill_category, 'PRODUCT') != 'EXPENSE'
              AND NOT EXISTS (SELECT 1 FROM purchase_bill_items pbi WHERE pbi.bill_id = pb.id)
              AND NOT EXISTS (SELECT 1 FROM product_journeys pj WHERE pj.purchase_bill_id = pb.id)
            ORDER BY pb.id ASC
        `, [companyId]);
        res.json({ count: rows.length, bills: rows });
    } catch (err) {
        console.error("[purchase-bills/missing-items]", err.message);
        res.status(500).json({ error: "Failed to check for bills missing items" });
    }
});

// ─────────────────────────────────────────────────────────
// GET SINGLE BILL — with items (joined to products) + expenses
// ─────────────────────────────────────────────────────────
router.get("/:id", authMiddleware, async (req, res) => {
    const { id } = req.params;
    const companyId = req.user.active_company_id;
    try {
        const bill = await db.pgGet(`
            SELECT pb.*, s.name AS supplier_name, s.gstin AS supplier_gstin, s.phone AS supplier_phone
            FROM purchase_bills pb
            LEFT JOIN suppliers s ON s.id = pb.supplier_id
            WHERE pb.id = $1 AND pb.company_id = $2
        `, [id, companyId]);
        if (!bill) return res.status(404).json({ error: "Bill not found" });

        // Try every source of truth in order, regardless of the is_surplus
        // flag — a bill can end up with real fresh_qty/mistake_qty/notes
        // even when is_surplus wasn't actually set (or was reset by an edit),
        // and gating this strictly on is_surplus meant those bills still
        // showed a bare "No product items" next to a real total_amount.
        //
        // 1. purchase_bill_items — regular (non-surplus) Product Bill rows.
        let items = await db.pgAll(`
            SELECT pbi.*,
                p.name AS product_name,
                p.hsn_code,
                p.unit
            FROM purchase_bill_items pbi
            LEFT JOIN products p ON p.id = pbi.product_id
            WHERE pbi.bill_id = $1
            ORDER BY pbi.id
        `, [id]);

        // 2. Product Journeys — surplus (fresh/mistake description-only
        // stock) lines live here instead, one per line, created in POST "/".
        if (items.length === 0) {
            const journeys = await db.pgAll(`
                SELECT product_name, fresh_purchased, mistake_purchased, purchase_rate, total_purchase_cost
                FROM product_journeys
                WHERE purchase_bill_id = $1 AND company_id = $2
                ORDER BY id
            `, [id, companyId]);
            items = journeys.flatMap((j) => {
                const rows = [];
                const freshQty = Number(j.fresh_purchased) || 0;
                const mistakeQty = Number(j.mistake_purchased) || 0;
                const rate = Number(j.purchase_rate) || 0;
                if (freshQty > 0) {
                    rows.push({ product_name: `${j.product_name} (Fresh)`, quantity: freshQty, unit_price: rate, tax_percent: 0, line_total: freshQty * rate });
                }
                if (mistakeQty > 0) {
                    rows.push({ product_name: `${j.product_name} (Mistake)`, quantity: mistakeQty, unit_price: rate, tax_percent: 0, line_total: mistakeQty * rate });
                }
                return rows;
            });
        }

        // 3. No journeys either — either an older bill from before Product
        // Journeys existed, or journey creation silently failed for this
        // bill (it's wrapped in its own SAVEPOINT so a failure there never
        // blocks the bill/inventory from saving). Fall back to the real
        // fresh_qty/mistake_qty totals already stored directly on the bill,
        // so there's still an honest, numeric summary instead of a bare "No
        // product items" next to a real total_amount. The exact product
        // names typed in are still recoverable from bill.notes
        // (pipe-separated), which the frontend now shows alongside this.
        if (items.length === 0) {
            const freshQty = Number(bill.fresh_qty) || 0;
            const mistakeQty = Number(bill.mistake_qty) || 0;
            const totalQty = freshQty + mistakeQty;
            const blendedRate = totalQty > 0 ? (Number(bill.total_amount) || 0) / totalQty : 0;
            if (freshQty > 0) items.push({ product_name: "Fresh stock (total)", quantity: freshQty, unit_price: blendedRate, tax_percent: 0, line_total: freshQty * blendedRate });
            if (mistakeQty > 0) items.push({ product_name: "Mistake stock (total)", quantity: mistakeQty, unit_price: blendedRate, tax_percent: 0, line_total: mistakeQty * blendedRate });
        }
        const expenses = await db.pgAll(`SELECT * FROM purchase_bill_expenses WHERE bill_id = $1`, [id]);

        res.json({ ...bill, items, expenses });
    } catch (err) {
        res.status(500).json({ error: "Failed to fetch bill" });
    }
});

// ─────────────────────────────────────────────────────────
// RETROACTIVELY ITEMIZE A BILL THAT WAS NEVER ITEMIZED
//
// Some old bills were created through a lump-sum-only quick-entry path
// (still identifiable today by bill_type "GST"/"NON_GST" — that path's own
// vocabulary, distinct from the real "TAX"/"NON_TAX" every other bill uses)
// that had no item-entry UI at all: it only ever sent items: []. Nothing
// was ever recorded for them beyond a total amount — no purchase_bill_items,
// no Product Journeys, no inventory. That path is no longer reachable for
// creating new bills, but existing ones are stuck this way permanently
// unless itemized after the fact.
//
// Refuses if the bill already has ANY items or Product Journeys — this
// only ever fills in a genuinely empty bill, so there is no existing
// inventory posting to reconcile against; it just runs the same product
// auto-link + purchase_bill_items + branch_inventory + inventory_movements
// steps POST "/" would have run at creation. Does NOT touch total_amount /
// paid_amount / balance_amount / status / the accounting ledger — those
// were already settled against whatever was actually paid and stay as-is.
// ─────────────────────────────────────────────────────────
router.post("/:id/items", authMiddleware, restrictTeamRole(["purchase_team"]), async (req, res) => {
    const id = Number(req.params.id);
    const companyId = req.user.active_company_id;
    const branchId = sanitizeInt(req.user.branch_id) || 1;
    const items = Array.isArray(req.body.items) ? req.body.items : [];

    if (items.length === 0) return res.status(400).json({ error: "Provide at least one item." });

    let client;
    try {
        client = await db.getClient();
        await client.query("BEGIN");

        const billRes = await client.query(
            `SELECT * FROM purchase_bills WHERE id = $1 AND company_id = $2 AND COALESCE(is_deleted, false) = false`,
            [id, companyId]
        );
        const bill = billRes.rows[0];
        if (!bill) throw new Error("Bill not found");
        if ((bill.bill_category || "PRODUCT") === "EXPENSE") throw new Error("Expense bills don't have product items.");

        const existingItems = await client.query(`SELECT id FROM purchase_bill_items WHERE bill_id = $1 LIMIT 1`, [id]);
        if (existingItems.rows.length > 0) throw new Error("This bill already has items — itemizing again would double-post inventory.");
        const existingJourneys = await client.query(`SELECT id FROM product_journeys WHERE purchase_bill_id = $1 LIMIT 1`, [id]);
        if (existingJourneys.rows.length > 0) throw new Error("This bill already has recorded stock — itemizing again would double-post inventory.");

        const safeBranchId = bill.branch_id || branchId;
        const gstType = bill.gst_type || "INTRA_STATE";
        // Old bills (from before the "TAX"/"NON_TAX" vocabulary) still carry
        // bill_type "GST" — treat anything that isn't explicitly non-taxable
        // as a tax bill, matching how the rest of the app classifies these.
        const isTaxBill = bill.bill_type !== "NON_TAX" && bill.bill_type !== "NON_GST";

        for (let pItem of items) {
            const qty = parseFloat(pItem.quantity) || 0;
            const price = parseFloat(pItem.unit_price) || 0;
            if (qty <= 0) continue;
            const taxRate = parseFloat(pItem.tax_percent) || 0;
            const lineSubtotal = qty * price;
            let cgstR = 0, sgstR = 0, igstR = 0, cgstA = 0, sgstA = 0, igstA = 0;
            if (isTaxBill) {
                if (gstType === "INTRA_STATE") {
                    cgstR = taxRate / 2; sgstR = taxRate / 2;
                    cgstA = (lineSubtotal * cgstR) / 100;
                    sgstA = (lineSubtotal * sgstR) / 100;
                } else {
                    igstR = taxRate;
                    igstA = (lineSubtotal * igstR) / 100;
                }
            }
            const lineTotal = lineSubtotal + cgstA + sgstA + igstA;

            // Auto-link/auto-create product by name — same as POST "/".
            if (!pItem.product_id && (pItem.description || "").trim()) {
                const productName = pItem.description.trim();
                try {
                    const autoProduct = await client.query(`
                        INSERT INTO products
                            (company_id, branch_id, name, cost_price, selling_price,
                             current_stock, unit, hsn_code, gst_percent, is_active)
                        VALUES ($1, $2, $3, $4, $4, 0, $5, $6, $7, 1)
                        RETURNING id
                    `, [companyId, safeBranchId, productName, price, pItem.unit || "pcs", pItem.hsn_code || null, taxRate]);
                    pItem = { ...pItem, product_id: autoProduct.rows[0].id };
                } catch (productErr) {
                    if (productErr.code === "23505") {
                        const existing = await client.query(
                            `SELECT id FROM products WHERE company_id=$1 AND name=$2 AND is_deleted=false LIMIT 1`,
                            [companyId, productName]
                        );
                        if (existing.rows.length > 0) pItem = { ...pItem, product_id: existing.rows[0].id };
                        else throw productErr;
                    } else {
                        throw productErr;
                    }
                }
            }

            await client.query(`
                INSERT INTO purchase_bill_items
                    (bill_id, product_id, description, hsn_code, unit, quantity, unit_price,
                     tax_percent, cgst_rate, sgst_rate, igst_rate,
                     cgst_amount, sgst_amount, igst_amount, line_total)
                VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
            `, [
                id, sanitizeInt(pItem.product_id), pItem.description || null, pItem.hsn_code || null,
                pItem.unit || null, qty, price, taxRate, cgstR, sgstR, igstR, cgstA, sgstA, igstA, lineTotal,
            ]);

            if (pItem.product_id) {
                await client.query(`
                    INSERT INTO branch_inventory (company_id, branch_id, product_id, current_stock, last_updated)
                    VALUES ($1, $2, $3, $4, NOW())
                    ON CONFLICT (branch_id, product_id)
                    DO UPDATE SET current_stock = branch_inventory.current_stock + EXCLUDED.current_stock, last_updated = NOW()
                `, [companyId, safeBranchId, pItem.product_id, qty]);

                await client.query(`
                    UPDATE products SET
                        current_stock = (SELECT COALESCE(SUM(bi.current_stock), 0) FROM branch_inventory bi WHERE bi.product_id = $1),
                        cost_price = $2
                    WHERE id = $1
                `, [pItem.product_id, price]);

                await client.query(`SAVEPOINT sp_inv_movement`);
                try {
                    await client.query(`
                        INSERT INTO inventory_movements (company_id, branch_id, product_id, type, qty_in, reference_type, reference_id, note)
                        VALUES ($1,$2,$3,'PURCHASE_IN',$4,'purchase_bill',$5,$6)
                    `, [companyId, safeBranchId, pItem.product_id, qty, id, `Itemized retroactively for Bill #${bill.bill_number}`]);
                    await client.query(`RELEASE SAVEPOINT sp_inv_movement`);
                } catch (_) {
                    await client.query(`ROLLBACK TO SAVEPOINT sp_inv_movement`);
                    await client.query(`RELEASE SAVEPOINT sp_inv_movement`);
                }
            }
        }

        await client.query("COMMIT");
        res.json({ success: true, message: "Items added and stock updated." });
    } catch (err) {
        if (client) { try { await client.query("ROLLBACK"); } catch (_) {} }
        res.status(400).json({ error: err.message || "Failed to add items" });
    } finally {
        if (client) client.release();
    }
});

// ─────────────────────────────────────────────────────────
// CREATE NEW BILL (Atomic with Inventory & Accounting)
// ─────────────────────────────────────────────────────────
router.post("/", upload.single("bill_file"), authMiddleware, restrictTeamRole(["purchase_team"]), async (req, res) => {
    const companyId = sanitizeInt(req.user.active_company_id);
    const branchId  = sanitizeInt(req.user.branch_id) || 1;
    const userId    = sanitizeInt(req.user.id) || 1;

    let data = req.body;
    if (typeof req.body.data === 'string') {
        try { data = JSON.parse(req.body.data); } catch(e) {
            console.error('[purchase-bill] JSON.parse failed:', e.message, '| raw:', (req.body.data||'').slice(0,200));
        }
    }

    const {
        supplier_id, supplier_name, bill_number, bill_date,
        paid_amount, payment_mode, bill_type, items, expenses,
        broker_id, broker_commission_rate, discount_amount, bill_category
    } = data;

    console.log(`[purchase-bill] START companyId=${companyId} branchId=${branchId} category=${bill_category} items=${JSON.stringify((items||[]).map(i=>({id:i.product_id,desc:i.description,qty:i.quantity})))}`);


    // Safety: ensure no NaN values reach the DB
    const safeSupplierId = sanitizeInt(supplier_id);
    const safeBrokerId = sanitizeInt(broker_id);
    const safeBrokerCommission = isNaN(parseFloat(broker_commission_rate)) ? 0 : parseFloat(broker_commission_rate);
    const safeBranchId = branchId;
    const safeUserId = userId;

    let client;
    try {
        client = await db.getClient();
        await client.query("BEGIN");

        const fileUrl = req.file ? `/uploads/purchase_bills/${req.file.filename}` : null;

        // Use SELECT * so missing columns (state_code etc.) don't abort the transaction
        const branchRes  = await client.query(`SELECT * FROM branches WHERE id = $1`, [branchId]);
        const supplierRes = supplier_id
            ? await client.query(`SELECT * FROM suppliers WHERE id = $1`, [supplier_id])
            : { rows: [{ name: supplier_name }] };

        const branchStateCode   = branchRes.rows[0]?.state_code;
        const supplierStateCode = supplierRes.rows[0]?.state_code;

        let gstType = "INTRA_STATE";
        if (branchStateCode && supplierStateCode && branchStateCode !== supplierStateCode) {
            gstType = "INTER_STATE";
        }

        let subTotal  = 0;
        let taxTotal  = 0;
        let cgstTotal = 0;
        let sgstTotal = 0;
        let igstTotal = 0;

        const isExpenseBill = bill_category === 'EXPENSE';

        const processedItems = (!isExpenseBill ? (items || []) : []).map(item => {
            const qty          = isNaN(parseFloat(item.quantity)) ? 0 : parseFloat(item.quantity);
            const price        = isNaN(parseFloat(item.unit_price)) ? 0 : parseFloat(item.unit_price);
            const lineSubtotal = qty * price;
            const taxRate      = isNaN(parseFloat(item.tax_percent)) ? 0 : parseFloat(item.tax_percent);

            let cgstR = 0, sgstR = 0, igstR = 0;
            let cgstA = 0, sgstA = 0, igstA = 0;

            if (bill_type === "TAX") {
                if (gstType === "INTRA_STATE") {
                    cgstR = taxRate / 2;
                    sgstR = taxRate / 2;
                    cgstA = (lineSubtotal * cgstR) / 100;
                    sgstA = (lineSubtotal * sgstR) / 100;
                } else {
                    igstR = taxRate;
                    igstA = (lineSubtotal * igstR) / 100;
                }
            }

            const lineTax   = cgstA + sgstA + igstA;
            const lineTotal = lineSubtotal + lineTax;

            subTotal  += lineSubtotal;
            taxTotal  += lineTax;
            cgstTotal += cgstA;
            sgstTotal += sgstA;
            igstTotal += igstA;

            return {
                ...item,
                quantity: qty,
                unit_price: price,
                line_subtotal: lineSubtotal,
                cgst_rate: cgstR, sgst_rate: sgstR, igst_rate: igstR,
                cgst_amount: cgstA, sgst_amount: sgstA, igst_amount: igstA,
                line_total: lineTotal
            };
        });

        const processedExpenses = (isExpenseBill ? (expenses || []) : []).map(exp => {
            const amount = parseFloat(exp.amount || 0);
            const taxRate = parseFloat(exp.tax_percent || 0);
            
            let cgstA = 0, sgstA = 0, igstA = 0;
            if (bill_type === "TAX") {
                if (gstType === "INTRA_STATE") {
                    cgstA = (amount * (taxRate / 2)) / 100;
                    sgstA = (amount * (taxRate / 2)) / 100;
                } else {
                    igstA = (amount * taxRate) / 100;
                }
            }
            const lineTotal = amount + cgstA + sgstA + igstA;

            subTotal  += amount;
            taxTotal  += (cgstA + sgstA + igstA);
            cgstTotal += cgstA;
            sgstTotal += sgstA;
            igstTotal += igstA;

            return { ...exp, cgst_amount: cgstA, sgst_amount: sgstA, igst_amount: igstA, total_amount: lineTotal };
        });

        // For surplus bills, calculate total from surplus_lines + transport
        if (data.is_surplus && Array.isArray(data.surplus_lines)) {
            const surplusLineTotal = data.surplus_lines.reduce((s, l) => {
                const fa = parseFloat(l.fresh_amount)   || (parseFloat(l.fresh_qty   || 0) * parseFloat(l.fresh_rate   || 0));
                const ma = parseFloat(l.mistake_amount) || (parseFloat(l.mistake_qty  || 0) * parseFloat(l.mistake_rate || 0));
                return s + fa + ma;
            }, 0);
            subTotal += surplusLineTotal + (parseFloat(data.transport_cost) || 0);
        }

        const discount = isNaN(parseFloat(discount_amount)) ? 0 : parseFloat(discount_amount);
        const grossTotal = subTotal + taxTotal;
        const netAmount = grossTotal - discount;
        const paymentsArray = Array.isArray(data.payments) && data.payments.length > 0
            ? data.payments.filter(p => parseFloat(p.amount || 0) > 0)
            : [];
        // If a payments[] array is provided, use its sum; otherwise fall back to the
        // legacy scalar paid_amount field so old API calls still work.
        const paid = paymentsArray.length > 0
            ? Math.round(paymentsArray.reduce((s, p) => s + parseFloat(p.amount || 0), 0) * 100) / 100
            : parseFloat(paid_amount ?? data.total_paid ?? 0);
        const balance = Math.max(0, netAmount - paid);
        const status = paid >= netAmount ? "PAID" : (paid > 0 ? "PARTIAL" : "PENDING");

        const purchaseNumber = await generatePurchaseNumber(client);

        // Use the auto-generated purchaseNumber as the bill_number if none supplied.
        // purchase_number column may not exist in all deployments — omit it from
        // the base INSERT and add it via a best-effort SAVEPOINT UPDATE below.
        const finalBillNumber = bill_number || purchaseNumber;

        const billRes = await client.query(`
            INSERT INTO purchase_bills
            (company_id, branch_id, supplier_id, supplier_name, bill_number, bill_date,
             sub_total, tax_total, cgst_total, sgst_total, igst_total, total_amount,
             discount_amount, gst_type, paid_amount, balance_amount, status, bill_type,
             file_url, broker_id, broker_commission_rate, bill_category, is_deleted)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,false)
            RETURNING id
        `, [
            companyId, safeBranchId, safeSupplierId,
            supplierRes.rows[0]?.name || supplier_name || "Unknown",
            finalBillNumber, bill_date || new Date(),
            subTotal, taxTotal, cgstTotal, sgstTotal, igstTotal, netAmount,
            discount, gstType, paid, balance, status, bill_type || "TAX",
            fileUrl, safeBrokerId, safeBrokerCommission, bill_category || 'PRODUCT'
        ]);

        const billId = billRes.rows[0].id;

        // Best-effort: write purchase_number column if it exists in this deployment
        await client.query(`SAVEPOINT sp_purchase_number`);
        try {
            await client.query(
                `UPDATE purchase_bills SET purchase_number = $1 WHERE id = $2`,
                [purchaseNumber, billId]
            );
            await client.query(`RELEASE SAVEPOINT sp_purchase_number`);
        } catch (_) {
            await client.query(`ROLLBACK TO SAVEPOINT sp_purchase_number`);
            await client.query(`RELEASE SAVEPOINT sp_purchase_number`);
        }

        // ═══════════════════════════════════════════════════════════════════════
        // ITEM PROCESSING — every item must be fully persisted or the bill fails.
        // Product creation, bill_items, and inventory are all MANDATORY.
        // ═══════════════════════════════════════════════════════════════════════
        let productsCreated = 0;
        let inventoryUpdated = 0;
        console.log(`[purchase-bill] Processing ${processedItems.length} item(s) for billId=${billId}`);
        for (let pItem of processedItems) {

            // ── Step A: Ensure product exists ────────────────────────────────
            console.log(`[purchase-bill] Step A: product_id=${pItem.product_id} description="${pItem.description}"`);
            if (!pItem.product_id && (pItem.description || '').trim()) {
                const productName = pItem.description.trim();
                console.log(`[purchase-bill] Auto-creating product "${productName}" companyId=${companyId} branchId=${safeBranchId}`);
                try {
                    const autoProduct = await client.query(`
                        INSERT INTO products
                            (company_id, branch_id, name, cost_price, selling_price,
                             current_stock, unit, hsn_code, gst_percent, is_active)
                        VALUES ($1, $2, $3, $4, $4, 0, $5, $6, $7, 1)
                        RETURNING id
                    `, [
                        companyId, safeBranchId, productName,
                        pItem.unit_price || 0,
                        pItem.unit || 'pcs',
                        pItem.hsn_code || null,
                        pItem.tax_percent || 0
                    ]);

                    if (autoProduct.rows.length > 0) {
                        pItem = { ...pItem, product_id: autoProduct.rows[0].id };
                        productsCreated++;
                        console.log(`[purchase-bill] ✓ Auto-created product "${productName}" → id=${pItem.product_id}`);
                    }
                } catch (productErr) {
                    // Duplicate name — look up existing product for this company
                    if (productErr.code === '23505') {
                        console.log(`[purchase-bill] Product "${productName}" already exists (23505), looking up...`);
                        const existing = await client.query(
                            `SELECT id FROM products WHERE company_id=$1 AND name=$2 AND is_deleted=false LIMIT 1`,
                            [companyId, productName]
                        );
                        if (existing.rows.length > 0) {
                            pItem = { ...pItem, product_id: existing.rows[0].id };
                            console.log(`[purchase-bill] ✓ Found existing product "${productName}" → id=${pItem.product_id}`);
                        } else {
                            console.error(`[purchase-bill] ✗ Product "${productName}" 23505 but lookup returned nothing`);
                            throw productErr;
                        }
                    } else {
                        console.error(`[purchase-bill] ✗ Auto-product INSERT failed: ${productErr.message}`);
                        throw productErr;
                    }
                }
            }
            console.log(`[purchase-bill] Step A done: product_id=${pItem.product_id}`);

            // ── Step B: Insert bill item row — MANDATORY ─────────────────────
            // schemaUpdates.js guarantees all columns exist; no fallback needed.
            await client.query(`
                INSERT INTO purchase_bill_items
                    (bill_id, product_id, description, hsn_code, unit, quantity, unit_price,
                     tax_percent, cgst_rate, sgst_rate, igst_rate,
                     cgst_amount, sgst_amount, igst_amount, line_total)
                VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
            `, [
                billId,
                sanitizeInt(pItem.product_id),
                pItem.description || null,
                pItem.hsn_code || null,
                pItem.unit || null,
                pItem.quantity,
                pItem.unit_price,
                pItem.tax_percent || 0,
                pItem.cgst_rate   || 0,
                pItem.sgst_rate   || 0,
                pItem.igst_rate   || 0,
                pItem.cgst_amount || 0,
                pItem.sgst_amount || 0,
                pItem.igst_amount || 0,
                pItem.line_total  || (pItem.quantity * pItem.unit_price)
            ]);

            // ── Step C: Update inventory — branch_inventory is the SOLE SOURCE OF TRUTH ──
            // Do NOT write to inventory.current_stock — that table is retired for stock.
            // products.current_stock is a SUM cache recomputed below.
            if (pItem.product_id) {
                console.log(`[purchase-bill] Step C: branch_inventory UPSERT product_id=${pItem.product_id} qty=${pItem.quantity} branch=${safeBranchId}`);

                // 1. UPSERT branch_inventory for the purchasing branch ONLY.
                //    Other branches are NOT touched — stock must be moved by explicit transfer.
                await client.query(`
                    INSERT INTO branch_inventory
                        (company_id, branch_id, product_id, current_stock, last_updated)
                    VALUES ($1, $2, $3, $4, NOW())
                    ON CONFLICT (branch_id, product_id)
                    DO UPDATE SET
                        current_stock = branch_inventory.current_stock + EXCLUDED.current_stock,
                        last_updated  = NOW()
                `, [companyId, safeBranchId, pItem.product_id, pItem.quantity]);
                inventoryUpdated++;
                console.log(`[purchase-bill] ✓ branch_inventory updated (branch ${safeBranchId})`);

                // 2. Recompute products.current_stock as SUM across all branches (cache).
                //    This keeps the product list accurate without double-counting.
                await client.query(`
                    UPDATE products
                    SET current_stock = (
                            SELECT COALESCE(SUM(bi.current_stock), 0)
                            FROM branch_inventory bi
                            WHERE bi.product_id = $1
                        ),
                        cost_price = $2
                    WHERE id = $1
                `, [pItem.product_id, pItem.unit_price]);
                console.log(`[purchase-bill] ✓ products.current_stock recomputed from branch_inventory`);

                // 3. Stock movement log (best-effort)
                await client.query(`SAVEPOINT sp_inv_movement`);
                try {
                    await client.query(`
                        INSERT INTO inventory_movements
                            (company_id, branch_id, product_id, type, qty_in,
                             reference_type, reference_id, note)
                        VALUES ($1,$2,$3,'PURCHASE_IN',$4,'purchase_bill',$5,$6)
                    `, [companyId, safeBranchId, pItem.product_id, pItem.quantity,
                        billId, `Purchased via Bill #${purchaseNumber}`]);
                    await client.query(`RELEASE SAVEPOINT sp_inv_movement`);
                } catch (_) {
                    await client.query(`ROLLBACK TO SAVEPOINT sp_inv_movement`);
                    await client.query(`RELEASE SAVEPOINT sp_inv_movement`);
                }

                // 4. Auto-create a Product Journey batch for this purchase —
                //    best-effort, never blocks the actual purchase bill save.
                //    Regular items carry no fresh/mistake split, so the whole
                //    quantity is recorded as fresh (mistake pieces, if any,
                //    get corrected later via the existing Convert flow).
                await client.query(`SAVEPOINT sp_journey`);
                try {
                    await createJourneyForPurchase(client, {
                        companyId, userId: safeUserId,
                        product_id: pItem.product_id, product_name: pItem.description || null,
                        purchase_bill_id: billId,
                        supplier_id: safeSupplierId, supplier_name: supplierRes.rows[0]?.name || supplier_name || null,
                        purchase_date: bill_date || new Date().toISOString().split("T")[0],
                        purchase_rate: pItem.unit_price,
                        total_purchased: pItem.quantity, fresh_purchased: pItem.quantity, mistake_purchased: 0,
                        branch_id: safeBranchId,
                    });
                    await client.query(`RELEASE SAVEPOINT sp_journey`);
                } catch (journeyErr) {
                    await client.query(`ROLLBACK TO SAVEPOINT sp_journey`);
                    await client.query(`RELEASE SAVEPOINT sp_journey`);
                    console.warn(`[purchase-bill] journey creation skipped: ${journeyErr.message}`);
                }
            }
        }

        for (const exp of processedExpenses) {
            await client.query(`
                INSERT INTO purchase_bill_expenses
                (bill_id, expense_type, description, amount, tax_percent, cgst_amount, sgst_amount, igst_amount, total_amount)
                VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
            `, [
                billId, exp.expense_type, exp.description || null, exp.amount, exp.tax_percent || 0,
                exp.cgst_amount, exp.sgst_amount, exp.igst_amount, exp.total_amount
            ]);
        }

        if (safeSupplierId && balance > 0) {
            // best-effort — supplier may not have current_balance column in older schemas
            await client.query(`SAVEPOINT sp_sup_balance`);
            try {
                await client.query(
                    `UPDATE suppliers SET current_balance = COALESCE(current_balance,0) + $1 WHERE id = $2`,
                    [balance, safeSupplierId]
                );
                await client.query(`RELEASE SAVEPOINT sp_sup_balance`);
            } catch (_) {
                await client.query(`ROLLBACK TO SAVEPOINT sp_sup_balance`);
                await client.query(`RELEASE SAVEPOINT sp_sup_balance`);
            }
        }

        // ============================================
        // CREATE LEDGER ENTRIES FOR PURCHASE BILL (best-effort, inside SAVEPOINT)
        // ============================================
        await client.query(`SAVEPOINT sp_accounting`);
        try {
            const apAccount       = await getAccountByCode(companyId, "2000"); // Accounts Payable
            const gstInputAccount = await getAccountByCode(companyId, "2200"); // GST Input
            const stockAccount    = await getAccountByCode(companyId, "1400") || await getAccountByCode(companyId, "5000"); // Inventory/Purchases

            const txLines = [];

            // 1. STOCK RECEIVED (Debit)
            if (stockAccount) {
                txLines.push({
                    account_id: stockAccount.id,
                    debit_amount: subTotal,
                    credit_amount: 0,
                    description: `Stock received - Bill #${bill_number}`
                });
            }

            // 2 & 3. INPUT GST (Debit)
            if (bill_type === 'TAX' && taxTotal > 0 && gstInputAccount) {
                if (gstType === "INTRA_STATE") {
                    const half = Math.round((taxTotal / 2) * 100) / 100;
                    const remainder = Math.round((taxTotal - half) * 100) / 100;
                    txLines.push({ account_id: gstInputAccount.id, debit_amount: half,      credit_amount: 0, description: `Input CGST - Bill #${bill_number}` });
                    txLines.push({ account_id: gstInputAccount.id, debit_amount: remainder,  credit_amount: 0, description: `Input SGST - Bill #${bill_number}` });
                } else {
                    txLines.push({ account_id: gstInputAccount.id, debit_amount: taxTotal, credit_amount: 0, description: `Input IGST - Bill #${bill_number}` });
                }
            }

            // 4. ACCOUNTS PAYABLE (Credit full amount)
            if (apAccount) {
                txLines.push({
                    account_id: apAccount.id,
                    debit_amount: 0,
                    credit_amount: netAmount,
                    description: `Accounts Payable - Bill #${bill_number}`
                });
            }

            // 5. IF PAID, RECORD PAYMENT (Debit AP, Credit Cash/Bank)
            if (paid > 0) {
                if (paymentsArray.length > 0) {
                    for (const p of paymentsArray) {
                        const pAmount = parseFloat(p.amount || 0);
                        if (pAmount <= 0) continue;
                        const pMode = (p.mode || "CASH").toUpperCase();
                        const payAcct = pMode !== "CASH"
                            ? (await getAccountByCode(companyId, "1200") || await getAccountByCode(companyId, "1000"))
                            : await getAccountByCode(companyId, "1000");
                        if (apAccount && payAcct) {
                            txLines.push({ account_id: apAccount.id,  debit_amount: pAmount, credit_amount: 0,      description: `Payment for Bill #${bill_number}` });
                            txLines.push({ account_id: payAcct.id,    debit_amount: 0,       credit_amount: pAmount, description: `Paid via ${pMode} - Bill #${bill_number}` });
                        }
                    }
                } else {
                    const payAccount = (payment_mode || "CASH").toUpperCase() !== "CASH"
                        ? (await getAccountByCode(companyId, "1200") || await getAccountByCode(companyId, "1000"))
                        : await getAccountByCode(companyId, "1000");
                    if (apAccount && payAccount) {
                        txLines.push({ account_id: apAccount.id,  debit_amount: paid, credit_amount: 0,    description: `Payment for Bill #${bill_number}` });
                        txLines.push({ account_id: payAccount.id, debit_amount: 0,    credit_amount: paid, description: `Paid via ${payment_mode || 'CASH'} - Bill #${bill_number}` });
                    }
                }
            }

            // EXECUTE ACCOUNTING — only if lines balance (debit == credit)
            if (txLines.length > 0) {
                const totalD = Math.round(txLines.reduce((s, l) => s + parseFloat(l.debit_amount || 0), 0) * 100) / 100;
                const totalC = Math.round(txLines.reduce((s, l) => s + parseFloat(l.credit_amount || 0), 0) * 100) / 100;
                if (Math.abs(totalD - totalC) <= 0.01) {
                    await createTransactionInternal(client, {
                        company_id: companyId,
                        branch_id: safeBranchId,
                        transaction_date: bill_date || new Date(),
                        reference_type: "PURCHASE_BILL",
                        reference_id: billId,
                        description: `Purchase Bill #${bill_number}`,
                        created_by: userId,
                        bill_purpose: 'real'
                    }, txLines);
                } else {
                    console.warn(`[purchase-bill] accounting skipped: debit ${totalD} ≠ credit ${totalC} (missing accounts)`);
                }
            }
            await client.query(`RELEASE SAVEPOINT sp_accounting`);
        } catch (acctErr) {
            await client.query(`ROLLBACK TO SAVEPOINT sp_accounting`);
            await client.query(`RELEASE SAVEPOINT sp_accounting`);
            console.warn(`[purchase-bill] accounting savepoint rolled back: ${acctErr.message}`);
        }

        // Write initial payment to cash/bank ledger — best-effort (tables may not exist)
        if (paid > 0) {
            await client.query(`SAVEPOINT sp_ledger_payment`);
            try {
                if (paymentsArray.length > 0) {
                    for (const p of paymentsArray) {
                        const pAmount = parseFloat(p.amount || 0);
                        if (pAmount <= 0) continue;
                        const pMode = (p.mode || 'CASH').toUpperCase();
                        if (pMode === 'BANK') {
                            await client.query(
                                `INSERT INTO bank_ledger (company_id, branch_id, source, amount, direction, bank_name, date)
                                 VALUES ($1, $2, 'PURCHASE_PAYMENT', $3, 'out', 'Main Account', $4)`,
                                [companyId, safeBranchId, pAmount, bill_date || new Date()]
                            );
                        } else {
                            await client.query(
                                `INSERT INTO cash_ledger (company_id, branch_id, source, amount, direction, date)
                                 VALUES ($1, $2, 'PURCHASE_PAYMENT', $3, 'out', $4)`,
                                [companyId, safeBranchId, pAmount, bill_date || new Date()]
                            );
                        }
                    }
                } else {
                    const pMode = (payment_mode || 'CASH').toUpperCase();
                    if (pMode === 'PROPRIETOR') {
                        // Proprietor personal account — no business ledger impact
                        await recordProprietorCapital(client, {
                            companyId, branchId: safeBranchId, userId: req.user.id, amount: paid,
                            description: `Purchase Bill #${bill_number}`,
                            referenceType: 'PURCHASE_BILL',
                        });
                    } else if (pMode === 'BANK' || pMode === 'UPI' || pMode === 'CHEQUE') {
                        await client.query(
                            `INSERT INTO bank_ledger (company_id, branch_id, source, amount, direction, bank_name, date)
                             VALUES ($1, $2, 'PURCHASE_PAYMENT', $3, 'out', $4, $5)`,
                            [companyId, safeBranchId, paid, pMode, bill_date || new Date()]
                        );
                    } else {
                        // CASH — check balance first to prevent negative cash. Uses the
                        // shared checkSufficientBalance (not an inline duplicate) so this
                        // path is covered by its advisory-lock protection against two
                        // concurrent payments both passing the check against the same
                        // pre-write balance.
                        const cashChk = await checkSufficientBalance(client, companyId, 'cash', paid);
                        if (!cashChk.sufficient) {
                            throw new Error(`Insufficient cash balance (₹${cashChk.currentBalance.toLocaleString('en-IN')}) for payment of ₹${paid.toLocaleString('en-IN')}. Use Proprietor Account or Bank Transfer instead.`);
                        }
                        await client.query(
                            `INSERT INTO cash_ledger (company_id, branch_id, source, amount, direction, date)
                             VALUES ($1, $2, 'PURCHASE_PAYMENT', $3, 'out', $4)`,
                            [companyId, safeBranchId, paid, bill_date || new Date()]
                        );
                    }
                }
                await client.query(`RELEASE SAVEPOINT sp_ledger_payment`);
            } catch (ledgerErr) {
                await client.query(`ROLLBACK TO SAVEPOINT sp_ledger_payment`);
                await client.query(`RELEASE SAVEPOINT sp_ledger_payment`);
                console.warn(`[purchase-bill] ledger payment entry skipped: ${(ledgerErr.message||'').split('\n')[0]}`);
            }
        }

        // ── Surplus stock (is_surplus=true, description-based lines) ──────────
        let surplusWarning = null;
        let surplusDebug = null;
        if (data.is_surplus) {
            surplusDebug = { linesReceived: Array.isArray(data.surplus_lines) ? data.surplus_lines.length : 0, linesWithDescription: 0, lotsCreated: [] };
            await client.query(`SAVEPOINT sp_surplus`);
            try {
                // Self-healing schema guard: schemaUpdates.js is supposed to add
                // these columns at server boot, but every statement there is
                // wrapped in a silent .catch(() => {}) — if one of those failed
                // for any reason, it fails forever with zero visibility. Ensure
                // they exist right here, right before use, so this block can
                // never be taken out by a boot-time migration that silently
                // never landed.
                await client.query(`ALTER TABLE purchase_bills ADD COLUMN IF NOT EXISTS is_surplus BOOLEAN DEFAULT false`);
                await client.query(`ALTER TABLE purchase_bills ADD COLUMN IF NOT EXISTS lot_number VARCHAR(50)`);
                await client.query(`ALTER TABLE purchase_bills ADD COLUMN IF NOT EXISTS fresh_qty INTEGER DEFAULT 0`);
                await client.query(`ALTER TABLE purchase_bills ADD COLUMN IF NOT EXISTS mistake_qty INTEGER DEFAULT 0`);
                await client.query(`ALTER TABLE purchase_bills ADD COLUMN IF NOT EXISTS transport_cost NUMERIC(10,2) DEFAULT 0`);
                await client.query(`ALTER TABLE purchase_bills ADD COLUMN IF NOT EXISTS notes TEXT`);

                // stock_lots itself was also never actually created in production
                // (same silent .catch(() => {}) boot-migration problem) — the
                // INSERT below needs both the table and, since it upserts via
                // ON CONFLICT (lot_number, company_id), the matching unique index.
                await client.query(`
                    CREATE TABLE IF NOT EXISTS stock_lots (
                        id                    SERIAL PRIMARY KEY,
                        company_id            INTEGER,
                        lot_number            VARCHAR(50) NOT NULL,
                        supplier_id           INTEGER REFERENCES suppliers(id),
                        product_id            INTEGER REFERENCES products(id),
                        purchase_date         DATE DEFAULT CURRENT_DATE,
                        fresh_qty_purchased   INTEGER DEFAULT 0,
                        mistake_qty_purchased INTEGER DEFAULT 0,
                        fresh_purchase_rate   NUMERIC(10,2) DEFAULT 0,
                        mistake_purchase_rate NUMERIC(10,2) DEFAULT 0,
                        fresh_purchase_cost   NUMERIC(12,2) DEFAULT 0,
                        mistake_purchase_cost NUMERIC(12,2) DEFAULT 0,
                        total_purchase_cost   NUMERIC(12,2) DEFAULT 0,
                        transport_cost        NUMERIC(10,2) DEFAULT 0,
                        fresh_qty_current     INTEGER DEFAULT 0,
                        mistake_qty_current   INTEGER DEFAULT 0,
                        repaired_qty          INTEGER DEFAULT 0,
                        rejected_qty          INTEGER DEFAULT 0,
                        sold_fresh_qty        INTEGER DEFAULT 0,
                        sold_mistake_qty      INTEGER DEFAULT 0,
                        total_repair_cost     NUMERIC(12,2) DEFAULT 0,
                        status                VARCHAR(30) DEFAULT 'received',
                        notes                 TEXT,
                        is_deleted            BOOLEAN DEFAULT false,
                        created_at            TIMESTAMP DEFAULT NOW(),
                        updated_at            TIMESTAMP DEFAULT NOW()
                    )
                `);
                await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS stock_lots_lot_number_company_idx ON stock_lots(lot_number, company_id)`);

                // The real `inventory` table (schemaUpdates.js:204) predates the
                // lot/stock_type model and was defined with product_id NOT NULL —
                // stock_type/lot_id/avg_cost/total_cost were meant to be added by
                // later ALTERs (also silently .catch'd, same failure class as
                // above). The surplus insert stores description-only lines with
                // product_id=NULL, which the original NOT NULL would reject even
                // once the columns exist — so also relax that constraint here.
                await client.query(`ALTER TABLE inventory ADD COLUMN IF NOT EXISTS stock_type VARCHAR(30) DEFAULT 'fresh'`);
                await client.query(`ALTER TABLE inventory ADD COLUMN IF NOT EXISTS lot_id INTEGER`);
                await client.query(`ALTER TABLE inventory ADD COLUMN IF NOT EXISTS avg_cost NUMERIC(10,2) DEFAULT 0`);
                await client.query(`ALTER TABLE inventory ADD COLUMN IF NOT EXISTS total_cost NUMERIC(12,2) DEFAULT 0`);
                // quantity (the per-lot/stock-type qty column already used by
                // inventoryRoutes.js elsewhere) was never in schemaUpdates.js's
                // ALTER list at all — same class of gap, different column.
                await client.query(`ALTER TABLE inventory ADD COLUMN IF NOT EXISTS quantity NUMERIC(12,2) DEFAULT 0`);
                await client.query(`ALTER TABLE inventory ALTER COLUMN product_id DROP NOT NULL`);

                const transport  = parseFloat(data.transport_cost) || 0;
                const lotNum     = (data.lot_number || '').trim();

                const lines      = Array.isArray(data.surplus_lines) ? data.surplus_lines : [];

                // Aggregate totals for purchase_bills columns
                const totalFreshQty   = lines.reduce((s, l) => s + (parseFloat(l.fresh_qty)   || 0), 0);
                const totalMistakeQty = lines.reduce((s, l) => s + (parseFloat(l.mistake_qty) || 0), 0);
                const notesStr        = lines.map(l => l.description).filter(Boolean).join(' | ');
                surplusDebug.totalFreshQty = totalFreshQty;
                surplusDebug.totalMistakeQty = totalMistakeQty;
                surplusDebug.lotNumber = lotNum || null;

                const billUpdateRes = await client.query(
                    `UPDATE purchase_bills SET is_surplus=true, lot_number=$1, fresh_qty=$2, mistake_qty=$3, transport_cost=$4, notes=$5 WHERE id=$6 RETURNING is_surplus, fresh_qty, mistake_qty`,
                    [lotNum || null, totalFreshQty, totalMistakeQty, transport, notesStr || null, billId]
                );
                surplusDebug.billRowAfterUpdate = billUpdateRes.rows[0] || null;

                const totalPcs = totalFreshQty + totalMistakeQty;

                for (const line of lines) {
                    const desc       = (line.description || '').trim();
                    if (!desc) continue;
                    surplusDebug.linesWithDescription++;
                    const freshQty   = parseFloat(line.fresh_qty)   || 0;
                    const freshRate  = parseFloat(line.fresh_rate)  || 0;
                    const mistakeQty = parseFloat(line.mistake_qty) || 0;
                    const mistakeRate= parseFloat(line.mistake_rate)|| 0;
                    const freshCost  = parseFloat(line.fresh_amount)   || freshQty   * freshRate;
                    const mistakeCost= parseFloat(line.mistake_amount) || mistakeQty * mistakeRate;

                    // Pro-rate transport by this line's piece count vs total lot pieces
                    const linePcs       = freshQty + mistakeQty;
                    const lineTransport = totalPcs > 0 ? transport * (linePcs / totalPcs) : 0;

                    // Resolve or create a real catalog product for this line. Surplus
                    // lines used to stay product_id=NULL forever — invisible on the
                    // Product List and undeductible from an Invoice, since both only
                    // ever read products/branch_inventory, never this lot system.
                    // Exact-name match reuses an existing product; no match creates
                    // one flagged pending_review=true. Purchase Team never sets
                    // category/age_group — every new product lands in the
                    // Segregation Team's queue (category='Other' until they set it)
                    // regardless of fresh or mistake origin. from_mistake_stock is
                    // purely informational there, prompting Convert Mistake first.
                    const isMistakeLine = mistakeQty > 0 && freshQty === 0;

                    let lineProductId = null;
                    try {
                        const existingProduct = await client.query(
                            `SELECT id FROM products WHERE company_id = $1 AND LOWER(name) = LOWER($2) AND is_deleted = false LIMIT 1`,
                            [companyId, desc]
                        );
                        if (existingProduct.rows[0]) {
                            lineProductId = existingProduct.rows[0].id;
                            await client.query(`UPDATE products SET cost_price = $1 WHERE id = $2`, [freshRate || mistakeRate || 0, lineProductId]);
                        } else {
                            const createdProduct = await client.query(`
                                INSERT INTO products (company_id, name, unit, selling_price, cost_price, opening_stock, current_stock, category, is_active, is_deleted, pending_review, from_mistake_stock, supplier_name)
                                VALUES ($1, $2, 'pcs', 0, $3, 0, 0, 'Other', 1, false, true, $4, $5)
                                RETURNING id
                            `, [companyId, desc, freshRate || mistakeRate || 0, isMistakeLine, supplierRes.rows[0]?.name || supplier_name || null]);
                            lineProductId = createdProduct.rows[0].id;
                        }
                    } catch (linkErr) {
                        console.warn(`[surplus-product-link] failed for "${desc}": ${linkErr.message}`);
                    }

                    // Upsert lot in stock_lots with NULL product_id (description-only)
                    const lotRes = await client.query(`
                        INSERT INTO stock_lots
                            (company_id, lot_number, supplier_id, product_id, purchase_date,
                             fresh_qty_purchased, mistake_qty_purchased, total_purchase_cost,
                             fresh_qty_current, mistake_qty_current, transport_cost, status)
                        VALUES ($1,$2,$3,NULL,CURRENT_DATE,$4,$5,$6,$4,$5,$7,'received')
                        ON CONFLICT (lot_number, company_id) DO UPDATE SET
                            fresh_qty_purchased   = stock_lots.fresh_qty_purchased   + $4,
                            mistake_qty_purchased = stock_lots.mistake_qty_purchased + $5,
                            total_purchase_cost   = stock_lots.total_purchase_cost   + $6,
                            fresh_qty_current     = stock_lots.fresh_qty_current     + $4,
                            mistake_qty_current   = stock_lots.mistake_qty_current   + $5,
                            updated_at            = NOW()
                        RETURNING id
                    `, [companyId, lotNum, safeSupplierId, freshQty, mistakeQty,
                        freshCost + mistakeCost + lineTransport, lineTransport]);
                    const lotId = lotRes.rows[0].id;
                    surplusDebug.lotsCreated.push({ description: desc, freshQty, mistakeQty, lotId });

                    if (freshQty > 0) {
                        const freshTotal = freshCost + (lineTransport * freshQty / Math.max(linePcs, 1));
                        await addSurplusInventory(client, {
                            companyId, productId: lineProductId, branchId: safeBranchId, lotId,
                            stockType: 'fresh', qty: freshQty, totalCost: freshTotal,
                        });
                    }

                    if (mistakeQty > 0) {
                        const mistakeTotal = mistakeCost + (lineTransport * mistakeQty / Math.max(linePcs, 1));
                        await addSurplusInventory(client, {
                            companyId, productId: lineProductId, branchId: safeBranchId, lotId,
                            stockType: 'mistake', qty: mistakeQty, totalCost: mistakeTotal,
                        });
                    }

                    // Credit the REAL stock cache — branch_inventory/products.current_stock
                    // combine fresh+mistake into one sellable total, same convention the
                    // Add Stock modal already uses. This is what makes the purchase
                    // actually show on the Product List and be deductible from a sale.
                    if (lineProductId && linePcs > 0) {
                        await client.query(`SAVEPOINT sp_surplus_stock`);
                        try {
                            await addStock(client, {
                                companyId, branchId: safeBranchId, productId: lineProductId, qty: linePcs,
                                movementType: 'PURCHASE_IN',
                                referenceType: 'purchase_bill', referenceId: billId,
                                note: `Surplus purchase — lot ${lotNum || 'N/A'}: ${freshQty} fresh + ${mistakeQty} mistake`,
                            });
                            await client.query(`RELEASE SAVEPOINT sp_surplus_stock`);
                        } catch (stockErr) {
                            await client.query(`ROLLBACK TO SAVEPOINT sp_surplus_stock`);
                            await client.query(`RELEASE SAVEPOINT sp_surplus_stock`);
                            console.warn(`[surplus-stock] failed to credit branch_inventory for "${desc}": ${stockErr.message}`);
                        }
                    }

                    // Ledger entries
                    await client.query(`SAVEPOINT sp_surplus_ledger_${lotId}`);
                    try {
                        if (freshCost > 0) {
                            await client.query(
                                `INSERT INTO ledger_entries (company_id, account_name, debit, credit, description, reference_type, transaction_date)
                                 VALUES ($1,'Inventory - Fresh Stock',$2,0,$3,'stock_purchase',CURRENT_DATE)`,
                                [companyId, freshCost, `Fresh: ${desc} — ${freshQty}pcs @ ₹${freshRate} — lot ${lotNum}`]
                            );
                        }
                        if (mistakeCost > 0) {
                            await client.query(
                                `INSERT INTO ledger_entries (company_id, account_name, debit, credit, description, reference_type, transaction_date)
                                 VALUES ($1,'Inventory - Mistake Stock',$2,0,$3,'stock_purchase',CURRENT_DATE)`,
                                [companyId, mistakeCost, `Mistake: ${desc} — ${mistakeQty}pcs @ ₹${mistakeRate} — lot ${lotNum}`]
                            );
                        }
                        if ((freshCost + mistakeCost) > 0) {
                            await client.query(
                                `INSERT INTO ledger_entries (company_id, account_name, debit, credit, description, reference_type, transaction_date)
                                 VALUES ($1,'Supplier Payable',0,$2,$3,'stock_purchase',CURRENT_DATE)`,
                                [companyId, freshCost + mistakeCost, `Surplus purchase ${lotNum} — ${desc}`]
                            );
                        }
                        await client.query(`RELEASE SAVEPOINT sp_surplus_ledger_${lotId}`);
                    } catch (le) {
                        await client.query(`ROLLBACK TO SAVEPOINT sp_surplus_ledger_${lotId}`);
                        await client.query(`RELEASE SAVEPOINT sp_surplus_ledger_${lotId}`);
                        console.warn(`[surplus-ledger] skipped line "${desc}": ${le.message}`);
                    }

                    // Auto-create a Product Journey batch for this surplus line —
                    // these lines are description-only (no catalog product_id),
                    // so the journey's product_name is the typed description.
                    // Unlike regular items, surplus lines already carry real
                    // fresh/mistake quantities, so both are recorded as-is.
                    await client.query(`SAVEPOINT sp_journey_surplus`);
                    try {
                        const blendedRate = linePcs > 0 ? (freshCost + mistakeCost) / linePcs : 0;
                        await createJourneyForPurchase(client, {
                            companyId, userId: safeUserId,
                            product_id: lineProductId, product_name: desc,
                            purchase_bill_id: billId,
                            supplier_id: safeSupplierId, supplier_name: supplierRes.rows[0]?.name || supplier_name || null,
                            purchase_date: bill_date || new Date().toISOString().split("T")[0],
                            purchase_rate: blendedRate,
                            total_purchased: linePcs, fresh_purchased: freshQty, mistake_purchased: mistakeQty,
                            branch_id: safeBranchId,
                            notes: lotNum ? `Lot ${lotNum}` : null,
                        });
                        await client.query(`RELEASE SAVEPOINT sp_journey_surplus`);
                    } catch (journeyErr) {
                        await client.query(`ROLLBACK TO SAVEPOINT sp_journey_surplus`);
                        await client.query(`RELEASE SAVEPOINT sp_journey_surplus`);
                        console.warn(`[purchase-bill] surplus journey creation skipped for "${desc}": ${journeyErr.message}`);
                    }
                }

                await client.query(`RELEASE SAVEPOINT sp_surplus`);
            } catch (surplusErr) {
                await client.query(`ROLLBACK TO SAVEPOINT sp_surplus`);
                await client.query(`RELEASE SAVEPOINT sp_surplus`);
                console.warn(`[purchase-bill] surplus inventory skipped: ${surplusErr.message}`);
                surplusWarning = `Bill saved, but stock/inventory could not be posted: ${surplusErr.message}. Use "+ Add Items" on the bill to fix this.`;
                surplusDebug.error = surplusErr.message;
            }
        }

        await client.query("COMMIT");
        console.log(`[purchase-bill] ✅ COMMIT success — billId=${billId} items=${processedItems.length} productsCreated=${productsCreated} inventoryUpdated=${inventoryUpdated}`);
        res.status(201).json({
            success: true,
            id: billId,
            purchase_number: purchaseNumber,
            total: netAmount,
            balance,
            status,
            items_saved: processedItems.length,
            products_created: productsCreated,
            inventory_updated: inventoryUpdated,
            ...(surplusWarning ? { warning: surplusWarning } : {}),
            ...(surplusDebug ? { surplus_debug: surplusDebug } : {})
        });

        // ── Non-blocking post-commit notifications ─────────────────────────
        const sName = supplierRes.rows[0]?.name || supplier_name || 'Unknown';

        // 1. N8N webhook
        triggerN8N('erp-alert', {
            event_type:    'purchase_received',
            supplier_name: sName,
            amount:        netAmount,
            bill_number:   purchaseNumber,
            items_count:   Array.isArray(items) ? items.length : 0,
        });

        // 2. WhatsApp to owner
        const { notifyOwner, sendWhatsApp: _wa } = await import('../utils/whatsapp.js');
        await notifyOwner(
`🛒 Purchase Received!

Supplier: ${sName}
Bill No:  ${purchaseNumber}
Amount:   ₹${Number(netAmount).toLocaleString('en-IN', { minimumFractionDigits: 2 })}
Items:    ${Array.isArray(items) ? items.length : 0} products
Date:     ${new Date().toLocaleDateString('en-IN')}`);

        // 3. Low-stock alerts (check after every purchase)
        try {
            const lowStock = await db.pgAll(`
                SELECT p.name, i.quantity, p.min_stock_level,
                       b.name as branch_name
                FROM inventory i
                JOIN products  p ON p.id = i.product_id
                JOIN branches  b ON b.id = i.branch_id
                WHERE i.company_id = $1
                  AND p.min_stock_level > 0
                  AND i.quantity <= p.min_stock_level
            `, [companyId]);

            for (const item of lowStock) {
                await notifyOwner(
`⚠️ LOW STOCK ALERT!

Product: ${item.name}
Current: ${item.quantity} units
Minimum: ${item.min_stock_level} units
Branch:  ${item.branch_name}

Please restock immediately!`);
            }
        } catch (lsErr) {
            console.warn('[low-stock check]', lsErr.message);
        }
    } catch (err) {
        if (client) await client.query("ROLLBACK");
        console.error("Purchase creation error:", err);
        res.status(500).json({ error: "Failed to create purchase bill: " + err.message });
    } finally {
        if (client) client.release();
    }
});

// ─────────────────────────────────────────────────────────
// HELPER — write one payment split to cash/bank ledger + accounting journal
// ─────────────────────────────────────────────────────────
async function recordPaymentSplit(client, { companyId, branchId, billId, billNumber, billPurpose, userId, payment_date, mode, amount, reference, apAccount }) {
    const pMode = (mode || "CASH").toUpperCase();

    if (pMode === "PROPRIETOR") {
        // Proprietor pays from personal account — no business ledger impact
        await recordProprietorCapital(client, {
            companyId, branchId, userId, amount,
            description: `Purchase Bill #${billNumber}`,
            referenceType: 'PURCHASE_BILL',
        });
    } else if (pMode === "CASH") {
        // Check available cash before deducting — via the shared, lock-protected
        // checkSufficientBalance (not an inline duplicate of the same query).
        const cashChk = await checkSufficientBalance(client, companyId, 'cash', amount);
        if (!cashChk.sufficient) {
            throw new Error(`Insufficient cash balance (₹${cashChk.currentBalance.toLocaleString('en-IN')}) for payment of ₹${amount.toLocaleString('en-IN')}. Use Proprietor Account or Bank Transfer instead.`);
        }
        await client.query(
            `INSERT INTO cash_ledger (company_id, branch_id, source, amount, direction, date)
             VALUES ($1,$2,'BILL_PAYMENT',$3,'out',$4)`,
            [companyId, branchId, amount, payment_date || new Date()]
        );
    } else {
        await client.query(
            `INSERT INTO bank_ledger (company_id, branch_id, source, amount, direction, bank_name, transaction_id, date)
             VALUES ($1,$2,'BILL_PAYMENT',$3,'out',$4,$5,$6)`,
            [companyId, branchId, amount, pMode,
             reference || `BPAY-${billId}-${Date.now()}`,
             payment_date || new Date()]
        );
    }

    if (apAccount) {
        const isBank = pMode !== "CASH" && pMode !== "PROPRIETOR";
        const payAccount = isBank
            ? (await getAccountByCode(companyId, "1200") || await getAccountByCode(companyId, "1000"))
            : await getAccountByCode(companyId, "1000");

        if (payAccount) {
            await createTransactionInternal(client, {
                company_id:       companyId,
                branch_id:        branchId,
                transaction_date: payment_date || new Date(),
                reference_type:   "PURCHASE_BILL",
                reference_id:     Number(billId),
                description:      `Payment (${pMode}) for Bill #${billNumber}`,
                created_by:       userId,
                bill_purpose:     billPurpose || 'real',
                amount
            }, [
                { account_id: apAccount.id,  debit_amount: amount, credit_amount: 0,      description: `AP Payment (${pMode}) - Bill #${billNumber}` },
                { account_id: payAccount.id, debit_amount: 0,      credit_amount: amount, description: `${isBank ? 'Bank' : 'Cash'} - Bill #${billNumber}` }
            ]);
        }
    }
}

// ─────────────────────────────────────────────────────────
// PAY FOR BILL  (supports both single and split payments)
//
// Request body:
//   Single:  { amount, payment_mode, payment_date, reference }
//   Split:   { payments: [{mode, amount, reference}], payment_date }
// ─────────────────────────────────────────────────────────
router.patch("/:id/pay", authMiddleware, async (req, res) => {
    const { id }    = req.params;
    const companyId = req.user.active_company_id;
    const { payment_date, payments: rawPayments, amount, payment_mode } = req.body;

    // Normalise to an array of {mode, amount, reference}
    let splits = Array.isArray(rawPayments) && rawPayments.length > 0
        ? rawPayments.filter(p => parseFloat(p.amount || 0) > 0)
        : [{ mode: payment_mode || "CASH", amount: Number(amount || 0), reference: req.body.reference || null }];

    const totalAmount = Math.round(splits.reduce((s, p) => s + parseFloat(p.amount || 0), 0) * 100) / 100;
    if (totalAmount <= 0) return res.status(400).json({ error: "Payment amount must be greater than 0" });

    let client;
    try {
        client = await db.getClient();
        await client.query("BEGIN");

        const bill = await client.query(
            `SELECT * FROM purchase_bills WHERE id = $1 AND company_id = $2 FOR UPDATE`,
            [id, companyId]
        );
        if (!bill.rows[0]) throw new Error("Bill not found");

        const b = bill.rows[0];
        if (totalAmount > Number(b.balance_amount) + 0.01) {
            throw new Error(`Payment ₹${totalAmount} exceeds outstanding balance ₹${b.balance_amount}`);
        }

        const newPaid    = Math.round((Number(b.paid_amount) + totalAmount) * 100) / 100;
        const newBalance = Math.max(0, Math.round((Number(b.total_amount) - newPaid) * 100) / 100);
        const newStatus  = newBalance <= 0 ? "PAID" : "PARTIAL";

        await client.query(
            `UPDATE purchase_bills SET paid_amount=$1, balance_amount=$2, status=$3 WHERE id=$4`,
            [newPaid, newBalance, newStatus, id]
        );

        if (b.supplier_id) {
            await client.query(
                `UPDATE suppliers SET current_balance = GREATEST(0, current_balance - $1) WHERE id = $2`,
                [totalAmount, b.supplier_id]
            );
        }

        const apAccount = await getAccountByCode(companyId, "2000");

        for (const split of splits) {
            const splitAmt = Math.round(parseFloat(split.amount || 0) * 100) / 100;
            if (splitAmt <= 0) continue;
            await recordPaymentSplit(client, {
                companyId, branchId: b.branch_id || 1,
                billId: id, billNumber: b.bill_number,
                billPurpose: b.bill_purpose,
                userId: req.user.id,
                payment_date, mode: split.mode,
                amount: splitAmt, reference: split.reference,
                apAccount
            });
            console.log(`✅ Split payment (${split.mode}) ₹${splitAmt} → Bill #${b.bill_number}`);
        }

        await client.query("COMMIT");
        res.json({ success: true, message: "Payment recorded", newPaid, newBalance, newStatus, splits: splits.length });
    } catch (err) {
        if (client) { try { await client.query("ROLLBACK"); } catch (_) {} }
        res.status(500).json({ error: err.message || "Payment failed" });
    } finally {
        if (client) client.release();
    }
});

// ─────────────────────────────────────────────────────────
// POST /:id/payment — accepts same body as PATCH /:id/pay
// Normalises `mode` → `payment_mode` for backwards compatibility.
// ─────────────────────────────────────────────────────────
router.post("/:id/payment", authMiddleware, restrictTeamRole(["purchase_team"]), async (req, res) => {
    // Normalise legacy field name
    if (req.body.mode && !req.body.payment_mode) req.body.payment_mode = req.body.mode;
    // Re-use the shared PATCH handler implementation by making an identical call
    const { id }    = req.params;
    const companyId = req.user.active_company_id;
    const { payment_date, payments: rawPayments, amount, payment_mode } = req.body;

    let splits = Array.isArray(rawPayments) && rawPayments.length > 0
        ? rawPayments.filter(p => parseFloat(p.amount || 0) > 0)
        : [{ mode: payment_mode || "CASH", amount: Number(amount || 0), reference: req.body.reference || null }];

    const totalAmount = Math.round(splits.reduce((s, p) => s + parseFloat(p.amount || 0), 0) * 100) / 100;
    if (totalAmount <= 0) return res.status(400).json({ error: "Payment amount must be greater than 0" });

    let client;
    try {
        client = await db.getClient();
        await client.query("BEGIN");

        const bill = await client.query(
            `SELECT * FROM purchase_bills WHERE id = $1 AND company_id = $2 FOR UPDATE`,
            [id, companyId]
        );
        if (!bill.rows[0]) throw new Error("Bill not found");

        const b = bill.rows[0];
        if (totalAmount > Number(b.balance_amount) + 0.01) {
            throw new Error(`Payment ₹${totalAmount} exceeds outstanding balance ₹${b.balance_amount}`);
        }

        const newPaid    = Math.round((Number(b.paid_amount) + totalAmount) * 100) / 100;
        const newBalance = Math.max(0, Math.round((Number(b.total_amount) - newPaid) * 100) / 100);
        const newStatus  = newBalance <= 0 ? "PAID" : "PARTIAL";

        await client.query(
            `UPDATE purchase_bills SET paid_amount=$1, balance_amount=$2, status=$3 WHERE id=$4`,
            [newPaid, newBalance, newStatus, id]
        );
        if (b.supplier_id) {
            await client.query(
                `UPDATE suppliers SET current_balance = GREATEST(0, current_balance - $1) WHERE id = $2`,
                [totalAmount, b.supplier_id]
            );
        }

        const apAccount = await getAccountByCode(companyId, "2000");
        for (const split of splits) {
            const splitAmt = Math.round(parseFloat(split.amount || 0) * 100) / 100;
            if (splitAmt <= 0) continue;
            await recordPaymentSplit(client, {
                companyId, branchId: b.branch_id || 1,
                billId: id, billNumber: b.bill_number,
                billPurpose: b.bill_purpose, userId: req.user.id,
                payment_date, mode: split.mode, amount: splitAmt,
                reference: split.reference, apAccount
            });
        }

        await client.query("COMMIT");
        res.json({ success: true, message: "Payment recorded", newPaid, newBalance, newStatus, splits: splits.length });
    } catch (err) {
        if (client) { try { await client.query("ROLLBACK"); } catch (_) {} }
        res.status(500).json({ error: err.message || "Payment failed" });
    } finally {
        if (client) client.release();
    }
});

// ─────────────────────────────────────────────────────────
// EDIT BILL — metadata only (supplier, bill number, date, type, notes).
//
// Deliberately does NOT touch items/expenses/surplus_lines, discount_amount,
// paid_amount, total_amount, or status: creating a bill posts to
// branch_inventory + inventory_movements (product bills), stock_lots +
// Product Journeys (surplus bills), and the accounting ledger (Supplier
// Payable, cash/bank, discount accounts) — recomputing any of those safely
// on edit means reversing and re-applying every one of those postings,
// which risks silent stock/ledger drift far more than it's worth for what
// is usually just "I typed the bill number wrong" or "wrong date". Record
// additional payments via POST/PATCH /:id/pay instead, which already
// posts a correct, ledger-balanced entry.
// ─────────────────────────────────────────────────────────
router.put("/:id", authMiddleware, restrictTeamRole(["purchase_team"]), async (req, res) => {
    const id = Number(req.params.id);
    const companyId = req.user.active_company_id;
    const { supplier_id, bill_number, bill_date, bill_type, notes } = req.body;
    try {
        const old = await db.pgGet(
            `SELECT * FROM purchase_bills WHERE id = $1 AND company_id = $2 AND COALESCE(is_deleted, false) = false`,
            [id, companyId]
        );
        if (!old) return res.status(404).json({ error: "Bill not found" });

        const finalBillNumber = (bill_number && bill_number.trim()) ? bill_number.trim().toUpperCase() : old.bill_number;
        if (finalBillNumber !== old.bill_number) {
            const dup = await db.pgGet(
                `SELECT id FROM purchase_bills WHERE bill_number = $1 AND company_id = $2 AND id <> $3 AND COALESCE(is_deleted, false) = false`,
                [finalBillNumber, companyId, id]
            );
            if (dup) return res.status(409).json({ error: `Bill number "${finalBillNumber}" is already used by bill #${dup.id}.` });
        }

        let finalSupplierId = old.supplier_id;
        let supplierName = old.supplier_name;
        if (supplier_id !== undefined && sanitizeInt(supplier_id) && sanitizeInt(supplier_id) !== old.supplier_id) {
            const s = await db.pgGet(`SELECT name FROM suppliers WHERE id = $1 AND company_id = $2`, [sanitizeInt(supplier_id), companyId]);
            if (!s) return res.status(400).json({ error: "Selected supplier not found" });
            finalSupplierId = sanitizeInt(supplier_id);
            supplierName = s.name;
        }

        await db.pgRun(
            `UPDATE purchase_bills SET
                supplier_id = $1, supplier_name = $2, bill_number = $3,
                bill_date = COALESCE($4::date, bill_date),
                bill_type = COALESCE($5, bill_type),
                notes = COALESCE($6, notes),
                updated_at = NOW()
             WHERE id = $7 AND company_id = $8`,
            [finalSupplierId, supplierName, finalBillNumber, bill_date || null, bill_type || null, notes ?? null, id, companyId]
        );
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message || "Failed to update bill" });
    }
});

// ─────────────────────────────────────────────────────────
// ARCHIVE BILL (SOFT DELETE)
// ─────────────────────────────────────────────────────────
router.patch("/:id/archive", authMiddleware, async (req, res) => {
    const companyId = req.user.active_company_id;
    try {
        const bill = await db.pgGet(
            `SELECT supplier_id, balance_amount, is_deleted FROM purchase_bills WHERE id = $1 AND company_id = $2`,
            [req.params.id, companyId]
        );
        if (!bill) return res.status(404).json({ error: "Bill not found" });

        await db.pgRun(
            `UPDATE purchase_bills SET is_deleted = true, deleted_at = NOW() WHERE id = $1 AND company_id = $2`,
            [req.params.id, companyId]
        );

        // Archiving previously left the supplier's running current_balance
        // permanently inflated by this bill's unpaid amount forever, since
        // nothing ever reversed the += done at creation. Only do this once —
        // if the bill was already archived, its balance was already reversed.
        if (!bill.is_deleted && bill.supplier_id && parseFloat(bill.balance_amount) > 0) {
            await db.pgRun(
                `UPDATE suppliers SET current_balance = GREATEST(0, COALESCE(current_balance,0) - $1) WHERE id = $2`,
                [parseFloat(bill.balance_amount), bill.supplier_id]
            ).catch((e) => console.warn("[purchase-bill archive] supplier balance reversal skipped:", e.message));
        }

        res.json({ success: true, message: "Bill archived" });
    } catch (err) {
        res.status(500).json({ error: "Archive failed" });
    }
});

// ─────────────────────────────────────────────────────────
// PURCHASE RETURNS (Debit Notes to Supplier)
// ─────────────────────────────────────────────────────────

// Ensure purchase_returns table exists
async function ensurePurchaseReturnsTable() {
    await db.pgRun(`
        CREATE TABLE IF NOT EXISTS purchase_returns (
            id               SERIAL PRIMARY KEY,
            company_id       INTEGER NOT NULL,
            branch_id        INTEGER DEFAULT 1,
            return_number    VARCHAR(50),
            original_bill_id INTEGER REFERENCES purchase_bills(id) ON DELETE SET NULL,
            supplier_id      INTEGER,
            supplier_name    VARCHAR(255),
            return_date      DATE NOT NULL DEFAULT CURRENT_DATE,
            items            JSONB NOT NULL DEFAULT '[]',
            total_amount     NUMERIC(14,2) NOT NULL DEFAULT 0,
            notes            TEXT,
            created_by       INTEGER,
            created_at       TIMESTAMP DEFAULT NOW()
        )
    `).catch(() => {});
}

// GET /purchase-bills/returns — list all purchase returns for this company
router.get("/returns/list", authMiddleware, async (req, res) => {
    await ensurePurchaseReturnsTable();
    const companyId = req.user.active_company_id;
    try {
        const rows = await db.pgAll(`
            SELECT pr.*, pb.bill_number AS original_bill_number
            FROM purchase_returns pr
            LEFT JOIN purchase_bills pb ON pb.id = pr.original_bill_id
            WHERE pr.company_id = $1
            ORDER BY pr.return_date DESC, pr.id DESC
        `, [companyId]);
        res.json(rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// POST /purchase-bills/returns — record a return to supplier
router.post("/returns", authMiddleware, restrictTeamRole(["purchase_team"]), async (req, res) => {
    await ensurePurchaseReturnsTable();
    const companyId = sanitizeInt(req.user.active_company_id);
    const branchId  = sanitizeInt(req.user.branch_id) || 1;

    const { original_bill_id, supplier_id, supplier_name, return_date, items, notes } = req.body;

    if (!Array.isArray(items) || items.length === 0) {
        return res.status(400).json({ error: 'At least one return item is required' });
    }

    const processedItems = items.map(i => ({
        product_id:  i.product_id || null,
        description: i.description || 'Returned item',
        qty:         Number(i.qty) || 0,
        rate:        Number(i.rate) || 0,
        total:       (Number(i.qty) || 0) * (Number(i.rate) || 0),
    }));

    const totalAmt = processedItems.reduce((s, i) => s + i.total, 0);
    if (totalAmt <= 0) return res.status(400).json({ error: 'Return amount must be > 0' });

    const rDate = return_date || new Date().toISOString().split('T')[0];

    let client;
    try {
        client = await db.getClient();
        await client.query('BEGIN');

        // Generate return number
        const countRow = await client.query(
            `SELECT COUNT(*) AS cnt FROM purchase_returns WHERE company_id = $1`, [companyId]
        );
        const retNum = `DN-${String(parseInt(countRow.rows[0].cnt) + 1).padStart(4, '0')}`;

        // Insert purchase return record
        const retRow = await client.query(
            `INSERT INTO purchase_returns
                (company_id, branch_id, return_number, original_bill_id, supplier_id, supplier_name, return_date, items, total_amount, notes, created_by)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
            [companyId, branchId, retNum, original_bill_id || null, supplier_id || null,
             supplier_name || null, rDate, JSON.stringify(processedItems), totalAmt, notes || null, req.user.id]
        );
        const record = retRow.rows[0];

        // Deduct returned items from branch_inventory (they're going back to supplier)
        for (const item of processedItems) {
            if (item.product_id && item.qty > 0) {
                await client.query(
                    `UPDATE branch_inventory
                     SET current_stock = GREATEST(0, current_stock - $1), last_updated = NOW()
                     WHERE company_id = $2 AND branch_id = $3 AND product_id = $4`,
                    [item.qty, companyId, branchId, item.product_id]
                );
            }
        }

        // Ledger: reduce what we owe the supplier (debit the supplier payable)
        await client.query(
            `INSERT INTO bank_ledger (company_id, branch_id, source, amount, direction, bank_name, date)
             VALUES ($1,$2,'PURCHASE_RETURN',$3,'in','Supplier Debit Note',$4)`,
            [companyId, branchId, totalAmt, rDate]
        ).catch(() => {}); // non-fatal

        await client.query('COMMIT');
        res.status(201).json({ success: true, return: record });
    } catch (err) {
        if (client) await client.query('ROLLBACK');
        console.error('[purchase-return]', err.message);
        res.status(500).json({ error: err.message });
    } finally {
        if (client) client.release();
    }
});

export default router;
