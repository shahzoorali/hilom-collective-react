import { chargedMoney, phpPerUsd, viewerMoney, setViewerCurrency, showsUsd, useViewerCurrency } from '../lib/currency';

/**
 * Sits next to a payment button. In USD mode it states the real peso charge
 * (PayMongo bills in PHP; the card issuer converts), and in either mode lets
 * the visitor switch currency.
 */
export default function CurrencyNote({ amountCentavos, currency = 'PHP' }: { amountCentavos?: number; currency?: string }) {
  const viewer = useViewerCurrency();
  if (currency !== 'PHP') return null;
  return (
    <p className="small muted" style={{ margin: '0.5rem 0' }}>
      {showsUsd(currency) && (
        <span style={{ display: 'block', marginBottom: '0.35rem', color: 'var(--text, inherit)' }}>
          {amountCentavos !== undefined ? (
            <>
              PayMongo's payment page will show <strong>{chargedMoney(amountCentavos, currency)}</strong>. That's the
              same amount; your card converts it to USD (about {viewerMoney(amountCentavos, currency)}).
            </>
          ) : (
            <>
              PayMongo's payment page shows the price in Philippine pesos (₱). That's the same amount; your card
              converts it to USD.
            </>
          )}{' '}
          <span className="muted">Rate used here: ₱{phpPerUsd().toFixed(2)} ≈ US$1; your bank's rate may differ slightly.</span>
        </span>
      )}
      <button
        type="button"
        className="link-button"
        style={{ background: 'none', border: 0, padding: 0, color: 'inherit', textDecoration: 'underline', cursor: 'pointer' }}
        onClick={() => setViewerCurrency(viewer === 'USD' ? 'PHP' : 'USD')}
      >
        {viewer === 'USD' ? 'Show prices in PHP' : 'Show prices in USD'}
      </button>
    </p>
  );
}
