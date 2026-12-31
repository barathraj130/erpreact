// backend/routes/reports/finance.js
import express from 'express';
import * as db from '../../database/pg.js';
import authMiddleware from '../../middlewares/jwtAuthMiddleware.js';
import { invoiceOwed } from '../../utils/invoiceOwed.js';

const router = express.Router();

const getDateRange = (from, to) => {
  const now = new Date();
  const firstDay = new Date(now.getFullYear(), now.getMonth(), 1).toISOString().split('T')[0];
  const lastDay = new Date(now.getFullYear(), now.getMonth() + 1, 0).toISOString().split('T')[0];
  return { from: from || firstDay, to: to || lastDay };
};

// Ensure budget_targets table exists
const ensureBudgetTable = async () => {
  try {
    await db.pgRun(`
      CREATE TABLE IF NOT EXISTS budget_targets (
        id SERIAL PRIMARY KEY,
        company_id INTEGER NOT NULL,
        year INTEGER NOT NULL,
        month INTEGER NOT NULL,
        category VARCHAR(100) NOT NULL,
        budget_amount NUMERIC(15,2) DEFAULT 0,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW(),
        UNIQUE(company_id, year, month, category)
      )
    `);
  } catch (err) {
    console.error('ensureBudgetTable error:', err.message);
  }
};

/**
 * GET /api/reports/finance/budget-vs-actual
 */
router.get('/budget-vs-actual', authMiddleware, async (req, res) => {
  const companyId = req.user.active_company_id;
  const { year, month } = req.query;
  const targetYear = parseInt(year) || new Date().getFullYear();
  const targetMonth = parseInt(month) || new Date().getMonth() + 1;
  try {
    await ensureBudgetTable();
    const [budgets, actual] = await Promise.all([
      db.pgAll(
        `SELECT category, budget_amount FROM budget_targets WHERE company_id=$1 AND year=$2 AND month=$3`,
        [companyId, targetYear, targetMonth]
      ),
      Promise.all([
        db.pgGet(`SELECT COALESCE(SUM(total_amount),0) AS total FROM invoices WHERE company_id=$1 AND EXTRACT(YEAR FROM invoice_date)=$2 AND EXTRACT(MONTH FROM invoice_date)=$3 AND COALESCE(is_deleted,false)=false AND COALESCE(bill_purpose,'')!='name_only'`, [companyId, targetYear, targetMonth]),
        db.pgGet(`SELECT COALESCE(SUM(COALESCE(total_amount,grand_total,net_amount,0)),0) AS total FROM purchase_bills WHERE company_id=$1 AND EXTRACT(YEAR FROM bill_date)=$2 AND EXTRACT(MONTH FROM bill_date)=$3 AND COALESCE(is_deleted,false)=false`, [companyId, targetYear, targetMonth]).catch(() => ({ total: 0 })),
        db.pgGet(`SELECT COALESCE(SUM(sp.amount),0) AS total FROM salary_payments sp JOIN salaries s ON s.id=sp.salary_id WHERE s.company_id=$1 AND EXTRACT(YEAR FROM sp.date)=$2 AND EXTRACT(MONTH FROM sp.date)=$3`, [companyId, targetYear, targetMonth]).catch(() => ({ total: 0 })),
      ]),
    ]);
    const [salesActual, purchaseActual, salaryActual] = actual;
    const budgetMap = {};
    budgets.forEach(b => { budgetMap[b.category] = parseFloat(b.budget_amount || 0); });
    const data = [
      { category: 'Sales Revenue', budget: budgetMap['Sales Revenue'] || 0, actual: parseFloat(salesActual?.total || 0) },
      { category: 'Purchases', budget: budgetMap['Purchases'] || 0, actual: parseFloat(purchaseActual?.total || 0) },
      { category: 'Salary', budget: budgetMap['Salary'] || 0, actual: parseFloat(salaryActual?.total || 0) },
    ];
    data.forEach(d => { d.variance = d.actual - d.budget; d.variance_pct = d.budget > 0 ? ((d.variance / d.budget) * 100).toFixed(1) : 0; });
    res.json({ data, summary: { year: targetYear, month: targetMonth } });
  } catch (err) {
    console.error('budget-vs-actual error:', err.message);
    res.json({ data: [], summary: {} });
  }
});

/**
 * POST /api/reports/finance/budget
 */
router.post('/budget', authMiddleware, async (req, res) => {
  const companyId = req.user.active_company_id;
  const { year, month, category, budget_amount } = req.body;
  try {
    await ensureBudgetTable();
    await db.pgRun(
      `INSERT INTO budget_targets (company_id, year, month, category, budget_amount, updated_at)
       VALUES ($1, $2, $3, $4, $5, NOW())
       ON CONFLICT (company_id, year, month, category)
       DO UPDATE SET budget_amount = $5, updated_at = NOW()`,
      [companyId, year, month, category, budget_amount]
    );
    res.json({ success: true });
  } catch (err) {
    console.error('budget POST error:', err.message);
    res.json({ success: false, error: err.message });
  }
});

/**
 * GET /api/reports/finance/profit-loss
 * Full P&L: revenue, COGS, salary/chit/broker/interest expenses, equity
 */
