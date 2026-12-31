// backend/routes/reports/sales.js
import express from 'express';
import * as db from '../../database/pg.js';
import authMiddleware from '../../middlewares/jwtAuthMiddleware.js';
import { invoiceOwed, isNominalBill } from '../../utils/invoiceOwed.js';

const router = express.Router();

const getDateRange = (from, to) => {
  const now = new Date();
  const firstDay = new Date(now.getFullYear(), now.getMonth(), 1).toISOString().split('T')[0];
  const lastDay = new Date(now.getFullYear(), now.getMonth() + 1, 0).toISOString().split('T')[0];
  return {
    from: from || firstDay,
    to: to || lastDay,
  };
};

// Sources that represent internal movement or financing/equity activity —
// NOT revenue. A loan received is borrowed money (a liability you owe back);
// capital introduced by the proprietor is an equity contribution. Neither is
// money earned from the business, so neither belongs in "Total Revenue" —
// that's strictly operating income (sales, customer/invoice payments).
// Pattern-matched (not an exact list) since backdated entries' category
// field is free text the user types, so exact source names can vary.
const NON_REVENUE_SOURCES = ['OPENING_BALANCE', 'CASH_TRANSFER'];
const NON_REVENUE_PATTERNS = ['%LOAN%', '%PROPRIETOR%', '%CAPITAL%', '%DRAWING%'];
const nonRevenueExcludeSql = (column) =>
  `UPPER(${column}) NOT IN ('${NON_REVENUE_SOURCES.join("','")}') AND ` +
  NON_REVENUE_PATTERNS.map(p => `UPPER(${column}) NOT LIKE '${p}'`).join(' AND ');

const CATEGORY_LABELS = {
  PAYMENT: 'Invoice Payments',
  INVOICE_PAYMENT: 'Invoice Payments',
  CUSTOMER_PAYMENT: 'Customer Payments',
  RECEIPT: 'Receipts',
  RETAIL: 'Retail Sales',
  GIFT_CONTRIBUTION: 'Gift Contributions',
};

const CATEGORY_COLORS = {
  PAYMENT: '#059669',
  INVOICE_PAYMENT: '#059669',
  CUSTOMER_PAYMENT: '#10b981',
  RECEIPT: '#14b8a6',
  RETAIL: '#0891b2',
  GIFT_CONTRIBUTION: '#84cc16',
};

const labelFor = (source) => {
  const key = (source || '').toUpperCase();
  if (CATEGORY_LABELS[key]) return CATEGORY_LABELS[key];
  return (source || 'Other')
    .replace(/_/g, ' ')
    .toLowerCase()
    .replace(/\b\w/g, c => c.toUpperCase());
};

const colorFor = (source) => CATEGORY_COLORS[(source || '').toUpperCase()] || '#059669';

/**
 * GET /api/reports/sales/summary
 * KPIs + revenue-source breakdown + daily trend — the inflow mirror of
 * reports/expense.js's /summary. "Where the revenue comes from", same
 * pattern: cash_ledger/bank_ledger direction='in', UNIONed with backdated
 * inflow-type transactions (affects_reports=true — never touches the real
 * balance, affects_balance stays false, but reporting should still see it).
 */
