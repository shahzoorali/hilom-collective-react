/**
 * Applying a cleared payment to a registration charge.
 *
 * The counterpart to booking-fulfillment.ts, and the **only** place a charge
 * becomes `paid`. The webhook calls it, the SQS retry consumer calls it, and
 * the admin's mark-paid-offline calls it — deliberately, so that a payment
 * taken by bank transfer produces the same seat confirmation, the same receipt
 * number and the same emails as one taken through PayMongo. Two paths to "this
 * is paid" would eventually disagree about one of those three.
 *
 * Idempotent throughout. PayMongo delivers at least once, and a single hosted
 * checkout fires both `payment.paid` and `checkout_session.payment.paid`, so
 * every state change here is a compare-and-set whose `.select()` decides
 * whether this delivery is the one that gets to send the email.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { getSupabase } from './supabase.js';
import { depositClearedLate, isOutstanding, type ChargeStatus } from './event-ticketing.js';
import { loadEventSplitContext, splitForEventCharge } from './finance-splits.js';
import { sendBuddyConfirmed } from './registration-email.js';
import { recordLatePayment, reviveFailureReason } from './late-payments.js';
import {
  sendRegistrationConfirmed,
  sendPaymentReceipt,
  sendFullySettled,
  sendRegistrationPaidAdminAlert,
  sendRegistrationHostAlert,
  sendInstalmentPaidAdminAlert,
  sendInstalmentHostAlert,
} from './registration-email.js';

/** Where the "someone paid" ping goes — same inbox as every other admin alert. */
const ADMIN_ALERT_EMAIL = 'kumusta@hilomcollective.com';
import { AGREEMENT_PDF_FILENAME, agreementPdfForEvent } from './participant-agreement.js';

export interface ChargeResult {
  chargeId: string;
  status: ChargeStatus;
  /** True when another delivery (or an earlier one) already applied this. */
  alreadyPaid: boolean;
  registrationConfirmed: boolean;
}

interface ChargeRow {
  id: string;
  registration_id: string;
  event_id: string;
  seq: number;
  label: string;
  is_deposit: boolean;
  amount_centavos: number;
  currency: string;
  due_at: string;
  status: ChargeStatus;
  paymongo_payment_id: string | null;
  receipt_no: string | null;
  supersedes: string[] | null;
}

interface RegistrationRow {
  id: string;
  event_id: string;
  plan_id: string;
  buyer_email: string;
  registrant_name: string;
  registrant_email: string;
  status: string;
  seat_no: number;
  plan_name: string;
  plan_kind: 'full' | 'installment';
  total_centavos: number;
  currency: string;
  confirmed_at: string | null;
}

const CHARGE_COLUMNS =
  'id, registration_id, event_id, seq, label, is_deposit, amount_centavos, currency, due_at, status, ' +
  'paymongo_payment_id, receipt_no, supersedes';

const REGISTRATION_COLUMNS =
  'id, event_id, plan_id, buyer_email, registrant_name, registrant_email, status, seat_no, ' +
  'plan_name, plan_kind, total_centavos, currency, confirmed_at';

export interface OfflinePayment {
  /** 'bank_transfer' | 'gcash_manual' | 'cash' — anything but 'paymongo'. */
  method: string;
  reference: string;
  paidAt?: string;
}

/**
 * Marks one charge paid, confirming the seat if it was the deposit.
 *
 * `paymentId` is absent for an offline payment and for a retry-queue
 * redelivery that has lost it, which is why it is stamped separately and
 * early rather than being part of the compare-and-set patch.
 */