router.get('/profit-loss', authMiddleware, async (req, res) => {
  const companyId = req.user.active_company_id;
  const { from, to } = req.query;
  const { from: startDate, to: endDate } = getDateRange(from, to);

  // Backdated transactions deliberately never touch cash_ledger/bank_ledger
  // (affects_balance stays false by design — entering an old payment today
  // can't corrupt today's live cash-in-hand), but affects_reports has always
  // defaulted true so period reports like this one should still count them.
  // Matched on category first (what the backdated entry form actually
  // labels it), falling back to transaction_type, against the same source
  // list cash_ledger/bank_ledger already filter on.
  const cashBankSum = (sources) =>
    `COALESCE((SELECT SUM(amount) FROM cash_ledger WHERE company_id=$1 AND LOWER(source) IN (${sources}) AND direction='out' AND COALESCE(date,created_at::date) BETWEEN $2::date AND $3::date),0)
   + COALESCE((SELECT SUM(amount) FROM bank_ledger WHERE company_id=$1 AND LOWER(source) IN (${sources}) AND direction='out' AND COALESCE(date,created_at::date) BETWEEN $2::date AND $3::date),0)
   + COALESCE((SELECT SUM(amount) FROM backdated_transactions WHERE company_id=$1 AND affects_reports=true AND transaction_type IN ('cash_out','bank_out','payment_made','expense') AND LOWER(COALESCE(NULLIF(category,''), transaction_type)) IN (${sources}) AND transaction_date BETWEEN $2::date AND $3::date),0)`;

  const propPersonal = (refTypes) =>
    `SELECT COALESCE(SUM(amount),0) AS total FROM proprietor_transactions WHERE company_id=$1 AND transaction_type='CAPITAL_INTRO' AND UPPER(reference_type) IN (${refTypes}) AND transaction_date BETWEEN $2::date AND $3::date`;

  try {
    const [
      invoiceRev, personalReceipts,
      purchases, purchasesPersonal,
      salaryCashRow, salaryPersonalRow,
      chitCashRow,   chitPersonalRow,
      brokerCashRow, brokerPersonalRow,
      interestCashRow, interestPersonalRow,
      capitalIntro, drawings,
      estimatedUnrecordedCogsRow,
    ] = await Promise.all([
      db.pgGet(`SELECT COALESCE(SUM(total_amount),0) AS total FROM invoices WHERE company_id=$1 AND COALESCE(is_deleted,false)=false AND COALESCE(bill_purpose,'')!='name_only' AND invoice_date BETWEEN $2::date AND $3::date`, [companyId, startDate, endDate]),
      db.pgGet(`SELECT COALESCE(SUM(amount),0) AS total FROM proprietor_transactions WHERE company_id=$1 AND transaction_type='PERSONAL_RECEIPT' AND transaction_date BETWEEN $2::date AND $3::date`, [companyId, startDate, endDate]).catch(() => ({ total: 0 })),
      db.pgGet(`SELECT COALESCE(SUM(COALESCE(total_amount,grand_total,net_amount,0)),0) AS total FROM purchase_bills WHERE company_id=$1 AND COALESCE(is_deleted,false)=false AND bill_date BETWEEN $2::date AND $3::date`, [companyId, startDate, endDate]).catch(() => ({ total: 0 })),
      db.pgGet(propPersonal(`'PURCHASE_BILL','PURCHASE'`), [companyId, startDate, endDate]).catch(() => ({ total: 0 })),
      // Salary — cash/bank
      db.pgGet(`SELECT ${cashBankSum(`'daily_wage','salary_payment','salary_advance','advance_payment','weekly_salary'`)} AS total`, [companyId, startDate, endDate]).catch(() => ({ total: 0 })),
      db.pgGet(propPersonal(`'SALARY','SALARY_ADVANCE','DAILY_WAGE','WEEKLY_SALARY'`), [companyId, startDate, endDate]).catch(() => ({ total: 0 })),
      // Chit payments — cash/bank
      db.pgGet(`SELECT ${cashBankSum(`'chit_payment','chit_fund_payment','chit'`)} AS total`, [companyId, startDate, endDate]).catch(() => ({ total: 0 })),
      db.pgGet(propPersonal(`'CHIT','CHIT_FUND','CHIT_PAYMENT'`), [companyId, startDate, endDate]).catch(() => ({ total: 0 })),
      // Broker commission — cash/bank
      db.pgGet(`SELECT ${cashBankSum(`'broker_payment','broker_commission','broker'`)} AS total`, [companyId, startDate, endDate]).catch(() => ({ total: 0 })),
      db.pgGet(propPersonal(`'BROKER','BROKER_PAYMENT','BROKER_COMMISSION'`), [companyId, startDate, endDate]).catch(() => ({ total: 0 })),
      // Loan interest — cash/bank
      db.pgGet(`SELECT ${cashBankSum(`'loan_interest','interest_payment','loan_repayment'`)} AS total`, [companyId, startDate, endDate]).catch(() => ({ total: 0 })),
      db.pgGet(propPersonal(`'LOAN_INTEREST','INTEREST','INTEREST_PAYMENT'`), [companyId, startDate, endDate]).catch(() => ({ total: 0 })),
      // Capital intro & drawings
      db.pgGet(`SELECT COALESCE(SUM(amount),0) AS total FROM proprietor_transactions WHERE company_id=$1 AND transaction_type='CAPITAL_INTRO' AND transaction_date BETWEEN $2::date AND $3::date`, [companyId, startDate, endDate]).catch(() => ({ total: 0 })),
      db.pgGet(`SELECT COALESCE(SUM(amount),0) AS total FROM proprietor_transactions WHERE company_id=$1 AND transaction_type='DRAWINGS' AND transaction_date BETWEEN $2::date AND $3::date`, [companyId, startDate, endDate]).catch(() => ({ total: 0 })),
      // Estimated cost of goods sold through this period that were never
      // actually recorded as purchased (typed straight into a sales invoice
      // instead of picked from the catalog — see the Product Movement
      // report's "Est." column, which uses this same logic per product).
      // total_cogs above only reflects real purchase_bills, so it silently
      // understates COGS (overstating profit) whenever a lot of sales have
      // no purchase history. This is a separate, clearly-labeled estimate —
      // never blended into the real total_cogs/gross_profit/net_profit/ebitda.
      db.pgGet(`
        WITH sold AS (
          SELECT LOWER(TRIM(ili.description)) AS key, SUM(ili.quantity) AS sold_qty
          FROM invoice_line_items ili
          JOIN invoices i ON i.id = ili.invoice_id
          WHERE i.company_id = $1
            AND COALESCE(i.is_deleted,false)=false
            AND COALESCE(i.is_nominal,false)=false
            AND COALESCE(i.bill_purpose,'real') != 'name_only'
            AND COALESCE(ili.is_return,false)=false
            AND ili.description IS NOT NULL AND TRIM(ili.description) != ''
            AND ili.quantity > 0
            AND i.invoice_date BETWEEN $2::date AND $3::date
          GROUP BY LOWER(TRIM(ili.description))
        ),
        purchased AS (
          SELECT LOWER(TRIM(p.name)) AS key
          FROM purchase_bills pb
          JOIN stock_lots sl ON sl.id = pb.lot_id
          JOIN products p ON p.id = sl.product_id
          WHERE pb.company_id=$1 AND COALESCE(pb.is_deleted,false)=false AND pb.lot_id IS NOT NULL
            AND pb.bill_date BETWEEN $2::date AND $3::date
            AND p.name IS NOT NULL AND TRIM(p.name) != ''
          UNION
          SELECT LOWER(TRIM(COALESCE(pbi.description, p.name))) AS key
          FROM purchase_bill_items pbi
          JOIN purchase_bills pb ON pb.id = pbi.bill_id
          LEFT JOIN products p ON p.id = pbi.product_id
          WHERE pb.company_id=$1 AND COALESCE(pb.is_deleted,false)=false AND COALESCE(pbi.is_deleted,false)=false
            AND pb.bill_date BETWEEN $2::date AND $3::date
            AND COALESCE(pbi.description, p.name) IS NOT NULL AND TRIM(COALESCE(pbi.description, p.name)) != ''
        ),
        prod_cost AS (
          SELECT LOWER(TRIM(name)) AS key, cost_price
          FROM products
          WHERE company_id=$1 AND COALESCE(is_deleted,false)=false AND cost_price > 0
        )
        SELECT
          COALESCE(SUM(sold.sold_qty * prod_cost.cost_price), 0) AS total,
          (SELECT COUNT(*) FROM sold) AS debug_sold_products,
          (SELECT COUNT(*) FROM sold JOIN prod_cost ON prod_cost.key = sold.key) AS debug_sold_with_cost,
          COUNT(*) AS debug_matched
        FROM sold
        JOIN prod_cost ON prod_cost.key = sold.key
        WHERE NOT EXISTS (SELECT 1 FROM purchased WHERE purchased.key = sold.key)
      `, [companyId, startDate, endDate]).catch((e) => { console.error('[estimated-unrecorded-cogs]', e.message); return { total: 0, debug_error: e.message }; }),
    ]);

    const n = (r) => parseFloat(r?.total || 0);

    const invoice_revenue          = n(invoiceRev);
    const personal_receipt_revenue = n(personalReceipts);
    const total_revenue            = invoice_revenue + personal_receipt_revenue;

    const totalPurchases   = n(purchases);
    const purchases_personal = n(purchasesPersonal);
    const purchases_cash   = Math.max(0, totalPurchases - purchases_personal);
    const total_cogs       = totalPurchases;
    const gross_profit     = total_revenue - total_cogs;

    const salary_cash      = n(salaryCashRow);
    const salary_personal  = n(salaryPersonalRow);
    const chit_cash        = n(chitCashRow);
    const chit_personal    = n(chitPersonalRow);
    const broker_cash      = n(brokerCashRow);
    const broker_personal  = n(brokerPersonalRow);
    const interest_cash    = n(interestCashRow);
    const interest_personal= n(interestPersonalRow);

    const total_expenses   = salary_cash + salary_personal + chit_cash + chit_personal +
                             broker_cash + broker_personal + interest_cash + interest_personal;
    const net_profit       = gross_profit - total_expenses;

    // EBITDA = Net Profit + Interest + Tax + Depreciation + Amortization.
    // This system doesn't track depreciation, amortization, or a formal tax
    // expense line anywhere, so those are 0 (not estimated) rather than
    // guessed — this is Net Profit + Interest only, the one component real
    // data exists for. Flagged in the API response (ebitda_note) so the
    // frontend can be upfront about the gap instead of presenting a number
    // that looks like a complete EBITDA when it isn't.
    const interest_total   = interest_cash + interest_personal;
    const ebitda           = net_profit + interest_total;

    const capital_invested = n(capitalIntro);
    const drawings_taken   = n(drawings);
    const net_equity_change= capital_invested - drawings_taken;

    // Separate, clearly-labeled estimate — see query comment above. Never
    // blended into total_cogs/gross_profit/net_profit/ebitda; a parallel set
    // of _estimated figures instead, so both can be shown side by side.
    const estimated_unrecorded_cogs = n(estimatedUnrecordedCogsRow);
    const total_cogs_estimated      = total_cogs + estimated_unrecorded_cogs;
    const gross_profit_estimated    = total_revenue - total_cogs_estimated;
    const net_profit_estimated      = gross_profit_estimated - total_expenses;
    const ebitda_estimated          = net_profit_estimated + interest_total;
    // TEMPORARY — remove once the estimate is confirmed showing real numbers.
    const estimate_debug = {
      sold_products: parseInt(estimatedUnrecordedCogsRow?.debug_sold_products || 0),
      sold_with_cost_price: parseInt(estimatedUnrecordedCogsRow?.debug_sold_with_cost || 0),
      matched_unrecorded: parseInt(estimatedUnrecordedCogsRow?.debug_matched || 0),
      query_error: estimatedUnrecordedCogsRow?.debug_error || null,
    };

    res.json({
      data: {
        invoice_revenue, personal_receipt_revenue, total_revenue,
        purchases_cash, purchases_personal, total_cogs,
        gross_profit,
        estimated_unrecorded_cogs, total_cogs_estimated, gross_profit_estimated,
        net_profit_estimated, ebitda_estimated, estimate_debug,
        estimate_note: 'Includes cost_price × qty sold for products sold with no real purchase record this period (typed straight into a sale instead of picked from the catalog) — an estimate, not an audited figure.',
        salary_cash, salary_personal,
        chit_cash, chit_personal,
        broker_cash, broker_personal,
        interest_cash, interest_personal,
        total_expenses,
        net_profit,
        ebitda, interest_total,
        ebitda_note: 'Net Profit + Interest only — depreciation, amortization and a formal tax expense are not tracked in this system, so they are excluded rather than estimated.',
        capital_invested, drawings_taken, net_equity_change,
      },
      summary: { total_revenue, gross_profit, net_profit, from: startDate, to: endDate },
    });
  } catch (err) {
    console.error('profit-loss error:', err.message);
    res.json({ data: { invoice_revenue:0, personal_receipt_revenue:0, total_revenue:0, purchases_cash:0, purchases_personal:0, total_cogs:0, gross_profit:0, estimated_unrecorded_cogs:0, total_cogs_estimated:0, gross_profit_estimated:0, net_profit_estimated:0, ebitda_estimated:0, salary_cash:0, salary_personal:0, chit_cash:0, chit_personal:0, broker_cash:0, broker_personal:0, interest_cash:0, interest_personal:0, total_expenses:0, net_profit:0, ebitda:0, interest_total:0, capital_invested:0, drawings_taken:0, net_equity_change:0 }, summary: {} });
  }
});

