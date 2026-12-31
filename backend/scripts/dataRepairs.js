/**
 * Manual corrections to live data. NEVER import this from server.js.
 *
 * These used to sit in schemaUpdates.js, where they would have run on every
 * boot. Each one is a judgement about real business data, so a person previews
 * it, takes a backup, and applies it by name.
 *
 *   node scripts/dataRepairs.js                      preview every repair (read-only)
 *   node scripts/dataRepairs.js <name>               preview one, listing every row
 *   node scripts/dataRepairs.js <name> --apply       apply that one
 *   ... --company <id>                               limit to one company
 *
 * --apply runs in one transaction and stores each changed row's old value in
 * data_repair_log.
 */
import * as db from '../database/pg.js';

// Each query lists only rows whose value would change: id, label, before, after.
// $1 is the company id, or NULL for all companies.
const REPAIRS = {
    'ghost-stock': {
        what: 'Set branch stock to 0 where no incoming movement was ever recorded',
        warning: 'Movement logging is best-effort, so REAL stock can be listed here. Check against a physical count.',
        table: 'branch_inventory', column: 'current_stock',
        sql: `SELECT bi.id, p.name || ' @ branch ' || bi.branch_id AS label, bi.current_stock AS before, 0::numeric AS after
              FROM branch_inventory bi JOIN products p ON p.id = bi.product_id
              WHERE bi.current_stock > 0 AND ($1::int IS NULL OR bi.company_id = $1)
                AND NOT EXISTS (SELECT 1 FROM inventory_movements im
                                WHERE im.branch_id = bi.branch_id AND im.product_id = bi.product_id AND im.qty_in > 0)
              ORDER BY bi.id`,
    },
    'branch-stock-backfill': {
        what: 'Create the branch stock row for products that have stock but no row in any branch',
        warning: 'Run this BEFORE product-stock-cache, which would otherwise set these products to 0.',
        insert: true, table: 'branch_inventory', column: 'current_stock',
        sql: `SELECT p.id, p.name || ' @ branch ' || p.branch_id AS label, NULL::numeric AS before, p.current_stock AS after
              FROM products p
              WHERE COALESCE(p.is_deleted, false) = false AND p.branch_id IS NOT NULL AND p.current_stock > 0
                AND ($1::int IS NULL OR p.company_id = $1)
                AND NOT EXISTS (SELECT 1 FROM branch_inventory bi WHERE bi.product_id = p.id)
              ORDER BY p.id`,
    },
    'product-stock-cache': {
        what: 'Set each product total to the sum of its branch stock',
        warning: 'Products with stock but no branch row drop to 0. Preview branch-stock-backfill first.',
        table: 'products', column: 'current_stock',
        sql: `SELECT * FROM (
                SELECT p.id, p.name AS label, p.current_stock AS before,
                       COALESCE((SELECT SUM(bi.current_stock) FROM branch_inventory bi WHERE bi.product_id = p.id), 0) AS after
                FROM products p
                WHERE COALESCE(p.is_deleted, false) = false AND ($1::int IS NULL OR p.company_id = $1)
              ) x WHERE before IS DISTINCT FROM after ORDER BY id`,
    },
    'lender-balances': {
        what: 'Set each lender balance to what is left on its ACTIVE loans after recorded repayments',
        warning: 'Lenders with an opening balance but no loan drop to 0. Use "Sync from lenders" on the Loans page first.',
        table: 'lenders', column: 'current_balance',
        sql: `SELECT * FROM (
                SELECT le.id, le.lender_name AS label, le.current_balance AS before,
                       (SELECT COALESCE(SUM(GREATEST(0, l.principal_amount - COALESCE((
                            SELECT SUM(lp.principal_component) FROM loan_payments lp WHERE lp.loan_id = l.id), 0))), 0)
                        FROM loans l WHERE l.lender_id = le.id AND l.status = 'ACTIVE') AS after
                FROM lenders le WHERE ($1::int IS NULL OR le.company_id = $1)
              ) x WHERE before IS DISTINCT FROM after ORDER BY id`,
    },
    'state-codes': {
        what: 'Set blank or 33 state codes from the first two digits of the GSTIN',
        warning: 'Changes future invoices for these customers from CGST+SGST to IGST, or back.',
        table: 'users', column: 'state_code',
        sql: `SELECT u.id, COALESCE(u.nickname, u.username) || ' (' || u.gstin || ')' AS label,
                     u.state_code AS before, SUBSTRING(TRIM(u.gstin), 1, 2) AS after
              FROM users u
              WHERE COALESCE(u.state_code, '') IN ('', '33') AND TRIM(u.gstin) ~ '^[0-9]{2}'
                AND u.state_code IS DISTINCT FROM SUBSTRING(TRIM(u.gstin), 1, 2)
                AND ($1::int IS NULL OR u.company_id = $1)
              ORDER BY u.id`,
    },
};

