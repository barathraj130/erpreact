import React, { useEffect, useState } from 'react';
import { apiFetch } from '../../utils/api';
import ReportShell from '../../components/reports/ReportShell';
import ReportTable from '../../components/reports/ReportTable';

const PERIODS = [
  { days: 90, label: 'Last 90 days' },
  { days: 180, label: 'Last 180 days' },
  { days: 365, label: 'Last 1 year' },
];

const inr = (v) => {
  const n = Math.round(parseFloat(v || 0));
  return (n < 0 ? '−₹' : '₹') + Math.abs(n).toLocaleString('en-IN');
};
const dayText = (v) => {
  if (v === null || v === undefined) return '—';
  const n = Math.round(v);
  return `${n < 0 ? '−' : ''}${Math.abs(n).toLocaleString('en-IN')} ${Math.abs(n) === 1 ? 'day' : 'days'}`;
};
const dateText = (d) => new Date(`${d}T00:00:00`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });

const card = { background: '#fff', border: '1px solid #e5e7eb', borderRadius: 12, padding: '16px 20px' };
const COLORS = { stock: '#7c3aed', collect: '#2563eb', pay: '#059669' };

const Part = ({ sign, title, value, color, balanceLabel, balance, note }) => (
  <div style={{ ...card, borderTop: `4px solid ${color}` }}>
    <div style={{ fontSize: 13, fontWeight: 600, color: '#374151' }}>{sign} {title}</div>
    <div style={{ fontSize: 26, fontWeight: 700, color, margin: '6px 0' }}>{dayText(value)}</div>
    <div style={{ fontSize: 13, color: '#4b5563' }}>{balanceLabel}: <strong>{inr(balance)}</strong></div>
    <div style={{ fontSize: 12, color: '#6b7280', marginTop: 4 }}>{note}</div>
  </div>
);

const Section = ({ title, hint, children }) => (
  <section style={{ marginTop: 28 }}>
    <h2 style={{ fontSize: 16, fontWeight: 700, margin: 0, color: '#111827' }}>{title}</h2>
    <p style={{ fontSize: 13, color: '#6b7280', margin: '4px 0 12px' }}>{hint}</p>
    {children}
  </section>
);

const amount = (key, label) => ({ key, label, type: 'amount', align: 'right', render: inr });
const nameCol = (label) => ({ key: 'name', label, type: 'text', bold: true });
const daysCol = (label, emptyText) => ({
  key: 'days', label, align: 'right', render: (v) => (v === null ? emptyText : dayText(v)),
});

const CUSTOMER_COLS = [nameCol('Customer'), amount('outstanding', 'Owes you'), amount('period_value', 'Sales in period'), daysCol('Collection days', 'No recent sales')];
const SUPPLIER_COLS = [nameCol('Supplier'), amount('outstanding', 'You owe'), amount('period_value', 'Purchases in period'), daysCol('Payment days', 'No recent purchases')];
const STOCK_COLS = [
  nameCol('Product'),
  { key: 'quantity', label: 'In stock', align: 'right', render: (v) => v.toLocaleString('en-IN') },
  amount('stock_value', 'Stock value'),
  { key: 'sold_qty', label: 'Sold in period', align: 'right', render: (v) => v.toLocaleString('en-IN') },
  daysCol('Days to sell out', 'Not selling'),
];

