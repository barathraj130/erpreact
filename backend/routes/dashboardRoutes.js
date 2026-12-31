// backend/routes/dashboardRoutes.js
import express from 'express';
import * as db from '../database/pg.js';
import authMiddleware, { requireInternalStaff } from '../middlewares/jwtAuthMiddleware.js';
import { invoiceOwed } from '../utils/invoiceOwed.js';

const router = express.Router();

// Always send no-cache so the browser never serves a stale dashboard response.
const noCache = (res) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.set('Pragma', 'no-cache');
};

/**
 * 📊 DASHBOARD SUMMARY
 */
const getBranchFilter = (req) => {
    const headerBranch = req.headers['x-branch-id'];
    const role = req.user.role;
    const userBranch = req.user.branch_id;

    if (headerBranch && headerBranch !== 'all' && headerBranch !== 'null' && !isNaN(Number(headerBranch))) {
        return { filter: 'branch_id = ' + Number(headerBranch), branchId: Number(headerBranch) };
    }
    if (['admin', 'superadmin'].includes(role) && (!headerBranch || headerBranch === 'all')) {
        return { filter: '1=1', branchId: 'ALL' };
    }
    if (userBranch) {
        return { filter: 'branch_id = ' + userBranch, branchId: userBranch };
    }
    return { filter: '1=1', branchId: 'ALL' };
};