router.get('/summary', authMiddleware, async (req, res) => {
  const companyId = req.user.active_company_id;
  const { branch_id } = req.query;
  const { from, to } = getDateRange(req.query.from, req.query.to);
  const branchId = branch_id ? parseInt(branch_id) : null;

  try {
    const excludeSql = nonRevenueExcludeSql('source');
    const branchClause = branchId ? 'AND branch_id = $4' : '';
    const unionParams = branchId ? [companyId, from, to, branchId] : [companyId, from, to];

    const ledgerInSql = (table, dateClause = 'date BETWEEN $2 AND $3') => `
      SELECT source, amount, date
      FROM ${table}
      WHERE company_id = $1 AND direction = 'in'
        AND ${excludeSql}
        AND ${dateClause}
        ${branchClause}
    `;
    // party_type is picked independently of transaction_type on the
    // Backdated Entry form — a customer payment can be entered as "Cash
    // Received"/"Bank Received" (cash_in/bank_in) just as easily as
    // "Payment Received", so this keys off party_type, not transaction_type.
    const backdatedInSql = (dateClause = 'transaction_date BETWEEN $2 AND $3') => `
      SELECT
        CASE
          WHEN party_type = 'customer' THEN 'CUSTOMER_PAYMENT'
          WHEN category IS NOT NULL AND category != '' THEN UPPER(category)
          ELSE UPPER(transaction_type)
        END AS source,
        amount, transaction_date AS date
      FROM backdated_transactions
      WHERE company_id = $1 AND affects_reports = true
        AND transaction_type IN ('cash_in','bank_in','sale','payment_received')
        AND (party_type = 'customer' OR (${nonRevenueExcludeSql("COALESCE(NULLIF(category,''), transaction_type)")}))
        AND ${dateClause}
        ${branchId ? 'AND branch_id = $4' : ''}
    `;
    const prevDateClause = "date BETWEEN ($2::date - ($3::date - $2::date) - interval '1 day') AND ($2::date - interval '1 day')";
    const prevBackdatedDateClause = "transaction_date BETWEEN ($2::date - ($3::date - $2::date) - interval '1 day') AND ($2::date - interval '1 day')";

    const [totalRes, categoryRes, dailyRes, prevRes, cashRes, bankRes] = await Promise.all([
      db.pgGet(`
        SELECT COALESCE(SUM(amount), 0) AS total, COUNT(*) AS cnt FROM (
          ${ledgerInSql('cash_ledger')} UNION ALL ${ledgerInSql('bank_ledger')} UNION ALL ${backdatedInSql()}
        ) t
      `, unionParams),

      db.pgAll(`
        SELECT source, COUNT(*) AS transaction_count, COALESCE(SUM(amount),0) AS total_amount,
               COALESCE(AVG(amount),0) AS avg_amount, MIN(amount) AS min_amount, MAX(amount) AS max_amount
        FROM (${ledgerInSql('cash_ledger')} UNION ALL ${ledgerInSql('bank_ledger')} UNION ALL ${backdatedInSql()}) t
        GROUP BY source
        ORDER BY total_amount DESC
      `, unionParams),

      db.pgAll(`
        SELECT date, source, COALESCE(SUM(amount),0) AS amount
        FROM (${ledgerInSql('cash_ledger')} UNION ALL ${ledgerInSql('bank_ledger')} UNION ALL ${backdatedInSql()}) t
        GROUP BY date, source
        ORDER BY date ASC
      `, unionParams),

      db.pgGet(`
        SELECT COALESCE(SUM(amount), 0) AS total FROM (
          ${ledgerInSql('cash_ledger', prevDateClause)} UNION ALL ${ledgerInSql('bank_ledger', prevDateClause)} UNION ALL ${backdatedInSql(prevBackdatedDateClause)}
        ) t
      `, unionParams),

      db.pgGet(`
        SELECT COALESCE(SUM(amount), 0) AS total FROM (
          SELECT amount FROM cash_ledger
            WHERE company_id = $1 AND direction = 'in' AND ${excludeSql} AND date BETWEEN $2 AND $3 ${branchClause}
          UNION ALL
          SELECT amount FROM backdated_transactions
            WHERE company_id = $1 AND affects_reports = true AND account_type = 'cash'
              AND transaction_type IN ('cash_in','bank_in','sale','payment_received')
              AND (party_type = 'customer' OR (${nonRevenueExcludeSql("COALESCE(NULLIF(category,''), transaction_type)")}))
              AND transaction_date BETWEEN $2 AND $3 ${branchId ? 'AND branch_id = $4' : ''}
        ) t
      `, unionParams),
      db.pgGet(`
        SELECT COALESCE(SUM(amount), 0) AS total FROM (
          SELECT amount FROM bank_ledger
            WHERE company_id = $1 AND direction = 'in' AND ${excludeSql} AND date BETWEEN $2 AND $3 ${branchClause}
          UNION ALL
          SELECT amount FROM backdated_transactions
            WHERE company_id = $1 AND affects_reports = true AND account_type = 'bank'
              AND transaction_type IN ('cash_in','bank_in','sale','payment_received')
              AND (party_type = 'customer' OR (${nonRevenueExcludeSql("COALESCE(NULLIF(category,''), transaction_type)")}))
              AND transaction_date BETWEEN $2 AND $3 ${branchId ? 'AND branch_id = $4' : ''}
        ) t
      `, unionParams),
    ]);

    const totalIn = parseFloat(totalRes?.total || 0);
    const prevTotal = parseFloat(prevRes?.total || 0);
    const changePercent = prevTotal > 0 ? Number((((totalIn - prevTotal) / prevTotal) * 100).toFixed(1)) : 0;

    const categoryData = categoryRes.map(row => ({
      category: row.source,
      label: labelFor(row.source),
      color: colorFor(row.source),
      total_amount: parseFloat(row.total_amount) || 0,
      transaction_count: parseInt(row.transaction_count) || 0,
      avg_amount: parseFloat(row.avg_amount) || 0,
      min_amount: parseFloat(row.min_amount) || 0,
      max_amount: parseFloat(row.max_amount) || 0,
      percentage: totalIn > 0 ? Number(((parseFloat(row.total_amount) / totalIn) * 100).toFixed(1)) : 0,
    }));

    const dailyMap = {};
    dailyRes.forEach(row => {
      const d = row.date instanceof Date ? row.date.toISOString().split('T')[0] : row.date;
      if (!dailyMap[d]) dailyMap[d] = { date: d, total: 0, categories: {} };
      dailyMap[d].categories[row.source] = parseFloat(row.amount) || 0;
      dailyMap[d].total += parseFloat(row.amount) || 0;
    });

    res.json({
      summary: {
        total_revenue: totalIn,
        cash_inflow: parseFloat(cashRes?.total || 0),
        bank_inflow: parseFloat(bankRes?.total || 0),
        transaction_count: parseInt(totalRes?.cnt || 0),
        change_percent: Math.abs(changePercent),
        change_direction: changePercent >= 0 ? 'up' : 'down',
        from, to,
      },
      category_breakdown: categoryData,
      daily_trend: Object.values(dailyMap).sort((a, b) => a.date.localeCompare(b.date)),
    });
  } catch (err) {
    console.error('[reports/sales/summary]', err.message);
    res.json({ summary: {}, category_breakdown: [], daily_trend: [], error: err.message });
  }
});

