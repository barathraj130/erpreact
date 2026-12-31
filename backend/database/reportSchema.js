/**
 * Tables and columns the reports read, created on their own and up front.
 *
 * runSchemaUpdates() stops at its first uncaught error, so on databases where
 * that happens everything later in it is never created and reports that read
 * those tables fail. Nothing here may modify existing rows: only
 * CREATE TABLE / ADD COLUMN ... IF NOT EXISTS.
 */
import * as db from './pg.js';

const STATEMENTS = [
    `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS is_nominal BOOLEAN DEFAULT false`,
    `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS gst_added_to_customer_ledger BOOLEAN DEFAULT false`,
    `ALTER TABLE invoice_line_items ADD COLUMN IF NOT EXISTS is_return BOOLEAN DEFAULT false`,
    `ALTER TABLE invoice_line_items ADD COLUMN IF NOT EXISTS avg_cost NUMERIC(10,2) DEFAULT 0`,
    `CREATE TABLE IF NOT EXISTS sales_returns (
         id                      SERIAL PRIMARY KEY,
         company_id              INTEGER NOT NULL,
         branch_id               INTEGER NOT NULL DEFAULT 1,
         return_number           VARCHAR(50) NOT NULL,
         original_invoice_id     INTEGER,
         original_invoice_number VARCHAR(100),
         customer_id             INTEGER,
         customer_name           VARCHAR(255),
         return_date             DATE NOT NULL,
         items                   JSONB NOT NULL DEFAULT '[]',
         total_amount            NUMERIC(12,2) NOT NULL DEFAULT 0,
         notes                   TEXT,
         refund_type             VARCHAR(30) NOT NULL DEFAULT 'CREDIT_NOTE',
         created_by              INTEGER,
         created_at              TIMESTAMP DEFAULT NOW(),
         updated_at              TIMESTAMP DEFAULT NOW()
     )`,
    `CREATE TABLE IF NOT EXISTS backdated_transactions (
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
     )`,
    `CREATE TABLE IF NOT EXISTS product_set_components (
         id                SERIAL PRIMARY KEY,
         company_id        INTEGER NOT NULL,
         set_product_id    INTEGER NOT NULL REFERENCES products(id),
         component_product_id INTEGER NOT NULL REFERENCES products(id),
         qty_per_set       NUMERIC(10,2) NOT NULL DEFAULT 1,
         created_at        TIMESTAMP DEFAULT NOW(),
         UNIQUE(set_product_id, component_product_id)
     )`,
    `CREATE INDEX IF NOT EXISTS idx_psc_set ON product_set_components(set_product_id)`,
];

export const ensureReportSchema = async () => {
    for (const sql of STATEMENTS) {
        await db.query(sql).catch((e) => console.warn('[reportSchema] skipped:', e.message));
    }
};