/**
 * GET /api/reports/finance/cash-flow
 * Cash flow statement including proprietor flows
 */
router.get('/cash-flow', authMiddleware, async (req, res) => {
  const companyId = req.user.active_company_id;
  const { from, to } = req.query;
  const { from: startDate, to: endDate } = getDateRange(from, to);

  // Source sets — must match what ledger routes actually store
  const SALARY_SOURCES = `'Daily_wage','daily_wage','SALARY_PAYMENT','salary_payment','salary_advance','ADVANCE_PAYMENT','weekly_salary','WEEKLY_SALARY'`;
  const PURCHASE_SOURCES = `'PURCHASE_PAYMENT','purchase_payment','PURCHASE','BILL_PAYMENT','bill_payment'`;
  const INFLOW_SOURCES   = `'INVOICE','Payment','payment','INVOICE_PAYMENT','RECEIPT','CUSTOMER_PAYMENT','GIFT_CONTRIBUTION','LOAN_DISBURSEMENT'`;

  try {
    const [
      salesInflow, bankSalesInflow,
      personalInflows, capitalIntro, drawings,
      loansIn, loanRepay,
      salaryOut, bankSalaryOut,
      purchaseOut, bankPurchaseOut,
      otherCashOut, otherBankOut,
      propOutflow,
      openingCash,
    ] = await Promise.all([
      // Sales inflows — cash ledger inflow sources
      db.pgGet(`SELECT COALESCE(SUM(amount),0) AS total FROM cash_ledger WHERE company_id=$1 AND direction='in' AND source IN (${INFLOW_SOURCES}) AND COALESCE(date, created_at::date) BETWEEN $2::date AND $3::date`, [companyId, startDate, endDate]).catch(() => ({ total: 0 })),
      db.pgGet(`SELECT COALESCE(SUM(amount),0) AS total FROM bank_ledger WHERE company_id=$1 AND direction='in' AND source IN (${INFLOW_SOURCES}) AND COALESCE(date, created_at::date) BETWEEN $2::date AND $3::date`, [companyId, startDate, endDate]).catch(() => ({ total: 0 })),
      // Proprietor personal receipts
      db.pgGet(`SELECT COALESCE(SUM(amount),0) AS total FROM proprietor_transactions WHERE company_id=$1 AND transaction_type='PERSONAL_RECEIPT' AND transaction_date BETWEEN $2::date AND $3::date`, [companyId, startDate, endDate]).catch(() => ({ total: 0 })),
      // Capital introduced
      db.pgGet(`SELECT COALESCE(SUM(amount),0) AS total FROM proprietor_transactions WHERE company_id=$1 AND transaction_type='CAPITAL_INTRO' AND transaction_date BETWEEN $2::date AND $3::date`, [companyId, startDate, endDate]).catch(() => ({ total: 0 })),
      // Drawings
      db.pgGet(`SELECT COALESCE(SUM(amount),0) AS total FROM proprietor_transactions WHERE company_id=$1 AND transaction_type='DRAWINGS' AND transaction_date BETWEEN $2::date AND $3::date`, [companyId, startDate, endDate]).catch(() => ({ total: 0 })),
      // Loans received
      db.pgGet(`SELECT COALESCE(SUM(principal_amount),0) AS total FROM loans WHERE company_id=$1 AND UPPER(COALESCE(loan_direction,'TAKEN'))='TAKEN' AND created_at::date BETWEEN $2::date AND $3::date`, [companyId, startDate, endDate]).catch(() => ({ total: 0 })),
      // Loan repayments
      db.pgGet(`SELECT COALESCE(SUM(lp.total_amount),0) AS total FROM loan_payments lp JOIN loans l ON l.id=lp.loan_id WHERE l.company_id=$1 AND lp.payment_date BETWEEN $2::date AND $3::date`, [companyId, startDate, endDate]).catch(() => ({ total: 0 })),
      // Salary / wages (cash) — case-insensitive to handle 'Daily_wage' vs 'daily_wage'
      db.pgGet(`SELECT COALESCE(SUM(amount),0) AS total FROM cash_ledger WHERE company_id=$1 AND direction='out' AND LOWER(source) IN ('daily_wage','salary_payment','salary_advance','advance_payment','weekly_salary') AND COALESCE(date, created_at::date) BETWEEN $2::date AND $3::date`, [companyId, startDate, endDate]).catch(() => ({ total: 0 })),
      db.pgGet(`SELECT COALESCE(SUM(amount),0) AS total FROM bank_ledger WHERE company_id=$1 AND direction='out' AND LOWER(source) IN ('daily_wage','salary_payment','salary_advance','advance_payment','weekly_salary') AND COALESCE(date, created_at::date) BETWEEN $2::date AND $3::date`, [companyId, startDate, endDate]).catch(() => ({ total: 0 })),
      // Purchase payments (cash)
      db.pgGet(`SELECT COALESCE(SUM(amount),0) AS total FROM cash_ledger WHERE company_id=$1 AND direction='out' AND source IN (${PURCHASE_SOURCES}) AND COALESCE(date, created_at::date) BETWEEN $2::date AND $3::date`, [companyId, startDate, endDate]).catch(() => ({ total: 0 })),
      db.pgGet(`SELECT COALESCE(SUM(amount),0) AS total FROM bank_ledger WHERE company_id=$1 AND direction='out' AND source IN (${PURCHASE_SOURCES}) AND COALESCE(date, created_at::date) BETWEEN $2::date AND $3::date`, [companyId, startDate, endDate]).catch(() => ({ total: 0 })),
      // Other cash outflows (not salary, not purchase, not loan)
      db.pgGet(`SELECT COALESCE(SUM(amount),0) AS total FROM cash_ledger WHERE company_id=$1 AND direction='out' AND LOWER(source) NOT IN ('daily_wage','salary_payment','salary_advance','advance_payment','weekly_salary','purchase_payment','purchase','bill_payment','loan_repayment','opening_balance') AND COALESCE(date, created_at::date) BETWEEN $2::date AND $3::date`, [companyId, startDate, endDate]).catch(() => ({ total: 0 })),
      db.pgGet(`SELECT COALESCE(SUM(amount),0) AS total FROM bank_ledger WHERE company_id=$1 AND direction='out' AND LOWER(source) NOT IN ('daily_wage','salary_payment','salary_advance','advance_payment','weekly_salary','purchase_payment','purchase','bill_payment','loan_repayment','opening_balance') AND COALESCE(date, created_at::date) BETWEEN $2::date AND $3::date`, [companyId, startDate, endDate]).catch(() => ({ total: 0 })),
      // Proprietor personal payments
      db.pgGet(`SELECT COALESCE(SUM(amount),0) AS total FROM proprietor_transactions WHERE company_id=$1 AND transaction_type='PERSONAL_PAYMENT' AND transaction_date BETWEEN $2::date AND $3::date`, [companyId, startDate, endDate]).catch(() => ({ total: 0 })),
      // Opening cash (before period)
      db.pgGet(`SELECT COALESCE(SUM(CASE WHEN direction='in' THEN amount ELSE -amount END),0) AS bal FROM cash_ledger WHERE company_id=$1 AND COALESCE(date, created_at::date) < $2::date`, [companyId, startDate]).catch(() => ({ bal: 0 })),
    ]);

    const salesRev    = parseFloat(salesInflow?.total||0) + parseFloat(bankSalesInflow?.total||0);
    const propInflow  = parseFloat(personalInflows?.total||0);
    const capIntro    = parseFloat(capitalIntro?.total||0);
    const drawOut     = parseFloat(drawings?.total||0);
    const loanIn      = parseFloat(loansIn?.total||0);
    const loanOut     = parseFloat(loanRepay?.total||0);
    const salary      = parseFloat(salaryOut?.total||0) + parseFloat(bankSalaryOut?.total||0);
    const purchases   = parseFloat(purchaseOut?.total||0) + parseFloat(bankPurchaseOut?.total||0);
    const otherOut    = parseFloat(otherCashOut?.total||0) + parseFloat(otherBankOut?.total||0);
    const propOut     = parseFloat(propOutflow?.total||0);
    const opening     = parseFloat(openingCash?.bal||0);

    const totalInflow  = salesRev + propInflow + capIntro + loanIn;
    const totalOutflow = salary + purchases + otherOut + propOut + drawOut + loanOut;
    const netCashFlow  = totalInflow - totalOutflow;
    const closingCash  = opening + netCashFlow;

    res.json({
      data: [
        { category: 'Sales Revenue',              type: 'inflow',    amount: salesRev },
        { category: 'Personal Account Receipts',  type: 'inflow',    amount: propInflow },
        { category: 'Capital Introduced',         type: 'financing', amount: capIntro },
        { category: 'Loans Received',             type: 'financing', amount: loanIn },
        { category: 'Purchases',                  type: 'outflow',   amount: purchases },
        { category: 'Salary & Wages',             type: 'outflow',   amount: salary },
        { category: 'Other Expenses',             type: 'outflow',   amount: otherOut },
        { category: 'Proprietor Payments',        type: 'outflow',   amount: propOut },
        { category: 'Drawings',                   type: 'outflow',   amount: drawOut },
        { category: 'Loan Repayments',            type: 'outflow',   amount: loanOut },
      ],
      summary: { total_inflow: totalInflow, total_outflow: totalOutflow, net_cash_flow: netCashFlow, opening_cash: opening, closing_cash: closingCash, from: startDate, to: endDate },
    });
  } catch (err) {
    console.error('cash-flow error:', err.message);
    res.json({ data: [], summary: {} });
  }
});