/**
 * GET /api/reports/sales/top-customers
 */
router.get('/top-customers', authMiddleware, async (req, res) => {
  const companyId = req.user.active_company_id;
  const { from, to, limit = 10 } = req.query;
  const { from: startDate, to: endDate } = getDateRange(from, to);
  try {
    // Paid = invoice_payments (direct) + CUSTOMER_PAYMENT transactions (proprietor)
    // This matches the Account Ledger / dashboardRoutes outstanding formula exactly
    const sql = `
      SELECT
        u.username AS customer_name,
        COUNT(i.id) AS invoice_count,
        COALESCE(SUM(i.total_amount), 0) AS total_sales,
        -- Total paid = invoice_payments for this customer + proprietor receipts (CUSTOMER_PAYMENT)
        COALESCE((
          SELECT SUM(ip.amount)
          FROM invoice_payments ip
          JOIN invoices i2 ON i2.id = ip.invoice_id
          WHERE i2.customer_id = u.id AND i2.company_id = $1
            AND COALESCE(i2.is_deleted, false) = false
        ), 0) +
        COALESCE((
          SELECT SUM(t.amount) FROM transactions t
          WHERE t.reference_id = u.id AND t.company_id = $1
            AND t.type = 'CUSTOMER_PAYMENT'
        ), 0) AS total_paid,
        -- All-time outstanding = opening + invoices - invoice_payments - returns - proprietor_payments
        GREATEST(0,
          COALESCE(COALESCE((u.meta->>'customer_opening_balance')::NUMERIC, u.initial_balance), 0)
          + COALESCE((
            SELECT SUM(CASE WHEN UPPER(COALESCE(i2.invoice_type,'')) != 'SALES_RETURN'
                            THEN ${invoiceOwed('i2', { gstEntriesCounted: false })} ELSE -i2.total_amount END)
            FROM invoices i2
            WHERE i2.customer_id = u.id AND i2.company_id = $1
              AND COALESCE(i2.is_deleted, false) = false
              AND COALESCE(i2.bill_purpose, '') != 'name_only'
          ), 0)
          - COALESCE((
            SELECT SUM(ip.amount) FROM invoice_payments ip
            JOIN invoices i3 ON i3.id = ip.invoice_id
            WHERE i3.customer_id = u.id AND i3.company_id = $1
              AND COALESCE(i3.is_deleted, false) = false
          ), 0)
          - COALESCE((
            SELECT SUM(sr.total_amount) FROM sales_returns sr
            WHERE sr.customer_id = u.id AND sr.company_id = $1
          ), 0)
          - COALESCE((
            SELECT SUM(t.amount) FROM transactions t
            WHERE t.reference_id = u.id AND t.company_id = $1
              AND t.type = 'CUSTOMER_PAYMENT'
          ), 0)
          - COALESCE((
            SELECT SUM(t.amount) FROM transactions t
            WHERE t.user_id = u.id AND t.company_id = $1
              AND t.type = 'ROUND_OFF'
          ), 0)
        ) AS outstanding,
        MAX(i.invoice_date) AS last_purchase
      FROM users u
      JOIN invoices i ON i.customer_id = u.id
      WHERE u.company_id = $1
        AND i.company_id = $1
        AND COALESCE(i.is_deleted, false) = false
        AND COALESCE(i.bill_purpose, '') != 'name_only'
        AND i.invoice_date BETWEEN $2::date AND $3::date
        AND u.role = 'customer'
      GROUP BY u.id, u.username, u.meta, u.initial_balance
      ORDER BY total_sales DESC
      LIMIT $4
    `;
    const rawData = await db.pgAll(sql, [companyId, startDate, endDate, parseInt(limit)]);
    const data = rawData.map(r => ({
      ...r,
      invoice_count: parseFloat(r.invoice_count || 0),
      total_sales: parseFloat(r.total_sales || 0),
      total_paid: parseFloat(r.total_paid || 0),
      outstanding: parseFloat(r.outstanding || 0),
    }));

    // The figure below (top10_customer_revenue) is only ever the sum of the
    // top N customer rows above — never the company's real total, since
    // walk-in/no-customer invoices are excluded by this query's own JOIN.
    // The block below computes the actual date-ranged P&L instead: real
    // gross revenue (every invoice, customer or walk-in) minus returns,
    // purchases, all three wage systems, and other approved expenses.
    const [
      grossRevRow, returnsRow, purchasesRow,
      monthlySalaryRow, dailySalaryRow, weeklySalaryRow, expensesRow,
    ] = await Promise.all([
      db.pgGet(`
        SELECT COALESCE(SUM(total_amount), 0) AS total
        FROM invoices
        WHERE company_id = $1
          AND COALESCE(is_deleted, false) = false
          AND COALESCE(bill_purpose, '') != 'name_only'
          AND UPPER(COALESCE(invoice_type,'')) != 'SALES_RETURN'
          AND invoice_date BETWEEN $2::date AND $3::date
      `, [companyId, startDate, endDate]).catch(() => ({ total: 0 })),
      db.pgGet(`
        SELECT COALESCE(SUM(total_amount), 0) AS total FROM sales_returns
        WHERE company_id = $1 AND return_date BETWEEN $2::date AND $3::date
      `, [companyId, startDate, endDate]).catch(() => ({ total: 0 })),
      db.pgGet(`
        SELECT COALESCE(SUM(total_amount), 0) AS total FROM purchase_bills
        WHERE company_id = $1 AND COALESCE(is_deleted, false) = false
          AND bill_date BETWEEN $2::date AND $3::date
      `, [companyId, startDate, endDate]).catch(() => ({ total: 0 })),
      // Monthly payroll — salary_payments has no company_id of its own,
      // scope through the employee it was paid to.
      db.pgGet(`
        SELECT COALESCE(SUM(sp.amount), 0) AS total
        FROM salary_payments sp JOIN employees e ON e.id = sp.employee_id
        WHERE e.company_id = $1 AND sp.date BETWEEN $2::date AND $3::date
      `, [companyId, startDate, endDate]).catch(() => ({ total: 0 })),
      // Daily-wage workers — daily_salary_payments.daily_wage is already the
      // NET amount paid (gross minus that day's advance deduction), so this
      // and the advance-repayment ledger never double-count each other.
      db.pgGet(`
        SELECT COALESCE(SUM(daily_wage), 0) AS total FROM daily_salary_payments
        WHERE company_id = $1 AND payment_date BETWEEN $2::date AND $3::date
      `, [companyId, startDate, endDate]).catch(() => ({ total: 0 })),
      db.pgGet(`
        SELECT COALESCE(SUM(net_salary), 0) AS total FROM weekly_salary
        WHERE company_id = $1 AND status = 'paid' AND paid_at::date BETWEEN $2::date AND $3::date
      `, [companyId, startDate, endDate]).catch(() => ({ total: 0 })),
      // Approved business expenses — separate from salary/purchases, which
      // have their own dedicated tables above and are never entered here.
      db.pgGet(`
        SELECT COALESCE(SUM(amount), 0) AS total FROM expense_entries
        WHERE company_id = $1 AND status = 'approved' AND expense_date BETWEEN $2::date AND $3::date
      `, [companyId, startDate, endDate]).catch(() => ({ total: 0 })),
    ]);

    const grossRevenue = parseFloat(grossRevRow?.total || 0);
    const totalReturns = parseFloat(returnsRow?.total || 0);
    const netSalesRevenue = grossRevenue - totalReturns;
    const totalPurchases = parseFloat(purchasesRow?.total || 0);
    const totalSalaries = parseFloat(monthlySalaryRow?.total || 0)
      + parseFloat(dailySalaryRow?.total || 0)
      + parseFloat(weeklySalaryRow?.total || 0);
    const totalExpenses = parseFloat(expensesRow?.total || 0);
    const netRevenue = netSalesRevenue - totalPurchases - totalSalaries - totalExpenses;

    const summary = {
      total_customers: data.length,
      top10_customer_revenue: data.reduce((a, b) => a + (b.total_sales || 0), 0),
      gross_revenue: grossRevenue,
      total_returns: totalReturns,
      total_revenue: netSalesRevenue,
      total_purchases: totalPurchases,
      total_salaries: totalSalaries,
      total_expenses: totalExpenses,
      net_revenue: netRevenue,
    };
    res.json({ data: data || [], summary });
  } catch (err) {
    console.error('top-customers error:', err.message);
    res.json({ data: [], summary: {} });
  }
});

