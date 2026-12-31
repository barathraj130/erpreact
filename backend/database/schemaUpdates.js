// backend/database/schemaUpdates.js
import * as db from "./pg.js";
import { ensureReportSchema } from './reportSchema.js';
import { seedPermissionModules, seedPermissionTemplates } from "../config/permissionModulesSeed.js";

export const runSchemaUpdates = async () => {
    console.log("🚀 Running Schema Updates...");

    // ── Delivery Orders ───────────────────────────────────────────────────────
    await db.query(`
        CREATE TABLE IF NOT EXISTS delivery_orders (
            id                   SERIAL PRIMARY KEY,
            company_id           INTEGER NOT NULL,
            customer_id          INTEGER,
            order_number         VARCHAR(50) NOT NULL,
            order_date           DATE NOT NULL,
            status               VARCHAR(20) DEFAULT 'draft',
            converted_invoice_id INTEGER,
            converted_at         TIMESTAMP,
            created_at           TIMESTAMP DEFAULT NOW(),
            updated_at           TIMESTAMP DEFAULT NOW()
        )
    `).catch(e => console.warn("[schemaUpdates]", e.message));

    await db.query(`
        CREATE TABLE IF NOT EXISTS delivery_order_items (
            id                   SERIAL PRIMARY KEY,
            delivery_order_id    INTEGER NOT NULL REFERENCES delivery_orders(id) ON DELETE CASCADE,
            product_id           INTEGER,
            product_name         VARCHAR(255),
            bundle_lines         JSONB DEFAULT '[]',
            total_bundles        INTEGER DEFAULT 0,
            total_pieces         INTEGER DEFAULT 0,
            is_confirmed         BOOLEAN DEFAULT false,
            is_cancelled         BOOLEAN DEFAULT false,
            confirmed_at         TIMESTAMP,
            created_at           TIMESTAMP DEFAULT NOW()
        )
    `).catch(e => console.warn("[schemaUpdates]", e.message));

    // Free-text customer name for delivery orders created by staff who can
    // suggest a customer but not create one outright — the order saves with
    // customer_id NULL and this name instead, shown through to Edit and to
    // Create Invoice so an admin can link/create the real customer at bill time.
    await db.query(`
        ALTER TABLE delivery_orders ADD COLUMN IF NOT EXISTS customer_name VARCHAR(255);
    `).catch(e => console.warn("[schemaUpdates]", e.message));

    // ── Critical standalone migrations (each isolated — never blocks others) ──
    // customer_points table — required by pointsService / invoiceRoutes
    await db.query(`
        CREATE TABLE IF NOT EXISTS customer_points (
            id               SERIAL PRIMARY KEY,
            customer_id      INTEGER NOT NULL,
            transaction_type VARCHAR(20) NOT NULL,
            points           INTEGER NOT NULL,
            reference_id     INTEGER,
            description      TEXT,
            balance_after    INTEGER NOT NULL DEFAULT 0,
            expires_at       TIMESTAMP,
            created_at       TIMESTAMP DEFAULT NOW()
        )
    `).catch(e => console.warn("[schemaUpdates]", e.message));

    // invoice_id on cash/bank ledger — enables cleanup when an invoice is deleted
    await db.query(`ALTER TABLE cash_ledger ADD COLUMN IF NOT EXISTS invoice_id INTEGER`).catch(e => console.warn("[schemaUpdates]", e.message));
    await db.query(`ALTER TABLE bank_ledger ADD COLUMN IF NOT EXISTS invoice_id INTEGER`).catch(e => console.warn("[schemaUpdates]", e.message));

    // ── One-time cleanup: remove excess orphaned payment entries ──────────────
    // Problem: when an invoice is deleted its invoice_payments are removed but
    // the cash/bank ledger rows (created before invoice_id was tracked) remain.
    // If two invoices had the same amount on the same date, a simple NOT EXISTS
    // check keeps all rows. Instead we count how many active invoice_payments
    // exist for each (company, amount, date, method) group and delete the
    // excess older rows (lowest IDs = oldest = from the deleted invoice).
    await db.query(`
        DELETE FROM cash_ledger
        WHERE id IN (
            SELECT id FROM (
                SELECT
                    cl.id,
                    ROW_NUMBER() OVER (
                        PARTITION BY cl.company_id, cl.amount, cl.date::date
                        ORDER BY cl.id DESC           -- keep newest (real), delete oldest (ghost)
                    ) AS rn,
                    (
                        SELECT COUNT(*)
                        FROM invoice_payments ip
                        JOIN invoices i ON i.id = ip.invoice_id
                        WHERE UPPER(COALESCE(ip.payment_method,'')) = 'CASH'
                          AND ip.amount              = cl.amount
                          AND ip.payment_date::date  = cl.date::date
                          AND i.company_id           = cl.company_id
                          AND COALESCE(i.is_deleted, false) = false
                    ) AS active_count
                FROM cash_ledger cl
                WHERE cl.source = 'payment' AND cl.invoice_id IS NULL
            ) ranked
            WHERE rn > active_count
        )
    `).catch(e => console.warn("[schemaUpdates]", e.message));

    await db.query(`
        DELETE FROM bank_ledger
        WHERE id IN (
            SELECT id FROM (
                SELECT
                    bl.id,
                    ROW_NUMBER() OVER (
                        PARTITION BY bl.company_id, bl.amount, bl.date::date
                        ORDER BY bl.id DESC
                    ) AS rn,
                    (
                        SELECT COUNT(*)
                        FROM invoice_payments ip
                        JOIN invoices i ON i.id = ip.invoice_id
                        WHERE UPPER(COALESCE(ip.payment_method,'')) IN ('BANK','UPI')
                          AND ip.amount              = bl.amount
                          AND ip.payment_date::date  = bl.date::date
                          AND i.company_id           = bl.company_id
                          AND COALESCE(i.is_deleted, false) = false
                    ) AS active_count
                FROM bank_ledger bl
                WHERE bl.source = 'payment' AND bl.invoice_id IS NULL
            ) ranked
            WHERE rn > active_count
        )
    `).catch(e => console.warn("[schemaUpdates]", e.message));

    // Invoice columns (points & series numbering)
    await db.query(`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS points_earned    INTEGER        DEFAULT 0`).catch(e => console.warn("[schemaUpdates]", e.message));
    await db.query(`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS points_redeemed  INTEGER        DEFAULT 0`).catch(e => console.warn("[schemaUpdates]", e.message));
    await db.query(`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS points_discount  NUMERIC(10,2)  DEFAULT 0`).catch(e => console.warn("[schemaUpdates]", e.message));
    await db.query(`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS series_prefix    VARCHAR(10)`).catch(e => console.warn("[schemaUpdates]", e.message));
    await db.query(`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS series_number    INTEGER        DEFAULT 0`).catch(e => console.warn("[schemaUpdates]", e.message));

    // ── Drop ALL old unique constraints on invoice_number — runs on EVERY startup ──
    // Must live OUTSIDE the big try/catch so an earlier failure cannot skip these.
    await db.query(`ALTER TABLE invoices DROP CONSTRAINT IF EXISTS invoices_invoice_number_key`).catch(e => console.warn("[schemaUpdates]", e.message));
    await db.query(`ALTER TABLE invoices DROP CONSTRAINT IF EXISTS invoices_company_invoice_number_key`).catch(e => console.warn("[schemaUpdates]", e.message));
    await db.query(`ALTER TABLE invoices DROP CONSTRAINT IF EXISTS invoices_company_type_invoice_number_key`).catch(e => console.warn("[schemaUpdates]", e.message));
    await db.query(`DROP INDEX IF EXISTS idx_invoices_company_number_active`).catch(e => console.warn("[schemaUpdates]", e.message));
    await db.query(`DROP INDEX IF EXISTS idx_invoices_company_type_number`).catch(e => console.warn("[schemaUpdates]", e.message));

    // ── salary_advances: payment method columns ───────────────────────────────
    await db.query(`ALTER TABLE salary_advances ADD COLUMN IF NOT EXISTS payment_method VARCHAR(20) DEFAULT 'CASH'`).catch(e => console.warn("[schemaUpdates]", e.message));
    await db.query(`ALTER TABLE salary_advances ADD COLUMN IF NOT EXISTS bank_name VARCHAR(100)`).catch(e => console.warn("[schemaUpdates]", e.message));
    await db.query(`ALTER TABLE salary_advances ADD COLUMN IF NOT EXISTS reference_no VARCHAR(100)`).catch(e => console.warn("[schemaUpdates]", e.message));

    // ── attendance_logs: ensure all columns exist ────────────────────────────
    await db.query(`
        CREATE TABLE IF NOT EXISTS attendance_logs (
            id            SERIAL PRIMARY KEY,
            company_id    INTEGER NOT NULL,
            employee_id   INTEGER NOT NULL,
            date          DATE NOT NULL,
            check_in_time VARCHAR(20),
            check_out_time VARCHAR(20),
            status        VARCHAR(20) DEFAULT 'PRESENT',
            work_assigned TEXT,
            method        VARCHAR(30) DEFAULT 'MANUAL',
            latitude      NUMERIC(10,6),
            longitude     NUMERIC(10,6),
            created_at    TIMESTAMP DEFAULT NOW()
        )
    `).catch(e => console.warn("[schemaUpdates]", e.message));
    await db.query(`ALTER TABLE attendance_logs ADD COLUMN IF NOT EXISTS method VARCHAR(30) DEFAULT 'MANUAL'`).catch(e => console.warn("[schemaUpdates]", e.message));
    await db.query(`ALTER TABLE attendance_logs ADD COLUMN IF NOT EXISTS latitude NUMERIC(10,6)`).catch(e => console.warn("[schemaUpdates]", e.message));
    await db.query(`ALTER TABLE attendance_logs ADD COLUMN IF NOT EXISTS longitude NUMERIC(10,6)`).catch(e => console.warn("[schemaUpdates]", e.message));
    await db.query(`ALTER TABLE attendance_logs ADD COLUMN IF NOT EXISTS work_assigned TEXT`).catch(e => console.warn("[schemaUpdates]", e.message));

    // ── invoice_number_series: ensure company_id column exists ────────────────
    // The original table was created without company_id. The DROP+recreate inside
    // the try block may have been skipped. Guarantee the column exists here.
    await db.query(`ALTER TABLE invoice_number_series ADD COLUMN IF NOT EXISTS company_id INTEGER`).catch(e => console.warn("[schemaUpdates]", e.message));
    // Drop the old (bill_type, year, month) unique constraint — company_id must be included.
    await db.query(`ALTER TABLE invoice_number_series DROP CONSTRAINT IF EXISTS invoice_number_series_bill_type_year_month_key`).catch(e => console.warn("[schemaUpdates]", e.message));
    // Add the correct unique constraint if it doesn't exist yet.
    await db.query(`
        DO $$
        BEGIN
            IF NOT EXISTS (
                SELECT 1 FROM pg_constraint
                WHERE conname = 'inv_series_company_type_year_month_key'
            ) THEN
                ALTER TABLE invoice_number_series
                ADD CONSTRAINT inv_series_company_type_year_month_key
                UNIQUE (company_id, bill_type, year, month);
            END IF;
        END $$;
    `).catch(e => console.warn("[schemaUpdates]", e.message));
    // ─────────────────────────────────────────────────────────────────────────

    // Must stay outside the try below: that block stops at its first error.
    await ensureReportSchema();

    try {
        // 1. Update products table
        await db.pgRun(`
            ALTER TABLE products 
            ADD COLUMN IF NOT EXISTS category VARCHAR(100),
            ADD COLUMN IF NOT EXISTS max_stock_level NUMERIC(12,2) DEFAULT 0,
            ADD COLUMN IF NOT EXISTS location VARCHAR(255);
        `);

        // 2. Create inventory table
        await db.pgRun(`
            CREATE TABLE IF NOT EXISTS inventory (
                id SERIAL PRIMARY KEY,
                company_id INTEGER NOT NULL,
                branch_id INTEGER,
                product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
                product_name TEXT,
                sku TEXT,
                unit TEXT,
                current_stock NUMERIC(12,2) DEFAULT 0,
                min_stock_level NUMERIC(12,2) DEFAULT 0,
                max_stock_level NUMERIC(12,2) DEFAULT 0,
                cost_price NUMERIC(12,2) DEFAULT 0,
                selling_price NUMERIC(12,2) DEFAULT 0,
                hsn_code TEXT,
                gst_percent NUMERIC(5,2),
                category VARCHAR(100),
                location TEXT,
                last_updated TIMESTAMP DEFAULT NOW()
            );
        `);

        // 3. Create inventory_movements table
        await db.pgRun(`
            CREATE TABLE IF NOT EXISTS inventory_movements (
                id SERIAL PRIMARY KEY,
                company_id INTEGER NOT NULL,
                branch_id INTEGER,
                product_id INTEGER REFERENCES products(id),
                type VARCHAR(50) NOT NULL, -- Opening Stock, Purchase, Sales, Adjustment, Return
                qty_in NUMERIC(12,2) DEFAULT 0,
                qty_out NUMERIC(12,2) DEFAULT 0,
                reference_type VARCHAR(50), -- product_creation, purchase_bill, invoice, manual_adjustment
                reference_id INTEGER,
                note TEXT,
                created_at TIMESTAMP DEFAULT NOW()
            );
        `);

        // 4. Update purchase_bills table
        await db.pgRun(`
            ALTER TABLE purchase_bills 
            ADD COLUMN IF NOT EXISTS discount_amount NUMERIC(15,2) DEFAULT 0;
        `);

        // 5. Update branches table — add all extended columns
        await db.pgRun(`
            ALTER TABLE branches
            ADD COLUMN IF NOT EXISTS branch_type VARCHAR(50) DEFAULT 'Sub Branch',
            ADD COLUMN IF NOT EXISTS address_line1 TEXT,
            ADD COLUMN IF NOT EXISTS address_line2 TEXT,
            ADD COLUMN IF NOT EXISTS city VARCHAR(100),
            ADD COLUMN IF NOT EXISTS pincode VARCHAR(20),
            ADD COLUMN IF NOT EXISTS state VARCHAR(100),
            ADD COLUMN IF NOT EXISTS country VARCHAR(100) DEFAULT 'India',
            ADD COLUMN IF NOT EXISTS branch_phone VARCHAR(50),
            ADD COLUMN IF NOT EXISTS branch_email VARCHAR(255),
            ADD COLUMN IF NOT EXISTS whatsapp_number VARCHAR(50),
            ADD COLUMN IF NOT EXISTS manager_name VARCHAR(255),
            ADD COLUMN IF NOT EXISTS manager_phone VARCHAR(50),
            ADD COLUMN IF NOT EXISTS manager_email VARCHAR(255),
            ADD COLUMN IF NOT EXISTS manager_whatsapp VARCHAR(50),
            ADD COLUMN IF NOT EXISTS manager_user_id INTEGER,
            ADD COLUMN IF NOT EXISTS gstin VARCHAR(50),
            ADD COLUMN IF NOT EXISTS bill_prefix VARCHAR(20),
            ADD COLUMN IF NOT EXISTS bill_sequence INTEGER DEFAULT 0,
            ADD COLUMN IF NOT EXISTS default_payment_mode VARCHAR(50) DEFAULT 'Cash',
            ADD COLUMN IF NOT EXISTS opening_cash_balance NUMERIC(15,2) DEFAULT 0,
            ADD COLUMN IF NOT EXISTS city_pincode TEXT;
        `);

        // 6. Create daily_ledger_closings table
        await db.pgRun(`
            CREATE TABLE IF NOT EXISTS daily_ledger_closings (
                id SERIAL PRIMARY KEY,
                company_id INTEGER NOT NULL,
                branch_id INTEGER NOT NULL,
                closing_date DATE NOT NULL,
                ledger_type VARCHAR(20) NOT NULL, -- 'CASH' or 'BANK'
                bank_account_id INTEGER,
                closing_balance NUMERIC(15,2) DEFAULT 0,
                closed_by INTEGER,
                notes TEXT,
                created_at TIMESTAMP DEFAULT NOW(),
                UNIQUE(company_id, branch_id, closing_date, ledger_type, bank_account_id)
            );
        `);

        // 7. Create payment_qr_codes table
        await db.pgRun(`
            CREATE TABLE IF NOT EXISTS payment_qr_codes (
                id SERIAL PRIMARY KEY,
                company_id INTEGER NOT NULL REFERENCES companies(id),
                label VARCHAR(100) NOT NULL,
                upi_id VARCHAR(100),
                image_url TEXT,
                is_active BOOLEAN DEFAULT true,
                sort_order INTEGER DEFAULT 0,
                created_by INTEGER,
                created_at TIMESTAMP DEFAULT NOW(),
                updated_at TIMESTAMP DEFAULT NOW()
            );
        `);

        // 8. Create company_bank_accounts table
        await db.pgRun(`
            CREATE TABLE IF NOT EXISTS company_bank_accounts (
                id SERIAL PRIMARY KEY,
                company_id INTEGER NOT NULL REFERENCES companies(id),
                bank_name VARCHAR(100) NOT NULL,
                account_number VARCHAR(100) NOT NULL,
                ifsc_code VARCHAR(50),
                account_type VARCHAR(50) DEFAULT 'Current',
                holder_name VARCHAR(100),
                display_name VARCHAR(100),
                upi_id VARCHAR(100),
                is_active BOOLEAN DEFAULT true,
                sort_order INTEGER DEFAULT 0,
                created_at TIMESTAMP DEFAULT NOW(),
                updated_at TIMESTAMP DEFAULT NOW()
            );
        `);

        // 9. Fix Products, Users, and Purchase Bills
        await db.pgRun(`
            ALTER TABLE products ADD COLUMN IF NOT EXISTS is_deleted BOOLEAN DEFAULT false;
            ALTER TABLE products ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
            ALTER TABLE products ADD COLUMN IF NOT EXISTS category VARCHAR(100);
            ALTER TABLE products ADD COLUMN IF NOT EXISTS age_group VARCHAR(100);
            ALTER TABLE products ADD COLUMN IF NOT EXISTS from_mistake_stock BOOLEAN DEFAULT false;
            ALTER TABLE products ADD COLUMN IF NOT EXISTS location TEXT;
            ALTER TABLE products ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP DEFAULT NOW();
            ALTER TABLE products ADD COLUMN IF NOT EXISTS unit_type VARCHAR(20) DEFAULT 'PCS';
            ALTER TABLE products ADD COLUMN IF NOT EXISTS pieces_per_bundle NUMERIC(10,2) DEFAULT 1;
            ALTER TABLE products ADD COLUMN IF NOT EXISTS is_auto_created BOOLEAN DEFAULT false;
            ALTER TABLE products ADD COLUMN IF NOT EXISTS auto_created_from_invoice_id INTEGER;
            ALTER TABLE products ADD COLUMN IF NOT EXISTS cost_price_pending BOOLEAN DEFAULT false;
            ALTER TABLE products ADD COLUMN IF NOT EXISTS cost_price_updated_at TIMESTAMP;
            ALTER TABLE products ADD COLUMN IF NOT EXISTS pending_review BOOLEAN DEFAULT false;
            ALTER TABLE products ADD COLUMN IF NOT EXISTS is_set BOOLEAN DEFAULT false;
            ALTER TABLE users ADD COLUMN IF NOT EXISTS meta JSONB;
            ALTER TABLE purchase_bills ADD COLUMN IF NOT EXISTS bill_category VARCHAR(50);
            ALTER TABLE purchase_bills ADD COLUMN IF NOT EXISTS is_deleted BOOLEAN DEFAULT false;
            ALTER TABLE purchase_bills ADD COLUMN IF NOT EXISTS tax_total NUMERIC(15,2) DEFAULT 0;
            ALTER TABLE purchase_bills ADD COLUMN IF NOT EXISTS sub_total NUMERIC(15,2) DEFAULT 0;
            ALTER TABLE purchase_bills ADD COLUMN IF NOT EXISTS cgst_total NUMERIC(15,2) DEFAULT 0;
            ALTER TABLE purchase_bills ADD COLUMN IF NOT EXISTS sgst_total NUMERIC(15,2) DEFAULT 0;
            ALTER TABLE purchase_bills ADD COLUMN IF NOT EXISTS igst_total NUMERIC(15,2) DEFAULT 0;
            ALTER TABLE purchase_bills ADD COLUMN IF NOT EXISTS gst_type VARCHAR(20);
            ALTER TABLE purchase_bills ADD COLUMN IF NOT EXISTS discount_amount NUMERIC(15,2) DEFAULT 0;
            ALTER TABLE purchase_bills ADD COLUMN IF NOT EXISTS broker_id INTEGER;
            ALTER TABLE purchase_bills ADD COLUMN IF NOT EXISTS broker_commission_rate NUMERIC(5,2);
            ALTER TABLE purchase_bills ADD COLUMN IF NOT EXISTS purchase_number VARCHAR(100);
        `);

        // 9b. Ensure purchase_bill_items has all required columns
        //     (this table may have been created before GST columns were added to the schema)
        await db.pgRun(`
            ALTER TABLE purchase_bill_items ADD COLUMN IF NOT EXISTS hsn_code VARCHAR(20);
            ALTER TABLE purchase_bill_items ADD COLUMN IF NOT EXISTS tax_percent NUMERIC(5,2) DEFAULT 0;
            ALTER TABLE purchase_bill_items ADD COLUMN IF NOT EXISTS cgst_rate NUMERIC(5,2) DEFAULT 0;
            ALTER TABLE purchase_bill_items ADD COLUMN IF NOT EXISTS sgst_rate NUMERIC(5,2) DEFAULT 0;
            ALTER TABLE purchase_bill_items ADD COLUMN IF NOT EXISTS igst_rate NUMERIC(5,2) DEFAULT 0;
            ALTER TABLE purchase_bill_items ADD COLUMN IF NOT EXISTS cgst_amount NUMERIC(15,2) DEFAULT 0;
            ALTER TABLE purchase_bill_items ADD COLUMN IF NOT EXISTS sgst_amount NUMERIC(15,2) DEFAULT 0;
            ALTER TABLE purchase_bill_items ADD COLUMN IF NOT EXISTS igst_amount NUMERIC(15,2) DEFAULT 0;
            ALTER TABLE purchase_bill_items ADD COLUMN IF NOT EXISTS line_total NUMERIC(15,2) DEFAULT 0;
            ALTER TABLE purchase_bill_items ADD COLUMN IF NOT EXISTS unit VARCHAR(50);
        `);

        // 10. Create Stock Requests and Branch Inventory
        await db.pgRun(`
            CREATE TABLE IF NOT EXISTS stock_requests (
                id SERIAL PRIMARY KEY,
                company_id INTEGER NOT NULL,
                from_branch_id INTEGER,
                to_branch_id INTEGER,
                product_id INTEGER,
                requested_qty NUMERIC(12,2) NOT NULL DEFAULT 0,
                quantity NUMERIC(12,2) DEFAULT 0,
                urgency VARCHAR(20) DEFAULT 'Normal',
                status VARCHAR(50) DEFAULT 'PENDING',
                requested_at TIMESTAMP DEFAULT NOW(),
                created_at TIMESTAMP DEFAULT NOW()
            );
            CREATE TABLE IF NOT EXISTS branch_inventory (
                id SERIAL PRIMARY KEY,
                company_id INTEGER NOT NULL,
                branch_id INTEGER NOT NULL,
                product_id INTEGER NOT NULL,
                current_stock NUMERIC(12,2) DEFAULT 0,
                UNIQUE(branch_id, product_id)
            );
            CREATE TABLE IF NOT EXISTS stock_transfers (
                id SERIAL PRIMARY KEY,
                company_id INTEGER,
                from_branch_id INTEGER,
                to_branch_id INTEGER,
                product_id INTEGER,
                qty NUMERIC(15,3) NOT NULL,
                transferred_by INTEGER,
                transferred_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                notes TEXT,
                reference_type VARCHAR(50),
                reference_id INTEGER
            );
        `);

        // Force add columns if table already existed
        // 10b. Ensure purchase_bill_expenses table exists (expense bills)
        await db.pgRun(`
            CREATE TABLE IF NOT EXISTS purchase_bill_expenses (
                id SERIAL PRIMARY KEY,
                bill_id INTEGER REFERENCES purchase_bills(id) ON DELETE CASCADE,
                expense_type VARCHAR(100) NOT NULL,
                description TEXT,
                amount NUMERIC(15,2) NOT NULL DEFAULT 0,
                tax_percent NUMERIC(5,2) DEFAULT 0,
                cgst_amount NUMERIC(15,2) DEFAULT 0,
                sgst_amount NUMERIC(15,2) DEFAULT 0,
                igst_amount NUMERIC(15,2) DEFAULT 0,
                total_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
                created_at TIMESTAMP DEFAULT NOW()
            );
        `);

        await db.pgRun(`
            ALTER TABLE stock_requests ADD COLUMN IF NOT EXISTS requested_qty NUMERIC(12,2) DEFAULT 0;
            ALTER TABLE stock_requests ADD COLUMN IF NOT EXISTS urgency VARCHAR(20) DEFAULT 'Normal';
            ALTER TABLE stock_requests ADD COLUMN IF NOT EXISTS requested_at TIMESTAMP DEFAULT NOW();

            -- Fix branch_inventory: add missing last_updated column
            ALTER TABLE branch_inventory ADD COLUMN IF NOT EXISTS last_updated TIMESTAMP DEFAULT NOW();
            
            -- Invoices: all extended columns used by invoiceRoutes.js INSERT
            ALTER TABLE invoices ADD COLUMN IF NOT EXISTS financial_month VARCHAR(20);
            ALTER TABLE invoices ADD COLUMN IF NOT EXISTS sub_total NUMERIC(15,2) DEFAULT 0;
            ALTER TABLE invoices ADD COLUMN IF NOT EXISTS tax_total NUMERIC(15,2) DEFAULT 0;
            ALTER TABLE invoices ADD COLUMN IF NOT EXISTS cgst_total NUMERIC(15,2) DEFAULT 0;
            ALTER TABLE invoices ADD COLUMN IF NOT EXISTS sgst_total NUMERIC(15,2) DEFAULT 0;
            ALTER TABLE invoices ADD COLUMN IF NOT EXISTS igst_total NUMERIC(15,2) DEFAULT 0;
            ALTER TABLE invoices ADD COLUMN IF NOT EXISTS gst_type VARCHAR(20) DEFAULT 'INTRA_STATE';
            ALTER TABLE invoices ADD COLUMN IF NOT EXISTS discount_amount NUMERIC(15,2) DEFAULT 0;
            ALTER TABLE invoices ADD COLUMN IF NOT EXISTS bundle_charges NUMERIC(15,2) DEFAULT 0;
            ALTER TABLE invoices ADD COLUMN IF NOT EXISTS return_amount NUMERIC(15,2) DEFAULT 0;
            ALTER TABLE invoices ADD COLUMN IF NOT EXISTS bundles_count INTEGER DEFAULT 0;
            ALTER TABLE invoices ADD COLUMN IF NOT EXISTS vehicle_number VARCHAR(50);
            ALTER TABLE invoices ADD COLUMN IF NOT EXISTS transportation_mode VARCHAR(50);
            ALTER TABLE invoices ADD COLUMN IF NOT EXISTS date_of_supply DATE;
            ALTER TABLE invoices ADD COLUMN IF NOT EXISTS reverse_charge VARCHAR(10) DEFAULT 'No';
            ALTER TABLE invoices ADD COLUMN IF NOT EXISTS broker_id INTEGER;
            ALTER TABLE invoices ADD COLUMN IF NOT EXISTS broker_commission_rate NUMERIC(5,2);
            ALTER TABLE invoices ADD COLUMN IF NOT EXISTS branch_id INTEGER;
            ALTER TABLE invoices ADD COLUMN IF NOT EXISTS bill_purpose VARCHAR(50) DEFAULT 'real';
            ALTER TABLE invoices ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ;
            ALTER TABLE invoices ADD COLUMN IF NOT EXISTS is_deleted BOOLEAN DEFAULT false;
            ALTER TABLE invoices ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;

            -- Invoice Line Items: all columns used by invoiceRoutes.js
            ALTER TABLE invoice_line_items ADD COLUMN IF NOT EXISTS product_id INTEGER REFERENCES products(id);
            ALTER TABLE invoice_line_items ADD COLUMN IF NOT EXISTS discount_percent NUMERIC(5,2) DEFAULT 0;
            ALTER TABLE invoice_line_items ADD COLUMN IF NOT EXISTS tax_percent NUMERIC(5,2) DEFAULT 0;
            ALTER TABLE invoice_line_items ADD COLUMN IF NOT EXISTS cgst_rate NUMERIC(5,2) DEFAULT 0;
            ALTER TABLE invoice_line_items ADD COLUMN IF NOT EXISTS sgst_rate NUMERIC(5,2) DEFAULT 0;
            ALTER TABLE invoice_line_items ADD COLUMN IF NOT EXISTS igst_rate NUMERIC(5,2) DEFAULT 0;
            ALTER TABLE invoice_line_items ADD COLUMN IF NOT EXISTS cgst_amount NUMERIC(15,2) DEFAULT 0;
            ALTER TABLE invoice_line_items ADD COLUMN IF NOT EXISTS sgst_amount NUMERIC(15,2) DEFAULT 0;
            ALTER TABLE invoice_line_items ADD COLUMN IF NOT EXISTS igst_amount NUMERIC(15,2) DEFAULT 0;
            ALTER TABLE invoice_line_items ADD COLUMN IF NOT EXISTS is_return BOOLEAN DEFAULT false;

            ALTER TABLE ledger_entries ADD COLUMN IF NOT EXISTS bill_purpose VARCHAR(50) DEFAULT 'real';
            ALTER TABLE inventory_movements ADD COLUMN IF NOT EXISTS bill_purpose VARCHAR(50) DEFAULT 'real';
            ALTER TABLE purchase_bills ADD COLUMN IF NOT EXISTS bill_purpose VARCHAR(50) DEFAULT 'real';
            ALTER TABLE transactions ADD COLUMN IF NOT EXISTS bill_purpose VARCHAR(50) DEFAULT 'real';
            ALTER TABLE transactions ADD COLUMN IF NOT EXISTS created_by INTEGER REFERENCES users(id);
            ALTER TABLE transactions ADD COLUMN IF NOT EXISTS user_id INTEGER REFERENCES users(id);
            ALTER TABLE transactions ADD COLUMN IF NOT EXISTS ledger_id INTEGER;
            ALTER TABLE transactions ADD COLUMN IF NOT EXISTS amount NUMERIC(15,2) DEFAULT 0;
            ALTER TABLE transactions ADD COLUMN IF NOT EXISTS lender_id INTEGER;
            ALTER TABLE transactions ADD COLUMN IF NOT EXISTS agreement_id INTEGER;
            ALTER TABLE transactions ADD COLUMN IF NOT EXISTS related_invoice_id INTEGER;
            ALTER TABLE transactions ADD COLUMN IF NOT EXISTS branch_id INTEGER;
            ALTER TABLE transactions ADD COLUMN IF NOT EXISTS type VARCHAR(50);
            ALTER TABLE transactions ADD COLUMN IF NOT EXISTS transaction_date DATE;
            ALTER TABLE transactions ADD COLUMN IF NOT EXISTS proof_url TEXT;
            ALTER TABLE transactions ADD COLUMN IF NOT EXISTS bank_name VARCHAR(100);
            ALTER TABLE transactions ADD COLUMN IF NOT EXISTS bank_ref_no VARCHAR(100);
            ALTER TABLE transactions ADD COLUMN IF NOT EXISTS expense_category VARCHAR(100);
            ALTER TABLE transactions ADD COLUMN IF NOT EXISTS reference_type VARCHAR(50);
            ALTER TABLE transactions ADD COLUMN IF NOT EXISTS reference_id INTEGER;
            ALTER TABLE transactions ADD COLUMN IF NOT EXISTS date DATE; -- Some routes use 'date', some use 'transaction_date'
            ALTER TABLE transactions ADD COLUMN IF NOT EXISTS category VARCHAR(100);
            ALTER TABLE transactions ADD COLUMN IF NOT EXISTS meta JSONB; -- Required by customerLedgerService.js
            ALTER TABLE transactions ADD COLUMN IF NOT EXISTS status VARCHAR(20) DEFAULT 'success';

            -- Attendance unique constraint for ON CONFLICT
            DO $$ 
            BEGIN 
                IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'attendance_emp_date_unique') THEN
                    ALTER TABLE attendance ADD CONSTRAINT attendance_emp_date_unique UNIQUE (employee_id, date);
                END IF;
            END $$;

            CREATE TABLE IF NOT EXISTS payroll_runs (
                id SERIAL PRIMARY KEY,
                company_id INTEGER NOT NULL,
                employee_id INTEGER NOT NULL REFERENCES employees(id),
                month_year VARCHAR(10) NOT NULL,
                base_salary NUMERIC(15,2) DEFAULT 0,
                attendance_days NUMERIC(5,2) DEFAULT 0,
                gross_earnings NUMERIC(15,2) DEFAULT 0,
                total_deductions NUMERIC(15,2) DEFAULT 0,
                advance_deduction NUMERIC(15,2) DEFAULT 0,
                net_pay NUMERIC(15,2) DEFAULT 0,
                status VARCHAR(50) DEFAULT 'PAID',
                created_at TIMESTAMP DEFAULT NOW()
            );

            CREATE TABLE IF NOT EXISTS transaction_lines (
                id SERIAL PRIMARY KEY,
                transaction_id INTEGER NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
                account_id INTEGER NOT NULL REFERENCES ledgers(id),
                debit_amount NUMERIC(15,2) DEFAULT 0,
                credit_amount NUMERIC(15,2) DEFAULT 0,
                description TEXT,
                created_at TIMESTAMP DEFAULT NOW()
            );

            -- Drop the FK on transaction_lines.account_id entirely
            -- This allows both chart_of_accounts IDs and ledgers IDs to be inserted
            DO $$ 
            BEGIN 
                IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'transaction_lines_account_id_fkey') THEN
                    ALTER TABLE transaction_lines DROP CONSTRAINT transaction_lines_account_id_fkey;
                END IF;
            END $$;

            ALTER TABLE cash_ledger ADD COLUMN IF NOT EXISTS source VARCHAR(100);
            ALTER TABLE cash_ledger ADD COLUMN IF NOT EXISTS reference_id INTEGER;
            ALTER TABLE cash_ledger ADD COLUMN IF NOT EXISTS reference_type VARCHAR(50);
            ALTER TABLE cash_ledger ADD COLUMN IF NOT EXISTS date DATE;

            ALTER TABLE bank_ledger ADD COLUMN IF NOT EXISTS source VARCHAR(100);
            ALTER TABLE bank_ledger ADD COLUMN IF NOT EXISTS reference_id INTEGER;
            ALTER TABLE bank_ledger ADD COLUMN IF NOT EXISTS reference_type VARCHAR(50);
            ALTER TABLE bank_ledger ADD COLUMN IF NOT EXISTS bank_account_id INTEGER;
            ALTER TABLE bank_ledger ADD COLUMN IF NOT EXISTS date DATE;

            ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS current_balance NUMERIC(15,2) DEFAULT 0;
            ALTER TABLE employees ADD COLUMN IF NOT EXISTS status VARCHAR(20) DEFAULT 'Active';

            ALTER TABLE loans ADD COLUMN IF NOT EXISTS lender_id INTEGER;
            ALTER TABLE loans ADD COLUMN IF NOT EXISTS party_name VARCHAR(255);
            ALTER TABLE loans ADD COLUMN IF NOT EXISTS party_type VARCHAR(50);
            ALTER TABLE loans ADD COLUMN IF NOT EXISTS loan_direction VARCHAR(50);
            ALTER TABLE loans ADD COLUMN IF NOT EXISTS principal_amount NUMERIC(15,2);
            ALTER TABLE loans ADD COLUMN IF NOT EXISTS interest_type VARCHAR(20);
            ALTER TABLE loans ADD COLUMN IF NOT EXISTS duration_months INTEGER;
            ALTER TABLE loans ADD COLUMN IF NOT EXISTS repayment_cycle VARCHAR(50);
            
            ALTER TABLE lenders ADD COLUMN IF NOT EXISTS type VARCHAR(50);
            CREATE UNIQUE INDEX IF NOT EXISTS idx_lenders_name_company ON lenders(lender_name, company_id);
        `);

        // Proprietor transactions
        await db.pgRun(`
            CREATE TABLE IF NOT EXISTS proprietor_transactions (
                id SERIAL PRIMARY KEY,
                company_id INTEGER NOT NULL,
                branch_id INTEGER DEFAULT 1,
                transaction_type VARCHAR(20) NOT NULL,
                amount NUMERIC(15,2) NOT NULL,
                payment_mode VARCHAR(20) DEFAULT 'CASH',
                transaction_date DATE NOT NULL,
                notes TEXT,
                created_by INTEGER,
                created_at TIMESTAMP DEFAULT NOW()
            );
        `);

        // Cash transfers (branch ↔ main branch handovers)
        await db.pgRun(`
            CREATE TABLE IF NOT EXISTS cash_transfers (
                id SERIAL PRIMARY KEY,
                company_id INTEGER NOT NULL,
                from_branch_id INTEGER,
                to_branch_id INTEGER,
                transfer_type VARCHAR(30) DEFAULT 'BRANCH_TO_MAIN',
                amount NUMERIC(15,2) NOT NULL,
                payment_mode VARCHAR(20) DEFAULT 'CASH',
                transfer_date DATE NOT NULL,
                reference_no VARCHAR(100),
                notes TEXT,
                created_by INTEGER,
                created_at TIMESTAMP DEFAULT NOW()
            );
        `);

        // Customer ledger — tracks payments received from customers
        await db.query(`
            CREATE TABLE IF NOT EXISTS customer_ledger (
                id            SERIAL PRIMARY KEY,
                customer_id   INTEGER NOT NULL,
                company_id    INTEGER NOT NULL,
                branch_id     INTEGER,
                date          DATE NOT NULL,
                type          VARCHAR(50) NOT NULL,
                description   TEXT,
                debit         NUMERIC(14,2) DEFAULT 0,
                credit        NUMERIC(14,2) DEFAULT 0,
                created_at    TIMESTAMP DEFAULT NOW()
            )
        `);

        // Bill format settings: add bank details + state fields
        await db.query(`ALTER TABLE bill_format_settings ADD COLUMN IF NOT EXISTS state VARCHAR(100)`);
        await db.query(`ALTER TABLE bill_format_settings ADD COLUMN IF NOT EXISTS state_code VARCHAR(10)`);
        await db.query(`ALTER TABLE bill_format_settings ADD COLUMN IF NOT EXISTS bank_name VARCHAR(100)`);
        await db.query(`ALTER TABLE bill_format_settings ADD COLUMN IF NOT EXISTS bank_account_no VARCHAR(50)`);
        await db.query(`ALTER TABLE bill_format_settings ADD COLUMN IF NOT EXISTS bank_ifsc_code VARCHAR(20)`);
        await db.query(`ALTER TABLE bill_format_settings ADD COLUMN IF NOT EXISTS bill_type VARCHAR(20) DEFAULT 'INVOICE'`);

        // Invoice sequences — one atomic counter per (company, type, month)
        await db.query(`
            CREATE TABLE IF NOT EXISTS invoice_sequences (
                id              SERIAL PRIMARY KEY,
                company_id      INTEGER NOT NULL,
                invoice_type    VARCHAR(50) NOT NULL,
                financial_month VARCHAR(20) NOT NULL,
                last_sequence   INTEGER NOT NULL DEFAULT 0,
                UNIQUE (company_id, invoice_type, financial_month)
            )
        `);

        // Invoice number series — TAX / INV / NSB separate counters per month
        await db.query(`
            CREATE TABLE IF NOT EXISTS invoice_number_series (
                id          SERIAL PRIMARY KEY,
                bill_type   VARCHAR(20) NOT NULL,
                prefix      VARCHAR(10) NOT NULL,
                year        INTEGER NOT NULL,
                month       INTEGER NOT NULL,
                last_number INTEGER DEFAULT 0,
                UNIQUE (bill_type, year, month)
            )
        `);
        await db.query(`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS series_prefix VARCHAR(10)`);
        await db.query(`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS series_number INTEGER`);

        // Loan improvements — private lender support
        await db.query(`ALTER TABLE loans ADD COLUMN IF NOT EXISTS loan_type VARCHAR(20) DEFAULT 'BANK'`);
        await db.query(`ALTER TABLE loans ADD COLUMN IF NOT EXISTS principal_outstanding NUMERIC(15,2)`);
        await db.query(`ALTER TABLE loan_payments ADD COLUMN IF NOT EXISTS payment_type VARCHAR(20) DEFAULT 'emi'`);
        // Make duration_months nullable so PRIVATE loans can omit it
        await db.query(`ALTER TABLE loans ALTER COLUMN duration_months DROP NOT NULL`).catch(e => console.warn("[schemaUpdates]", e.message));

        // Loan receipts — tracks how loan was received (cash/bank/upi breakdown)
        await db.query(`
            CREATE TABLE IF NOT EXISTS loan_receipts (
                id         SERIAL PRIMARY KEY,
                loan_id    INTEGER REFERENCES loans(id) ON DELETE CASCADE,
                method     VARCHAR(20) NOT NULL,
                amount     NUMERIC(12,2) NOT NULL,
                created_at TIMESTAMP DEFAULT NOW()
            )
        `);

        // Purchase bill internal tracking number
        await db.query(`ALTER TABLE purchase_bills ADD COLUMN IF NOT EXISTS purchase_number VARCHAR(30)`);

        // Loans — soft delete + lender outstanding sync columns
        await db.query(`ALTER TABLE loans ADD COLUMN IF NOT EXISTS is_deleted BOOLEAN DEFAULT false`);
        await db.query(`ALTER TABLE loans ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ`);
        await db.query(`ALTER TABLE lenders ADD COLUMN IF NOT EXISTS current_balance NUMERIC(15,2) DEFAULT 0`);

        // FIX 2: Auto-create loan records for lenders with opening_balance but no loan
        // Safe: wrapped in DO $$ block so it only inserts missing ones
        await db.query(`
            DO $$
            DECLARE r RECORD;
            BEGIN
                FOR r IN
                    SELECT id, lender_name, lender_type, opening_balance, company_id
                    FROM lenders
                    WHERE COALESCE(opening_balance, 0) > 0
                      AND id NOT IN (
                          SELECT lender_id FROM loans WHERE lender_id IS NOT NULL
                      )
                LOOP
                    INSERT INTO loans (
                        company_id, lender_id, party_name, party_type, loan_type,
                        loan_direction, principal_amount, principal_outstanding,
                        interest_rate, interest_type, start_date, duration_months,
                        repayment_cycle, status, notes
                    ) VALUES (
                        r.company_id, r.id, r.lender_name,
                        CASE WHEN r.lender_type IN ('Bank','BANK') THEN 'BANK' ELSE 'PRIVATE' END,
                        CASE WHEN r.lender_type IN ('Bank','BANK') THEN 'BANK' ELSE 'PRIVATE' END,
                        'BORROWED', r.opening_balance, r.opening_balance,
                        12,
                        CASE WHEN r.lender_type IN ('Bank','BANK') THEN 'REDUCING' ELSE 'FLAT' END,
                        CURRENT_DATE, 0,
                        CASE WHEN r.lender_type IN ('Bank','BANK') THEN 'MONTHLY' ELSE 'INDEFINITE' END,
                        'ACTIVE', 'Auto-created from lender opening balance'
                    );
                END LOOP;
            END $$;
        `);

        // FIX 6: Sync lender current_balance = sum of active loan principals
        // Only use stable columns (status) — is_deleted added above but may not exist yet on older DBs
        await db.query(`
            UPDATE lenders le
            SET current_balance = (
                SELECT COALESCE(SUM(COALESCE(l.principal_outstanding, l.principal_amount)), 0)
                FROM loans l
                WHERE l.lender_id = le.id
                  AND l.status = 'ACTIVE'
            )
        `);

        // DATA FIX: ensure every product with opening_stock > 0 has a branch_inventory row
        // for its owning branch (backfill for products created before branch_inventory was enforced)
        await db.query(`
            INSERT INTO branch_inventory (company_id, branch_id, product_id, current_stock)
            SELECT p.company_id, p.branch_id, p.id, p.current_stock
            FROM products p
            WHERE p.is_deleted = false
              AND p.branch_id IS NOT NULL
              AND p.current_stock > 0
            ON CONFLICT (branch_id, product_id) DO NOTHING
        `).catch(e => console.warn("[schemaUpdates]", e.message));

        // Personal Accounts (proprietor's GPay, PhonePe, bank, cash)
        await db.query(`
            CREATE TABLE IF NOT EXISTS personal_accounts (
                id SERIAL PRIMARY KEY,
                company_id INTEGER NOT NULL,
                account_name VARCHAR(100) NOT NULL,
                account_type VARCHAR(20) NOT NULL DEFAULT 'upi',
                upi_id VARCHAR(100),
                bank_name VARCHAR(100),
                account_number VARCHAR(100),
                ifsc_code VARCHAR(50),
                holder_name VARCHAR(100),
                notes TEXT,
                is_active BOOLEAN DEFAULT true,
                created_at TIMESTAMP DEFAULT NOW(),
                updated_at TIMESTAMP DEFAULT NOW()
            )
        `).catch(e => console.warn("[schemaUpdates]", e.message));

        // Extend proprietor_transactions for 4-type system
        await db.query(`ALTER TABLE proprietor_transactions ADD COLUMN IF NOT EXISTS personal_account_id INTEGER REFERENCES personal_accounts(id)`).catch(e => console.warn("[schemaUpdates]", e.message));
        await db.query(`ALTER TABLE proprietor_transactions ADD COLUMN IF NOT EXISTS party_name VARCHAR(200)`).catch(e => console.warn("[schemaUpdates]", e.message));
        await db.query(`ALTER TABLE proprietor_transactions ADD COLUMN IF NOT EXISTS reference_id INTEGER`).catch(e => console.warn("[schemaUpdates]", e.message));
        await db.query(`ALTER TABLE proprietor_transactions ADD COLUMN IF NOT EXISTS reference_type VARCHAR(50)`).catch(e => console.warn("[schemaUpdates]", e.message));
        await db.query(`ALTER TABLE proprietor_transactions ADD COLUMN IF NOT EXISTS affects_ledger BOOLEAN DEFAULT true`).catch(e => console.warn("[schemaUpdates]", e.message));

        // Extend invoice_payments for personal-account payment mode
        await db.query(`ALTER TABLE invoice_payments ADD COLUMN IF NOT EXISTS is_personal_account BOOLEAN DEFAULT false`).catch(e => console.warn("[schemaUpdates]", e.message));
        await db.query(`ALTER TABLE invoice_payments ADD COLUMN IF NOT EXISTS personal_account_id INTEGER REFERENCES personal_accounts(id)`).catch(e => console.warn("[schemaUpdates]", e.message));

        // ═══════════════════════════════════════════════════════════
        // ENTERPRISE INVENTORY ENGINE — Schema + Data Integrity Fixes
        // ═══════════════════════════════════════════════════════════

        // 1. Add audit columns to inventory_movements (for full audit trail)
        await db.query(`ALTER TABLE inventory_movements ADD COLUMN IF NOT EXISTS previous_qty NUMERIC(12,2)`).catch(e => console.warn("[schemaUpdates]", e.message));
        await db.query(`ALTER TABLE inventory_movements ADD COLUMN IF NOT EXISTS new_qty NUMERIC(12,2)`).catch(e => console.warn("[schemaUpdates]", e.message));
        await db.query(`ALTER TABLE inventory_movements ADD COLUMN IF NOT EXISTS movement_type VARCHAR(50)`).catch(e => console.warn("[schemaUpdates]", e.message));

        // 2. Normalize movement type — old rows used type='SALE' or type='Opening Stock';
        //    new engine uses type='SALE_OUT' / 'PURCHASE_IN' etc. Keep old rows as-is.

        // 3. DATA INTEGRITY: Remove ghost branch_inventory rows.
        //    A ghost row is one where a branch has stock > 0 but NO inventory movement
        //    has ever added stock to that branch (no PURCHASE_IN, no Opening Stock, no TRANSFER_IN).
        //    These are caused by the old `branch_id || 1` product-creation bug or stale migrations.
        await db.query(`
            UPDATE branch_inventory bi
            SET current_stock = 0, last_updated = NOW()
            WHERE bi.current_stock > 0
              AND NOT EXISTS (
                SELECT 1 FROM inventory_movements im
                WHERE im.branch_id   = bi.branch_id
                  AND im.product_id  = bi.product_id
                  AND im.qty_in      > 0
              )
        `).catch((e) => { console.warn('[schemaUpdates] ghost-row cleanup skipped:', e.message); });

        // 4. Recompute products.current_stock = SUM(branch_inventory) for all products.
        //    Ensures the cache is consistent after any cleanup above.
        await db.query(`
            UPDATE products p
            SET current_stock = COALESCE((
                SELECT SUM(bi.current_stock)
                FROM branch_inventory bi
                WHERE bi.product_id = p.id
            ), 0)
            WHERE p.is_deleted = false
        `).catch((e) => { console.warn('[schemaUpdates] current_stock recompute skipped:', e.message); });

        // 5. Ensure last_updated column exists on branch_inventory (older DBs may lack it)
        await db.query(`ALTER TABLE branch_inventory ADD COLUMN IF NOT EXISTS last_updated TIMESTAMP DEFAULT NOW()`).catch(e => console.warn("[schemaUpdates]", e.message));

        // ── Invoice number series — clean rebuild ────────────────────────────
        // Format: PREFIX/YEAR/MM/NNN (e.g. TAX/2026/05/001)
        // Each (company, bill_type, year, month) = one row = independent counter.
        // Drop the old table entirely and recreate with the correct schema.
        await db.query(`DROP TABLE IF EXISTS invoice_number_series`).catch(e => console.warn("[schemaUpdates]", e.message));
        await db.query(`
            CREATE TABLE IF NOT EXISTS invoice_number_series (
                id          SERIAL PRIMARY KEY,
                company_id  INTEGER NOT NULL,
                bill_type   VARCHAR(20) NOT NULL,
                prefix      VARCHAR(10) NOT NULL,
                year        INTEGER NOT NULL,
                month       INTEGER NOT NULL,
                last_number INTEGER DEFAULT 0,
                UNIQUE (company_id, bill_type, year, month)
            )
        `).catch((e) => { console.warn('[schemaUpdates] invoice_number_series create skipped:', e.message); });

        // ── Drop ALL old unique constraints on invoice_number (any name) ─────────
        // These block creating invoice #1 if any other invoice ever had number "1".
        // Use DROP CONSTRAINT IF EXISTS (each in its own query so one failure doesn't block others).
        await db.query(`ALTER TABLE invoices DROP CONSTRAINT IF EXISTS invoices_invoice_number_key`).catch(e => console.warn("[schemaUpdates]", e.message));
        await db.query(`ALTER TABLE invoices DROP CONSTRAINT IF EXISTS invoices_company_invoice_number_key`).catch(e => console.warn("[schemaUpdates]", e.message));
        await db.query(`ALTER TABLE invoices DROP CONSTRAINT IF EXISTS invoices_company_type_invoice_number_key`).catch(e => console.warn("[schemaUpdates]", e.message));
        await db.query(`DROP INDEX IF EXISTS idx_invoices_company_number_active`).catch(e => console.warn("[schemaUpdates]", e.message));
        await db.query(`DROP INDEX IF EXISTS idx_invoices_company_type_number`).catch(e => console.warn("[schemaUpdates]", e.message));
        // Unique index on series_number (not invoice_number).
        // series_number is only > 0 on invoices from the NEW auto-generate system.
        // Old invoices have series_number = 0/NULL → excluded → no conflicts with old data.
        await db.query(`
            CREATE UNIQUE INDEX IF NOT EXISTS idx_invoices_company_type_series_num
              ON invoices (company_id, invoice_type, series_number)
              WHERE COALESCE(series_number, 0) > 0
                AND (is_deleted = false OR is_deleted IS NULL)
        `).catch((e) => { console.warn('[schemaUpdates] series_number unique index skipped:', e.message); });

        // ── GST: state_code on users table (needed for IGST / CGST+SGST detection) ──
        await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS state_code VARCHAR(5) DEFAULT '33'`).catch(e => console.warn("[schemaUpdates]", e.message));
        // Backfill state_code from GSTIN (first 2 digits) where not already set
        await db.query(`
            UPDATE users
            SET state_code = SUBSTRING(gstin, 1, 2)
            WHERE (state_code IS NULL OR state_code = '' OR state_code = '33')
              AND gstin IS NOT NULL AND LENGTH(TRIM(gstin)) >= 2
        `).catch(e => console.warn("[schemaUpdates]", e.message));

        // ── Weekly / Daily salary columns on employees ────────────────────────
        await db.query(`ALTER TABLE employees ADD COLUMN IF NOT EXISTS salary_type VARCHAR(20) DEFAULT 'monthly'`).catch(e => console.warn("[schemaUpdates]", e.message));
        await db.query(`ALTER TABLE employees ADD COLUMN IF NOT EXISTS daily_rate NUMERIC(12,2) DEFAULT 0`).catch(e => console.warn("[schemaUpdates]", e.message));
        await db.query(`ALTER TABLE employees ADD COLUMN IF NOT EXISTS weekly_rate NUMERIC(12,2) DEFAULT 0`).catch(e => console.warn("[schemaUpdates]", e.message));
        await db.query(`ALTER TABLE employees ADD COLUMN IF NOT EXISTS working_days_per_week INTEGER DEFAULT 6`).catch(e => console.warn("[schemaUpdates]", e.message));
        await db.query(`ALTER TABLE employees ADD COLUMN IF NOT EXISTS week_start_day VARCHAR(10) DEFAULT 'monday'`).catch(e => console.warn("[schemaUpdates]", e.message));
        await db.query(`ALTER TABLE employees ADD COLUMN IF NOT EXISTS week_end_day VARCHAR(10) DEFAULT 'saturday'`).catch(e => console.warn("[schemaUpdates]", e.message));

        // ── daily_attendance — per-employee per-date wage record ─────────────
        await db.query(`
            CREATE TABLE IF NOT EXISTS daily_attendance (
                id               SERIAL PRIMARY KEY,
                company_id       INTEGER NOT NULL,
                employee_id      INTEGER REFERENCES employees(id),
                attendance_date  DATE NOT NULL,
                status           VARCHAR(20) DEFAULT 'present',
                working_hours    NUMERIC(4,2) DEFAULT 8,
                daily_wage       NUMERIC(12,2) DEFAULT 0,
                overtime_hours   NUMERIC(4,2) DEFAULT 0,
                overtime_amount  NUMERIC(12,2) DEFAULT 0,
                notes            TEXT,
                branch_id        INTEGER,
                created_at       TIMESTAMP DEFAULT NOW(),
                UNIQUE(employee_id, attendance_date)
            )
        `).catch(e => console.warn("[schemaUpdates]", e.message));

        // ── weekly_salary — Saturday payout records ──────────────────────────
        await db.query(`
            CREATE TABLE IF NOT EXISTS weekly_salary (
                id               SERIAL PRIMARY KEY,
                company_id       INTEGER NOT NULL,
                employee_id      INTEGER REFERENCES employees(id),
                week_start       DATE NOT NULL,
                week_end         DATE NOT NULL,
                total_days       INTEGER DEFAULT 0,
                present_days     INTEGER DEFAULT 0,
                absent_days      INTEGER DEFAULT 0,
                half_days        INTEGER DEFAULT 0,
                gross_salary     NUMERIC(12,2) DEFAULT 0,
                advance_deducted NUMERIC(12,2) DEFAULT 0,
                net_salary       NUMERIC(12,2) DEFAULT 0,
                payment_mode     VARCHAR(20) DEFAULT 'cash',
                status           VARCHAR(20) DEFAULT 'pending',
                paid_at          TIMESTAMP,
                notes            TEXT,
                created_at       TIMESTAMP DEFAULT NOW()
            )
        `).catch(e => console.warn("[schemaUpdates]", e.message));

        // ── employee_advances — weekly advance columns ────────────────────────
        await db.query(`ALTER TABLE employee_advances ADD COLUMN IF NOT EXISTS advance_week_start DATE`).catch(e => console.warn("[schemaUpdates]", e.message));
        await db.query(`ALTER TABLE employee_advances ADD COLUMN IF NOT EXISTS advance_week_end DATE`).catch(e => console.warn("[schemaUpdates]", e.message));
        await db.query(`ALTER TABLE employee_advances ADD COLUMN IF NOT EXISTS deduct_from_weekly BOOLEAN DEFAULT true`).catch(e => console.warn("[schemaUpdates]", e.message));

        // ── salary_advances: pending_amount column ────────────────────────────
        await db.query(`ALTER TABLE salary_advances ADD COLUMN IF NOT EXISTS pending_amount NUMERIC(12,2) DEFAULT 0`).catch(e => console.warn("[schemaUpdates]", e.message));
        // Backfill: pending_amount = current_balance for old records
        await db.query(`UPDATE salary_advances SET pending_amount = current_balance WHERE pending_amount IS NULL OR pending_amount = 0`).catch(e => console.warn("[schemaUpdates]", e.message));

        // ── Stock Lots Module (JBS Knit Wear surplus T-shirt tracking) ─────────
        await db.query(`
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
        `).catch(e => console.warn("[schemaUpdates]", e.message));

        await db.query(`CREATE UNIQUE INDEX IF NOT EXISTS stock_lots_lot_number_company_idx ON stock_lots(lot_number, company_id)`).catch(e => console.warn("[schemaUpdates]", e.message));

        await db.query(`
            CREATE TABLE IF NOT EXISTS stock_lot_inspections (
                id                    SERIAL PRIMARY KEY,
                lot_id                INTEGER REFERENCES stock_lots(id),
                inspection_date       DATE DEFAULT CURRENT_DATE,
                inspector_name        VARCHAR(100),
                fresh_qty_inspected   INTEGER DEFAULT 0,
                fresh_passed          INTEGER DEFAULT 0,
                fresh_failed          INTEGER DEFAULT 0,
                mistake_qty_inspected INTEGER DEFAULT 0,
                mistake_repairable    INTEGER DEFAULT 0,
                mistake_rejected      INTEGER DEFAULT 0,
                notes                 TEXT,
                created_at            TIMESTAMP DEFAULT NOW()
            )
        `).catch(e => console.warn("[schemaUpdates]", e.message));

        // Sales-return inspection: a follow-up grading step (separate from return
        // creation) that splits a returned line's quantity into Good (resalable as
        // fresh) vs Mistake (defective, resold cheap) vs Rejected (unsellable write-off).
        // Keyed by (return_id, product_id) rather than an array index into
        // sales_returns.items, since that JSONB array can be edited after the fact.
        await db.query(`
            CREATE TABLE IF NOT EXISTS sales_return_inspections (
                id                  SERIAL PRIMARY KEY,
                return_id           INTEGER NOT NULL REFERENCES sales_returns(id) ON DELETE CASCADE,
                product_id          INTEGER REFERENCES products(id),
                company_id          INTEGER NOT NULL,
                inspection_date     DATE DEFAULT CURRENT_DATE,
                inspector_name      VARCHAR(100),
                total_qty_inspected NUMERIC(12,2) DEFAULT 0,
                good_qty            NUMERIC(12,2) DEFAULT 0,
                mistake_qty         NUMERIC(12,2) DEFAULT 0,
                rejected_qty        NUMERIC(12,2) DEFAULT 0,
                notes               TEXT,
                created_by          INTEGER,
                created_at          TIMESTAMP DEFAULT NOW()
            )
        `).catch(e => console.warn("[schemaUpdates]", e.message));
        await db.query(`CREATE INDEX IF NOT EXISTS sales_return_inspections_return_idx ON sales_return_inspections(return_id)`).catch(e => console.warn("[schemaUpdates]", e.message));
        await db.query(`CREATE INDEX IF NOT EXISTS sales_return_inspections_product_idx ON sales_return_inspections(product_id)`).catch(e => console.warn("[schemaUpdates]", e.message));

        await db.query(`
            CREATE TABLE IF NOT EXISTS stock_conversions (
                id                   SERIAL PRIMARY KEY,
                lot_id               INTEGER REFERENCES stock_lots(id),
                conversion_date      DATE DEFAULT CURRENT_DATE,
                mistake_qty_in       INTEGER DEFAULT 0,
                fresh_qty_out        INTEGER DEFAULT 0,
                rejected_qty         INTEGER DEFAULT 0,
                repair_cost_per_piece NUMERIC(10,2) DEFAULT 0,
                total_repair_cost    NUMERIC(12,2) DEFAULT 0,
                repair_worker        VARCHAR(100),
                payment_mode         VARCHAR(20) DEFAULT 'cash',
                notes                TEXT,
                created_at           TIMESTAMP DEFAULT NOW()
            )
        `).catch(e => console.warn("[schemaUpdates]", e.message));

        await db.query(`
            CREATE TABLE IF NOT EXISTS stock_inventory (
                id           SERIAL PRIMARY KEY,
                lot_id       INTEGER REFERENCES stock_lots(id),
                product_id   INTEGER REFERENCES products(id),
                stock_type   VARCHAR(30) NOT NULL,
                quantity     INTEGER DEFAULT 0,
                avg_cost     NUMERIC(10,2) DEFAULT 0,
                total_cost   NUMERIC(12,2) DEFAULT 0,
                last_updated TIMESTAMP DEFAULT NOW(),
                UNIQUE(lot_id, stock_type)
            )
        `).catch(e => console.warn("[schemaUpdates]", e.message));

        await db.query(`
            CREATE TABLE IF NOT EXISTS stock_transactions (
                id               SERIAL PRIMARY KEY,
                lot_id           INTEGER REFERENCES stock_lots(id),
                product_id       INTEGER REFERENCES products(id),
                transaction_type VARCHAR(30) NOT NULL,
                stock_type_from  VARCHAR(30),
                stock_type_to    VARCHAR(30),
                quantity         INTEGER NOT NULL,
                rate             NUMERIC(10,2) DEFAULT 0,
                amount           NUMERIC(12,2) DEFAULT 0,
                reference_type   VARCHAR(30),
                reference_id     INTEGER,
                notes            TEXT,
                created_at       TIMESTAMP DEFAULT NOW()
            )
        `).catch(e => console.warn("[schemaUpdates]", e.message));

        // Alter existing tables for lot integration
        await db.query(`ALTER TABLE invoice_line_items ADD COLUMN IF NOT EXISTS lot_id    INTEGER REFERENCES stock_lots(id)`).catch(e => console.warn("[schemaUpdates]", e.message));
        await db.query(`ALTER TABLE invoice_line_items ADD COLUMN IF NOT EXISTS stock_type VARCHAR(30)`).catch(e => console.warn("[schemaUpdates]", e.message));
        await db.query(`ALTER TABLE invoice_line_items ADD COLUMN IF NOT EXISTS avg_cost   NUMERIC(10,2) DEFAULT 0`).catch(e => console.warn("[schemaUpdates]", e.message));
        await db.query(`ALTER TABLE invoice_line_items ADD COLUMN IF NOT EXISTS profit_per_piece NUMERIC(10,2) DEFAULT 0`).catch(e => console.warn("[schemaUpdates]", e.message));
        await db.query(`ALTER TABLE invoice_line_items ADD COLUMN IF NOT EXISTS total_profit NUMERIC(12,2) DEFAULT 0`).catch(e => console.warn("[schemaUpdates]", e.message));
        await db.query(`ALTER TABLE purchase_bills ADD COLUMN IF NOT EXISTS lot_id        INTEGER REFERENCES stock_lots(id)`).catch(e => console.warn("[schemaUpdates]", e.message));
        await db.query(`ALTER TABLE purchase_bills ADD COLUMN IF NOT EXISTS fresh_qty     INTEGER DEFAULT 0`).catch(e => console.warn("[schemaUpdates]", e.message));
        await db.query(`ALTER TABLE purchase_bills ADD COLUMN IF NOT EXISTS mistake_qty   INTEGER DEFAULT 0`).catch(e => console.warn("[schemaUpdates]", e.message));
        await db.query(`ALTER TABLE purchase_bills ADD COLUMN IF NOT EXISTS fresh_rate    NUMERIC(10,2) DEFAULT 0`).catch(e => console.warn("[schemaUpdates]", e.message));
        await db.query(`ALTER TABLE purchase_bills ADD COLUMN IF NOT EXISTS mistake_rate  NUMERIC(10,2) DEFAULT 0`).catch(e => console.warn("[schemaUpdates]", e.message));
        await db.query(`ALTER TABLE purchase_bills ADD COLUMN IF NOT EXISTS transport_cost NUMERIC(10,2) DEFAULT 0`).catch(e => console.warn("[schemaUpdates]", e.message));
        await db.query(`ALTER TABLE ledger_entries ADD COLUMN IF NOT EXISTS company_id INTEGER`).catch(e => console.warn("[schemaUpdates]", e.message));

        // ── Inventory stock-type integration ──────────────────────────────────
        await db.query(`ALTER TABLE inventory ADD COLUMN IF NOT EXISTS stock_type VARCHAR(30) DEFAULT 'fresh'`).catch(e => console.warn("[schemaUpdates]", e.message));
        await db.query(`ALTER TABLE inventory ADD COLUMN IF NOT EXISTS lot_id INTEGER`).catch(e => console.warn("[schemaUpdates]", e.message));
        await db.query(`ALTER TABLE inventory ADD COLUMN IF NOT EXISTS avg_cost NUMERIC(10,2) DEFAULT 0`).catch(e => console.warn("[schemaUpdates]", e.message));
        await db.query(`ALTER TABLE inventory ADD COLUMN IF NOT EXISTS total_cost NUMERIC(12,2) DEFAULT 0`).catch(e => console.warn("[schemaUpdates]", e.message));
        await db.query(`UPDATE inventory SET stock_type = 'fresh' WHERE stock_type IS NULL`).catch(e => console.warn("[schemaUpdates]", e.message));
        await db.query(`ALTER TABLE purchase_bills ADD COLUMN IF NOT EXISTS lot_number VARCHAR(50)`).catch(e => console.warn("[schemaUpdates]", e.message));
        await db.query(`ALTER TABLE purchase_bills ADD COLUMN IF NOT EXISTS is_surplus BOOLEAN DEFAULT false`).catch(e => console.warn("[schemaUpdates]", e.message));
        await db.query(`ALTER TABLE invoice_line_items ADD COLUMN IF NOT EXISTS lot_number VARCHAR(50)`).catch(e => console.warn("[schemaUpdates]", e.message));
        // Drop old single-column unique, create multi-column one with stock_type
        await db.query(`
            DO $$ BEGIN
              IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'inventory_product_id_branch_id_key') THEN
                ALTER TABLE inventory DROP CONSTRAINT inventory_product_id_branch_id_key;
              END IF;
            END $$
        `).catch(e => console.warn("[schemaUpdates]", e.message));
        await db.query(`
            CREATE UNIQUE INDEX IF NOT EXISTS inventory_unique_idx
            ON inventory (product_id, COALESCE(branch_id,0), stock_type, COALESCE(lot_id,0))
        `).catch(e => console.warn("[schemaUpdates]", e.message));
        // The drop above named the wrong constraint — the actual blocker is the ORIGINAL
        // inline UNIQUE(product_id) from this table's very first CREATE TABLE, auto-named
        // inventory_product_id_key by Postgres. It prevents any product from having more
        // than one inventory row at all, which breaks the fresh/mistake split the composite
        // index above is meant to allow (e.g. sales-return inspection booking a second row
        // for a product that already has one).
        await db.query(`
            DO $$ BEGIN
              IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'inventory_product_id_key') THEN
                ALTER TABLE inventory DROP CONSTRAINT inventory_product_id_key;
              END IF;
            END $$
        `).catch(e => console.warn("[schemaUpdates]", e.message));

        // ── Transaction Categories ─────────────────────────────────────────────
        await db.query(`
            CREATE TABLE IF NOT EXISTS transaction_categories (
                id          SERIAL PRIMARY KEY,
                company_id  INTEGER NOT NULL DEFAULT 0,
                name        VARCHAR(100) NOT NULL,
                type        VARCHAR(20) NOT NULL DEFAULT 'both',
                usage_count INTEGER DEFAULT 0,
                is_custom   BOOLEAN DEFAULT false,
                created_at  TIMESTAMP DEFAULT NOW()
            )
        `).catch(e => console.warn("[schemaUpdates]", e.message));
        await db.query(`
            CREATE UNIQUE INDEX IF NOT EXISTS transaction_categories_uniq
            ON transaction_categories (company_id, LOWER(name))
        `).catch(e => console.warn("[schemaUpdates]", e.message));
        await db.query(`
            INSERT INTO transaction_categories (company_id, name, type, is_custom) VALUES
                (0, 'Sales',           'income',  false),
                (0, 'Service Income',  'income',  false),
                (0, 'Interest Income', 'income',  false),
                (0, 'Refund Received', 'income',  false),
                (0, 'Commission',      'income',  false),
                (0, 'Raw Materials',   'expense', false),
                (0, 'Rent',            'expense', false),
                (0, 'Salaries',        'expense', false),
                (0, 'Transport',       'expense', false),
                (0, 'Utilities',       'expense', false),
                (0, 'Maintenance',     'expense', false),
                (0, 'Office Supplies', 'expense', false),
                (0, 'Marketing',       'expense', false),
                (0, 'Tax / GST',       'expense', false),
                (0, 'General',         'both',    false)
            ON CONFLICT DO NOTHING
        `).catch(e => console.warn("[schemaUpdates]", e.message));

        await db.query(`
            CREATE TABLE IF NOT EXISTS day_close_records (
                id           SERIAL PRIMARY KEY,
                company_id   INTEGER NOT NULL,
                branch_id    INTEGER NOT NULL DEFAULT 0,
                close_date   DATE NOT NULL,
                actual_cash  NUMERIC(12,2) DEFAULT 0,
                actual_bank  NUMERIC(12,2) DEFAULT 0,
                total_bills  INTEGER DEFAULT 0,
                total_amount NUMERIC(12,2) DEFAULT 0,
                total_paid   NUMERIC(12,2) DEFAULT 0,
                cash_sales   NUMERIC(12,2) DEFAULT 0,
                bank_sales   NUMERIC(12,2) DEFAULT 0,
                credit_bills INTEGER DEFAULT 0,
                notes        TEXT,
                created_by   INTEGER,
                updated_at   TIMESTAMP DEFAULT NOW(),
                created_at   TIMESTAMP DEFAULT NOW(),
                UNIQUE(company_id, branch_id, close_date)
            )
        `).catch(e => console.warn("[schemaUpdates]", e.message));

        // ── Granular Permission System ──────────────────────────────────────────
        await db.query(`
            CREATE TABLE IF NOT EXISTS permission_modules (
                id             SERIAL PRIMARY KEY,
                module_key     VARCHAR(50) UNIQUE NOT NULL,
                module_name    VARCHAR(100) NOT NULL,
                category       VARCHAR(50),
                display_order  INTEGER DEFAULT 0
            )
        `).catch(e => console.warn("[schemaUpdates]", e.message));

        await seedPermissionModules(db).catch(e => {
            console.error("❌ permission_modules seed failed:", e.message);
        });

        await db.query(`
            CREATE TABLE IF NOT EXISTS user_permissions (
                id                SERIAL PRIMARY KEY,
                user_id           INTEGER REFERENCES users(id) ON DELETE CASCADE,
                module_key        VARCHAR(50) REFERENCES permission_modules(module_key),
                can_view          BOOLEAN DEFAULT false,
                can_create        BOOLEAN DEFAULT false,
                can_edit          BOOLEAN DEFAULT false,
                can_delete        BOOLEAN DEFAULT false,
                branch_restricted BOOLEAN DEFAULT false,
                created_at        TIMESTAMP DEFAULT NOW(),
                updated_at        TIMESTAMP DEFAULT NOW(),
                UNIQUE(user_id, module_key)
            )
        `).catch(e => console.warn("[schemaUpdates]", e.message));

        // The CREATE TABLE above is a no-op wherever user_permissions already
        // exists in the old permission_id-based shape (schemaDef.js's original
        // definition — true in every environment, including fresh installs,
        // since that definition was never updated). Migrate it forward here
        // instead of leaving the module_key/can_* columns permanently missing.
        await db.query(`ALTER TABLE user_permissions ADD COLUMN IF NOT EXISTS module_key VARCHAR(50) REFERENCES permission_modules(module_key)`).catch(e => console.warn("[schemaUpdates]", e.message));
        await db.query(`ALTER TABLE user_permissions ADD COLUMN IF NOT EXISTS can_view BOOLEAN DEFAULT false`).catch(e => console.warn("[schemaUpdates]", e.message));
        await db.query(`ALTER TABLE user_permissions ADD COLUMN IF NOT EXISTS can_create BOOLEAN DEFAULT false`).catch(e => console.warn("[schemaUpdates]", e.message));
        await db.query(`ALTER TABLE user_permissions ADD COLUMN IF NOT EXISTS can_edit BOOLEAN DEFAULT false`).catch(e => console.warn("[schemaUpdates]", e.message));
        await db.query(`ALTER TABLE user_permissions ADD COLUMN IF NOT EXISTS can_delete BOOLEAN DEFAULT false`).catch(e => console.warn("[schemaUpdates]", e.message));
        await db.query(`ALTER TABLE user_permissions ADD COLUMN IF NOT EXISTS branch_restricted BOOLEAN DEFAULT false`).catch(e => console.warn("[schemaUpdates]", e.message));
        await db.query(`ALTER TABLE user_permissions ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP DEFAULT NOW()`).catch(e => console.warn("[schemaUpdates]", e.message));
        // Old schema's permission_id was NOT NULL — new module_key-based rows
        // don't supply it, so it must become optional.
        await db.query(`ALTER TABLE user_permissions ALTER COLUMN permission_id DROP NOT NULL`).catch(e => console.warn("[schemaUpdates]", e.message));
        await db.query(`ALTER TABLE user_permissions ADD CONSTRAINT user_permissions_user_module_unique UNIQUE (user_id, module_key)`).catch(e => console.warn("[schemaUpdates]", e.message));

        await db.query(`
            CREATE TABLE IF NOT EXISTS permission_templates (
                id             SERIAL PRIMARY KEY,
                template_name  VARCHAR(100) NOT NULL,
                description    TEXT,
                company_id     INTEGER,
                is_system      BOOLEAN DEFAULT false,
                created_at     TIMESTAMP DEFAULT NOW()
            )
        `).catch(e => console.warn("[schemaUpdates]", e.message));

        await db.query(`
            CREATE TABLE IF NOT EXISTS permission_template_items (
                id          SERIAL PRIMARY KEY,
                template_id INTEGER REFERENCES permission_templates(id) ON DELETE CASCADE,
                module_key  VARCHAR(50) REFERENCES permission_modules(module_key),
                can_view    BOOLEAN DEFAULT false,
                can_create  BOOLEAN DEFAULT false,
                can_edit    BOOLEAN DEFAULT false,
                can_delete  BOOLEAN DEFAULT false
            )
        `).catch(e => console.warn("[schemaUpdates]", e.message));

        // System permission templates (idempotent — skip if names already exist)
        await seedPermissionTemplates(db).catch(e => {
            console.error("❌ permission_templates seed failed:", e.message);
        });

        await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS permission_template_id INTEGER REFERENCES permission_templates(id)`).catch(e => console.warn("[schemaUpdates]", e.message));
        await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS job_title VARCHAR(100)`).catch(e => console.warn("[schemaUpdates]", e.message));

        // ── Strict branch billing controls: round-off approval + ledger correction requests ──
        // customer_id references users(id) — this schema has no separate customers table,
        // customers are users with role IN ('user','customer').
        await db.query(`
            CREATE TABLE IF NOT EXISTS roundoff_requests (
                id                      SERIAL PRIMARY KEY,
                company_id              INTEGER NOT NULL,
                invoice_id              INTEGER REFERENCES invoices(id),
                branch_id               INTEGER REFERENCES branches(id),
                requested_by            INTEGER REFERENCES users(id),
                customer_id             INTEGER REFERENCES users(id),
                original_amount         NUMERIC(12,2) NOT NULL,
                requested_roundoff      NUMERIC(12,2) NOT NULL,
                requested_final_amount  NUMERIC(12,2) NOT NULL,
                reason                  TEXT NOT NULL,
                status                  VARCHAR(20) DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
                approved_by             INTEGER REFERENCES users(id),
                approved_at             TIMESTAMP,
                rejection_reason        TEXT,
                created_at              TIMESTAMP DEFAULT NOW(),
                updated_at              TIMESTAMP DEFAULT NOW()
            )
        `).catch(e => console.warn("[schemaUpdates]", e.message));

        await db.query(`
            CREATE TABLE IF NOT EXISTS ledger_correction_requests (
                id               SERIAL PRIMARY KEY,
                company_id       INTEGER NOT NULL,
                branch_id        INTEGER REFERENCES branches(id),
                requested_by     INTEGER REFERENCES users(id),
                correction_type  VARCHAR(50) NOT NULL,
                description      TEXT NOT NULL,
                amount           NUMERIC(12,2),
                payment_mode     VARCHAR(20),
                reference_date   DATE,
                status           VARCHAR(20) DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
                approved_by      INTEGER REFERENCES users(id),
                approved_at      TIMESTAMP,
                rejection_reason TEXT,
                created_at       TIMESTAMP DEFAULT NOW()
            )
        `).catch(e => console.warn("[schemaUpdates]", e.message));

        // ── Tenant pricing & trial support ──────────────────────────────────
        await db.query(`ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS monthly_price NUMERIC(10,2) DEFAULT 0`).catch(e => console.warn("[schemaUpdates]", e.message));
        await db.query(`ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS quarterly_price NUMERIC(10,2) DEFAULT 0`).catch(e => console.warn("[schemaUpdates]", e.message));
        await db.query(`ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS yearly_price NUMERIC(10,2) DEFAULT 0`).catch(e => console.warn("[schemaUpdates]", e.message));
        await db.query(`ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS billing_cycle VARCHAR(20) DEFAULT 'monthly'`).catch(e => console.warn("[schemaUpdates]", e.message));
        await db.query(`ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS max_invoices_per_month INTEGER DEFAULT 500`).catch(e => console.warn("[schemaUpdates]", e.message));
        await db.query(`ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS trial_ends_at DATE`).catch(e => console.warn("[schemaUpdates]", e.message));

        // ── Customer Debt Settlement module ──────────────────────────────────
        // Note: customer_id references users(id) — this schema has no separate
        // customers table; customers are users rows with role IN ('user','customer').
        await db.query(`
            CREATE TABLE IF NOT EXISTS debt_settlements (
                id                  SERIAL PRIMARY KEY,
                company_id          INTEGER NOT NULL REFERENCES companies(id),
                branch_id           INTEGER REFERENCES branches(id),
                settlement_number   VARCHAR(30) UNIQUE NOT NULL,
                customer_id         INTEGER REFERENCES users(id),
                settlement_date     DATE NOT NULL DEFAULT CURRENT_DATE,
                settlement_type     VARCHAR(20) NOT NULL
                                    CHECK (settlement_type IN ('goods','asset','cheque','mixed','cash_partial')),
                total_value         NUMERIC(12,2) NOT NULL DEFAULT 0,
                outstanding_before  NUMERIC(12,2) DEFAULT 0,
                outstanding_after   NUMERIC(12,2) DEFAULT 0,
                cash_amount         NUMERIC(12,2) DEFAULT 0,
                goods_amount        NUMERIC(12,2) DEFAULT 0,
                asset_amount        NUMERIC(12,2) DEFAULT 0,
                cheque_amount       NUMERIC(12,2) DEFAULT 0,
                status              VARCHAR(20) DEFAULT 'pending'
                                    CHECK (status IN ('pending','approved','rejected','voided')),
                is_conditional      BOOLEAN DEFAULT false,
                legal_transfer_done BOOLEAN DEFAULT false,
                notes               TEXT,
                rejection_reason    TEXT,
                recorded_by         INTEGER REFERENCES users(id),
                approved_by         INTEGER REFERENCES users(id),
                approved_at         TIMESTAMP,
                created_at          TIMESTAMP DEFAULT NOW(),
                updated_at          TIMESTAMP DEFAULT NOW()
            )
        `).catch(e => console.warn("[schemaUpdates]", e.message));
        await db.query(`CREATE INDEX IF NOT EXISTS idx_debt_settlements_company ON debt_settlements(company_id, status)`).catch(e => console.warn("[schemaUpdates]", e.message));
        await db.query(`CREATE INDEX IF NOT EXISTS idx_debt_settlements_customer ON debt_settlements(customer_id)`).catch(e => console.warn("[schemaUpdates]", e.message));

        await db.query(`
            CREATE TABLE IF NOT EXISTS settlement_invoice_links (
                id               SERIAL PRIMARY KEY,
                settlement_id    INTEGER REFERENCES debt_settlements(id) ON DELETE CASCADE,
                invoice_id       INTEGER REFERENCES invoices(id),
                invoice_number   VARCHAR(50),
                amount_allocated NUMERIC(12,2) NOT NULL,
                created_at       TIMESTAMP DEFAULT NOW()
            )
        `).catch(e => console.warn("[schemaUpdates]", e.message));

        await db.query(`
            CREATE TABLE IF NOT EXISTS settlement_goods_items (
                id             SERIAL PRIMARY KEY,
                settlement_id  INTEGER REFERENCES debt_settlements(id) ON DELETE CASCADE,
                description    VARCHAR(200) NOT NULL,
                quantity       INTEGER DEFAULT 1,
                unit           VARCHAR(20) DEFAULT 'pcs',
                condition      VARCHAR(20) DEFAULT 'good'
                               CHECK (condition IN ('new','good','fair','poor')),
                rate           NUMERIC(10,2) DEFAULT 0,
                total_value    NUMERIC(12,2) DEFAULT 0,
                stock_type     VARCHAR(20) DEFAULT 'fresh'
                               CHECK (stock_type IN ('fresh','mistake')),
                added_to_stock BOOLEAN DEFAULT false,
                notes          TEXT,
                created_at     TIMESTAMP DEFAULT NOW()
            )
        `).catch(e => console.warn("[schemaUpdates]", e.message));

        await db.query(`
            CREATE TABLE IF NOT EXISTS settlement_assets_items (
                id                     SERIAL PRIMARY KEY,
                settlement_id          INTEGER REFERENCES debt_settlements(id) ON DELETE CASCADE,
                asset_name             VARCHAR(200) NOT NULL,
                asset_type             VARCHAR(50) NOT NULL,
                condition              VARCHAR(20) DEFAULT 'good',
                weight_grams           NUMERIC(10,3),
                purity_percent         NUMERIC(5,2),
                rate_per_gram          NUMERIC(10,2),
                customer_claimed_value NUMERIC(12,2),
                agreed_value           NUMERIC(12,2) NOT NULL,
                serial_number          VARCHAR(100),
                document_number        VARCHAR(100),
                needs_legal_transfer   BOOLEAN DEFAULT false,
                transfer_done          BOOLEAN DEFAULT false,
                transfer_done_date     DATE,
                disposal_status        VARCHAR(20) DEFAULT 'held'
                                       CHECK (disposal_status IN ('held','sold','returned','written_off')),
                disposal_value         NUMERIC(12,2),
                notes                  TEXT,
                created_at             TIMESTAMP DEFAULT NOW()
            )
        `).catch(e => console.warn("[schemaUpdates]", e.message));

        await db.query(`
            CREATE TABLE IF NOT EXISTS settlement_cheque_items (
                id             SERIAL PRIMARY KEY,
                settlement_id  INTEGER REFERENCES debt_settlements(id) ON DELETE CASCADE,
                bank_name      VARCHAR(100) NOT NULL,
                account_holder VARCHAR(200),
                cheque_number  VARCHAR(50) NOT NULL,
                cheque_date    DATE NOT NULL,
                amount         NUMERIC(12,2) NOT NULL,
                status         VARCHAR(20) DEFAULT 'pending'
                               CHECK (status IN ('pending','cleared','bounced','cancelled')),
                cleared_date   DATE,
                bounce_reason  TEXT,
                bank_charges   NUMERIC(10,2) DEFAULT 0,
                created_at     TIMESTAMP DEFAULT NOW()
            )
        `).catch(e => console.warn("[schemaUpdates]", e.message));

        await db.query(`
            CREATE TABLE IF NOT EXISTS settlement_history (
                id            SERIAL PRIMARY KEY,
                settlement_id INTEGER REFERENCES debt_settlements(id),
                action        VARCHAR(50) NOT NULL,
                done_by       INTEGER REFERENCES users(id),
                done_by_name  VARCHAR(200),
                notes         TEXT,
                created_at    TIMESTAMP DEFAULT NOW()
            )
        `).catch(e => console.warn("[schemaUpdates]", e.message));

        // Team Hub requests submitted from the Employee Portal login (a real
        // users row with employee_id set) carry the employee's id too, so an
        // approved advance_request/expense_claim can be resolved back to a
        // real employees(id) without guessing at the users<->employees link.
        await db.query(`ALTER TABLE hub_forms ADD COLUMN IF NOT EXISTS submitted_by_employee_id INTEGER REFERENCES employees(id)`).catch(e => console.warn("[schemaUpdates]", e.message));

        // "Save Draft (Continue Later)" on long forms (Purchase Bill, etc.) was
        // storing the draft in browser localStorage — which is scoped to the
        // exact origin, so it vanished the moment the app redeployed to a new
        // Vercel preview URL (a new origin has its own empty localStorage).
        // One draft per (company, user, form): saving overwrites the previous
        // one, exactly like the old localStorage slot did.
        await db.query(`
            CREATE TABLE IF NOT EXISTS document_drafts (
                id          SERIAL PRIMARY KEY,
                company_id  INTEGER NOT NULL,
                user_id     INTEGER NOT NULL,
                form_type   VARCHAR(50) NOT NULL,
                draft_data  JSONB NOT NULL,
                updated_at  TIMESTAMP DEFAULT NOW(),
                created_at  TIMESTAMP DEFAULT NOW(),
                UNIQUE(company_id, user_id, form_type)
            )
        `).catch(e => console.warn("[schemaUpdates]", e.message));

        // ── Performance indexes ─────────────────────────────────────────────
        // Nearly every query in this codebase filters by company_id, but only
        // 4 indexes existed anywhere in the schema before this — every hot-path
        // table below was relying on a sequential scan. Cheap, additive, and
        // safe to run on every boot (IF NOT EXISTS is a no-op after the first).
        const perfIndexes = [
            `CREATE INDEX IF NOT EXISTS idx_invoices_company_date ON invoices(company_id, invoice_date DESC)`,
            `CREATE INDEX IF NOT EXISTS idx_invoices_customer ON invoices(customer_id)`,
            `CREATE INDEX IF NOT EXISTS idx_purchase_bills_company_date ON purchase_bills(company_id, bill_date DESC)`,
            `CREATE INDEX IF NOT EXISTS idx_purchase_bills_supplier ON purchase_bills(supplier_id)`,
            `CREATE INDEX IF NOT EXISTS idx_products_company ON products(company_id)`,
            `CREATE INDEX IF NOT EXISTS idx_cash_ledger_company_date ON cash_ledger(company_id, date)`,
            `CREATE INDEX IF NOT EXISTS idx_bank_ledger_company_date ON bank_ledger(company_id, date)`,
            `CREATE INDEX IF NOT EXISTS idx_inventory_company_product ON inventory(company_id, product_id)`,
            `CREATE INDEX IF NOT EXISTS idx_branch_inventory_branch_product ON branch_inventory(branch_id, product_id)`,
            `CREATE INDEX IF NOT EXISTS idx_customer_ledger_customer ON customer_ledger(customer_id, company_id)`,
            `CREATE INDEX IF NOT EXISTS idx_ledger_entries_company_date ON ledger_entries(company_id, entry_date)`,
            `CREATE INDEX IF NOT EXISTS idx_ledger_entries_account ON ledger_entries(account_id)`,
            `CREATE INDEX IF NOT EXISTS idx_users_company ON users(company_id)`,
            `CREATE INDEX IF NOT EXISTS idx_employees_company ON employees(company_id)`,
            `CREATE INDEX IF NOT EXISTS idx_transactions_company_date ON transactions(company_id, transaction_date)`,
            `CREATE INDEX IF NOT EXISTS idx_transaction_lines_transaction ON transaction_lines(transaction_id)`,
            `CREATE INDEX IF NOT EXISTS idx_inventory_movements_company_branch ON inventory_movements(company_id, branch_id, product_id)`,
        ];
        for (const idx of perfIndexes) {
            await db.query(idx).catch((e) => console.warn('[schemaUpdates] index skipped:', e.message));
        }

        // ── Backdated transactions — promoted here from lazy per-route creation
        // (backdatedRoutes.js) because customer/supplier ledger queries and the
        // customer list query now read this table too; those must never fail on
        // a fresh company that hasn't visited the Backdated Entries page yet.
        await db.query(`
            CREATE TABLE IF NOT EXISTS backdated_transactions (
                id                   SERIAL PRIMARY KEY,
                company_id           INTEGER NOT NULL,
                branch_id            INTEGER REFERENCES branches(id),
                transaction_type     VARCHAR(30) NOT NULL
                    CHECK (transaction_type IN (
                        'cash_in','cash_out','bank_in','bank_out','sale','purchase',
                        'expense','payment_received','payment_made','opening_balance',
                        'adjustment','other'
                    )),
                transaction_date     DATE NOT NULL,
                amount               NUMERIC(14,2) NOT NULL,
                description          TEXT NOT NULL,
                reference_number     VARCHAR(100),
                party_name           VARCHAR(200),
                party_type           VARCHAR(20)
                    CHECK (party_type IN ('customer','supplier','employee','other') OR party_type IS NULL),
                party_id             INTEGER,
                account_type         VARCHAR(20) DEFAULT 'cash'
                    CHECK (account_type IN ('cash','bank')),
                bank_account_name    VARCHAR(100),
                payment_mode         VARCHAR(30) DEFAULT 'cash',
                category             VARCHAR(100),
                affects_reports      BOOLEAN DEFAULT true,
                affects_balance      BOOLEAN DEFAULT false,
                backdated_reason     TEXT NOT NULL,
                backdated_by         INTEGER REFERENCES users(id),
                backdated_at         TIMESTAMP DEFAULT NOW(),
                approved_by          INTEGER REFERENCES users(id),
                approved_at          TIMESTAMP,
                approval_status      VARCHAR(20) DEFAULT 'approved'
                    CHECK (approval_status IN ('pending','approved','rejected')),
                is_reversed          BOOLEAN DEFAULT false,
                reversed_by          INTEGER REFERENCES users(id),
                reversed_at          TIMESTAMP,
                reversal_reason      TEXT,
                original_transaction_id INTEGER,
                notes                TEXT,
                created_at           TIMESTAMP DEFAULT NOW(),
                updated_at           TIMESTAMP DEFAULT NOW()
            )
        `).catch((e) => console.warn('[schemaUpdates] backdated_transactions skipped:', e.message));
        await db.query(`
            CREATE TABLE IF NOT EXISTS backdated_audit (
                id                        SERIAL PRIMARY KEY,
                company_id                INTEGER NOT NULL,
                backdated_transaction_id  INTEGER REFERENCES backdated_transactions(id),
                action                    VARCHAR(50) NOT NULL,
                done_by                   INTEGER REFERENCES users(id),
                done_by_name              VARCHAR(200),
                previous_data             JSONB,
                new_data                  JSONB,
                ip_address                VARCHAR(50),
                notes                     TEXT,
                created_at                TIMESTAMP DEFAULT NOW()
            )
        `).catch((e) => console.warn('[schemaUpdates] backdated_audit skipped:', e.message));
        await db.query(`CREATE INDEX IF NOT EXISTS idx_bd_company_date ON backdated_transactions(company_id, transaction_date)`).catch(() => {});
        await db.query(`CREATE INDEX IF NOT EXISTS idx_bd_type ON backdated_transactions(transaction_type, company_id)`).catch(() => {});
        await db.query(`CREATE INDEX IF NOT EXISTS idx_bd_party ON backdated_transactions(party_id, party_type)`).catch(() => {});
        await db.query(`CREATE INDEX IF NOT EXISTS idx_bd_branch ON backdated_transactions(branch_id, transaction_date)`).catch(() => {});
        await db.query(`CREATE INDEX IF NOT EXISTS idx_bd_audit ON backdated_audit(backdated_transaction_id)`).catch(() => {});

        // Set/bundle products: tracks which component products (and how many units of
        // each) were consumed to build one unit of a Set product, so stock movements
        // can be reversed/audited later.
        await db.query(`
            CREATE TABLE IF NOT EXISTS product_set_components (
                id                SERIAL PRIMARY KEY,
                company_id        INTEGER NOT NULL,
                set_product_id    INTEGER NOT NULL REFERENCES products(id),
                component_product_id INTEGER NOT NULL REFERENCES products(id),
                qty_per_set       NUMERIC(10,2) NOT NULL DEFAULT 1,
                created_at        TIMESTAMP DEFAULT NOW(),
                UNIQUE(set_product_id, component_product_id)
            )
        `).catch((e) => console.warn('[schemaUpdates] product_set_components skipped:', e.message));
        await db.query(`CREATE INDEX IF NOT EXISTS idx_psc_set ON product_set_components(set_product_id)`).catch(() => {});

        console.log("✅ Schema Updates Completed.");
    } catch (err) {
        console.error("❌ Schema Update Error:", err);
    }
};