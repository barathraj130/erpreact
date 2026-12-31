/**
 * What an invoice adds to its customer's outstanding, as SQL.
 *
 * A Nominal Tax Invoice (NSB) is a name-sake bill: the customer owes only its
 * GST, never the bill value. Every "outstanding" figure must use this instead
 * of total_amount. `a` is the alias (or name) of the invoices table.
 */
export const isNominalBill = (a) => `UPPER(COALESCE(${a}.invoice_type, '')) = 'NOMINAL_TAX_INVOICE'`;

const gstOf = (a) => `COALESCE(
    (SELECT SUM(COALESCE(nli.cgst_amount, 0) + COALESCE(nli.sgst_amount, 0) + COALESCE(nli.igst_amount, 0))
     FROM invoice_line_items nli WHERE nli.invoice_id = ${a}.id AND COALESCE(nli.is_return, false) = false),
    ${a}.tax_total, 0)`;

/**
 * GST the customer owes on a nominal bill. It is 0 when the bill was marked
 * "Nominal" (left out on purpose), and when the GST was already charged as its
 * own NSB_GST_TO_CUSTOMER entry. Formulas that do not add up those entries
 * pass gstEntriesCounted = false so the GST is not lost.
 */
const nominalOwed = (a, gstEntriesCounted) => `CASE
    WHEN COALESCE(${a}.bill_purpose, '') = 'name_only' THEN 0
    ${gstEntriesCounted ? `WHEN COALESCE(${a}.gst_added_to_customer_ledger, false) THEN 0` : ''}
    ELSE ${gstOf(a)} END`;

export const invoiceOwed = (a, { billed = `${a}.total_amount`, gstEntriesCounted = true } = {}) =>
    `(CASE WHEN ${isNominalBill(a)} THEN ${nominalOwed(a, gstEntriesCounted)} ELSE ${billed} END)`;