export async function applyChargePayment(
  chargeId: string,
  paymentId?: string,
  offline?: OfflinePayment,
): Promise<ChargeResult> {
  const supabase = await getSupabase();

  const { data: charge, error } = await supabase
    .from('registration_charges')
    .select(CHARGE_COLUMNS)
    .eq('id', chargeId)
    .maybeSingle<ChargeRow>();

  if (error) throw error;
  if (!charge) throw new Error(`Registration charge ${chargeId} not found`);

  if (charge.status === 'paid') {
    return { chargeId, status: 'paid', alreadyPaid: true, registrationConfirmed: false };
  }

  // A charge voided or waived before the webhook landed must not be
  // resurrected by it. The payment id is still recorded so the money is
  // traceable to a row, and what to do about it becomes an admin decision with
  // the evidence attached rather than a silent loss.
  if (!isOutstanding(charge.status)) {
    console.warn('[registration-fulfillment] payment arrived for a charge that is no longer payable', {
      chargeId,
      status: charge.status,
    });
    if (paymentId) {
      await supabase.from('registration_charges').update({ paymongo_payment_id: paymentId }).eq('id', chargeId);
      await recordLatePayment(supabase, {
        kind: 'event_registration',
        sourceId: charge.registration_id,
        paymentId,
        amountCentavos: charge.amount_centavos,
        currency: charge.currency,
        outcome: 'needs_action',
        detail: `Payment arrived for an instalment that was already ${charge.status}.`,
      });
    }
    return { chargeId, status: charge.status, alreadyPaid: false, registrationConfirmed: false };
  }

  // Stamped before the compare-and-set, tolerating the unique violation that a
  // duplicate delivery raises. A retry arriving without a payment id can then
  // still find this row by id, and a genuine second payment for the same
  // charge collides here rather than silently overwriting the first one.
  if (paymentId) {
    const { error: stampError } = await supabase
      .from('registration_charges')
      .update({ paymongo_payment_id: paymentId })
      .eq('id', chargeId)
      .is('paymongo_payment_id', null);
    if (stampError && stampError.code !== '23505') throw stampError;
  }

  const receiptNo = charge.receipt_no ?? (await nextReceiptNo(supabase));

  const { data: claimed, error: updateError } = await supabase
    .from('registration_charges')
    .update({
      status: 'paid',
      paid_at: offline?.paidAt ?? new Date().toISOString(),
      paid_method: offline?.method ?? 'paymongo',
      paid_reference: offline?.reference ?? null,
      receipt_no: receiptNo,
      // Whatever it was flagged for, it is settled now.
      flagged_at: null,
      error_detail: null,
    })
    .eq('id', chargeId)
    // Only one delivery may match a still-payable row. The `.select()` is what
    // makes that guard real: without it a write matching *zero* rows is
    // indistinguishable from one that matched — neither raises an error — so
    // both deliveries would fall through and email a second receipt.
    .in('status', ['scheduled', 'awaiting_payment'])
    .select('id')
    .maybeSingle<{ id: string }>();

  if (updateError) {
    await supabase
      .from('registration_charges')
      .update({ error_detail: updateError.message })
      .eq('id', chargeId);
    throw updateError;
  }

  if (!claimed) {
    // Lost the race to a concurrent delivery, which has already sent the mail.
    return { chargeId, status: 'paid', alreadyPaid: true, registrationConfirmed: false };
  }

  await recordHostSplit(supabase, charge);

  // Only now that this payment is definitely recorded do the charges it
  // replaces stop being due. Read from the row rather than passed in, so that
  // the webhook, an SQS retry and an admin's offline mark-paid all void the
  // same rows — only the first of those three ever sees PayMongo's metadata.
  //
  // Scoped to this registration and to charges that are still outstanding, so
  // a superseded charge that was somehow paid in the meantime is left alone
  // rather than being voided after the fact.
  const supersedes = charge.supersedes ?? [];
  if (supersedes.length > 0) {
    const { error: voidError } = await supabase
      .from('registration_charges')
      .update({
        status: 'void',
        voided_at: new Date().toISOString(),
        void_reason: 'paid_off_early',
        flagged_at: null,
      })
      .eq('registration_id', charge.registration_id)
      .in('id', supersedes)
      .in('status', ['scheduled', 'awaiting_payment']);
    if (voidError) {
      // Not fatal: the money is recorded and the balance charge is paid. A
      // stale scheduled row is visible and fixable; losing the payment is not.
      console.error('[registration-fulfillment] could not void superseded charges', {
        chargeId,
        supersedes,
        message: voidError.message,
      });
    }
  }

  const { data: registration, error: regError } = await supabase
    .from('event_registrations')
    .select(REGISTRATION_COLUMNS)
    .eq('id', charge.registration_id)
    .maybeSingle<RegistrationRow>();
  if (regError) throw regError;
  if (!registration) throw new Error(`Registration ${charge.registration_id} not found`);

  // The deposit cleared after the hold lapsed (0079): take the place back if
  // there is still room, so it confirms below like any on-time payment;
  // otherwise the money is recorded on the charge and a human is told.
  let current = registration;
  if (charge.is_deposit && registration.status === 'expired') {
    const late = {
      kind: 'event_registration' as const,
      sourceId: registration.id,
      paymentId: paymentId ?? charge.paymongo_payment_id ?? offline?.reference ?? null,
      amountCentavos: charge.amount_centavos,
      currency: charge.currency,
      clientEmail: registration.registrant_email,
    };
    const { data: revived, error: reviveError } = await supabase.rpc('revive_event_registration', {
      p_registration_id: registration.id,
    });
    if (reviveError) throw reviveError;
    if (revived === 'revived') {
      const { data: reloaded, error: reloadError } = await supabase
        .from('event_registrations')
        .select(REGISTRATION_COLUMNS)
        .eq('id', registration.id)
        .maybeSingle<RegistrationRow>();
      if (reloadError) throw reloadError;
      if (reloaded) current = reloaded;
      await recordLatePayment(supabase, { ...late, outcome: 'revived', detail: 'Place re-claimed and confirmed.' });
    } else {
      await recordLatePayment(supabase, { ...late, outcome: 'needs_action', detail: reviveFailureReason(String(revived)) });
    }
  }

  const confirmed = charge.is_deposit
    ? await confirmRegistration(supabase, current, charge)
    : false;

  await notify(supabase, current, charge, receiptNo, confirmed);

  return { chargeId, status: 'paid', alreadyPaid: false, registrationConfirmed: confirmed };
}