/**
 * GET /api/reports/finance/proprietor-capital
 * Proprietor capital account in T-account format
 */
router.get('/proprietor-capital', authMiddleware, async (req, res) => {
  const companyId = req.user.active_company_id;
  const { from, to } = req.query;
  const { from: startDate, to: endDate } = getDateRange(from, to);
  try {
    const [periodData, openingCapital] = await Promise.all([
      db.pgGet(`
        SELECT
          COALESCE(SUM(CASE WHEN transaction_type='CAPITAL_INTRO' THEN amount ELSE 0 END),0) AS capital_intro,
          COALESCE(SUM(CASE WHEN transaction_type='DRAWINGS' THEN amount ELSE 0 END),0) AS drawings,
          COALESCE(SUM(CASE WHEN transaction_type='PERSONAL_RECEIPT' THEN amount ELSE 0 END),0) AS personal_receipts,
          COALESCE(SUM(CASE WHEN transaction_type='PERSONAL_PAYMENT' THEN amount ELSE 0 END),0) AS personal_payments
        FROM proprietor_transactions WHERE company_id=$1 AND transaction_date BETWEEN $2::date AND $3::date
      `, [companyId, startDate, endDate]).catch(() => ({ capital_intro: 0, drawings: 0, personal_receipts: 0, personal_payments: 0 })),
      db.pgGet(`
        SELECT
          COALESCE(SUM(CASE WHEN transaction_type='CAPITAL_INTRO' THEN amount ELSE 0 END),0) -
          COALESCE(SUM(CASE WHEN transaction_type='DRAWINGS' THEN amount ELSE 0 END),0) AS balance
        FROM proprietor_transactions WHERE company_id=$1 AND transaction_date < $2::date
      `, [companyId, startDate]).catch(() => ({ balance: 0 })),
    ]);

    const opening = parseFloat(openingCapital?.balance||0);
    const capIntro= parseFloat(periodData?.capital_intro||0);
    const drawout = parseFloat(periodData?.drawings||0);
    const perRec  = parseFloat(periodData?.personal_receipts||0);
    const closing = opening + capIntro + perRec - drawout;

    res.json({
      data: {
        debit: [
          { label: 'Drawings Taken', amount: drawout },
          { label: 'Closing Balance', amount: closing },
        ],
        credit: [
          { label: 'Opening Balance', amount: opening },
          { label: 'Capital Introduced', amount: capIntro },
          { label: 'Personal Receipts', amount: perRec },
        ],
      },
      summary: { opening_balance: opening, capital_intro: capIntro, drawings: drawout, personal_receipts: perRec, closing_balance: closing, from: startDate, to: endDate },
    });
  } catch (err) {
    console.error('proprietor-capital error:', err.message);
    res.json({ data: { debit: [], credit: [] }, summary: {} });
  }
});

/**
 * GET /api/reports/finance/balance-sheet
 * Full balance sheet as of a date
 */
