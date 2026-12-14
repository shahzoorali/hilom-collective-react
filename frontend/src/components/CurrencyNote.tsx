import { chargedMoney, phpPerUsd, setViewerCurrency, showsUsd, useViewerCurrency } from '../lib/currency';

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
      {showsUsd(currency) && amountCentavos === undefined && (
        <>Prices in USD are approximate (₱{phpPerUsd().toFixed(2)} ≈ US$1). You're charged in Philippine pesos; your card issuer converts it. </>
      )}
      {showsUsd(currency) && amountCentavos !== undefined && (
        <>
          Prices in USD are approximate (₱{phpPerUsd().toFixed(2)} ≈ US$1). You'll be charged{' '}
          <strong>{chargedMoney(amountCentavos, currency)}</strong>; your card issuer converts it to your currency.{' '}
        </>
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