/**
 * GET /api/reports/sales/customer-profitability
 */
router.get('/customer-profitability', authMiddleware, async (req, res) => {
  const companyId = req.user.active_company_id;
  const { from, to } = req.query;
  const { from: startDate, to: endDate } = getDateRange(from, to);
  try {
    const sql = `
      SELECT
        u.username AS customer_name,
        COALESCE(SUM(i.total_amount), 0) AS revenue,
        COALESCE(SUM(
          (SELECT COALESCE(SUM(ili.quantity * p.cost_price), 0)
           FROM invoice_line_items ili
           LEFT JOIN products p ON p.id = ili.product_id
           WHERE ili.invoice_id = i.id)
        ), 0) AS cost,
        COALESCE(SUM(i.total_amount), 0) - COALESCE(SUM(
          (SELECT COALESCE(SUM(ili.quantity * p.cost_price), 0)
           FROM invoice_line_items ili
           LEFT JOIN products p ON p.id = ili.product_id
           WHERE ili.invoice_id = i.id)
        ), 0) AS profit,
        COUNT(i.id) AS invoice_count
      FROM users u
      JOIN invoices i ON i.customer_id = u.id
      WHERE u.company_id = $1
        AND COALESCE(i.is_deleted, false) = false
        AND COALESCE(i.bill_purpose, '') != 'name_only'
        AND i.invoice_date BETWEEN $2::date AND $3::date
        AND u.role = 'customer'
      GROUP BY u.id, u.username
      ORDER BY profit DESC
      LIMIT 20
    `;
    const data = await db.pgAll(sql, [companyId, startDate, endDate]);
    res.json({ data: data || [], summary: {} });
  } catch (err) {
    console.error('customer-profitability error:', err.message);
    res.json({ data: [], summary: {} });
  }
});