router.get('/balance-sheet', authMiddleware, async (req, res) => {
  const companyId = req.user.active_company_id;
  const { as_of_date } = req.query;
  const asOf = as_of_date || new Date().toISOString().split('T')[0];
  try {
    const [
      cashBal, bankBal, receivables, inventory,
      payables, loans, chits,
      proprietorCapital, retainedEarnings,
    ] = await Promise.all([
      db.pgGet(`SELECT COALESCE(SUM(CASE WHEN direction='in' THEN amount ELSE -amount END),0) AS bal FROM cash_ledger WHERE company_id=$1 AND COALESCE(date, created_at::date) <= $2::date`, [companyId, asOf]).catch(() => ({ bal: 0 })),
      db.pgGet(`SELECT COALESCE(SUM(CASE WHEN direction='in' THEN amount ELSE -amount END),0) AS bal FROM bank_ledger WHERE company_id=$1 AND COALESCE(date, created_at::date) <= $2::date`, [companyId, asOf]).catch(() => ({ bal: 0 })),
      db.pgGet(`SELECT COALESCE(SUM(${invoiceOwed('invoices', { gstEntriesCounted: false })} - COALESCE(paid_amount,0)),0) AS total FROM invoices WHERE company_id=$1 AND COALESCE(is_deleted,false)=false AND COALESCE(bill_purpose,'')!='name_only' AND invoice_date <= $2::date`, [companyId, asOf]).catch(() => ({ total: 0 })),
      db.pgGet(`SELECT COALESCE(SUM(current_stock * COALESCE(cost_price,selling_price,0)),0) AS total FROM products WHERE company_id=$1 AND COALESCE(is_deleted,false)=false`, [companyId]).catch(() => ({ total: 0 })),
      // Accounts payable: unpaid balance on purchase bills
      db.pgGet(`SELECT COALESCE(SUM(GREATEST(0, COALESCE(balance_amount, total_amount - COALESCE(paid_amount,0)))),0) AS total FROM purchase_bills WHERE company_id=$1 AND COALESCE(is_deleted,false)=false AND bill_date <= $2::date`, [companyId, asOf]).catch(() => ({ total: 0 })),
      // Loan payable: no company_id filter — matches existing Loans page behaviour
      db.pgGet(`SELECT COALESCE(SUM(GREATEST(0, l.principal_amount - COALESCE((SELECT SUM(lp.principal_component) FROM loan_payments lp WHERE lp.loan_id = l.id), 0))), 0) AS total FROM loans l WHERE l.status = 'ACTIVE'`).catch(() => ({ total: 0 })),
      // Chit liability: remaining instalments not yet paid (table is chit_groups, not chit_funds)
      db.pgGet(`SELECT COALESCE(SUM(GREATEST(0, cg.total_value - COALESCE((SELECT SUM(ci.amount) FROM chit_installments ci WHERE ci.chit_group_id = cg.id), 0))), 0) AS total FROM chit_groups cg WHERE cg.company_id = $1 AND COALESCE(cg.status,'active') != 'closed'`, [companyId]).catch(() => ({ total: 0 })),
      db.pgGet(`SELECT COALESCE(SUM(CASE WHEN transaction_type='CAPITAL_INTRO' THEN amount ELSE 0 END),0) - COALESCE(SUM(CASE WHEN transaction_type='DRAWINGS' THEN amount ELSE 0 END),0) AS net FROM proprietor_transactions WHERE company_id=$1 AND transaction_date <= $2::date`, [companyId, asOf]).catch(() => ({ net: 0 })),
      // Retained earnings is computed as balancing figure (Assets - Liabilities - Capital); this query unused
      Promise.resolve({ net: 0 }),
    ]);

    const cash      = parseFloat(cashBal?.bal||0);
    const bank      = parseFloat(bankBal?.bal||0);
    const rec       = parseFloat(receivables?.total||0);
    const inv       = parseFloat(inventory?.total||0);
    const totalAssets = cash + bank + rec + inv;

    const pay       = parseFloat(payables?.total||0);
    const loan      = parseFloat(loans?.total||0);
    const chit      = parseFloat(chits?.total||0);
    const totalLiabilities = pay + loan + chit;

    const propCap   = parseFloat(proprietorCapital?.net||0);
    const retained  = totalAssets - totalLiabilities - propCap;
    const totalEquity = propCap + retained;

    const difference = totalAssets - (totalLiabilities + totalEquity);

    res.json({
      data: {
        assets: { cash_in_hand: cash, bank_balance: bank, accounts_receivable: rec, inventory_value: inv, total_assets: totalAssets },
        liabilities: { accounts_payable: pay, loan_payable: loan, chit_liability: chit, total_liabilities: totalLiabilities },
        equity: { proprietor_capital: propCap, retained_earnings: retained, total_equity: totalEquity },
        check: { difference, balanced: Math.abs(difference) < 1 },
      },
      summary: { total_assets: totalAssets, total_liabilities: totalLiabilities, total_equity: totalEquity, as_of_date: asOf },
    });
  } catch (err) {
    console.error('balance-sheet error:', err.message);
    res.json({ data: {}, summary: {} });
  }
});

/**
 * GET /api/reports/finance/income-expense-trend
 * Monthly income vs expense breakdown including proprietor
 */
router.get('/income-expense-trend', authMiddleware, async (req, res) => {
  const companyId = req.user.active_company_id;
  const { year } = req.query;
  const targetYear = parseInt(year) || new Date().getFullYear();
  try {
    const months = Array.from({ length: 12 }, (_, i) => {
      const m = i + 1;
      const pad = String(m).padStart(2, '0');
      return { month: m, label: new Date(targetYear, i, 1).toLocaleString('en-IN', { month: 'short' }), start: `${targetYear}-${pad}-01`, end: new Date(targetYear, m, 0).toISOString().split('T')[0] };
    });

    const rows = await Promise.all(months.map(async ({ month, label, start, end }) => {
      const [inv, prop_rec, cash_out, bank_out, prop_cap, prop_draw, backdated_out] = await Promise.all([
        db.pgGet(`SELECT COALESCE(SUM(total_amount),0) AS v FROM invoices WHERE company_id=$1 AND COALESCE(is_deleted,false)=false AND COALESCE(bill_purpose,'')!='name_only' AND invoice_date BETWEEN $2::date AND $3::date`, [companyId, start, end]),
        db.pgGet(`SELECT COALESCE(SUM(amount),0) AS v FROM proprietor_transactions WHERE company_id=$1 AND transaction_type='PERSONAL_RECEIPT' AND transaction_date BETWEEN $2::date AND $3::date`, [companyId, start, end]).catch(() => ({ v: 0 })),
        db.pgGet(`SELECT COALESCE(SUM(amount),0) AS v FROM cash_ledger WHERE company_id=$1 AND direction='out' AND date BETWEEN $2::date AND $3::date`, [companyId, start, end]),
        db.pgGet(`SELECT COALESCE(SUM(amount),0) AS v FROM bank_ledger WHERE company_id=$1 AND direction='out' AND date BETWEEN $2::date AND $3::date`, [companyId, start, end]),
        db.pgGet(`SELECT COALESCE(SUM(amount),0) AS v FROM proprietor_transactions WHERE company_id=$1 AND transaction_type='CAPITAL_INTRO' AND transaction_date BETWEEN $2::date AND $3::date`, [companyId, start, end]).catch(() => ({ v: 0 })),
        db.pgGet(`SELECT COALESCE(SUM(amount),0) AS v FROM proprietor_transactions WHERE company_id=$1 AND transaction_type='DRAWINGS' AND transaction_date BETWEEN $2::date AND $3::date`, [companyId, start, end]).catch(() => ({ v: 0 })),
        // Backdated expense-type entries for this month — see note at the top
        // of finance.js's /profit-loss for why (affects_reports, not balance).
        db.pgGet(`SELECT COALESCE(SUM(amount),0) AS v FROM backdated_transactions WHERE company_id=$1 AND affects_reports=true AND transaction_type IN ('cash_out','bank_out','payment_made','expense','purchase') AND transaction_date BETWEEN $2::date AND $3::date`, [companyId, start, end]).catch(() => ({ v: 0 })),
      ]);
      return {
        month: label,
        total_income:   parseFloat(inv?.v||0) + parseFloat(prop_rec?.v||0),
        total_expense:  parseFloat(cash_out?.v||0) + parseFloat(bank_out?.v||0) + parseFloat(prop_cap?.v||0) + parseFloat(backdated_out?.v||0),
        capital_intro:  parseFloat(prop_cap?.v||0),
        drawings:       parseFloat(prop_draw?.v||0),
      };
    }));

    res.json({ data: rows, summary: { year: targetYear } });
  } catch (err) {
    console.error('income-expense-trend error:', err.message);
    res.json({ data: [], summary: {} });
  }
});

/**
 * GET /api/reports/finance/true-performance
 * Complete money flow — all sources including proprietor
 */