const args = process.argv.slice(2);
const companyAt = args.indexOf('--company');
const companyId = companyAt >= 0 ? Number(args.splice(companyAt, 2)[1]) : null;
const apply = args.includes('--apply');
const [name, ...extra] = args.filter((a) => a !== '--apply');

const usageError =
    extra.length ? `Unexpected argument: ${extra.join(' ')}`
    : companyAt >= 0 && !Number.isInteger(companyId) ? '--company needs a number'
    : name && !Object.hasOwn(REPAIRS, name) ? `Unknown repair "${name}". Choose from: ${Object.keys(REPAIRS).join(', ')}`
    : apply && !name ? 'Name the one repair to apply.'
    : null;

const print = (key, rows, limit) => {
    const r = REPAIRS[key];
    console.log(`\n${key}: ${r.what}\n  ! ${r.warning}\n  ${rows.length} row(s) would change`);
    for (const x of rows.slice(0, limit)) console.log(`    #${x.id} ${x.label}: ${x.before ?? '(none)'} -> ${x.after}`);
    if (rows.length > limit) console.log(`    ... and ${rows.length - limit} more; run "${key}" alone to list them all`);
};

const applyRepair = async (client, key) => {
    const r = REPAIRS[key];
    await client.query(`CREATE TABLE IF NOT EXISTS data_repair_log (
        id SERIAL PRIMARY KEY, repair VARCHAR(50) NOT NULL, table_name VARCHAR(63) NOT NULL,
        row_id INTEGER NOT NULL, old_value TEXT, new_value TEXT, applied_at TIMESTAMP DEFAULT NOW())`);
    // Block concurrent sales/purchases between reading and writing.
    await client.query('LOCK TABLE products, branch_inventory, lenders, loans, users IN SHARE ROW EXCLUSIVE MODE');
    const { rows } = await client.query(r.sql, [companyId]);
    for (const x of rows) {
        let rowId = x.id;
        if (r.insert) {
            const ins = await client.query(
                `INSERT INTO branch_inventory (company_id, branch_id, product_id, current_stock)
                 SELECT company_id, branch_id, id, current_stock FROM products WHERE id = $1 RETURNING id`, [x.id]);
            rowId = ins.rows[0].id;
        } else {
            await client.query(`UPDATE ${r.table} SET ${r.column} = $1 WHERE id = $2`, [x.after, x.id]);
        }
        await client.query(
            `INSERT INTO data_repair_log (repair, table_name, row_id, old_value, new_value) VALUES ($1,$2,$3,$4,$5)`,
            [key, r.table, rowId, x.before, x.after]);
    }
    return rows;
};

const main = async () => {
    const client = await db.getClient();
    try {
        await client.query(apply ? 'BEGIN' : 'BEGIN READ ONLY');
        if (apply) {
            const rows = await applyRepair(client, name);
            await client.query('COMMIT');
            print(name, rows, Infinity);
            console.log(`\nAPPLIED ${name}: ${rows.length} row(s). Old values are in data_repair_log.`);
        } else {
            for (const key of name ? [name] : Object.keys(REPAIRS)) {
                const { rows } = await client.query(REPAIRS[key].sql, [companyId]);
                print(key, rows, name ? Infinity : 10);
            }
            await client.query('ROLLBACK');
            console.log('\nPreview only. Nothing was changed.');
        }
    } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        throw e;
    } finally {
        client.release();
    }
};

if (usageError) {
    console.error(usageError);
    process.exitCode = 1;
} else {
    await main().catch((e) => {
        console.error('Failed, nothing changed:', e.message);
        if (e.code === '42703' || e.code === '42P01') console.error('Start the updated server once first: it adds the missing columns and tables.');
        process.exitCode = 1;
    });
}
await db.pool.end();