/**
 * Sends the emails for a complimentary place (0080): a 100% promo code, which
 * claim_event_seat confirms on the spot with no charges. Same emails a paid
 * confirmation sends — attendee, admin, host — with ₱0 and the code standing
 * in for the receipt number. Nothing is paid, so there is no host split.
 *
 * Never throws: the place is already confirmed, and an email that failed must
 * not turn that into an error page.
 */
export async function confirmComplimentaryRegistration(registrationId: string, code: string): Promise<void> {
  try {
    const supabase = await getSupabase();
    const { data: registration, error } = await supabase
      .from('event_registrations')
      .select(REGISTRATION_COLUMNS)
      .eq('id', registrationId)
      .maybeSingle<RegistrationRow>();
    if (error) throw error;
    if (!registration || registration.status !== 'confirmed') return;

    const charge: ChargeRow = {
      id: registrationId,
      registration_id: registrationId,
      event_id: registration.event_id,
      seq: 1,
      label: `Complimentary (${code})`,
      is_deposit: true,
      amount_centavos: 0,
      currency: registration.currency,
      due_at: new Date().toISOString(),
      status: 'paid',
      paymongo_payment_id: null,
      receipt_no: null,
      supersedes: null,
    };
    await notify(supabase, registration, charge, `Complimentary — code ${code}`, true);
  } catch (err) {
    console.error('[registration-fulfillment] complimentary confirmation emails failed', { registrationId, err });
  }
}

/**
 * Records what the host earned from a charge that has just been paid (0054).
 *
 * Only reached by the delivery that won the compare-and-set above, so this
 * runs once per charge per payment. The `facilitator_net_centavos is null`
 * guard is the second line of that defence rather than the first: an admin
 * marking a charge paid offline, a webhook retry that lost its payment id, and
 * the live webhook all arrive here through the same door, and none of them may
 * restate a split that is already on the row and possibly already paid out.
 *
 * The split comes from a revenue_split_rules row when one governs the event
 * (event, then series, then facilitator — 0070), otherwise from the event's
 * `platform_fee_bps`. With neither there is no revenue share — the money is
 * Hilom's — so the columns stay null and the batch builder never sees the row.
 * That is the difference between "earned nothing" and "was never a revenue
 * share", and it is why these columns are nullable rather than defaulted.
 *
 * Never throws into the caller. The payment is recorded and the receipt is
 * about to be sent; a missing split is visible on the admin money screen and
 * can be recomputed, whereas failing here would roll back a payment that
 * genuinely happened.
 */
