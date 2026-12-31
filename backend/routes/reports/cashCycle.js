// backend/routes/reports/cashCycle.js
//
// Cash Conversion Cycle (CCC) — how many days money stays locked in the
// business between paying suppliers and collecting from customers.
//
//   DIO  = stock value (at cost)  / cost of goods sold × days
//   DSO  = customer outstanding   / net sales          × days
//   DPO  = supplier outstanding   / net purchases      × days
//   CCC  = DIO + DSO − DPO
//
// READ ONLY: this file only runs SELECTs. Balances are today's balances;
// sales/purchases/COGS are totals for the rolling window ending today.
import express from 'express';
import * as db from '../../database/pg.js';
import authMiddleware, { requireInternalStaff } from '../../middlewares/jwtAuthMiddleware.js';
import { invoiceOwed, isNominalBill } from '../../utils/invoiceOwed.js';

const router = express.Router();

const ALLOWED_DAYS = [90, 180, 365];
const TODAY = `(NOW() AT TIME ZONE 'Asia/Kolkata')::date`;
const num = (v) => {
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : 0;
};
const round1 = (v) => (v === null ? null : Math.round(v * 10) / 10);

const REAL_INVOICE = (a) => `
  COALESCE(${a}.is_deleted, false) = false
  AND COALESCE(${a}.is_nominal, false) = false
  AND COALESCE(${a}.bill_purpose, '') != 'name_only'
  AND UPPER(COALESCE(${a}.invoice_type, '')) != 'SALES_RETURN'`;

// First real sale/purchase inside the window. A company with 60 days of data
// must be divided by 60, not 365, or every figure comes out inflated.
const WINDOW_SQL = `
  WITH activity AS (
    SELECT MIN(i.invoice_date)::date AS d FROM invoices i WHERE i.company_id = $1 AND ${REAL_INVOICE('i')}
    UNION ALL
    SELECT MIN(pb.bill_date)::date FROM purchase_bills pb WHERE pb.company_id = $1 AND COALESCE(pb.is_deleted, false) = false
    UNION ALL
    SELECT MIN(bt.transaction_date)::date FROM backdated_transactions bt
    WHERE bt.company_id = $1 AND bt.is_reversed = false AND bt.affects_reports = true
      AND bt.transaction_type IN ('sale', 'purchase')
  )
  SELECT ${TODAY}::text AS to_date,
         GREATEST(${TODAY} - ($2::int - 1), LEAST(COALESCE(MIN(d), ${TODAY}), ${TODAY}))::text AS from_date,
         (${TODAY} - GREATEST(${TODAY} - ($2::int - 1), LEAST(COALESCE(MIN(d), ${TODAY}), ${TODAY})) + 1) AS days
  FROM activity`;

// Same balance definition as the Customers page (userRoutes.js).
const CUSTOMERS_SQL = `
  WITH inv AS (
    SELECT customer_id,
      SUM(CASE WHEN UPPER(COALESCE(invoice_type,'')) != 'SALES_RETURN' THEN ${invoiceOwed('invoices')} ELSE -total_amount END)
        FILTER (WHERE COALESCE(bill_purpose,'') != 'name_only') AS billed,
      SUM(COALESCE(discount_amount, 0))
        FILTER (WHERE UPPER(COALESCE(invoice_type,'')) != 'SALES_RETURN' AND NOT (${isNominalBill('invoices')})) AS discount
    FROM invoices WHERE company_id = $1 AND COALESCE(is_deleted, false) = false GROUP BY customer_id
  ),
  pay AS (
    SELECT i.customer_id, SUM(ip.amount) AS amt
    FROM invoice_payments ip JOIN invoices i ON i.id = ip.invoice_id
    WHERE i.company_id = $1 AND COALESCE(i.is_deleted, false) = false GROUP BY i.customer_id
  ),
  tx_ref AS (
    SELECT reference_id AS customer_id,
      SUM(CASE WHEN type = 'CUSTOMER_PAYMENT' THEN -amount ELSE amount END) AS amt
    FROM transactions
    WHERE company_id = $1 AND type IN ('CUSTOMER_PAYMENT', 'PAYMENT_TO_CUSTOMER', 'NSB_GST_TO_CUSTOMER')
    GROUP BY reference_id
  ),
  tx_user AS (
    SELECT user_id AS customer_id, SUM(amount) AS amt
    FROM transactions WHERE company_id = $1 AND type IN ('GUIDELINE_TRANSFER', 'ROUND_OFF') GROUP BY user_id
  ),
  ret AS (
    SELECT customer_id, SUM(total_amount) AS amt,
      SUM(total_amount) FILTER (WHERE return_date BETWEEN $2::date AND $3::date) AS period_amt
    FROM sales_returns WHERE company_id = $1 GROUP BY customer_id
  ),
  bd AS (
    SELECT party_id AS customer_id,
      SUM(CASE WHEN transaction_type IN ('sale', 'payment_made') THEN amount ELSE -amount END) AS amt
    FROM backdated_transactions
    WHERE company_id = $1 AND party_type = 'customer' AND is_reversed = false
      AND transaction_type IN ('sale', 'payment_made', 'cash_in', 'bank_in', 'payment_received')
    GROUP BY party_id
  ),
  period_sales AS (
    SELECT i.customer_id, SUM(i.total_amount) AS amt
    FROM invoices i
    WHERE i.company_id = $1 AND ${REAL_INVOICE('i')} AND i.invoice_date BETWEEN $2::date AND $3::date
    GROUP BY i.customer_id
  )
  SELECT u.id, COALESCE(NULLIF(u.nickname, ''), u.username) AS name,
    COALESCE((u.meta->>'customer_opening_balance')::numeric, COALESCE(u.initial_balance, 0))
      + COALESCE(inv.billed, 0) - COALESCE(pay.amt, 0) + COALESCE(tx_ref.amt, 0) - COALESCE(tx_user.amt, 0)
      - COALESCE(ret.amt, 0) - COALESCE(inv.discount, 0) + COALESCE(bd.amt, 0) AS outstanding,
    COALESCE(ps.amt, 0) - COALESCE(ret.period_amt, 0) AS period_value
  FROM users u
  LEFT JOIN inv ON inv.customer_id = u.id
  LEFT JOIN pay ON pay.customer_id = u.id
  LEFT JOIN tx_ref ON tx_ref.customer_id = u.id
  LEFT JOIN tx_user ON tx_user.customer_id = u.id
  LEFT JOIN ret ON ret.customer_id = u.id
  LEFT JOIN bd ON bd.customer_id = u.id
  LEFT JOIN period_sales ps ON ps.customer_id = u.id
  WHERE u.company_id = $1 AND u.role IN ('user', 'customer')`;