/**
 * GET /api/reports/sales/trend
 */
router.get('/trend', authMiddleware, async (req, res) => {
  const companyId = req.user.active_company_id;
  const { from, to, group_by = 'month' } = req.query;
  const { from: startDate, to: endDate } = getDateRange(from, to);
  try {
    const truncate = group_by === 'week' ? 'week' : group_by === 'day' ? 'day' : 'month';
    const format = group_by === 'day' ? 'DD Mon YYYY' : group_by === 'week' ? 'IW YYYY' : 'Mon YYYY';
    const sql = `
      SELECT
        TO_CHAR(DATE_TRUNC($4, i.invoice_date), $5) AS period,
        DATE_TRUNC($4, i.invoice_date) AS period_sort,
        COALESCE(SUM(i.total_amount), 0) AS revenue,
        COUNT(i.id) AS invoice_count,
        COALESCE(SUM(i.paid_amount), 0) AS collected
      FROM invoices i
      WHERE i.company_id = $1
        AND COALESCE(i.is_deleted, false) = false
        AND COALESCE(i.bill_purpose, '') != 'name_only'
        AND i.invoice_date BETWEEN $2::date AND $3::date
      GROUP BY period_sort, period
      ORDER BY period_sort ASC
    `;
    const rawData = await db.pgAll(sql, [companyId, startDate, endDate, truncate, format]);
    const data = rawData.map(r => ({
      ...r,
      revenue: parseFloat(r.revenue || 0),
      invoice_count: parseFloat(r.invoice_count || 0),
      collected: parseFloat(r.collected || 0),
    }));
    const summary = {
      total_revenue: data.reduce((a, b) => a + (b.revenue || 0), 0),
      avg_monthly: data.length > 0 ? data.reduce((a, b) => a + (b.revenue || 0), 0) / data.length : 0,
    };
    res.json({ data: data || [], summary });
  } catch (err) {
    console.error('sales/trend error:', err.message);
    res.json({ data: [], summary: {} });
  }
});