async function recordHostSplit(supabase: SupabaseClient, charge: ChargeRow): Promise<void> {
  try {
    const event = await loadEventSplitContext(supabase, charge.event_id);
    if (!event) return;

    const split = await splitForEventCharge(supabase, event, charge.amount_centavos);
    // No host, no rule and no negotiated rate: Hilom's own programme.
    if (!split) return;

    const { error: writeError } = await supabase
      .from('registration_charges')
      .update({
        platform_fee_centavos: split.platformFeeCentavos,
        facilitator_net_centavos: split.facilitatorNetCentavos,
      })
      .eq('id', charge.id)
      .is('facilitator_net_centavos', null);
    if (writeError) throw writeError;
  } catch (err) {
    console.error('[registration-fulfillment] could not record the host split', {
      chargeId: charge.id,
      eventId: charge.event_id,
      err,
    });
  }
}

/** `HR-2026-000042`, from a sequence — see the note in migration 0016. */
async function nextReceiptNo(supabase: SupabaseClient): Promise<string> {
  const { data, error } = await supabase.rpc('next_receipt_no');
  if (error) throw error;
  return String(data);
}

/**
 * Turns a held seat into a confirmed one.
 *
 * Only the deposit does this, and only once. After it, nothing but an admin
 * decision takes the seat back — including a missed instalment, which is
 * flagged rather than swept. That is the product rule, and it is why the sweep
 * never touches `status`.
 */
async function confirmRegistration(
  supabase: SupabaseClient,
  registration: RegistrationRow,
  charge: ChargeRow,
): Promise<boolean> {
  if (registration.status !== 'pending_payment') return false;

  const now = new Date();

  const { data: claimed, error } = await supabase
    .from('event_registrations')
    .update({
      status: 'confirmed',
      hold_expires_at: null,
      confirmed_at: now.toISOString(),
      error_detail: null,
    })
    .eq('id', registration.id)
    .eq('status', 'pending_payment')
    .select('id')
    .maybeSingle<{ id: string }>();

  if (error) throw error;
  if (!claimed) return false;

  // The eligibility rule is that an instalment plan is available if the
  // *deposit clears* before the plan's cutoff — but a QRPh payment begun at
  // 23:52 on 30 September can clear at 00:03 on 1 October. Neither automatic
  // answer is acceptable: voiding a paid seat over a minute of clock is
  // indefensible, and silently honouring it grants a ₱5,000 discount nobody
  // approved. So the seat is confirmed either way and a human is told.
  const { data: plan } = await supabase
    .from('event_payment_plans')
    .select('available_until')
    .eq('id', registration.plan_id)
    .maybeSingle<{ available_until: string | null }>();

  if (
    depositClearedLate({
      planKind: registration.plan_kind,
      availableUntil: plan?.available_until ?? null,
      clearedAt: now,
    })
  ) {
    await supabase
      .from('event_registrations')
      .update({
        flagged_at: now.toISOString(),
        flag_reason: 'deposit_cleared_after_plan_cutoff',
      })
      .eq('id', registration.id);

    console.warn('[registration-fulfillment] deposit cleared after the plan cutoff — flagged for review', {
      registrationId: registration.id,
      chargeId: charge.id,
      availableUntil: plan?.available_until,
    });
  }

  return true;
}

/**
 * Sends whatever this payment earned.
 *
 * Only ever reached by the delivery that won the compare-and-set, so no email
 * here needs its own idempotency guard. Failures are swallowed inside the email
 * module: a receipt that did not send must not roll back a payment that did.
 */