// Same balance definition as the supplier ledger (supplierLedgerService.js),
// recalculated here rather than read from suppliers.current_balance, which
// can be stale until someone opens the Suppliers page.
const SUPPLIERS_SQL = `
  WITH bills AS (
    SELECT supplier_id,
      SUM(total_amount - GREATEST(COALESCE(paid_amount, 0), 0)) AS unpaid,
      SUM(total_amount) FILTER (WHERE bill_date BETWEEN $2::date AND $3::date) AS period_amt
    FROM purchase_bills WHERE company_id = $1 AND COALESCE(is_deleted, false) = false AND supplier_id IS NOT NULL
    GROUP BY supplier_id
  ),
  tx AS (
    SELECT reference_id AS supplier_id, SUM(amount) AS amt
    FROM transactions
    WHERE company_id = $1 AND reference_type IN ('SUPPLIER_PAYMENT', 'supplier')
      AND COALESCE(bill_purpose, 'real') != 'excluded'
    GROUP BY reference_id
  ),
  bd AS (
    SELECT party_id AS supplier_id,
      SUM(CASE WHEN transaction_type = 'purchase' THEN amount ELSE -amount END) AS amt
    FROM backdated_transactions
    WHERE company_id = $1 AND party_type = 'supplier' AND is_reversed = false
      AND transaction_type IN ('purchase', 'payment_made', 'cash_out', 'bank_out', 'expense')
    GROUP BY party_id
  )
  SELECT s.id, s.name,
    COALESCE(s.opening_balance, 0) + COALESCE(bills.unpaid, 0) - COALESCE(tx.amt, 0) + COALESCE(bd.amt, 0) AS outstanding,
    COALESCE(bills.period_amt, 0) AS period_value
  FROM suppliers s
  LEFT JOIN bills ON bills.supplier_id = s.id
  LEFT JOIN tx ON tx.supplier_id = s.id
  LEFT JOIN bd ON bd.supplier_id = s.id
  WHERE s.company_id = $1`;

const TOTALS_SQL = `
  SELECT
    (SELECT COALESCE(SUM(i.total_amount), 0) FROM invoices i
      WHERE i.company_id = $1 AND ${REAL_INVOICE('i')} AND i.invoice_date BETWEEN $2::date AND $3::date) AS invoice_sales,
    (SELECT COALESCE(SUM(total_amount), 0) FROM sales_returns
      WHERE company_id = $1 AND return_date BETWEEN $2::date AND $3::date) AS sales_returns,
    (SELECT COALESCE(SUM(amount), 0) FROM backdated_transactions
      WHERE company_id = $1 AND transaction_type = 'sale' AND is_reversed = false AND affects_reports = true
        AND transaction_date BETWEEN $2::date AND $3::date) AS backdated_sales,
    (SELECT COALESCE(SUM(total_amount), 0) FROM purchase_bills
      WHERE company_id = $1 AND COALESCE(is_deleted, false) = false
        AND bill_date BETWEEN $2::date AND $3::date) AS purchases,
    (SELECT COALESCE(SUM(amount), 0) FROM backdated_transactions
      WHERE company_id = $1 AND transaction_type = 'purchase' AND is_reversed = false AND affects_reports = true
        AND transaction_date BETWEEN $2::date AND $3::date) AS backdated_purchases,
    (SELECT COALESCE(SUM(GREATEST(0, total_amount - COALESCE(paid_amount, 0))), 0) FROM purchase_bills
      WHERE company_id = $1 AND COALESCE(is_deleted, false) = false AND supplier_id IS NULL) AS unlinked_payables`;