/**
 * GET /api/reports/sales/forecast
 */
router.get('/forecast', authMiddleware, async (req, res) => {
  const companyId = req.user.active_company_id;
  try {
    const sql = `
      SELECT
        TO_CHAR(DATE_TRUNC('month', i.invoice_date), 'Mon YYYY') AS period,
        DATE_TRUNC('month', i.invoice_date) AS period_sort,
        COALESCE(SUM(i.total_amount), 0) AS revenue
      FROM invoices i
      WHERE i.company_id = $1
        AND COALESCE(i.is_deleted, false) = false
        AND COALESCE(i.bill_purpose, '') != 'name_only'
        AND i.invoice_date >= CURRENT_DATE - INTERVAL '6 months'
      GROUP BY period_sort, period
      ORDER BY period_sort ASC
    `;
    const historical = await db.pgAll(sql, [companyId]);
    const revenues = historical.map(r => parseFloat(r.revenue || 0));
    const avg = revenues.length > 0 ? revenues.reduce((a, b) => a + b, 0) / revenues.length : 0;
    const trend = revenues.length >= 2 ? (revenues[revenues.length - 1] - revenues[0]) / revenues.length : 0;

    const forecasts = [1, 2, 3].map(months => {
      const d = new Date();
      d.setMonth(d.getMonth() + months);
      return {
        period: d.toLocaleDateString('en-IN', { month: 'short', year: 'numeric' }),
        revenue: Math.max(0, avg + trend * months),
        type: 'forecast',
      };
    });

    res.json({ data: [...historical.map(r => ({ ...r, type: 'actual' })), ...forecasts], summary: { avg_monthly: avg, trend } });
  } catch (err) {
    console.error('sales/forecast error:', err.message);
    res.json({ data: [], summary: {} });
  }
});

/**
 * GET /api/reports/sales/aging-receivables
 */