router.get('/summary', authMiddleware, requireInternalStaff, async (req, res) => {
    noCache(res);
    const companyId = req.user.active_company_id;
    const { filter: branchFilter } = getBranchFilter(req);

    console.log('Dashboard API called for company_id:', companyId, 'branchFilter:', branchFilter);

    try {
        // Include ALL entries (including opening balance) — same source of truth as Ledgers page
        const cashSql = `SELECT COALESCE(SUM(CASE WHEN direction = 'in' THEN amount ELSE -amount END), 0) as balance FROM cash_ledger WHERE company_id = $1`;
        const bankSql = `SELECT COALESCE(SUM(CASE WHEN direction = 'in' THEN amount ELSE -amount END), 0) as balance FROM bank_ledger WHERE company_id = $1`;

        const totalRevSql = `
            SELECT
              COALESCE(SUM(total_amount), 0)
              - COALESCE((SELECT SUM(total_amount) FROM sales_returns WHERE company_id = $1), 0)
              AS total_revenue
            FROM invoices
            WHERE company_id = $1
              AND COALESCE(is_deleted, false) = false
              AND COALESCE(bill_purpose, '') != 'name_only'
              AND UPPER(COALESCE(invoice_type,'')) != 'SALES_RETURN'
        `;

        const monthRevSql = `
            SELECT
              COALESCE(SUM(total_amount), 0)
              - COALESCE((
                  SELECT SUM(total_amount) FROM sales_returns
                  WHERE company_id = $1
                    AND return_date >= DATE_TRUNC('month', CURRENT_DATE)
                    AND return_date < DATE_TRUNC('month', CURRENT_DATE) + INTERVAL '1 month'
              ), 0)
              AS month_revenue
            FROM invoices
            WHERE company_id = $1
              AND COALESCE(is_deleted, false) = false
              AND COALESCE(bill_purpose, '') != 'name_only'
              AND UPPER(COALESCE(invoice_type,'')) != 'SALES_RETURN'
              AND invoice_date >= DATE_TRUNC('month', CURRENT_DATE)
              AND invoice_date < DATE_TRUNC('month', CURRENT_DATE) + INTERVAL '1 month'
        `;

        // True outstanding: opening balance + invoices − invoice_payments − sales_returns − CUSTOMER_PAYMENT − ROUND_OFF
        const outstandingSql = `
            SELECT COALESCE(SUM(GREATEST(0,
                COALESCE((u.meta->>'customer_opening_balance')::NUMERIC, COALESCE(u.initial_balance, 0))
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
                + COALESCE((
                    SELECT SUM(t.amount) FROM transactions t
                    WHERE t.reference_id = u.id AND t.company_id = $1
                      AND t.type = 'PAYMENT_TO_CUSTOMER'
                ), 0)
                - COALESCE((
                    SELECT SUM(t.amount) FROM transactions t
                    WHERE t.user_id = u.id AND t.company_id = $1
                      AND t.type = 'ROUND_OFF'
                ), 0)
                - COALESCE((
                    SELECT SUM(t.amount) FROM transactions t
                    WHERE t.user_id = u.id AND t.company_id = $1
                      AND t.type = 'GUIDELINE_TRANSFER'
                ), 0)
            )), 0) as outstanding
            FROM users u
            WHERE u.role IN ('user','customer') AND u.company_id = $1
        `;

        const salesBreakdownSql = `
            SELECT
                COALESCE(SUM(CASE WHEN UPPER(TRIM(COALESCE(invoice_type,''))) IN ('TAX_INVOICE','TAX INVOICE','GST','TAXABLE','TAX') THEN total_amount ELSE 0 END), 0) as tax_sales,
                COALESCE(SUM(CASE WHEN UPPER(TRIM(COALESCE(invoice_type,''))) NOT IN ('TAX_INVOICE','TAX INVOICE','GST','TAXABLE','TAX','SALES_RETURN') THEN total_amount ELSE 0 END), 0) as anon_sales
            FROM invoices
            WHERE company_id = $1
              AND COALESCE(is_deleted, false) = false
              AND COALESCE(bill_purpose, '') != 'name_only'
              AND UPPER(COALESCE(invoice_type,'')) != 'SALES_RETURN'
        `;

        // Count customers with positive outstanding balance
        const outstandingCountSql = `
            SELECT COUNT(*) as cnt FROM (
                SELECT GREATEST(0,
                    COALESCE((u.meta->>'customer_opening_balance')::NUMERIC, COALESCE(u.initial_balance, 0))
                    + COALESCE((
                        SELECT SUM(CASE WHEN UPPER(COALESCE(i2.invoice_type,'')) != 'SALES_RETURN'
                                        THEN ${invoiceOwed('i2', { gstEntriesCounted: false })} ELSE -i2.total_amount END)
                        FROM invoices i2 WHERE i2.customer_id = u.id AND i2.company_id = $1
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
                    + COALESCE((
                        SELECT SUM(t.amount) FROM transactions t
                        WHERE t.reference_id = u.id AND t.company_id = $1
                          AND t.type = 'PAYMENT_TO_CUSTOMER'
                    ), 0)
                    - COALESCE((
                        SELECT SUM(t.amount) FROM transactions t
                        WHERE t.user_id = u.id AND t.company_id = $1
                          AND t.type = 'ROUND_OFF'
                    ), 0)
                    - COALESCE((
                        SELECT SUM(t.amount) FROM transactions t
                        WHERE t.user_id = u.id AND t.company_id = $1
                          AND t.type = 'GUIDELINE_TRANSFER'
                    ), 0)
                ) AS bal
                FROM users u
                WHERE u.role IN ('user','customer') AND u.company_id = $1
            ) x WHERE x.bal > 0
        `;

        const stockSql = `
            SELECT
                COALESCE(SUM(CASE WHEN si.stock_type IN ('fresh_purchased','fresh_repaired') THEN si.quantity ELSE 0 END), 0) AS total_fresh,
                COALESCE(SUM(CASE WHEN si.stock_type = 'mistake'  THEN si.quantity ELSE 0 END), 0) AS total_mistake,
                COALESCE(SUM(si.total_cost), 0) AS total_inventory_value,
                COUNT(DISTINCT CASE WHEN sl.status NOT IN ('sold_out','closed') THEN sl.id END) AS active_lots
            FROM stock_inventory si
            JOIN stock_lots sl ON sl.id = si.lot_id
            WHERE sl.is_deleted = false AND sl.company_id = $1
        `;
        const pipelineSql = `
            SELECT
                COUNT(CASE WHEN status='received'     THEN 1 END) AS received,
                COUNT(CASE WHEN status='inspecting'   THEN 1 END) AS inspecting,
                COUNT(CASE WHEN status='converting'   THEN 1 END) AS converting,
                COUNT(CASE WHEN status='ready'        THEN 1 END) AS ready,
                COUNT(CASE WHEN status='partial_sold' THEN 1 END) AS partial_sold,
                COUNT(CASE WHEN status='sold_out'     THEN 1 END) AS sold_out
            FROM stock_lots WHERE is_deleted = false AND company_id = $1
        `;

        const retailMonthSql = `
            SELECT
                COALESCE(SUM(total_amount), 0) AS retail_revenue,
                COUNT(*) AS retail_bills
            FROM invoices
            WHERE company_id = $1
              AND COALESCE(is_deleted, false) = false
              AND COALESCE(is_nominal, false) = false
              AND (
                  UPPER(COALESCE(invoice_type, '')) = 'RETAIL_SALE'
                  OR invoice_number ILIKE 'RET/%'
              )
              AND invoice_date >= DATE_TRUNC('month', CURRENT_DATE)
              AND invoice_date < DATE_TRUNC('month', CURRENT_DATE) + INTERVAL '1 month'
        `;

        const [cashRes, bankRes, totalRevRes, monthRevRes, outstandingRes, salesRes, outstandingCountRes, stockRes, pipelineRes, retailRes] = await Promise.all([
            db.pgGet(cashSql, [companyId]),
            db.pgGet(bankSql, [companyId]),
            db.pgGet(totalRevSql, [companyId]),
            db.pgGet(monthRevSql, [companyId]),
            db.pgGet(outstandingSql, [companyId]),
            db.pgGet(salesBreakdownSql, [companyId]),
            db.pgGet(outstandingCountSql, [companyId]),
            db.pgGet(stockSql, [companyId]).catch(() => null),
            db.pgGet(pipelineSql, [companyId]).catch(() => null),
            db.pgGet(retailMonthSql, [companyId]).catch(() => null),
        ]);

        const cashBalance = Number(cashRes?.balance || 0);
        const bankBalance = Number(bankRes?.balance || 0);
        const availableCash = cashBalance + bankBalance;
        const fmt = (n) => Number(n).toLocaleString('en-IN', { minimumFractionDigits: 2 });

        const response = {
            available_cash: availableCash,
            cash_balance: cashBalance,
            bank_balance: bankBalance,
            cash_is_negative: cashBalance < 0,
            bank_is_negative: bankBalance < 0,
            cash_warning: cashBalance < 0
                ? `Cash ledger is negative (₹${fmt(cashBalance)}). A payment may have been recorded against cash instead of Proprietor Account. Check Transactions page for wrong entries.`
                : null,
            bank_warning: bankBalance < 0
                ? `Bank ledger is negative (₹${fmt(bankBalance)}). Check Transactions page for wrong entries.`
                : null,
            total_revenue: parseFloat(totalRevRes?.total_revenue || 0),
            total_monthly_sales: parseFloat(monthRevRes?.month_revenue || 0),
            outstanding_receivables: parseFloat(outstandingRes?.outstanding || 0),
            outstanding_customer_count: parseInt(outstandingCountRes?.cnt || 0),
            sales_breakdown: {
                tax_sales: parseFloat(salesRes?.tax_sales || 0),
                anon_sales: parseFloat(salesRes?.anon_sales || 0),
                name_sake_sales: 0
            },
            stock_summary: {
                total_fresh:            parseInt(stockRes?.total_fresh || 0),
                total_mistake:          parseInt(stockRes?.total_mistake || 0),
                total_inventory_value:  parseFloat(stockRes?.total_inventory_value || 0),
                active_lots:            parseInt(stockRes?.active_lots || 0),
            },
            lot_pipeline: {
                received:     parseInt(pipelineRes?.received     || 0),
                inspecting:   parseInt(pipelineRes?.inspecting   || 0),
                converting:   parseInt(pipelineRes?.converting   || 0),
                ready:        parseInt(pipelineRes?.ready        || 0),
                partial_sold: parseInt(pipelineRes?.partial_sold || 0),
                sold_out:     parseInt(pipelineRes?.sold_out     || 0),
            },
            retail_this_month: {
                revenue:     parseFloat(retailRes?.retail_revenue || 0),
                bills_count: parseInt(retailRes?.retail_bills    || 0),
            },
        };

        console.log('Dashboard final response:', response);
        res.json(response);

    } catch (err) {
        console.error("Dashboard summary error:", err.message, err.stack);
        res.status(500).json({
            available_cash: 0,
            total_revenue: 0,
            total_monthly_sales: 0,
            outstanding_receivables: 0,
            outstanding_customer_count: 0,
            sales_breakdown: { tax_sales: 0, anon_sales: 0, name_sake_sales: 0 }
        });
    }
});