// Cost per sold line: lot cost recorded at sale → product cost price → a Set's
// component costs → cost of a product with the same name (free-text lines).
const COGS_SQL = `
  WITH set_cost AS (
    SELECT c.set_product_id AS product_id, SUM(c.qty_per_set * cp.cost_price) AS cost
    FROM product_set_components c JOIN products cp ON cp.id = c.component_product_id
    WHERE c.company_id = $1
    GROUP BY c.set_product_id
    HAVING BOOL_AND(COALESCE(cp.cost_price, 0) > 0)
  ),
  name_cost AS (
    SELECT LOWER(TRIM(name)) AS key, AVG(cost_price) AS cost
    FROM products WHERE company_id = $1 AND COALESCE(is_deleted, false) = false AND cost_price > 0
    GROUP BY LOWER(TRIM(name))
  ),
  lines AS (
    SELECT l.quantity, l.quantity * l.unit_price AS value,
      COALESCE(NULLIF(l.avg_cost, 0), NULLIF(p.cost_price, 0), sc.cost, nc.cost) AS cost
    FROM invoice_line_items l
    JOIN invoices i ON i.id = l.invoice_id
    LEFT JOIN products p ON p.id = l.product_id AND p.company_id = $1
    LEFT JOIN set_cost sc ON sc.product_id = l.product_id
    LEFT JOIN name_cost nc ON nc.key = LOWER(TRIM(l.description))
    WHERE i.company_id = $1 AND ${REAL_INVOICE('i')} AND COALESCE(l.is_return, false) = false
      AND i.invoice_date BETWEEN $2::date AND $3::date
  )
  SELECT COALESCE(SUM(value), 0) AS line_value,
    COALESCE(SUM(value) FILTER (WHERE cost IS NOT NULL), 0) AS costed_value,
    COALESCE(SUM(quantity * cost), 0) AS known_cogs
  FROM lines`;

const STOCK_SQL = `
  WITH sold AS (
    SELECT x.product_id, SUM(x.qty) AS qty FROM (
      SELECT COALESCE(c.component_product_id, l.product_id) AS product_id,
             l.quantity * COALESCE(c.qty_per_set, 1) AS qty
      FROM invoice_line_items l
      JOIN invoices i ON i.id = l.invoice_id
      LEFT JOIN product_set_components c ON c.set_product_id = l.product_id AND c.company_id = $1
      WHERE i.company_id = $1 AND ${REAL_INVOICE('i')} AND COALESCE(l.is_return, false) = false
        AND i.invoice_date BETWEEN $2::date AND $3::date AND l.product_id IS NOT NULL
    ) x GROUP BY x.product_id
  )
  SELECT p.id, p.name, p.current_stock, COALESCE(p.cost_price, 0) AS cost_price,
    p.current_stock * COALESCE(p.cost_price, 0) AS stock_value, COALESCE(sold.qty, 0) AS sold_qty
  FROM products p LEFT JOIN sold ON sold.product_id = p.id
  WHERE p.company_id = $1 AND COALESCE(p.is_deleted, false) = false AND COALESCE(p.current_stock, 0) > 0`;

/** Balance expressed as days of the matching flow. null = cannot be calculated. */
export const daysOf = (balance, flow, days) => {
  if (flow > 0) return (balance / flow) * days;
  return balance > 0 ? null : 0;
};

/** Pure calculation, kept apart from the SQL so it can be tested on its own. */
export const computeCycle = ({ days, inventory, receivables, payables, sales, purchases, cogs }) => {
  const dio = daysOf(inventory, cogs, days);
  const dso = daysOf(receivables, sales, days);
  const dpo = daysOf(payables, purchases, days);
  // With no sales there is no cycle to measure (a new company is not "0 days").
  const complete = sales > 0 && dio !== null && dso !== null && dpo !== null;
  return { dio, dso, dpo, ccc: complete ? dio + dso - dpo : null };
};

/**
 * GET /api/reports/cash-cycle?days=90|180|365
 */
