import { useEffect, useState, type FormEvent } from 'react';
import { useParams, Link } from 'react-router-dom';
import { createCheckoutSession, getProduct, previewPromoCode, type ProductDetail } from '../lib/api';
import { currentUser, login, logout } from '../lib/auth';
import { viewerMoney, useViewerCurrency, payButtonMoney } from '../lib/currency';
import CurrencyNote from '../components/CurrencyNote';

/**
 * Confirms the order, then hands off to PayMongo's hosted checkout.
 *
 * There are no card fields here: card and QRPh are both taken on PayMongo's
 * hosted page (QRPh has to render its QR there anyway), so card numbers never
 * touch this site. Prices may be shown in USD for visitors outside the
 * Philippines (lib/currency.ts), but the charge is always in PHP.
 *
 * There is no email field either. Buyers sign in before paying, so the address
 * comes from a verified Cognito claim that the backend re-checks rather than
 * from something typed at 11pm on a phone. Course access is permanent and keyed
 * to that address: a typo used to mean a manual admin fix, and the previous
 * confirm-email field was friction that only ever caught honest typos, never a
 * buyer who simply owned a different inbox than the one they meant to use.
 *
 * Signing in first is also what makes the handoff into Moodle work: it leaves a
 * live Cognito session in the browser, so the OAuth2 bounce out of Moodle comes
 * straight back instead of asking for a password a buyer never set.
 */