/**
 * 📈 MONTHLY SALES TREND
 */
router.get('/monthly-sales-trend', authMiddleware, requireInternalStaff, async (req, res) => {
    noCache(res);
    const companyId = req.user.active_company_id;
    try {
        const sql = `
            SELECT
                TO_CHAR(ym, 'Mon YY') AS month,
                COALESCE(sales, 0) - COALESCE(returns, 0) AS revenue
            FROM (
                SELECT DATE_TRUNC('month', invoice_date) AS ym, SUM(total_amount) AS sales
                FROM invoices
                WHERE company_id = $1
                  AND COALESCE(is_deleted, false) = false
                  AND COALESCE(bill_purpose, '') != 'name_only'
                  AND UPPER(COALESCE(invoice_type,'')) != 'SALES_RETURN'
                GROUP BY DATE_TRUNC('month', invoice_date)
            ) inv
            LEFT JOIN (
                SELECT DATE_TRUNC('month', return_date) AS ym, SUM(total_amount) AS returns
                FROM sales_returns
                WHERE company_id = $1
                GROUP BY DATE_TRUNC('month', return_date)
            ) ret USING (ym)
            ORDER BY ym ASC
        `;
        const trend = await db.pgAll(sql, [companyId]);
        res.json(trend || []);
    } catch (err) {
        console.error("Trend error:", err);
        res.json([]);
    }
});