router.get('/', authMiddleware, requireInternalStaff, async (req, res) => {
  const companyId = req.user.active_company_id;
  const requested = parseInt(req.query.days, 10);
  const requestedDays = ALLOWED_DAYS.includes(requested) ? requested : 90;

  try {
    const win = await db.pgGet(WINDOW_SQL, [companyId, requestedDays]);
    const days = parseInt(win.days, 10);
    const params = [companyId, win.from_date, win.to_date];

    const [customers, suppliers, totals, cost, stock] = await Promise.all([
      db.pgAll(CUSTOMERS_SQL, params),
      db.pgAll(SUPPLIERS_SQL, params),
      db.pgGet(TOTALS_SQL, params),
      db.pgGet(COGS_SQL, params),
      db.pgAll(STOCK_SQL, params),
    ]);

    // Advances (negative balances) are not netted against other parties' dues.
    const owed = (rows) => rows.reduce((s, r) => s + Math.max(0, num(r.outstanding)), 0);
    const receivables = owed(customers);
    const payables = owed(suppliers) + num(totals.unlinked_payables);
    const inventory = stock.reduce((s, r) => s + num(r.stock_value), 0);

    const invoiceSales = num(totals.invoice_sales);
    const sales = invoiceSales + num(totals.backdated_sales) - num(totals.sales_returns);
    const purchases = num(totals.purchases) + num(totals.backdated_purchases);

    // Lines with no known cost are estimated at the cost ratio of the lines
    // that have one, then the total is adjusted for returns/backdated sales.
    const lineValue = num(cost.line_value);
    const costedValue = num(cost.costed_value);
    const knownCogs = num(cost.known_cogs);
    const lineCogs = costedValue > 0 ? knownCogs * (lineValue / costedValue) : 0;
    const cogs = invoiceSales > 0 ? Math.max(0, lineCogs * (sales / invoiceSales)) : 0;
    const costCoverage = lineValue > 0 ? (costedValue / lineValue) * 100 : 0;

    const cycle = computeCycle({ days, inventory, receivables, payables, sales, purchases, cogs });
    const noCostStock = stock.filter((r) => num(r.cost_price) <= 0);

    const warnings = [];
    if (sales <= 0) warnings.push('No sales in this period, so the cycle cannot be calculated yet.');
    if (days < 30) warnings.push(`Only ${days} day(s) of transactions so far. Figures will settle after about a month of data.`);
    if (noCostStock.length) warnings.push(`${noCostStock.length} product(s) in stock have no cost price, so their stock is counted as ₹0. Stock days are understated until you set it.`);
    if (lineValue > 0 && costCoverage < 95) warnings.push(`Cost is known for ${costCoverage.toFixed(0)}% of sales value. The rest is estimated at the same margin.`);
    if (cycle.dio === null) warnings.push('Stock days cannot be calculated: no sold item in this period has a cost price.');
    if (cycle.dso === null) warnings.push('Collection days cannot be calculated: customers owe money but there are no sales in this period.');
    if (cycle.dpo === null) warnings.push('Payment days cannot be calculated: suppliers are owed money but there are no purchases in this period.');

    const parties = (rows) => rows
      .map((r) => ({ id: r.id, name: r.name, outstanding: num(r.outstanding), period_value: num(r.period_value) }))
      .filter((r) => r.outstanding > 0)
      .sort((a, b) => b.outstanding - a.outstanding)
      .slice(0, 10)
      .map((r) => ({ ...r, days: round1(daysOf(r.outstanding, r.period_value, days)) }));

    res.json({
      period: { from: win.from_date, to: win.to_date, days, requested_days: requestedDays },
      summary: {
        dio: round1(cycle.dio),
        dso: round1(cycle.dso),
        dpo: round1(cycle.dpo),
        ccc: round1(cycle.ccc),
        inventory, receivables, payables,
        cash_locked: inventory + receivables - payables,
        sales, purchases, cogs,
        cost_coverage_pct: round1(costCoverage),
        // Cash released by improving each part by one day
        per_day: { inventory: cogs / days, receivables: sales / days, payables: purchases / days },
      },
      top_customers: parties(customers),
      top_suppliers: parties(suppliers),
      top_stock: stock
        .map((r) => ({
          id: r.id, name: r.name, quantity: num(r.current_stock), stock_value: num(r.stock_value),
          sold_qty: num(r.sold_qty), days: round1(daysOf(num(r.current_stock), num(r.sold_qty), days)),
        }))
        .filter((r) => r.stock_value > 0)
        .sort((a, b) => b.stock_value - a.stock_value)
        .slice(0, 10),
      warnings,
    });
  } catch (err) {
    console.error('cash-cycle error:', err.message);
    res.status(500).json({ error: 'Could not calculate the cash conversion cycle.' });
  }
});

export default router;
