/**
 * Tables, columns and indexes created on every boot. ADDITIVE ONLY.
 *
 * Nothing here may change, delete or reinterpret an existing row. Each statement
 * runs on its own, so one failure cannot stop the ones after it. Corrections to
 * live data belong in scripts/dataRepairs.js, which a person runs by hand.
 *
 * Deliberately NOT here, although older versions of schemaUpdates.js had them:
 *
 *  - user_permissions.module_key / can_* : checkPermission() lets a user with no
 *    matching row through, and errors (403) while the column is missing. Adding
 *    the columns alone would open staff creation and password resets to every
 *    non-admin login. Fix checkPermission() first.
 *  - UNIQUE (company_id, invoice_type, series_number) on invoices: numbering
 *    restarts every month and per branch, so it would reject valid invoices.
 *  - DROP TABLE invoice_number_series: it reset invoice numbering on every boot.
 *  - DEFAULTs on loans.loan_type and loan_payments.payment_type: they would label
 *    every existing row 'BANK' / 'emi'. The columns are added empty instead.
 */
import * as db from './pg.js';
import { seedPermissionModules, seedPermissionTemplates } from '../config/permissionModulesSeed.js';

export const ADDITIVE_STATEMENTS = [
    // ── Bill format & customer notifications ──────────────────────────────
    `CREATE TABLE IF NOT EXISTS bill_format_settings (
         id               SERIAL PRIMARY KEY,
         company_id       INTEGER REFERENCES companies(id) UNIQUE,
         logo_url         TEXT,
         business_name    TEXT,
         address          TEXT,
         gstin            TEXT,
         phone            TEXT,
         email            TEXT,
         bill_title       VARCHAR(100) DEFAULT 'Tax Invoice',
         show_hsn         BOOLEAN DEFAULT TRUE,
         show_gst_breakup BOOLEAN DEFAULT TRUE,
         show_barcode     BOOLEAN DEFAULT TRUE,
         show_branch_name BOOLEAN DEFAULT TRUE,
         footer_message   TEXT,
         paper_size       VARCHAR(50) DEFAULT 'A4',
         updated_at       TIMESTAMP DEFAULT CURRENT_TIMESTAMP
     )`,
    `ALTER TABLE bill_format_settings ADD COLUMN IF NOT EXISTS state VARCHAR(100)`,
    `ALTER TABLE bill_format_settings ADD COLUMN IF NOT EXISTS state_code VARCHAR(10)`,
    `ALTER TABLE bill_format_settings ADD COLUMN IF NOT EXISTS bank_name VARCHAR(100)`,
    `ALTER TABLE bill_format_settings ADD COLUMN IF NOT EXISTS bank_account_no VARCHAR(50)`,
    `ALTER TABLE bill_format_settings ADD COLUMN IF NOT EXISTS bank_ifsc_code VARCHAR(20)`,
    `ALTER TABLE bill_format_settings ADD COLUMN IF NOT EXISTS bill_type VARCHAR(20) DEFAULT 'INVOICE'`,
    `CREATE TABLE IF NOT EXISTS customer_notifications (
         id          SERIAL PRIMARY KEY,
         company_id  INTEGER NOT NULL REFERENCES companies(id),
         customer_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
         type        VARCHAR(50) NOT NULL,
         message     TEXT,
         details     JSONB DEFAULT '{}'::jsonb,
         is_read     BOOLEAN DEFAULT false,
         is_handled  BOOLEAN DEFAULT false,
         handled_by  INTEGER REFERENCES users(id),
         created_at  TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
         updated_at  TIMESTAMP DEFAULT CURRENT_TIMESTAMP
     )`,

    // ── Invoice sequences & loans ─────────────────────────────────────────────────────────────
    `CREATE TABLE IF NOT EXISTS invoice_sequences (
         id              SERIAL PRIMARY KEY,
         company_id      INTEGER NOT NULL,
         invoice_type    VARCHAR(50) NOT NULL,
         financial_month VARCHAR(20) NOT NULL,
         last_sequence   INTEGER NOT NULL DEFAULT 0,
         UNIQUE (company_id, invoice_type, financial_month)
     )`,
    `ALTER TABLE loans ADD COLUMN IF NOT EXISTS loan_type VARCHAR(20)`,
    `ALTER TABLE loans ADD COLUMN IF NOT EXISTS principal_outstanding NUMERIC(15,2)`,
    `ALTER TABLE loan_payments ADD COLUMN IF NOT EXISTS payment_type VARCHAR(20)`,
    `ALTER TABLE loans ALTER COLUMN duration_months DROP NOT NULL`,
    `CREATE TABLE IF NOT EXISTS loan_receipts (
         id         SERIAL PRIMARY KEY,
         loan_id    INTEGER REFERENCES loans(id) ON DELETE CASCADE,
         method     VARCHAR(20) NOT NULL,
         amount     NUMERIC(12,2) NOT NULL,
         created_at TIMESTAMP DEFAULT NOW()
     )`,
    `ALTER TABLE loans ADD COLUMN IF NOT EXISTS is_deleted BOOLEAN DEFAULT false`,
    `ALTER TABLE loans ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ`,
    `ALTER TABLE lenders ADD COLUMN IF NOT EXISTS current_balance NUMERIC(15,2) DEFAULT 0`,

    // ── Personal accounts & movement audit columns ────────────────────────
    `CREATE TABLE IF NOT EXISTS personal_accounts (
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
     )`,
    `ALTER TABLE proprietor_transactions ADD COLUMN IF NOT EXISTS personal_account_id INTEGER REFERENCES personal_accounts(id)`,
    `ALTER TABLE proprietor_transactions ADD COLUMN IF NOT EXISTS party_name VARCHAR(200)`,
    `ALTER TABLE proprietor_transactions ADD COLUMN IF NOT EXISTS reference_id INTEGER`,
    `ALTER TABLE proprietor_transactions ADD COLUMN IF NOT EXISTS reference_type VARCHAR(50)`,
    `ALTER TABLE proprietor_transactions ADD COLUMN IF NOT EXISTS affects_ledger BOOLEAN DEFAULT true`,
    `ALTER TABLE invoice_payments ADD COLUMN IF NOT EXISTS is_personal_account BOOLEAN DEFAULT false`,
    `ALTER TABLE invoice_payments ADD COLUMN IF NOT EXISTS personal_account_id INTEGER REFERENCES personal_accounts(id)`,
    `ALTER TABLE inventory_movements ADD COLUMN IF NOT EXISTS previous_qty NUMERIC(12,2)`,
    `ALTER TABLE inventory_movements ADD COLUMN IF NOT EXISTS new_qty NUMERIC(12,2)`,
    `ALTER TABLE inventory_movements ADD COLUMN IF NOT EXISTS movement_type VARCHAR(50)`,

    // ── Employees & wages ─────────────────────────────────────────────────
    `ALTER TABLE employees ADD COLUMN IF NOT EXISTS salary_type VARCHAR(20) DEFAULT 'monthly'`,
    `ALTER TABLE employees ADD COLUMN IF NOT EXISTS daily_rate NUMERIC(12,2) DEFAULT 0`,
    `ALTER TABLE employees ADD COLUMN IF NOT EXISTS weekly_rate NUMERIC(12,2) DEFAULT 0`,
    `ALTER TABLE employees ADD COLUMN IF NOT EXISTS working_days_per_week INTEGER DEFAULT 6`,
    `ALTER TABLE employees ADD COLUMN IF NOT EXISTS week_start_day VARCHAR(10) DEFAULT 'monday'`,
    `ALTER TABLE employees ADD COLUMN IF NOT EXISTS week_end_day VARCHAR(10) DEFAULT 'saturday'`,
    `CREATE TABLE IF NOT EXISTS daily_attendance (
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
     )`,
    `CREATE TABLE IF NOT EXISTS weekly_salary (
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
     )`,
    `ALTER TABLE employee_advances ADD COLUMN IF NOT EXISTS advance_week_start DATE`,
    `ALTER TABLE employee_advances ADD COLUMN IF NOT EXISTS advance_week_end DATE`,
    `ALTER TABLE employee_advances ADD COLUMN IF NOT EXISTS deduct_from_weekly BOOLEAN DEFAULT true`,

    // ── Stock lots ────────────────────────────────────────────────────────
    `CREATE TABLE IF NOT EXISTS stock_lots (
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
     )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS stock_lots_lot_number_company_idx ON stock_lots(lot_number, company_id)`,
    `CREATE TABLE IF NOT EXISTS stock_lot_inspections (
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
     )`,
    `CREATE TABLE IF NOT EXISTS sales_return_inspections (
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
     )`,
    `CREATE INDEX IF NOT EXISTS sales_return_inspections_return_idx ON sales_return_inspections(return_id)`,
    `CREATE INDEX IF NOT EXISTS sales_return_inspections_product_idx ON sales_return_inspections(product_id)`,
    `CREATE TABLE IF NOT EXISTS stock_conversions (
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
     )`,
    `CREATE TABLE IF NOT EXISTS stock_inventory (
         id           SERIAL PRIMARY KEY,
         lot_id       INTEGER REFERENCES stock_lots(id),
         product_id   INTEGER REFERENCES products(id),
         stock_type   VARCHAR(30) NOT NULL,
         quantity     INTEGER DEFAULT 0,
         avg_cost     NUMERIC(10,2) DEFAULT 0,
         total_cost   NUMERIC(12,2) DEFAULT 0,
         last_updated TIMESTAMP DEFAULT NOW(),
         UNIQUE(lot_id, stock_type)
     )`,
    `CREATE TABLE IF NOT EXISTS stock_transactions (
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
     )`,
    `ALTER TABLE invoice_line_items ADD COLUMN IF NOT EXISTS lot_id INTEGER REFERENCES stock_lots(id)`,
    `ALTER TABLE invoice_line_items ADD COLUMN IF NOT EXISTS stock_type VARCHAR(30)`,
    `ALTER TABLE invoice_line_items ADD COLUMN IF NOT EXISTS avg_cost NUMERIC(10,2) DEFAULT 0`,
    `ALTER TABLE invoice_line_items ADD COLUMN IF NOT EXISTS profit_per_piece NUMERIC(10,2) DEFAULT 0`,
    `ALTER TABLE invoice_line_items ADD COLUMN IF NOT EXISTS total_profit NUMERIC(12,2) DEFAULT 0`,
    `ALTER TABLE purchase_bills ADD COLUMN IF NOT EXISTS lot_id INTEGER REFERENCES stock_lots(id)`,
    `ALTER TABLE purchase_bills ADD COLUMN IF NOT EXISTS fresh_qty INTEGER DEFAULT 0`,
    `ALTER TABLE purchase_bills ADD COLUMN IF NOT EXISTS mistake_qty INTEGER DEFAULT 0`,
    `ALTER TABLE purchase_bills ADD COLUMN IF NOT EXISTS fresh_rate NUMERIC(10,2) DEFAULT 0`,
    `ALTER TABLE purchase_bills ADD COLUMN IF NOT EXISTS mistake_rate NUMERIC(10,2) DEFAULT 0`,
    `ALTER TABLE purchase_bills ADD COLUMN IF NOT EXISTS transport_cost NUMERIC(10,2) DEFAULT 0`,
    `ALTER TABLE ledger_entries ADD COLUMN IF NOT EXISTS company_id INTEGER`,

    // ── Inventory by stock type ───────────────────────────────────────────
    `ALTER TABLE inventory ADD COLUMN IF NOT EXISTS stock_type VARCHAR(30) DEFAULT 'fresh'`,
    `ALTER TABLE inventory ADD COLUMN IF NOT EXISTS lot_id INTEGER`,
    `ALTER TABLE inventory ADD COLUMN IF NOT EXISTS avg_cost NUMERIC(10,2) DEFAULT 0`,
    `ALTER TABLE inventory ADD COLUMN IF NOT EXISTS total_cost NUMERIC(12,2) DEFAULT 0`,
    `ALTER TABLE purchase_bills ADD COLUMN IF NOT EXISTS lot_number VARCHAR(50)`,
    `ALTER TABLE purchase_bills ADD COLUMN IF NOT EXISTS is_surplus BOOLEAN DEFAULT false`,
    `ALTER TABLE invoice_line_items ADD COLUMN IF NOT EXISTS lot_number VARCHAR(50)`,
    // transferStock() needs these: without them its notification insert aborts the
    // transaction, and the transfer reports success while saving nothing.
    `ALTER TABLE notifications ADD COLUMN IF NOT EXISTS company_id INTEGER REFERENCES companies(id)`,
    `ALTER TABLE notifications ADD COLUMN IF NOT EXISTS branch_id INTEGER REFERENCES branches(id)`,
    // One row per (product, branch, stock type, lot). The older constraints
    // allowed only one row per product, which blocks the fresh/mistake split.
    `DO $$ BEGIN
       IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'inventory_product_id_branch_id_key') THEN
         ALTER TABLE inventory DROP CONSTRAINT inventory_product_id_branch_id_key;
       END IF;
     END $$`,
    `CREATE UNIQUE INDEX IF NOT EXISTS inventory_unique_idx
     ON inventory (product_id, COALESCE(branch_id,0), stock_type, COALESCE(lot_id,0))`,
    `DO $$ BEGIN
       IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'inventory_product_id_key') THEN
         ALTER TABLE inventory DROP CONSTRAINT inventory_product_id_key;
       END IF;
     END $$`,

    // ── Transaction categories & day close ────────────────────────────────
    `CREATE TABLE IF NOT EXISTS transaction_categories (
         id          SERIAL PRIMARY KEY,
         company_id  INTEGER NOT NULL DEFAULT 0,
         name        VARCHAR(100) NOT NULL,
         type        VARCHAR(20) NOT NULL DEFAULT 'both',
         usage_count INTEGER DEFAULT 0,
         is_custom   BOOLEAN DEFAULT false,
         created_at  TIMESTAMP DEFAULT NOW()
     )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS transaction_categories_uniq
     ON transaction_categories (company_id, LOWER(name))`,
    `CREATE TABLE IF NOT EXISTS day_close_records (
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
     )`,

    // ── Permission catalogue (not user_permissions, see above) ────────────
    `CREATE TABLE IF NOT EXISTS permission_modules (
         id             SERIAL PRIMARY KEY,
         module_key     VARCHAR(50) UNIQUE NOT NULL,
         module_name    VARCHAR(100) NOT NULL,
         category       VARCHAR(50),
         display_order  INTEGER DEFAULT 0
     )`,
    `CREATE TABLE IF NOT EXISTS permission_templates (
         id             SERIAL PRIMARY KEY,
         template_name  VARCHAR(100) NOT NULL,
         description    TEXT,
         company_id     INTEGER,
         is_system      BOOLEAN DEFAULT false,
         created_at     TIMESTAMP DEFAULT NOW()
     )`,
    `CREATE TABLE IF NOT EXISTS permission_template_items (
         id          SERIAL PRIMARY KEY,
         template_id INTEGER REFERENCES permission_templates(id) ON DELETE CASCADE,
         module_key  VARCHAR(50) REFERENCES permission_modules(module_key),
         can_view    BOOLEAN DEFAULT false,
         can_create  BOOLEAN DEFAULT false,
         can_edit    BOOLEAN DEFAULT false,
         can_delete  BOOLEAN DEFAULT false
     )`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS permission_template_id INTEGER REFERENCES permission_templates(id)`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS job_title VARCHAR(100)`,

    // ── Approval requests ─────────────────────────────────────────────────
    `CREATE TABLE IF NOT EXISTS roundoff_requests (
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
     )`,
    `CREATE TABLE IF NOT EXISTS ledger_correction_requests (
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
     )`,

    // ── Subscriptions ─────────────────────────────────────────────────────
    `ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS monthly_price NUMERIC(10,2) DEFAULT 0`,
    `ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS quarterly_price NUMERIC(10,2) DEFAULT 0`,
    `ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS yearly_price NUMERIC(10,2) DEFAULT 0`,
    `ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS billing_cycle VARCHAR(20) DEFAULT 'monthly'`,
    `ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS max_invoices_per_month INTEGER DEFAULT 500`,
    `ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS trial_ends_at DATE`,

    // ── Customer debt settlement ──────────────────────────────────────────
    `CREATE TABLE IF NOT EXISTS debt_settlements (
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
     )`,
    `CREATE INDEX IF NOT EXISTS idx_debt_settlements_company ON debt_settlements(company_id, status)`,
    `CREATE INDEX IF NOT EXISTS idx_debt_settlements_customer ON debt_settlements(customer_id)`,
    `CREATE TABLE IF NOT EXISTS settlement_invoice_links (
         id               SERIAL PRIMARY KEY,
         settlement_id    INTEGER REFERENCES debt_settlements(id) ON DELETE CASCADE,
         invoice_id       INTEGER REFERENCES invoices(id),
         invoice_number   VARCHAR(50),
         amount_allocated NUMERIC(12,2) NOT NULL,
         created_at       TIMESTAMP DEFAULT NOW()
     )`,
    `CREATE TABLE IF NOT EXISTS settlement_goods_items (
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
     )`,
    `CREATE TABLE IF NOT EXISTS settlement_assets_items (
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
     )`,
    `CREATE TABLE IF NOT EXISTS settlement_cheque_items (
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
     )`,
    `CREATE TABLE IF NOT EXISTS settlement_history (
         id            SERIAL PRIMARY KEY,
         settlement_id INTEGER REFERENCES debt_settlements(id),
         action        VARCHAR(50) NOT NULL,
         done_by       INTEGER REFERENCES users(id),
         done_by_name  VARCHAR(200),
         notes         TEXT,
         created_at    TIMESTAMP DEFAULT NOW()
     )`,

    // ── Team Hub & drafts ─────────────────────────────────────────────────
    `ALTER TABLE hub_forms ADD COLUMN IF NOT EXISTS submitted_by_employee_id INTEGER REFERENCES employees(id)`,
    `CREATE TABLE IF NOT EXISTS document_drafts (
         id          SERIAL PRIMARY KEY,
         company_id  INTEGER NOT NULL,
         user_id     INTEGER NOT NULL,
         form_type   VARCHAR(50) NOT NULL,
         draft_data  JSONB NOT NULL,
         updated_at  TIMESTAMP DEFAULT NOW(),
         created_at  TIMESTAMP DEFAULT NOW(),
         UNIQUE(company_id, user_id, form_type)
     )`,

    // ── Backdated entries audit (its parent table is in reportSchema.js) ──
    `CREATE TABLE IF NOT EXISTS backdated_audit (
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
     )`,
    `CREATE INDEX IF NOT EXISTS idx_bd_company_date ON backdated_transactions(company_id, transaction_date)`,
    `CREATE INDEX IF NOT EXISTS idx_bd_type ON backdated_transactions(transaction_type, company_id)`,
    `CREATE INDEX IF NOT EXISTS idx_bd_party ON backdated_transactions(party_id, party_type)`,
    `CREATE INDEX IF NOT EXISTS idx_bd_branch ON backdated_transactions(branch_id, transaction_date)`,
    `CREATE INDEX IF NOT EXISTS idx_bd_audit ON backdated_audit(backdated_transaction_id)`,

    // ── Performance indexes ───────────────────────────────────────────────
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

const SEED_TRANSACTION_CATEGORIES = `INSERT INTO transaction_categories (company_id, name, type, is_custom) VALUES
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
     ON CONFLICT DO NOTHING`;

const oneLine = (sql) => sql.replace(/\s+/g, ' ').trim().slice(0, 90);

/** Tables and columns the statements above are meant to leave behind. */
export const expectedObjects = () => {
    const tables = new Set();
    const columns = new Set();
    const indexes = new Set();
    for (const sql of ADDITIVE_STATEMENTS) {
        const table = sql.match(/^\s*CREATE TABLE IF NOT EXISTS (\w+)/)?.[1];
        if (table) tables.add(table);
        const col = sql.match(/^\s*ALTER TABLE (\w+)\s+ADD COLUMN IF NOT EXISTS (\w+)/);
        if (col) columns.add(`${col[1]}.${col[2]}`);
        const index = sql.match(/^\s*CREATE (?:UNIQUE )?INDEX IF NOT EXISTS (\w+)/)?.[1];
        if (index) indexes.add(index);
    }
    return { tables: [...tables], columns: [...columns], indexes: [...indexes] };
};

const findMissing = async () => {
    const { tables, columns, indexes } = expectedObjects();
    const { rows } = await db.query(
        `SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = current_schema()`
    );
    const found = await db.query(`SELECT indexname FROM pg_indexes WHERE schemaname = current_schema()`);
    const haveIndexes = new Set(found.rows.map((r) => r.indexname));
    const haveTables = new Set(rows.map((r) => r.table_name));
    const haveColumns = new Set(rows.map((r) => `${r.table_name}.${r.column_name}`));
    return [
        ...tables.filter((t) => !haveTables.has(t)),
        ...columns.filter((c) => !haveColumns.has(c)),
        ...indexes.filter((i) => !haveIndexes.has(i)).map((i) => `index ${i}`),
    ];
};

export const ensureAdditiveSchema = async () => {
    for (const sql of ADDITIVE_STATEMENTS) {
        await db.query(sql).catch((e) => console.warn(`[additiveSchema] skipped "${oneLine(sql)}": ${e.message}`));
    }

    // Built-in lookup rows only; existing rows are never touched.
    await db.query(SEED_TRANSACTION_CATEGORIES)
        .catch((e) => console.warn('[additiveSchema] transaction categories seed skipped:', e.message));
    await seedPermissionModules(db)
        .catch((e) => console.warn('[additiveSchema] permission modules seed skipped:', e.message));
    await seedPermissionTemplates(db)
        .catch((e) => console.warn('[additiveSchema] permission templates seed skipped:', e.message));

    try {
        const missing = await findMissing();
        if (missing.length) console.error('❌ [additiveSchema] still missing:', missing.join(', '));
        else console.log('✅ [additiveSchema] all expected tables, columns and indexes exist.');
    } catch (e) {
        console.warn('[additiveSchema] could not verify:', e.message);
    }
};