router.get('/true-performance', authMiddleware, async (req, res) => {
  const companyId = req.user.active_company_id;
  const { from, to } = req.query;
  const { from: startDate, to: endDate } = getDateRange(from, to);
  try {
    const [
      invoiceRev, propReceipts, capIntro, loanIn,
      purchaseCash, purchaseBank, purchaseProp,
      salaryCashBk, salaryProp,
      chitCash, chitBank, chitProp,
      loanRepay, drawings,
      cashBal, bankBal, receivables,
      backdatedPurchase, backdatedSalary, backdatedChit,
    ] = await Promise.all([
      db.pgGet(`SELECT COALESCE(SUM(total_amount),0) AS v FROM invoices WHERE company_id=$1 AND COALESCE(is_deleted,false)=false AND COALESCE(bill_purpose,'')!='name_only' AND invoice_date BETWEEN $2::date AND $3::date`, [companyId, startDate, endDate]),
      db.pgGet(`SELECT COALESCE(SUM(amount),0) AS v FROM proprietor_transactions WHERE company_id=$1 AND transaction_type='PERSONAL_RECEIPT' AND transaction_date BETWEEN $2::date AND $3::date`, [companyId, startDate, endDate]).catch(() => ({ v: 0 })),
      db.pgGet(`SELECT COALESCE(SUM(amount),0) AS v FROM proprietor_transactions WHERE company_id=$1 AND transaction_type='CAPITAL_INTRO' AND transaction_date BETWEEN $2::date AND $3::date`, [companyId, startDate, endDate]).catch(() => ({ v: 0 })),
      db.pgGet(`SELECT COALESCE(SUM(principal_amount),0) AS v FROM loans WHERE company_id=$1 AND UPPER(COALESCE(loan_direction,'TAKEN'))='TAKEN' AND created_at::date BETWEEN $2::date AND $3::date`, [companyId, startDate, endDate]).catch(() => ({ v: 0 })),
      db.pgGet(`SELECT COALESCE(SUM(amount),0) AS v FROM cash_ledger WHERE company_id=$1 AND source='PURCHASE_PAYMENT' AND direction='out' AND date BETWEEN $2::date AND $3::date`, [companyId, startDate, endDate]),
      db.pgGet(`SELECT COALESCE(SUM(amount),0) AS v FROM bank_ledger WHERE company_id=$1 AND source='PURCHASE_PAYMENT' AND direction='out' AND date BETWEEN $2::date AND $3::date`, [companyId, startDate, endDate]),
      db.pgGet(`SELECT COALESCE(SUM(amount),0) AS v FROM proprietor_transactions WHERE company_id=$1 AND transaction_type='CAPITAL_INTRO' AND reference_type='PURCHASE_BILL' AND transaction_date BETWEEN $2::date AND $3::date`, [companyId, startDate, endDate]).catch(() => ({ v: 0 })),
      db.pgGet(`SELECT COALESCE(SUM(amount),0) AS v FROM cash_ledger WHERE company_id=$1 AND source IN ('SALARY_PAYMENT','daily_wage','weekly_salary','ADVANCE_PAYMENT') AND direction='out' AND date BETWEEN $2::date AND $3::date`, [companyId, startDate, endDate]),
      db.pgGet(`SELECT COALESCE(SUM(amount),0) AS v FROM proprietor_transactions WHERE company_id=$1 AND transaction_type='CAPITAL_INTRO' AND reference_type IN ('SALARY','SALARY_ADVANCE','DAILY_WAGE','WEEKLY_SALARY') AND transaction_date BETWEEN $2::date AND $3::date`, [companyId, startDate, endDate]).catch(() => ({ v: 0 })),
      db.pgGet(`SELECT COALESCE(SUM(amount),0) AS v FROM cash_ledger WHERE company_id=$1 AND source IN ('CHIT_PAYMENT','chit') AND direction='out' AND date BETWEEN $2::date AND $3::date`, [companyId, startDate, endDate]),
      db.pgGet(`SELECT COALESCE(SUM(amount),0) AS v FROM bank_ledger WHERE company_id=$1 AND source IN ('CHIT_PAYMENT','chit') AND direction='out' AND date BETWEEN $2::date AND $3::date`, [companyId, startDate, endDate]),
      db.pgGet(`SELECT COALESCE(SUM(amount),0) AS v FROM proprietor_transactions WHERE company_id=$1 AND transaction_type='CAPITAL_INTRO' AND LOWER(notes) LIKE '%chit%' AND transaction_date BETWEEN $2::date AND $3::date`, [companyId, startDate, endDate]).catch(() => ({ v: 0 })),
      db.pgGet(`SELECT COALESCE(SUM(lp.total_amount),0) AS v FROM loan_payments lp JOIN loans l ON l.id=lp.loan_id WHERE l.company_id=$1 AND lp.payment_date BETWEEN $2::date AND $3::date`, [companyId, startDate, endDate]).catch(() => ({ v: 0 })),
      db.pgGet(`SELECT COALESCE(SUM(amount),0) AS v FROM proprietor_transactions WHERE company_id=$1 AND transaction_type='DRAWINGS' AND transaction_date BETWEEN $2::date AND $3::date`, [companyId, startDate, endDate]).catch(() => ({ v: 0 })),
      db.pgGet(`SELECT COALESCE(SUM(CASE WHEN direction='in' THEN amount ELSE -amount END),0) AS v FROM cash_ledger WHERE company_id=$1`, [companyId]),
      db.pgGet(`SELECT COALESCE(SUM(CASE WHEN direction='in' THEN amount ELSE -amount END),0) AS v FROM bank_ledger WHERE company_id=$1`, [companyId]),
      db.pgGet(`SELECT COALESCE(SUM(${invoiceOwed('invoices', { gstEntriesCounted: false })} - COALESCE(paid_amount,0)),0) AS v FROM invoices WHERE company_id=$1 AND COALESCE(is_deleted,false)=false AND COALESCE(bill_purpose,'')!='name_only'`, [companyId]),
      // Backdated purchase/salary/chit payments for the period — not combined
      // with cashBal/bankBal below (those stay real-ledger-only, all-time,
      // untouched), only with the period outflow totals.
      // party_type is picked independently of transaction_type on the
      // Backdated Entry form — a supplier payment can be entered as
      // "Cash Paid"/"Bank Paid" (cash_out/bank_out) just as easily as
      // "Payment Made", so this keys off party_type, not transaction_type.
      db.pgGet(`SELECT COALESCE(SUM(amount),0) AS v FROM backdated_transactions WHERE company_id=$1 AND affects_reports=true AND transaction_type IN ('cash_out','bank_out','payment_made','purchase') AND party_type='supplier' AND transaction_date BETWEEN $2::date AND $3::date`, [companyId, startDate, endDate]).catch(() => ({ v: 0 })),
      db.pgGet(`SELECT COALESCE(SUM(amount),0) AS v FROM backdated_transactions WHERE company_id=$1 AND affects_reports=true AND transaction_type IN ('cash_out','bank_out','payment_made','expense') AND LOWER(COALESCE(NULLIF(category,''), transaction_type)) IN ('salary_payment','daily_wage','weekly_salary','advance_payment') AND transaction_date BETWEEN $2::date AND $3::date`, [companyId, startDate, endDate]).catch(() => ({ v: 0 })),
      db.pgGet(`SELECT COALESCE(SUM(amount),0) AS v FROM backdated_transactions WHERE company_id=$1 AND affects_reports=true AND transaction_type IN ('cash_out','bank_out','payment_made','expense') AND LOWER(COALESCE(NULLIF(category,''), transaction_type)) IN ('chit_payment','chit') AND transaction_date BETWEEN $2::date AND $3::date`, [companyId, startDate, endDate]).catch(() => ({ v: 0 })),
    ]);

    const p = (x) => parseFloat(x?.v || 0);
    const totalInflow = p(invoiceRev) + p(propReceipts) + p(capIntro) + p(loanIn);
    const totalOutflow = p(purchaseCash) + p(purchaseBank) + p(purchaseProp) + p(salaryCashBk) + p(salaryProp) + p(chitCash) + p(chitBank) + p(chitProp) + p(loanRepay) + p(drawings)
      + p(backdatedPurchase) + p(backdatedSalary) + p(backdatedChit);
    const netPosition = totalInflow - totalOutflow;
    const cashBankBal = p(cashBal) + p(bankBal);
    const totalValue  = cashBankBal + p(receivables);

    res.json({
      data: {
        inflows: [
          { label: 'Invoices Collected (Cash/Bank)', amount: p(invoiceRev) },
          { label: 'Customer Receipts (Personal Acct)', amount: p(propReceipts) },
          { label: 'Capital Introduced by Proprietor', amount: p(capIntro) },
          { label: 'Loans Received', amount: p(loanIn) },
        ],
        outflows: [
          { label: 'Purchases Paid (Cash/Bank)', amount: p(purchaseCash) + p(purchaseBank) + p(backdatedPurchase) },
          { label: 'Purchases Paid (Personal)', amount: p(purchaseProp) },
          { label: 'Salaries Paid (Cash/Bank)', amount: p(salaryCashBk) + p(backdatedSalary) },
          { label: 'Salaries Paid (Personal)', amount: p(salaryProp) },
          { label: 'Chits Paid (Cash/Bank)', amount: p(chitCash) + p(chitBank) + p(backdatedChit) },
          { label: 'Chits Paid (Personal)', amount: p(chitProp) },
          { label: 'Loan Repayments', amount: p(loanRepay) },
          { label: 'Drawings by Proprietor', amount: p(drawings) },
        ],
      },
      summary: { total_inflow: totalInflow, total_outflow: totalOutflow, net_position: netPosition, cash_bank_balance: cashBankBal, outstanding_receivables: p(receivables), total_business_value: totalValue, from: startDate, to: endDate },
    });
  } catch (err) {
    console.error('true-performance error:', err.message);
    res.json({ data: { inflows: [], outflows: [] }, summary: {} });
  }
});