/**
 * 📊 TOP OUTSTANDING CUSTOMERS
 */
router.get('/outstanding-by-customer', authMiddleware, requireInternalStaff, async (req, res) => {
    noCache(res);
    const companyId = req.user.active_company_id;
    try {
        const sql = `
            SELECT x.name, x.amount FROM (
                SELECT
                    COALESCE(u.nickname, u.username) as name,
                    GREATEST(0,
                        COALESCE((u.meta->>'customer_opening_balance')::NUMERIC, COALESCE(u.initial_balance, 0))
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
                        + COALESCE((
                            SELECT SUM(t.amount) FROM transactions t
                            WHERE t.reference_id = u.id AND t.company_id = $1
                              AND t.type = 'PAYMENT_TO_CUSTOMER'
                        ), 0)
                        - COALESCE((
                            SELECT SUM(t.amount) FROM transactions t
                            WHERE t.user_id = u.id AND t.company_id = $1
                              AND t.type = 'ROUND_OFF'
                        ), 0)
                        - COALESCE((
                            SELECT SUM(t.amount) FROM transactions t
                            WHERE t.user_id = u.id AND t.company_id = $1
                              AND t.type = 'GUIDELINE_TRANSFER'
                        ), 0)
                    ) as amount
                FROM users u
                WHERE u.role IN ('user','customer') AND u.company_id = $1
            ) x
            WHERE x.amount > 0
            ORDER BY x.amount DESC
            LIMIT 10
        `;
        const data = await db.pgAll(sql, [companyId]);
        res.json(data || []);
    } catch (err) {
        console.error("Outstanding error:", err);
        res.json([]);
    }
});

/**
 * 💸 EXPENSE BREAKDOWN
 */
