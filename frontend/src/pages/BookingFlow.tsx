/**
 * `/book/:slug/:serviceId` — pick a time, confirm, pay.
 *
 * The calendar itself lives in components/SlotPicker.tsx, shared with the
 * reschedule flow in AccountBookings so both offer the same times the same
 * way. What stays here is everything specific to a *new* booking: the account
 * gate, the client's note, and the handoff to PayMongo.
 */
import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { viewerMoney, useViewerCurrency, payButtonMoney } from '../lib/currency';
import CurrencyNote from '../components/CurrencyNote';
import SlotPicker, { type SlotPickerHandle } from '../components/SlotPicker';
import IntakeForm from '../components/IntakeForm';
import { currentUser, login } from '../lib/auth';
import { shortName } from '../lib/names';
import {
  buyPackage,
  createBooking,
  describeRefundPolicy,
  formatDuration,
  getFacilitator,
  listMyBookings,
  viewerTimezone,
  zoneLabel,
  type Facilitator,
  type FacilitatorService,
} from '../lib/booking';

export default function BookingFlow() {
  useViewerCurrency();
  const { slug = '', serviceId = '' } = useParams();
  const navigate = useNavigate();
  const user = currentUser();

  const [facilitator, setFacilitator] = useState<Facilitator | null>(null);
  const [service, setService] = useState<FacilitatorService | null>(null);
  // Package payment choice (0077): the whole price now, or the service's plan.
  const [planChoice, setPlanChoice] = useState<'full' | 'installment'>('full');
  const [loadError, setLoadError] = useState<string | null>(null);

  const [selectedSlot, setSelectedSlot] = useState<string | null>(null);
  const [notes, setNotes] = useState('');
  // The facilitator's intake answers, keyed by question id (0032).
  const [intake, setIntake] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  // For an exploratory (free) call: whether this client has already had one with
  // this facilitator. The one-per-client rule is enforced by a unique index and
  // surfaces server-side as a 23505 *after* the form is filled in — checked here
  // up front so the picker and intake are never shown when they cannot be used.
  const [freeCallSpent, setFreeCallSpent] = useState(false);

  const pickerRef = useRef<SlotPickerHandle>(null);
  const viewerZone = viewerTimezone();

  useEffect(() => {
    let live = true;
    getFacilitator(slug)
      .then((res) => {
        if (!live) return;
        setFacilitator(res.facilitator);
        setService(res.services.find((s) => s.id === serviceId) ?? null);
      })
      .catch((err: Error) => live && setLoadError(err.message));
    return () => {
      live = false;
    };
  }, [slug, serviceId]);

  // Once we know this is a free call, ask whether the client has already used it
  // with this facilitator. `/me/bookings` keeps cancelled rows, so the filter
  // here mirrors the DB's partial unique index: a cancelled call does not count.
  const userEmail = user?.email ?? null;
  useEffect(() => {
    if (!userEmail || !facilitator || !service || service.kind !== 'exploratory') return;
    let live = true;
    listMyBookings()
      .then((bookings) => {
        if (!live) return;
        setFreeCallSpent(
          bookings.some(
            (b) =>
              b.facilitator_id === facilitator.id &&
              b.service_kind === 'exploratory' &&
              b.status !== 'cancelled_by_client' &&
              b.status !== 'cancelled_by_facilitator' &&
              b.status !== 'refunded',
          ),
        );
      })
      .catch(() => {
        // A failed check must not block a booking the server would allow — the
        // 23505 handler in confirm() is still there as the backstop.
      });
    return () => {
      live = false;
    };
  }, [userEmail, facilitator, service]);

  /**
   * Buy a block of sessions (0035).
   *
   * No slot is picked and none is held: a package is a right to schedule, and
   * the times are chosen afterwards from the bookings page, one at a time. That
   * is why this is a separate path rather than `confirm()` with a flag — there
   * is no session being created here at all.
   */
  async function purchasePackage() {
    if (!facilitator) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      const result = await buyPackage({ facilitatorSlug: facilitator.slug, serviceId, plan: planChoice });
      // Same stash as a session checkout: PayMongo cannot template an id into
      // success_url, so the return screen reads it back.
      sessionStorage.setItem('hilom.pendingPackage', result.packageId);
      window.location.href = result.checkoutUrl;
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : 'Could not start checkout');
      setSubmitting(false);
    }
  }

  async function confirm() {
    if (!selectedSlot || !facilitator) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      const result = await createBooking({
        facilitatorSlug: facilitator.slug,
        serviceId,
        startsAt: selectedSlot,
        notes: notes.trim() || undefined,
        // Validated again server-side, including the required questions — for
        // wellness work these are screening, and a check that lives only here
        // is one the facilitator would be relying on without it being true.
        intake: Object.keys(intake).length > 0 ? intake : undefined,
      });

      if (result.free) {
        navigate(`/booking/processing?bookingId=${encodeURIComponent(result.bookingId)}`);
        return;
      }

      // Stashed for the same reason course checkout does it: PayMongo cannot
      // template an id into success_url, so the return screen reads it back.
      sessionStorage.setItem('hilom.pendingBooking', result.bookingId);
      window.location.href = result.checkoutUrl!;
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : 'Something went wrong');
      setSubmitting(false);
      // The slot may have gone in the seconds since it was offered — reload so
      // the picker reflects reality rather than repeating the same failure.
      pickerRef.current?.reload();
      setSelectedSlot(null);
    }
  }

  if (loadError) {
    return (
      <section className="section">
        <div className="container"><div className="alert alert-error">{loadError}</div></div>
      </section>
    );
  }

  if (!facilitator || !service) {
    return (
      <section className="section">
        <div className="container">
          {loadError ? <p className="muted">That session isn't available.</p> : <div className="spinner" aria-label="Loading" />}
        </div>
      </section>
    );
  }

  const isFree = service.price_centavos === 0;
  // A package is bought here and scheduled later, so this page shows a purchase
  // rather than a slot picker. See 0035.
  const isPackage = service.kind === 'package' && service.sessions_count > 1;
  const plan = isPackage ? service.installment_plan ?? [] : [];
  const payNow = planChoice === 'installment' && plan.length ? plan[0]!.amount_centavos : service.price_centavos;

  const summary = (
    <div className="panel" style={{ marginBottom: '1.5rem' }}>
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <strong>{service.title}</strong>
        <strong>{isFree ? 'Free' : viewerMoney(service.price_centavos, service.currency)}</strong>
      </div>
      <p className="small muted" style={{ margin: '0.4rem 0 0' }}>
        with {facilitator.display_name} · {formatDuration(service.duration_minutes)}
      </p>
    </div>
  );

  // Same reasoning as Checkout.tsx: an unannounced bounce to
  // auth.hilomcollective.com at the moment of commitment reads as a surprise.
  if (!user) {
    return (
      <section className="section">
        <div className="container" style={{ maxWidth: 560 }}>
          <h1>Book a session</h1>
          {summary}
          <div className="panel">
            <h2 style={{ fontSize: '1.15rem', marginTop: 0 }}>First, your Hilom account</h2>
            <p>
              Your bookings, meeting links and receipts live in this account — so let's set it up
              before you choose a time.
            </p>
            <button
              className="btn btn-accent btn-block"
              type="button"
              onClick={() => void login(`/book/${slug}/${serviceId}`)}
            >
              Continue with your Hilom account
            </button>
            <p className="small muted" style={{ marginTop: '0.9rem', marginBottom: 0 }}>
              Stuck? <a href="mailto:kumusta@hilomcollective.com">kumusta@hilomcollective.com</a> is a
              real inbox we check.
            </p>
          </div>
        </div>
      </section>
    );
  }

  return (
    <section className="section">
      <div className="container" style={{ maxWidth: 720 }}>
        <Link to={`/facilitators/${facilitator.slug}`} className="linklike small">
          ← {facilitator.display_name}'s profile
        </Link>

        <h1 style={{ marginTop: '0.75rem' }}>{isPackage ? 'Your package' : 'Choose a time'}</h1>
        {summary}

        {/* A package skips the picker entirely — nothing is scheduled at
            purchase. The copy has to be explicit about that, because someone
            who expects a calendar invite and does not get one will wait. */}
        {isPackage && (
          <div className="panel" style={{ marginTop: '1.5rem' }}>
            <h2 style={{ fontSize: '1.15rem', marginTop: 0 }}>
              {service.sessions_count} sessions with {shortName(facilitator.display_name, facilitator.short_name)}
            </h2>
            <p>
              You are buying the whole block now and booking each session as you go — no times are
              chosen yet. Your remaining sessions live on your bookings page, and cancelling one
              returns it to the package rather than refunding it.
            </p>
            <p className="price">
              {viewerMoney(service.price_centavos, service.currency)}
              <span className="small muted">
                {' '}
                · {viewerMoney(Math.round(service.price_centavos / service.sessions_count), service.currency)} a
                session
              </span>
            </p>

            {plan.length > 0 && (
              <fieldset style={{ border: 0, padding: 0, margin: '0 0 1rem' }}>
                <legend className="small" style={{ fontWeight: 600, marginBottom: '0.4rem' }}>How would you like to pay?</legend>
                <label className="small" style={{ display: 'flex', gap: '0.5rem', alignItems: 'center', marginBottom: '0.4rem' }}>
                  <input type="radio" name="plan" style={{ width: 'auto' }} checked={planChoice === 'full'} onChange={() => setPlanChoice('full')} />
                  Pay in full: {viewerMoney(service.price_centavos, service.currency)} today
                </label>
                <label className="small" style={{ display: 'flex', gap: '0.5rem', alignItems: 'flex-start' }}>
                  <input type="radio" name="plan" style={{ width: 'auto', marginTop: '0.2rem' }} checked={planChoice === 'installment'} onChange={() => setPlanChoice('installment')} />
                  <span>
                    Pay in {plan.length} instalments, {viewerMoney(service.price_centavos, service.currency)} in total
                    {planChoice === 'installment' && (
                      <ol style={{ margin: '0.4rem 0 0 1.1rem', padding: 0 }}>
                        {plan.map((p, i) => (
                          <li key={i}>
                            {viewerMoney(p.amount_centavos, service.currency)}{' '}
                            {i === 0 ? 'today' : `before session ${p.due_session}`}
                          </li>
                        ))}
                      </ol>
                    )}
                    {planChoice === 'installment' && (
                      <span className="muted" style={{ display: 'block', marginTop: '0.3rem' }}>
                        Each due date is the date of that session once you book it. We'll email a reminder with a
                        payment link 7 days, 3 days and on the day before it's due.
                      </span>
                    )}
                  </span>
                </label>
              </fieldset>
            )}

            {submitError && <div className="alert alert-error">{submitError}</div>}

            <CurrencyNote amountCentavos={payNow} currency={service.currency} />
            <button
              type="button"
              className="btn btn-accent btn-block"
              disabled={submitting}
              onClick={() => void purchasePackage()}
            >
              {submitting ? 'Opening checkout…' : `Pay ${payButtonMoney(payNow, service.currency)}${planChoice === 'installment' && plan.length ? ' now' : ''}`}
            </button>
            <p className="small muted" style={{ marginTop: '0.5rem', marginBottom: 0 }}>
              {describeRefundPolicy(service)}
            </p>
          </div>
        )}

        {freeCallSpent && (
          <div className="panel" style={{ marginTop: '1.5rem' }}>
            <h2 style={{ fontSize: '1.15rem', marginTop: 0 }}>
              You've already had your complimentary call with{' '}
              {shortName(facilitator.display_name, facilitator.short_name)}
            </h2>
            <p>
              The free introductory call is one per person, per facilitator. To keep working
              together, book one of {shortName(facilitator.display_name, facilitator.short_name)}'s
              paid sessions.
            </p>
            <Link className="btn btn-accent" to={`/facilitators/${facilitator.slug}`}>
              See {shortName(facilitator.display_name, facilitator.short_name)}'s sessions
            </Link>
          </div>
        )}

        {!isPackage && !freeCallSpent && (
        <SlotPicker
          handleRef={pickerRef}
          facilitatorSlug={facilitator.slug}
          serviceId={serviceId}
          facilitatorTimezone={facilitator.timezone}
          facilitatorName={facilitator.display_name}
          facilitatorShortName={facilitator.short_name}
          selected={selectedSlot}
          onSelect={setSelectedSlot}
        />
        )}

        {selectedSlot && !freeCallSpent && (
          <div className="panel" style={{ marginTop: '2rem' }}>
            <h2 style={{ fontSize: '1.15rem', marginTop: 0 }}>Confirm your session</h2>
            <p>
              <strong>
                {new Intl.DateTimeFormat('en-PH', {
                  dateStyle: 'full',
                  timeStyle: 'short',
                  timeZone: viewerZone,
                }).format(new Date(selectedSlot))}
              </strong>{' '}
              <span className="small muted">({zoneLabel(viewerZone)})</span>
            </p>

            {/* The facilitator's own questions, before the free-text box: they
                are the ones that were asked deliberately. */}
            {service.intake_questions?.length > 0 && (
              <>
                <p className="small muted" style={{ marginBottom: '0.5rem' }}>
                  {shortName(facilitator.display_name, facilitator.short_name)} would like to know a few things before
                  your session. You can change your answers later, up until it starts.
                </p>
                <IntakeForm
                  questions={service.intake_questions}
                  values={intake}
                  onChange={(id, value) => setIntake((current) => ({ ...current, [id]: value }))}
                />
              </>
            )}

            <label className="field">
              <span>Anything you'd like {shortName(facilitator.display_name, facilitator.short_name)} to know? (optional)</span>
              <textarea
                rows={3}
                value={notes}
                maxLength={2000}
                onChange={(e) => setNotes(e.target.value)}
                placeholder="What brings you here, or anything you'd like to focus on."
              />
            </label>

            {submitError && <div className="alert alert-error">{submitError}</div>}

            <button
              type="button"
              className="btn btn-accent btn-block"
              disabled={submitting}
              onClick={() => void confirm()}
            >
              {submitting
                ? 'Holding your slot…'
                : isFree
                  ? 'Confirm your free call'
                  : `Pay ${payButtonMoney(service.price_centavos, service.currency)}`}
            </button>
            {!isFree && <CurrencyNote amountCentavos={service.price_centavos} currency={service.currency} />}

            {!isFree && (
              <p className="small muted" style={{ marginTop: '0.75rem', marginBottom: 0 }}>
                We'll hold this time for 20 minutes while you pay.
              </p>
            )}
            {/* Generated from the service's own thresholds, so what the client
                agrees to here is exactly what a later cancellation applies. The
                facilitator's free text follows as their own notes. */}
            <p className="small muted" style={{ marginTop: '0.5rem', marginBottom: 0 }}>
              {describeRefundPolicy(service)}
            </p>
            {service.cancellation_policy && (
              <p className="small muted" style={{ marginTop: '0.25rem', marginBottom: 0 }}>
                {service.cancellation_policy}
              </p>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