router.get('/aging-receivables', authMiddleware, async (req, res) => {
  const companyId = req.user.active_company_id;
  try {
    // Use paid_amount column (matches invoices.paid_amount which accumulates all receipts
    // including CUSTOMER_PAYMENT transactions applied during payment recording).
    // This ensures the age buckets and total_outstanding are consistent with each other.
    const sql = `
      SELECT
        u.username AS customer_name,
        COALESCE(SUM(CASE WHEN CURRENT_DATE - i.invoice_date::date <= 30
          THEN GREATEST(0, ${invoiceOwed('i', { gstEntriesCounted: false })} - COALESCE(i.paid_amount, 0)) ELSE 0 END), 0) AS days_0_30,
        COALESCE(SUM(CASE WHEN CURRENT_DATE - i.invoice_date::date BETWEEN 31 AND 60
          THEN GREATEST(0, ${invoiceOwed('i', { gstEntriesCounted: false })} - COALESCE(i.paid_amount, 0)) ELSE 0 END), 0) AS days_31_60,
        COALESCE(SUM(CASE WHEN CURRENT_DATE - i.invoice_date::date BETWEEN 61 AND 90
          THEN GREATEST(0, ${invoiceOwed('i', { gstEntriesCounted: false })} - COALESCE(i.paid_amount, 0)) ELSE 0 END), 0) AS days_61_90,
        COALESCE(SUM(CASE WHEN CURRENT_DATE - i.invoice_date::date > 90
          THEN GREATEST(0, ${invoiceOwed('i', { gstEntriesCounted: false })} - COALESCE(i.paid_amount, 0)) ELSE 0 END), 0) AS days_90_plus,
        -- Total due = sum of all age buckets (consistent with per-invoice paid_amount)
        COALESCE(SUM(GREATEST(0, ${invoiceOwed('i', { gstEntriesCounted: false })} - COALESCE(i.paid_amount, 0))), 0) AS total_outstanding
      FROM users u
      JOIN invoices i ON i.customer_id = u.id
      WHERE u.company_id = $1
        AND COALESCE(i.is_deleted, false) = false
        AND (COALESCE(i.is_nominal, false) = false OR ${isNominalBill('i')})
        AND COALESCE(i.bill_purpose, '') != 'name_only'
        AND UPPER(COALESCE(i.invoice_type, '')) != 'SALES_RETURN'
        AND u.role IN ('customer', 'user')
      GROUP BY u.id, u.username
      HAVING COALESCE(SUM(GREATEST(0, ${invoiceOwed('i', { gstEntriesCounted: false })} - COALESCE(i.paid_amount, 0))), 0) > 0
      ORDER BY total_outstanding DESC
    `;
    const rawData = await db.pgAll(sql, [companyId]);
    const data = rawData.map(r => ({
      ...r,
      days_0_30: parseFloat(r.days_0_30 || 0),
      days_31_60: parseFloat(r.days_31_60 || 0),
      days_61_90: parseFloat(r.days_61_90 || 0),
      days_90_plus: parseFloat(r.days_90_plus || 0),
      total_outstanding: parseFloat(r.total_outstanding || 0),
    }));
    const summary = {
      total_outstanding: data.reduce((a, b) => a + (b.total_outstanding || 0), 0),
      days_0_30: data.reduce((a, b) => a + (b.days_0_30 || 0), 0),
      days_31_60: data.reduce((a, b) => a + (b.days_31_60 || 0), 0),
      days_61_90: data.reduce((a, b) => a + (b.days_61_90 || 0), 0),
      days_90_plus: data.reduce((a, b) => a + (b.days_90_plus || 0), 0),
    };
    res.json({ data: data || [], summary });
  } catch (err) {
    console.error('aging-receivables error:', err.message);
    res.json({ data: [], summary: {} });
  }
});

/**
 * GET /api/reports/sales/monthly-growth
 */
router.get('/monthly-growth', authMiddleware, async (req, res) => {
  const companyId = req.user.active_company_id;
  const { year } = req.query;
  const targetYear = year || new Date().getFullYear();
  try {
    const sql = `
      SELECT
        TO_CHAR(DATE_TRUNC('month', i.invoice_date), 'Mon') AS month,
        EXTRACT(MONTH FROM i.invoice_date) AS month_num,
        COALESCE(SUM(i.total_amount), 0) AS revenue,
        COUNT(i.id) AS invoice_count
      FROM invoices i
      WHERE i.company_id = $1
        AND COALESCE(i.is_deleted, false) = false
        AND COALESCE(i.bill_purpose, '') != 'name_only'
        AND EXTRACT(YEAR FROM i.invoice_date) = $2
      GROUP BY month, month_num
      ORDER BY month_num ASC
    `;
    const rawData = await db.pgAll(sql, [companyId, targetYear]);
    const data = rawData.map(r => ({
      ...r,
      revenue: parseFloat(r.revenue || 0),
      invoice_count: parseFloat(r.invoice_count || 0),
    }));
    res.json({ data: data || [], summary: { year: targetYear } });
  } catch (err) {
    console.error('monthly-growth error:', err.message);
    res.json({ data: [], summary: {} });
  }
});

/**
 * GET /api/reports/sales/product-performance
 */