const CashConversionCycle = () => {
  const [days, setDays] = useState(90);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError('');
    apiFetch(`/reports/cash-cycle?days=${days}`)
      .then(async (r) => {
        const body = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(body.error || 'Could not load the report.');
        if (active) setData(body);
      })
      .catch((e) => { if (active) { setData(null); setError(e.message); } })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [days, reload]);

  const s = data?.summary;

  return (
    <ReportShell
      title="Cash Conversion Cycle"
      subtitle="How long your money stays locked in stock and customer dues before it comes back as cash"
      breadcrumb={[{ label: 'Home', path: '/dashboard' }, { label: 'Reports', path: '/reports' }, { label: 'Cash Conversion Cycle' }]}
    >
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 16 }}>
        {PERIODS.map((p) => (
          <button
            key={p.days}
            type="button"
            aria-pressed={days === p.days}
            onClick={() => setDays(p.days)}
            style={{
              padding: '10px 14px', borderRadius: 8, fontSize: 13, fontWeight: 600, cursor: 'pointer',
              border: `1.5px solid ${days === p.days ? '#4f46e5' : '#d1d5db'}`,
              background: days === p.days ? '#4f46e5' : '#fff',
              color: days === p.days ? '#fff' : '#374151',
            }}
          >
            {p.label}
          </button>
        ))}
      </div>

      {error && (
        <div role="alert" style={{ ...card, borderColor: '#fca5a5', color: '#b91c1c' }}>
          {error}{' '}
          <button type="button" onClick={() => setReload((n) => n + 1)} style={{ marginLeft: 8, padding: '6px 12px', cursor: 'pointer' }}>Try again</button>
        </div>
      )}
      {loading && !data && <div style={{ ...card, color: '#6b7280' }}>Calculating…</div>}

      {s && (
        <div style={{ opacity: loading ? 0.5 : 1 }}>
          <div style={{ ...card, marginBottom: 16 }}>
            <div style={{ fontSize: 13, color: '#6b7280' }}>
              {dateText(data.period.from)} to {dateText(data.period.to)} ({data.period.days} days), all branches
            </div>
            <div style={{ fontSize: 40, fontWeight: 800, color: '#111827', margin: '4px 0' }}>{dayText(s.ccc)}</div>
            <div style={{ fontSize: 14, color: '#374151' }}>
              {s.ccc === null
                ? 'Not enough data to work out the full cycle yet. See the notes below.'
                : s.ccc >= 0
                  ? `Each rupee you spend takes about ${dayText(s.ccc)} to come back as cash.`
                  : `You collect about ${dayText(Math.abs(s.ccc))} before you pay suppliers.`}
            </div>
            <div style={{ fontSize: 14, color: '#374151', marginTop: 4 }}>
              Cash locked in the cycle right now: <strong>{inr(s.cash_locked)}</strong>
            </div>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 12 }}>
            <Part sign="" title="Stock days" value={s.dio} color={COLORS.stock} balanceLabel="Stock at cost" balance={s.inventory}
              note={`Selling 1 day faster frees ${inr(s.per_day.inventory)}`} />
            <Part sign="+" title="Collection days" value={s.dso} color={COLORS.collect} balanceLabel="Customers owe" balance={s.receivables}
              note={`Collecting 1 day faster frees ${inr(s.per_day.receivables)}`} />
            <Part sign="−" title="Payment days" value={s.dpo} color={COLORS.pay} balanceLabel="You owe suppliers" balance={s.payables}
              note={`1 more day of supplier credit keeps ${inr(s.per_day.payables)}`} />
          </div>

          {data.warnings.length > 0 && (
            <div style={{ ...card, marginTop: 16, background: '#fffbeb', borderColor: '#fcd34d' }}>
              <strong style={{ fontSize: 13, color: '#92400e' }}>About these numbers</strong>
              <ul style={{ margin: '6px 0 0', paddingLeft: 18, fontSize: 13, color: '#78350f' }}>
                {data.warnings.map((w) => <li key={w}>{w}</li>)}
              </ul>
            </div>
          )}

          <Section title="Stock holding the most cash" hint="Top 10 products by stock value">
            <ReportTable columns={STOCK_COLS} data={data.top_stock} emptyText="No stock with a cost price" />
          </Section>
          <Section title="Customers holding the most cash" hint="Top 10 by amount outstanding">
            <ReportTable columns={CUSTOMER_COLS} data={data.top_customers} emptyText="No customer dues" />
          </Section>
          <Section title="Suppliers giving you credit" hint="Top 10 by amount you owe">
            <ReportTable columns={SUPPLIER_COLS} data={data.top_suppliers} emptyText="No supplier dues" />
          </Section>
        </div>
      )}
    </ReportShell>
  );
};

export default CashConversionCycle;