router.get('/expense-breakdown', authMiddleware, requireInternalStaff, async (req, res) => {
    noCache(res);
    const companyId = req.user.active_company_id;
    try {
        // Build expense breakdown from actual source tables
        const [txExpenses, purchases, dailySalary, monthlySalary] = await Promise.all([
            // General transactions (EXPENSE, EXPENSE_PAYMENT, MISC_EXPENSE, etc.)
            db.pgAll(`
                SELECT
                    COALESCE(NULLIF(expense_category,''), category, type) as category,
                    SUM(amount) as amount
                FROM transactions
                WHERE company_id = $1
                  AND type IN ('EXPENSE','EXPENSE_PAYMENT','MISC_EXPENSE','PURCHASE','UTILITY','MAINTENANCE')
                GROUP BY COALESCE(NULLIF(expense_category,''), category, type)
                ORDER BY amount DESC
            `, [companyId]).catch(() => []),

            // Purchase bills (procurement expenses)
            db.pgGet(`
                SELECT 'Purchases / Procurement' as category,
                       COALESCE(SUM(COALESCE(total_amount, 0)), 0) as amount
                FROM purchase_bills
                WHERE company_id = $1 AND COALESCE(is_deleted,false) = false
            `, [companyId]).catch(() => null),

            // Daily wage payments
            db.pgGet(`
                SELECT 'Daily Wages' as category,
                       COALESCE(SUM(gross_wage), 0) as amount
                FROM daily_salary_payments
                WHERE company_id = $1
            `, [companyId]).catch(() => null),

            // Monthly salary payments (join with salaries for gross)
            db.pgGet(`
                SELECT 'Staff Salaries' as category,
                       COALESCE(SUM(sp.amount), 0) as amount
                FROM salary_payments sp
                JOIN salaries s ON s.id = sp.salary_id JOIN employees e ON e.id = s.employee_id
                WHERE e.company_id = $1
            `, [companyId]).catch(() => null),
        ]);

        const combined = [...txExpenses];
        if (purchases?.amount > 0) combined.push(purchases);
        if (dailySalary?.amount > 0) combined.push(dailySalary);
        if (monthlySalary?.amount > 0) combined.push(monthlySalary);

        // Sort by amount descending
        combined.sort((a, b) => parseFloat(b.amount) - parseFloat(a.amount));

        res.json(combined.length > 0 ? combined : [{ category: "No expenses recorded", amount: 0 }]);
    } catch (err) {
        console.error("Expense breakdown error:", err);
        res.json([{ category: "No expenses recorded", amount: 0 }]);
    }
});

/**
 * 📊 DASHBOARD KPIs
 */
router.get('/kpis', authMiddleware, requireInternalStaff, async (req, res) => {
    noCache(res);
    const companyId = req.user.active_company_id;
    const { filter: branchFilter } = getBranchFilter(req);

    try {
        const salesSql = `
            SELECT
                COALESCE(SUM(total_amount), 0) as monthly_sales,
                COALESCE(SUM(CASE WHEN invoice_type = 'TAX_INVOICE' THEN total_amount ELSE 0 END), 0) as tax_amount,
                COALESCE(SUM(CASE WHEN invoice_type = 'RETAIL_SALE' THEN total_amount ELSE 0 END), 0) as anon_amount
            FROM invoices
            WHERE company_id = $1
              AND ${branchFilter}
              AND COALESCE(is_deleted, false) = false
              AND COALESCE(bill_purpose, '') != 'name_only'
        `;
        const salesRes = await db.pgGet(salesSql, [companyId]);

        const outstandingSql = `
            SELECT COALESCE(SUM(GREATEST(0, ${invoiceOwed('invoices', { gstEntriesCounted: false })} - paid_amount)), 0) as outstanding_receivables
            FROM invoices
            WHERE company_id = $1
              AND ${branchFilter}
              AND COALESCE(is_deleted, false) = false
              AND COALESCE(status, 'PENDING') != 'PAID'
        `;
        const outstandingRes = await db.pgGet(outstandingSql, [companyId]);

        res.json({
            success: true,
            data: {
                monthly_sales: parseFloat(salesRes?.monthly_sales || 0),
                sales_breakdown: {
                    tax_amount: parseFloat(salesRes?.tax_amount || 0),
                    anon_amount: parseFloat(salesRes?.anon_amount || 0)
                },
                outstanding_receivables: parseFloat(outstandingRes?.outstanding_receivables || 0),
                outstanding_payables: 0
            }
        });
    } catch (err) {
        console.error("Dashboard KPIs error:", err);
        res.json({
            success: true,
            data: { monthly_sales: 0, sales_breakdown: { tax_amount: 0, anon_amount: 0 }, outstanding_receivables: 0, outstanding_payables: 0 }
        });
    }
});