async function notify(
  supabase: SupabaseClient,
  registration: RegistrationRow,
  charge: ChargeRow,
  receiptNo: string,
  confirmed: boolean,
): Promise<void> {
  const { data: event } = await supabase
    .from('events')
    // join_url is loaded here, and only here among the payment emails, because
    // the confirmation is the one send that releases it (see joinBlock in
    // registration-email.ts). A later instalment receipt carries the same event
    // object and simply never renders it.
    // facilitator_id and capacity are here for the host alert below, not for
    // any of the attendee emails — see notifyHost.
    .select(
      'title, starts_at, ends_at, location, venue_details, format, join_url, join_instructions, facilitator_id, capacity',
    )
    .eq('id', registration.event_id)
    .maybeSingle<{
      title: string;
      starts_at: string;
      ends_at: string | null;
      location: string | null;
      venue_details: string | null;
      format: string | null;
      join_url: string | null;
      join_instructions: string | null;
      facilitator_id: string | null;
      capacity: number | null;
    }>();

  const { data: charges } = await supabase
    .from('registration_charges')
    .select(CHARGE_COLUMNS)
    .eq('registration_id', registration.id)
    .order('seq', { ascending: true })
    .returns<ChargeRow[]>();

  const schedule = charges ?? [];
  const settled = schedule.length > 0 && schedule.every((c) => !isOutstanding(c.status));

  if (!event) {
    console.warn('[registration-fulfillment] event missing — skipping email', {
      registrationId: registration.id,
    });
    return;
  }

  const context = {
    registrationId: registration.id,
    buyerEmail: registration.buyer_email,
    registrantName: registration.registrant_name,
    event,
    registration,
    charges: schedule,
  };

  if (confirmed) {
    // One email, not two: the confirmation carries the receipt for the deposit
    // and the whole remaining schedule, because that is the message someone
    // keeps and refers back to — and, for events configured for it, the
    // participant agreement PDF.
    const pdf = agreementPdfForEvent(registration.event_id);
    await sendRegistrationConfirmed({
      ...context,
      charge,
      receiptNo,
      agreement: pdf ? { filename: AGREEMENT_PDF_FILENAME, pdf } : null,
    });
    await sendRegistrationPaidAdminAlert({
      to: ADMIN_ALERT_EMAIL,
      registrationId: registration.id,
      registrantName: registration.registrant_name,
      buyerEmail: registration.buyer_email,
      eventTitle: event.title,
      planName: registration.plan_name,
      amountCentavos: charge.amount_centavos,
      currency: charge.currency,
      receiptNo,
    });
    await notifyHost(supabase, registration, event);
    await confirmBuddies(supabase, registration, event);
  } else {
    await sendPaymentReceipt({ ...context, charge, receiptNo });

    // A later instalment on a place that was already confirmed. The deposit
    // path above pings admin and the host once per registration; this is the
    // same signal for each further payment, so neither side has to open the
    // finance screens to learn that money arrived.
    const balanceCentavos = schedule
      .filter((c) => isOutstanding(c.status))
      .reduce((sum, c) => sum + c.amount_centavos, 0);
    try {
      await sendInstalmentPaidAdminAlert({
        to: ADMIN_ALERT_EMAIL,
        registrationId: registration.id,
        registrantName: registration.registrant_name,
        buyerEmail: registration.buyer_email,
        eventTitle: event.title,
        planName: registration.plan_name,
        chargeLabel: charge.label,
        amountCentavos: charge.amount_centavos,
        balanceCentavos,
        currency: charge.currency,
        receiptNo,
      });
    } catch (err) {
      console.warn('[registration-fulfillment] instalment admin alert failed', {
        registrationId: registration.id,
        err,
      });
    }
    await notifyHostInstalment(supabase, registration, event, charge.label, settled);
  }

  if (settled && registration.plan_kind === 'installment') {
    await sendFullySettled(context);
  }
}

/**
 * Buddy rate (0078): the partner's place is covered by this registration's
 * payment. Confirmed here, once (the update only matches a pending row), and
 * each partner gets their own confirmation; the host hears about each place.
 */
async function confirmBuddies(
  supabase: SupabaseClient,
  registration: RegistrationRow,
  event: Parameters<typeof notifyHost>[2] & { join_url?: string | null; join_instructions?: string | null },
): Promise<void> {
  try {
    const { data: partners, error } = await supabase
      .from('event_registrations')
      .update({ status: 'confirmed', hold_expires_at: null, confirmed_at: new Date().toISOString() })
      .eq('covered_by_registration_id', registration.id)
      .eq('status', 'pending_payment')
      .select(REGISTRATION_COLUMNS)
      .returns<RegistrationRow[]>();
    if (error) throw error;
    for (const partner of partners ?? []) {
      await sendBuddyConfirmed({
        to: partner.registrant_email,
        registrationId: partner.id,
        registrantName: partner.registrant_name,
        bookedBy: registration.registrant_name,
        event,
      });
      await notifyHost(supabase, partner, event);
    }
  } catch (err) {
    console.error('[registration-fulfillment] confirming buddy places failed', { registrationId: registration.id, err });
  }
}