export default function Checkout() {
  useViewerCurrency();
  const { slug = '' } = useParams();
  const user = currentUser();

  const [product, setProduct] = useState<ProductDetail | null>(null);
  const [name, setName] = useState([user?.givenName, user?.familyName].filter(Boolean).join(' '));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ownedAccessUrl, setOwnedAccessUrl] = useState<string | null>(null);

  const [showPromoField, setShowPromoField] = useState(false);
  const [promoInput, setPromoInput] = useState('');
  const [promoBusy, setPromoBusy] = useState(false);
  const [promoError, setPromoError] = useState<string | null>(null);
  // The applied code and the discount it produced, kept separate from
  // `promoInput` so editing the box after applying doesn't silently change
  // what's already been validated and shown in the summary.
  const [appliedPromo, setAppliedPromo] = useState<{ code: string; discountCentavos: number } | null>(null);

  useEffect(() => {
    getProduct(slug).then(setProduct).catch((e: Error) => setError(e.message));
  }, [slug]);

  // Deliberately NOT gated on validity: a disabled button with no stated
  // reason leaves the buyer stuck guessing, and is invisible to screen
  // readers. Let the submit through and answer with a specific message.
  const canSubmit = Boolean(product) && !busy;

  async function onApplyPromo() {
    const code = promoInput.trim();
    if (!code) return;
    setPromoError(null);
    setPromoBusy(true);
    try {
      const result = await previewPromoCode(slug, code);
      if (!result.valid) {
        setAppliedPromo(null);
        setPromoError(result.error);
        return;
      }
      setAppliedPromo({ code: result.code, discountCentavos: result.discountCentavos });
    } catch (err) {
      setAppliedPromo(null);
      setPromoError(err instanceof Error ? err.message : 'Could not check that code.');
    } finally {
      setPromoBusy(false);
    }
  }

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);

    setBusy(true);
    try {
      // Neither the amount nor the email is sent from here: the backend reads
      // the price from the database and the buyer from the id_token, so
      // neither can be tampered with. The promo code is re-validated and
      // re-priced server-side too — appliedPromo only drives what's shown here.
      const session = await createCheckoutSession(slug, name.trim() || undefined, appliedPromo?.code);

      // Already owns this (or an overlapping course, e.g. bought the bundle
      // already) — nothing to pay for. Tell them rather than silently
      // bouncing them to PayMongo-and-back for a purchase that never happens.
      if ('alreadyOwned' in session) {
        setOwnedAccessUrl(session.accessUrl);
        setBusy(false);
        return;
      }

      // PayMongo can't template the session id into its success_url, so the
      // id has to survive the round trip through the hosted page for the
      // processing screen to know what to poll.
      sessionStorage.setItem('hilom.pendingSession', session.sessionId);
      window.location.href = session.checkoutUrl;
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not start checkout.');
      setBusy(false);
    }
  }

  if (error && !product) {
    return (
      <section className="section">
        <div className="container">
          <div className="alert alert-error">{error}</div>
          <Link className="btn btn-ghost" to="/courses">Back to courses</Link>
        </div>
      </section>
    );
  }

  const summary = product && (
    <div className="panel" style={{ marginBottom: '1.5rem' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: '1rem' }}>
        <strong>{product.name}</strong>
        <strong>{viewerMoney(product.price_centavos, product.currency)}</strong>
      </div>
      {appliedPromo && (
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            gap: '1rem',
            marginTop: '0.4rem',
            color: 'var(--accent, #2a8f5f)',
          }}
        >
          <span className="small">Promo {appliedPromo.code}</span>
          <span className="small">
            &minus;{viewerMoney(appliedPromo.discountCentavos, product.currency)}
          </span>
        </div>
      )}
      {appliedPromo && (
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: '1rem', marginTop: '0.4rem' }}>
          <strong>Total</strong>
          <strong>
            {viewerMoney(Math.max(0, product.price_centavos - appliedPromo.discountCentavos), product.currency)}
          </strong>
        </div>
      )}
      <p className="small muted" style={{ margin: '0.4rem 0 0' }}>
        Permanent access · {product.moodle_course_ids.length}{' '}
        {product.moodle_course_ids.length === 1 ? 'course' : 'courses'} · no subscription
      </p>
    </div>
  );

  // Signed-out buyers get an explicit step rather than a silent bounce to the
  // Hosted UI. Even on our own auth.hilomcollective.com domain, redirecting
  // someone there unannounced the instant they click "Buy now" reads as a
  // surprise hop at the exact moment they are deciding whether to trust us.
  if (!user) {
    return (
      <section className="section">
        <div className="container" style={{ maxWidth: 560 }}>
          <h1>Checkout</h1>
          {summary}
          <div className="panel">
            <h2 style={{ fontSize: '1.15rem', marginTop: 0 }}>First, your Hilom account</h2>
            <p>
              Your courses live in this account, and it's how you'll sign in to watch them — so
              let's set it up before you pay rather than after.
            </p>
            <button
              className="btn btn-accent btn-block"
              type="button"
              onClick={() => void login(`/checkout/${slug}`)}
            >
              Continue with your Hilom account
            </button>
            <p className="small muted" style={{ marginTop: '0.9rem', marginBottom: 0 }}>
              New here? You'll create your account on the same screen. We'll bring you right back to
              finish your purchase.
            </p>
            <p className="small muted" style={{ marginTop: '0.4rem', marginBottom: 0 }}>
              Stuck? <a href="mailto:kumusta@hilomcollective.com">kumusta@hilomcollective.com</a> is a
              real inbox we check.
            </p>
          </div>
        </div>
      </section>
    );
  }

  if (ownedAccessUrl) {
    return (
      <section className="section">
        <div className="container" style={{ maxWidth: 560 }}>
          <h1>Checkout</h1>
          {summary}
          <div className="panel">
            <h2 style={{ fontSize: '1.15rem', marginTop: 0 }}>You already have this</h2>
            <p>
              {user?.email} already has access to this course — no need to buy it again. Jump
              straight in.
            </p>
            <a className="btn btn-accent btn-block" href={ownedAccessUrl}>
              Start learning
            </a>
          </div>
        </div>
      </section>
    );
  }

  return (
    <section className="section">
      <div className="container" style={{ maxWidth: 560 }}>
        <h1>Checkout</h1>

        {summary}

        <form className="panel" onSubmit={onSubmit}>
          {error && <div className="alert alert-error">{error}</div>}

          <div className="field">
            <label>Your account</label>
            <p style={{ margin: '0.15rem 0 0', fontWeight: 600 }}>{user.email}</p>
            <p className="small muted" style={{ margin: '0.35rem 0 0' }}>
              Your course access is tied to this account.{' '}
              <button type="button" className="linklike" onClick={() => logout()}>
                Not you? Sign out
              </button>
            </p>
          </div>

          <div className="field">
            <label htmlFor="name">
              Full name <span className="small muted">(optional)</span>
            </label>
            <input id="name" value={name} autoComplete="name" onChange={(e) => setName(e.target.value)} />
          </div>

          <div className="field">
            {!showPromoField && !appliedPromo && (
              <button type="button" className="linklike" onClick={() => setShowPromoField(true)}>
                Have a promo code?
              </button>
            )}
            {appliedPromo && (
              <p className="small" style={{ margin: 0 }}>
                Promo <strong>{appliedPromo.code}</strong> applied.{' '}
                <button
                  type="button"
                  className="linklike"
                  onClick={() => {
                    setAppliedPromo(null);
                    setPromoInput('');
                    setPromoError(null);
                  }}
                >
                  Remove
                </button>
              </p>
            )}
            {showPromoField && !appliedPromo && (
              <>
                <label htmlFor="promo">Promo code</label>
                <div style={{ display: 'flex', gap: '0.5rem' }}>
                  <input
                    id="promo"
                    value={promoInput}
                    onChange={(e) => setPromoInput(e.target.value)}
                    placeholder="e.g. KUYA10"
                    style={{ flex: 1 }}
                  />
                  <button
                    type="button"
                    className="btn btn-ghost"
                    disabled={promoBusy || !promoInput.trim()}
                    onClick={onApplyPromo}
                  >
                    {promoBusy ? 'Checking…' : 'Apply'}
                  </button>
                </div>
                {promoError && (
                  <p className="small" style={{ margin: '0.35rem 0 0', color: 'var(--error, #c0392b)' }}>
                    {promoError}
                  </p>
                )}
              </>
            )}
          </div>

          <div className="alert alert-info" style={{ textAlign: 'left' }}>
            <strong>Pay by credit/debit card or QR Ph.</strong>
            <p className="small" style={{ margin: '0.35rem 0 0' }}>
              You'll be taken to PayMongo's secure page to pay with a Visa or Mastercard
              credit/debit card, or by scanning a QR code with your banking or e-wallet app.
              You'll come back here automatically once it's paid.
            </p>
          </div>

          {product && (
            <CurrencyNote
              amountCentavos={
                appliedPromo ? Math.max(0, product.price_centavos - appliedPromo.discountCentavos) : product.price_centavos
              }
              currency={product.currency}
            />
          )}
          <button className="btn btn-accent btn-block" type="submit" disabled={!canSubmit}>
            {busy
              ? 'Starting checkout…'
              : product
                ? `Continue to payment · ${payButtonMoney(
                    appliedPromo
                      ? Math.max(0, product.price_centavos - appliedPromo.discountCentavos)
                      : product.price_centavos,
                    product.currency,
                  )}`
                : 'Loading…'}
          </button>

          <p className="small muted" style={{ marginTop: '0.9rem', marginBottom: 0 }}>
            Payment is handled entirely by PayMongo. We never see or store your payment details.
          </p>
        </form>
      </div>
    </section>
  );
}