/**
 * 💰 DASHBOARD FINANCE
 */
router.get('/finance', authMiddleware, requireInternalStaff, async (req, res) => {
    noCache(res);
    const companyId = req.user.active_company_id;
    const { filter: branchFilter } = getBranchFilter(req);

    try {
        const cashSql = `
            SELECT COALESCE(SUM(CASE WHEN direction = 'in' THEN amount ELSE -amount END), 0) as balance
            FROM cash_ledger
            WHERE company_id = $1 AND ${branchFilter}
        `;
        const bankSql = `
            SELECT COALESCE(SUM(CASE WHEN direction = 'in' THEN amount ELSE -amount END), 0) as balance
            FROM bank_ledger
            WHERE company_id = $1 AND ${branchFilter}
        `;

        const [cashRes, bankRes] = await Promise.all([
            db.pgGet(cashSql, [companyId]),
            db.pgGet(bankSql, [companyId])
        ]);

        let expenses = [];
        try {
            const expenseSql = `
                SELECT ca.name as category, SUM(COALESCE(l.debit, 0) - COALESCE(l.credit, 0)) as amount
                FROM ledger_entries l
                JOIN chart_of_accounts ca ON l.account_id = ca.id
                WHERE l.company_id = $1
                  AND ${branchFilter.replace('branch_id', 'l.branch_id')}
                  AND ca.account_type = 'EXPENSE'
                  AND l.entry_date >= DATE_TRUNC('month', CURRENT_DATE)
                GROUP BY ca.name
            `;
            expenses = await db.pgAll(expenseSql, [companyId]) || [];
        } catch (_) { /* ledger_entries may be empty — safe */ }

        let trend = [];
        try {
            const trendSql = `
                SELECT
                    DATE_TRUNC('month', invoice_date) as month,
                    COALESCE(SUM(total_amount), 0) as sales
                FROM invoices
                WHERE company_id = $1
                  AND ${branchFilter}
                  AND COALESCE(is_deleted, false) = false
                  AND invoice_date >= CURRENT_DATE - INTERVAL '12 months'
                  AND COALESCE(bill_purpose, '') != 'name_only'
                GROUP BY DATE_TRUNC('month', invoice_date)
                ORDER BY DATE_TRUNC('month', invoice_date) ASC
            `;
            trend = await db.pgAll(trendSql, [companyId]) || [];
        } catch (_) { /* invoices may be empty — safe */ }

        const cashBal = parseFloat(cashRes?.balance || 0);
        const bankBal = parseFloat(bankRes?.balance || 0);

        res.json({
            success: true,
            data: {
                summary: {
                    cash_balance: cashBal,
                    total_income: bankBal,
                    net_profit: cashBal + bankBal
                },
                expenses_by_category: expenses,
                monthly_trend: trend
            }
        });
    } catch (err) {
        console.error("Dashboard finance error:", err);
        res.json({
            success: true,
            data: { summary: { cash_balance: 0, total_income: 0, net_profit: 0 }, expenses_by_category: [], monthly_trend: [] }
        });
    }
});

/**
 * 🏢 BRANCH OVERVIEW
 */
router.get('/branch-overview', authMiddleware, requireInternalStaff, async (req, res) => {
    noCache(res);
    const companyId = req.user.active_company_id;
    try {
        const branches = await db.pgAll(`
            SELECT b.id, b.branch_name, b.branch_code,
                   (SELECT COUNT(*) FROM products p WHERE p.company_id = $1) as total_products,
                   (SELECT COUNT(*) FROM products p WHERE p.company_id = $1 AND COALESCE(p.current_stock, 0) < 10) as low_stock_count
            FROM branches b
            WHERE b.company_id = $1
        `, [companyId]);

        res.json({
            success: true,
            data: {
                pending_requests_count: 0,
                branch_metrics: (branches || []).map(b => ({ ...b, stock_value: 0 }))
            }
        });
    } catch (err) {
        console.error("Branch overview error:", err);
        res.json({ success: true, data: { pending_requests_count: 0, branch_metrics: [] } });
    }
});

export default router;