/**
 * Tells the event's host that a registrant paid a further instalment.
 *
 * Same no-op cases and the same never-throws contract as `notifyHost`, without
 * the roster count: the place was already counted when the deposit cleared.
 */
async function notifyHostInstalment(
  supabase: SupabaseClient,
  registration: RegistrationRow,
  event: { title: string; facilitator_id: string | null },
  chargeLabel: string,
  fullyPaid: boolean,
): Promise<void> {
  if (!event.facilitator_id) return;

  try {
    const { data: host } = await supabase
      .from('facilitators')
      .select('email, display_name, short_name')
      .eq('id', event.facilitator_id)
      .maybeSingle<{ email: string | null; display_name: string; short_name: string | null }>();

    if (!host?.email) return;

    await sendInstalmentHostAlert({
      to: host.email,
      hostName: host.short_name || host.display_name,
      eventId: registration.event_id,
      eventTitle: event.title,
      registrantName: registration.registrant_name,
      registrantEmail: registration.registrant_email,
      chargeLabel,
      fullyPaid,
    });
  } catch (err) {
    console.warn('[registration-fulfillment] instalment host alert failed', {
      registrationId: registration.id,
      eventId: registration.event_id,
      err,
    });
  }
}

/**
 * Tells the event's host that a place was paid for.
 *
 * Three ways this legitimately does nothing, none of them an error:
 *   * the event has no `facilitator_id` — a Hilom-run event has no host inbox
 *   * the facilitator row has been removed (the FK is ON DELETE SET NULL, so
 *     this is the same case arriving a moment later)
 *   * the facilitator has no email, which the schema forbids but a defensive
 *     read costs nothing
 *
 * Called only from the `confirmed` branch. A registration exists from the
 * moment a seat is claimed, which is before payment: alerting then would tell
 * a host about sign-ups that never pay, and those rows are swept away by
 * registration-sweep.ts without anyone hearing about them.
 *
 * Wrapped in its own try/catch rather than relying on the send helper's:
 * counting the roster is a database round-trip, and a host notification that
 * fails must not take down the attendee's receipt or the payment it belongs to.
 */
async function notifyHost(
  supabase: SupabaseClient,
  registration: RegistrationRow,
  event: {
    title: string;
    starts_at: string;
    ends_at: string | null;
    location: string | null;
    venue_details: string | null;
    format: string | null;
    facilitator_id: string | null;
    capacity: number | null;
  },
): Promise<void> {
  if (!event.facilitator_id) return;

  try {
    const { data: host } = await supabase
      .from('facilitators')
      .select('email, display_name, short_name')
      .eq('id', event.facilitator_id)
      .maybeSingle<{ email: string | null; display_name: string; short_name: string | null }>();

    if (!host?.email) return;

    // head + exact: the count comes back without the rows, which matters on an
    // event with a few hundred registrations.
    const { count } = await supabase
      .from('event_registrations')
      .select('id', { count: 'exact', head: true })
      .eq('event_id', registration.event_id)
      .eq('status', 'confirmed');

    await sendRegistrationHostAlert({
      to: host.email,
      hostName: host.short_name || host.display_name,
      eventId: registration.event_id,
      event: {
        title: event.title,
        starts_at: event.starts_at,
        ends_at: event.ends_at,
        location: event.location,
        venue_details: event.venue_details,
        format: event.format,
        // Deliberately not forwarded: the host has the joining link on their
        // own dashboard, and this template must never render it.
      },
      registrantName: registration.registrant_name,
      registrantEmail: registration.registrant_email,
      seatsTaken: count ?? 0,
      capacity: event.capacity,
    });
  } catch (err) {
    console.warn('[registration-fulfillment] host alert failed', {
      registrationId: registration.id,
      eventId: registration.event_id,
      err,
    });
  }
}