/**
 * GET /api/reports/finance/fund-flow
 */
router.get('/fund-flow', authMiddleware, async (req, res) => {
  const companyId = req.user.active_company_id;
  const { from, to } = req.query;
  const { from: startDate, to: endDate } = getDateRange(from, to);
  try {
    const [salesInflow, purchaseOutflow, salaryOutflow, loanInflow, loanOutflow] = await Promise.all([
      db.pgGet(`SELECT COALESCE(SUM(total_amount),0) AS total FROM invoices WHERE company_id=$1 AND COALESCE(is_deleted,false)=false AND COALESCE(bill_purpose,'')!='name_only' AND invoice_date BETWEEN $2::date AND $3::date`, [companyId, startDate, endDate]),
      db.pgGet(`SELECT COALESCE(SUM(COALESCE(total_amount,grand_total,net_amount,0)),0) AS total FROM purchase_bills WHERE company_id=$1 AND COALESCE(is_deleted,false)=false AND bill_date BETWEEN $2::date AND $3::date`, [companyId, startDate, endDate]).catch(() => ({ total: 0 })),
      db.pgGet(`SELECT COALESCE(SUM(sp.amount),0) AS total FROM salary_payments sp JOIN salaries s ON s.id=sp.salary_id WHERE s.company_id=$1 AND COALESCE(sp.date, sp.created_at::date) BETWEEN $2::date AND $3::date`, [companyId, startDate, endDate]).catch(() => ({ total: 0 })),
      db.pgGet(`SELECT COALESCE(SUM(principal_amount),0) AS total FROM loans WHERE company_id=$1 AND UPPER(COALESCE(loan_direction,'TAKEN'))='TAKEN' AND created_at::date BETWEEN $2::date AND $3::date`, [companyId, startDate, endDate]).catch(() => ({ total: 0 })),
      db.pgGet(`SELECT COALESCE(SUM(lp.total_amount),0) AS total FROM loan_payments lp JOIN loans l ON l.id=lp.loan_id WHERE l.company_id=$1 AND lp.payment_date BETWEEN $2::date AND $3::date`, [companyId, startDate, endDate]).catch(() => ({ total: 0 })),
    ]);
    // Proprietor flows
    const [propCapital, propDrawings, propPersonalReceipts] = await Promise.all([
      db.pgGet(`SELECT COALESCE(SUM(amount),0) AS total FROM proprietor_transactions WHERE company_id=$1 AND transaction_type='CAPITAL_INTRO' AND transaction_date BETWEEN $2::date AND $3::date`, [companyId, startDate, endDate]).catch(() => ({ total: 0 })),
      db.pgGet(`SELECT COALESCE(SUM(amount),0) AS total FROM proprietor_transactions WHERE company_id=$1 AND transaction_type='DRAWINGS' AND transaction_date BETWEEN $2::date AND $3::date`, [companyId, startDate, endDate]).catch(() => ({ total: 0 })),
      db.pgGet(`SELECT COALESCE(SUM(amount),0) AS total FROM proprietor_transactions WHERE company_id=$1 AND transaction_type='PERSONAL_RECEIPT' AND transaction_date BETWEEN $2::date AND $3::date`, [companyId, startDate, endDate]).catch(() => ({ total: 0 })),
    ]);
    const data = [
      { category: 'Sales Revenue', type: 'inflow', amount: parseFloat(salesInflow?.total || 0) },
      { category: 'Personal Account Receipts', type: 'inflow', amount: parseFloat(propPersonalReceipts?.total || 0) },
      { category: 'Capital Introduced', type: 'inflow', amount: parseFloat(propCapital?.total || 0) },
      { category: 'Loan Received', type: 'inflow', amount: parseFloat(loanInflow?.total || 0) },
      { category: 'Purchases', type: 'outflow', amount: parseFloat(purchaseOutflow?.total || 0) },
      { category: 'Salary', type: 'outflow', amount: parseFloat(salaryOutflow?.total || 0) },
      { category: 'Loan Repayment', type: 'outflow', amount: parseFloat(loanOutflow?.total || 0) },
      { category: 'Drawings', type: 'outflow', amount: parseFloat(propDrawings?.total || 0) },
    ];
    const totalInflow = data.filter(d => d.type === 'inflow').reduce((a, b) => a + b.amount, 0);
    const totalOutflow = data.filter(d => d.type === 'outflow').reduce((a, b) => a + b.amount, 0);
    res.json({ data, summary: { total_inflow: totalInflow, total_outflow: totalOutflow, net_flow: totalInflow - totalOutflow } });
  } catch (err) {
    console.error('fund-flow error:', err.message);
    res.json({ data: [], summary: {} });
  }
});

/**
 * GET /api/reports/finance/profitability
 */
router.get('/profitability', authMiddleware, async (req, res) => {
  const companyId = req.user.active_company_id;
  const { from, to } = req.query;
  const { from: startDate, to: endDate } = getDateRange(from, to);
  try {
    const [sales, purchases, salaries, expenses] = await Promise.all([
      db.pgGet(`SELECT COALESCE(SUM(total_amount),0) AS total FROM invoices WHERE company_id=$1 AND COALESCE(is_deleted,false)=false AND COALESCE(bill_purpose,'')!='name_only' AND invoice_date BETWEEN $2::date AND $3::date`, [companyId, startDate, endDate]),
      db.pgGet(`SELECT COALESCE(SUM(COALESCE(total_amount,grand_total,net_amount,0)),0) AS total FROM purchase_bills WHERE company_id=$1 AND COALESCE(is_deleted,false)=false AND bill_date BETWEEN $2::date AND $3::date`, [companyId, startDate, endDate]).catch(() => ({ total: 0 })),
      db.pgGet(`SELECT COALESCE(SUM(sp.amount),0) AS total FROM salary_payments sp JOIN salaries s ON s.id=sp.salary_id WHERE s.company_id=$1 AND COALESCE(sp.date, sp.created_at::date) BETWEEN $2::date AND $3::date`, [companyId, startDate, endDate]).catch(() => ({ total: 0 })),
      db.pgGet(`SELECT COALESCE(SUM(amount),0) AS total FROM expenses WHERE company_id=$1 AND expense_date BETWEEN $2::date AND $3::date`, [companyId, startDate, endDate]).catch(() => ({ total: 0 })),
    ]);
    const revenue = parseFloat(sales?.total || 0);
    const cogs = parseFloat(purchases?.total || 0);
    const grossProfit = revenue - cogs;
    const opExpenses = parseFloat(salaries?.total || 0) + parseFloat(expenses?.total || 0);
    const netProfit = grossProfit - opExpenses;
    const data = [
      { label: 'Revenue', value: revenue, type: 'income' },
      { label: 'Cost of Goods', value: -cogs, type: 'expense' },
      { label: 'Gross Profit', value: grossProfit, type: 'subtotal' },
      { label: 'Operating Expenses', value: -opExpenses, type: 'expense' },
      { label: 'Net Profit', value: netProfit, type: 'total' },
    ];
    res.json({ data, summary: { revenue, cogs, gross_profit: grossProfit, net_profit: netProfit, gross_margin: revenue > 0 ? ((grossProfit / revenue) * 100).toFixed(1) : 0 } });
  } catch (err) {
    console.error('profitability error:', err.message);
    res.json({ data: [], summary: {} });
  }
});

/**
 * GET /api/reports/finance/ratios
 */