router.get('/product-performance', authMiddleware, async (req, res) => {
  const companyId = req.user.active_company_id;
  const { from, to } = req.query;
  const { from: startDate, to: endDate } = getDateRange(from, to);
  try {
    const sql = `
      SELECT
        p.name AS product_name,
        COALESCE(SUM(ili.quantity), 0) AS qty_sold,
        COALESCE(SUM(ili.line_total), 0) AS revenue,
        COALESCE(AVG(ili.unit_price), 0) AS avg_price,
        COALESCE(SUM(ili.quantity * p.cost_price), 0) AS cost,
        COALESCE(SUM(ili.line_total), 0) - COALESCE(SUM(ili.quantity * p.cost_price), 0) AS profit,
        CASE WHEN COALESCE(SUM(ili.line_total), 0) > 0
          THEN ROUND(((COALESCE(SUM(ili.line_total), 0) - COALESCE(SUM(ili.quantity * p.cost_price), 0)) / COALESCE(SUM(ili.line_total), 1)) * 100, 1)
          ELSE 0 END AS margin_pct
      FROM invoice_line_items ili
      JOIN invoices i ON ili.invoice_id = i.id
      JOIN products p ON ili.product_id = p.id
      WHERE i.company_id = $1
        AND COALESCE(i.is_deleted, false) = false
        AND COALESCE(i.bill_purpose, '') != 'name_only'
        AND i.invoice_date BETWEEN $2::date AND $3::date
      GROUP BY p.id, p.name
      ORDER BY revenue DESC
      LIMIT 20
    `;
    const rawData = await db.pgAll(sql, [companyId, startDate, endDate]);
    const data = rawData.map(r => ({
      ...r,
      qty_sold: parseFloat(r.qty_sold || 0),
      revenue: parseFloat(r.revenue || 0),
      avg_price: parseFloat(r.avg_price || 0),
      cost: parseFloat(r.cost || 0),
      profit: parseFloat(r.profit || 0),
      margin_pct: parseFloat(r.margin_pct || 0),
    }));
    res.json({ data: data || [], summary: {} });
  } catch (err) {
    console.error('product-performance error:', err.message);
    res.json({ data: [], summary: {} });
  }
});

/**
 * GET /api/reports/sales/collections
 * Total amount actually RECEIVED from customers within a date range — filtered
 * by payment date, not invoice date. Distinct from "Top Customers" total_paid,
 * which is all-time paid against invoices billed in the period.
 */
router.get('/collections', authMiddleware, async (req, res) => {
  const companyId = req.user.active_company_id;
  const { from, to } = req.query;
  const { from: startDate, to: endDate } = getDateRange(from, to);
  try {
    const sql = `
      SELECT
        u.id AS customer_id,
        COALESCE(u.nickname, u.username) AS customer_name,
        COALESCE(ip_sum.amount, 0) + COALESCE(tx_sum.amount, 0) AS amount_received,
        COALESCE(ip_sum.cnt, 0) AS payment_count,
        GREATEST(COALESCE(ip_sum.last_date, '1970-01-01'), COALESCE(tx_sum.last_date, '1970-01-01')) AS last_payment_date
      FROM users u
      LEFT JOIN (
        SELECT i.customer_id, SUM(ip.amount) AS amount, COUNT(*) AS cnt, MAX(ip.payment_date) AS last_date
        FROM invoice_payments ip
        JOIN invoices i ON i.id = ip.invoice_id
        WHERE i.company_id = $1 AND COALESCE(i.is_deleted, false) = false
          AND ip.payment_date BETWEEN $2::date AND $3::date
        GROUP BY i.customer_id
      ) ip_sum ON ip_sum.customer_id = u.id
      LEFT JOIN (
        SELECT reference_id AS customer_id, SUM(amount) AS amount, MAX(COALESCE(transaction_date, date)) AS last_date
        FROM transactions
        WHERE company_id = $1 AND type = 'CUSTOMER_PAYMENT'
          AND COALESCE(transaction_date, date) BETWEEN $2::date AND $3::date
        GROUP BY reference_id
      ) tx_sum ON tx_sum.customer_id = u.id
      WHERE u.company_id = $1 AND u.role = 'customer'
        AND (COALESCE(ip_sum.amount, 0) + COALESCE(tx_sum.amount, 0)) > 0
      ORDER BY amount_received DESC
    `;
    const rawData = await db.pgAll(sql, [companyId, startDate, endDate]);
    const data = rawData.map(r => ({
      ...r,
      amount_received: parseFloat(r.amount_received || 0),
      payment_count: parseFloat(r.payment_count || 0),
    }));
    const summary = {
      total_customers: data.length,
      total_received: data.reduce((a, b) => a + (b.amount_received || 0), 0),
    };
    res.json({ data: data || [], summary });
  } catch (err) {
    console.error('collections error:', err.message);
    res.json({ data: [], summary: {} });
  }
});

export default router;