router.get('/ratios', authMiddleware, async (req, res) => {
  const companyId = req.user.active_company_id;
  const { from, to } = req.query;
  const { from: startDate, to: endDate } = getDateRange(from, to);
  try {
    const [sales, purchases, receivables, payables, inventory] = await Promise.all([
      db.pgGet(`SELECT COALESCE(SUM(total_amount),0) AS total FROM invoices WHERE company_id=$1 AND COALESCE(is_deleted,false)=false AND COALESCE(bill_purpose,'')!='name_only' AND invoice_date BETWEEN $2::date AND $3::date`, [companyId, startDate, endDate]),
      db.pgGet(`SELECT COALESCE(SUM(COALESCE(total_amount,grand_total,net_amount,0)),0) AS total FROM purchase_bills WHERE company_id=$1 AND COALESCE(is_deleted,false)=false AND bill_date BETWEEN $2::date AND $3::date`, [companyId, startDate, endDate]).catch(() => ({ total: 0 })),
      db.pgGet(`SELECT COALESCE(SUM(${invoiceOwed('invoices', { gstEntriesCounted: false })} - COALESCE(paid_amount,0)),0) AS total FROM invoices WHERE company_id=$1 AND COALESCE(is_deleted,false)=false AND COALESCE(bill_purpose,'')!='name_only'`, [companyId]),
      db.pgGet(`SELECT COALESCE(SUM(COALESCE(total_amount,grand_total,net_amount,0)),0) AS total FROM purchase_bills WHERE company_id=$1 AND COALESCE(is_deleted,false)=false`, [companyId]).catch(() => ({ total: 0 })),
      // Falls back to selling_price when cost_price is unset, same as the
      // Balance Sheet's and Money Overview's inventory valuation — without
      // this, products still awaiting Segregation (no cost_price yet) made
      // this sum (and so Inventory Turnover) collapse to 0 even with real
      // stock on hand.
      db.pgGet(`SELECT COALESCE(SUM(current_stock * COALESCE(cost_price,selling_price,0)),0) AS total FROM products WHERE company_id=$1 AND COALESCE(is_deleted,false)=false`, [companyId]),
    ]);
    const rev = parseFloat(sales?.total || 0);
    const cogs = parseFloat(purchases?.total || 0);
    const rec = parseFloat(receivables?.total || 0);
    const pay = parseFloat(payables?.total || 0);
    const inv = parseFloat(inventory?.total || 0);
    const grossMargin = rev > 0 ? ((rev - cogs) / rev * 100).toFixed(1) : 0;
    const currentRatio = pay > 0 ? (rec + inv) / pay : 0;
    const dso = rev > 0 ? (rec / rev * 365).toFixed(0) : 0;
    const inventoryTurnover = inv > 0 ? (cogs / inv).toFixed(2) : 0;
    const data = [
      { ratio: 'Gross Margin', value: `${grossMargin}%`, description: 'Revenue minus COGS / Revenue' },
      { ratio: 'Current Ratio', value: currentRatio.toFixed(2), description: 'Current Assets / Current Liabilities' },
      { ratio: 'Days Sales Outstanding', value: `${dso} days`, description: 'Average collection period' },
      { ratio: 'Inventory Turnover', value: `${inventoryTurnover}x`, description: 'COGS / Inventory Value' },
    ];
    res.json({ data, summary: {} });
  } catch (err) {
    console.error('ratios error:', err.message);
    res.json({ data: [], summary: {} });
  }
});

/**
 * GET /api/reports/finance/cash-forecast
 */
router.get('/cash-forecast', authMiddleware, async (req, res) => {
  const companyId = req.user.active_company_id;
  const { days = 30 } = req.query;
  try {
    const [avgDailySales, avgDailyPurchases, receivables, payables] = await Promise.all([
      db.pgGet(`SELECT COALESCE(SUM(total_amount),0)/30 AS daily_avg FROM invoices WHERE company_id=$1 AND COALESCE(is_deleted,false)=false AND invoice_date >= CURRENT_DATE - INTERVAL '30 days'`, [companyId]),
      db.pgGet(`SELECT COALESCE(SUM(COALESCE(total_amount,grand_total,net_amount,0)),0)/30 AS daily_avg FROM purchase_bills WHERE company_id=$1 AND COALESCE(is_deleted,false)=false AND bill_date >= CURRENT_DATE - INTERVAL '30 days'`, [companyId]).catch(() => ({ daily_avg: 0 })),
      db.pgGet(`SELECT COALESCE(SUM(${invoiceOwed('invoices', { gstEntriesCounted: false })} - COALESCE(paid_amount,0)),0) AS total FROM invoices WHERE company_id=$1 AND COALESCE(is_deleted,false)=false AND COALESCE(bill_purpose,'')!='name_only'`, [companyId]),
      db.pgGet(`SELECT COALESCE(SUM(COALESCE(total_amount,grand_total,net_amount,0)),0) AS total FROM purchase_bills WHERE company_id=$1 AND COALESCE(is_deleted,false)=false`, [companyId]).catch(() => ({ total: 0 })),
    ]);
    const dailyInflow = parseFloat(avgDailySales?.daily_avg || 0);
    const dailyOutflow = parseFloat(avgDailyPurchases?.daily_avg || 0);
    const openingBalance = parseFloat(receivables?.total || 0) - parseFloat(payables?.total || 0);
    const data = [];
    let balance = openingBalance;
    for (let i = 0; i < Math.min(parseInt(days), 30); i++) {
      const d = new Date();
      d.setDate(d.getDate() + i);
      balance += dailyInflow - dailyOutflow;
      data.push({
        date: d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short' }),
        inflow: dailyInflow,
        outflow: dailyOutflow,
        balance: Math.max(0, balance),
      });
    }
    res.json({ data, summary: { opening_balance: openingBalance, daily_inflow: dailyInflow, daily_outflow: dailyOutflow } });
  } catch (err) {
    console.error('cash-forecast error:', err.message);
    res.json({ data: [], summary: {} });
  }
});

/**
 * GET /api/reports/finance/breakeven
 */
router.get('/breakeven', authMiddleware, async (req, res) => {
  const companyId = req.user.active_company_id;
  try {
    const [sales, purchases, salaries] = await Promise.all([
      db.pgGet(`SELECT COALESCE(SUM(total_amount),0) AS total FROM invoices WHERE company_id=$1 AND COALESCE(is_deleted,false)=false AND COALESCE(bill_purpose,'')!='name_only' AND invoice_date >= DATE_TRUNC('month', CURRENT_DATE)`, [companyId]),
      db.pgGet(`SELECT COALESCE(SUM(COALESCE(total_amount,grand_total,net_amount,0)),0) AS total FROM purchase_bills WHERE company_id=$1 AND COALESCE(is_deleted,false)=false AND bill_date >= DATE_TRUNC('month', CURRENT_DATE)`, [companyId]).catch(() => ({ total: 0 })),
      db.pgGet(`SELECT COALESCE(SUM(sp.amount),0) AS total FROM salary_payments sp JOIN salaries s ON s.id=sp.salary_id WHERE s.company_id=$1 AND sp.date >= DATE_TRUNC('month', CURRENT_DATE)`, [companyId]).catch(() => ({ total: 0 })),
    ]);
    const revenue = parseFloat(sales?.total || 0);
    const variableCosts = parseFloat(purchases?.total || 0);
    const fixedCosts = parseFloat(salaries?.total || 0);
    const contributionMargin = revenue > 0 ? (revenue - variableCosts) / revenue : 0;
    const breakevenRevenue = contributionMargin > 0 ? fixedCosts / contributionMargin : 0;
    res.json({
      data: [
        { label: 'Current Revenue', value: revenue },
        { label: 'Variable Costs', value: variableCosts },
        { label: 'Fixed Costs', value: fixedCosts },
        { label: 'Breakeven Revenue', value: breakevenRevenue },
      ],
      summary: {
        breakeven_revenue: breakevenRevenue,
        contribution_margin_pct: (contributionMargin * 100).toFixed(1),
        above_breakeven: revenue > breakevenRevenue,
        gap: revenue - breakevenRevenue,
      },
    });
  } catch (err) {
    console.error('breakeven error:', err.message);
    res.json({ data: [], summary: {} });
  }
});

export default router;
