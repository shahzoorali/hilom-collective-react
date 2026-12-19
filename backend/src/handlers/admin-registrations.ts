/**
 * Admin operations on event registrations.
 *
 *   GET  /admin/events/{eventId}/roster
 *   GET  /admin/events/{eventId}/roster.csv
 *   POST /admin/events/{eventId}/send-join-details
 *   GET  /admin/registrations                     ?flagged=1 ?eventId= ?status=
 *   GET  /admin/registrations.csv                 ?from= ?to= ?all=1   (every event)
 *   GET  /admin/registrations/{registrationId}
 *   POST /admin/registrations/{registrationId}/cancel
 *   POST /admin/registrations/{registrationId}/cancellation-decision
 *   POST /admin/registrations/{registrationId}/refund-sent
 *   POST /admin/registrations/{registrationId}/price-override
 *   POST /admin/registrations/{registrationId}/nudge
 *   POST /admin/registrations/{registrationId}/charges/{chargeId}/mark-paid
 *   POST /admin/registrations/{registrationId}/charges/{chargeId}/waive
 *   POST /admin/registrations/{registrationId}/charges/{chargeId}/void
 *   GET  /admin/audit-log     ?eventId= ?targetId= ?action= ?from= ?to= ?money=1 ?limit=
 *   GET  /admin/event-series
 *   GET  /admin/event-series/{seriesId}
 *   PUT  /admin/event-series/{seriesId}/review
 *
 * The series routes (0054) live here rather than in admin-events.ts because
 * approving one is a money decision — it sets the revenue share and writes the
 * payment plan every date sells against — and this is where that machinery
 * (validatePlans, replace_event_plans) and its SES grant already live for the
 * single-event review this mirrors.
 *
 * Authorized with the shared admin key (`isAuthorizedAdmin`), matching every
 * other admin surface here. Consequence worth stating: the key identifies an
 * office, not a person, so the audit trail records an *attestation* — see
 * lib/audit.ts.
 *
 * **Marking a payment received offline goes through applyChargePayment**, the
 * same function the webhook calls, rather than writing `status: 'paid'` here.
 * That is what makes a bank transfer produce the same seat confirmation, the
 * same receipt number and the same emails as a QR Ph payment. Two paths to
 * "this is paid" would eventually disagree about one of the three.
 */
import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda';
import type { SupabaseClient } from '@supabase/supabase-js';
import { getSupabase } from '../lib/supabase.js';
import { ok, notFound, badRequest, unauthorized, serverError, json, isAuthorizedAdmin } from '../lib/http.js';
import { actorFromEvent, recordAudit, type AuditActor } from '../lib/audit.js';
import { csvResponse, csvSlug } from '../lib/csv.js';
import { applyChargePayment } from '../lib/registration-fulfillment.js';
import { cancelEventDate } from '../lib/event-cancellation.js';
import {
  sendRegistrationCancelled,
  sendPaymentNudge,
  sendCancellationDeclined,
} from '../lib/registration-email.js';
import {
  isOutstanding,
  outstandingCentavos,
  paidCentavos,
  nextDueCharge,
  assessRefund,
  validatePlans,
  TicketingValidationError,
  type ChargeStatus,
  type RefundAssessment,
} from '../lib/event-ticketing.js';
import { sendEventProposalDecision } from '../lib/booking-email.js';
// The roster, its column lists and its derived money figures now live in a lib
// because the facilitator hosting an event reads the same roster from their own
// dashboard. See lib/event-roster.ts for why there is only one copy.
import {
  buildRoster,
  sendJoinDetailsToRegistrants,
  chargesFor,
  attachReminders,
  decorate,
  REGISTRATION_COLUMNS,
  CHARGE_COLUMNS,
  LIVE,
  type RegistrationRow,
  type ChargeRow,
  type EventRow,
} from '../lib/event-roster.js';

import {
  TransferError,
  eventTransferOptions,
  parseTransferBody,
  transferAllForEvent,
  transferEventRegistration,
  transfersFor,
} from '../lib/registration-transfer.js';

import { closeRefund, RefundClosureError } from '../lib/refund-closure.js';

const conflict = (message: string) => json(409, { error: message });

export async function handler(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> {
  if (!(await isAuthorizedAdmin(event.headers))) return unauthorized();

  const method = event.requestContext.http.method;
  const path = event.requestContext.http.path;
  const actor = actorFromEvent(event);

  const eventId = event.pathParameters?.eventId;
  const registrationId = event.pathParameters?.registrationId;
  const chargeId = event.pathParameters?.chargeId;
  const seriesId = event.pathParameters?.seriesId;

  try {
    // Every branch awaited, never bare-returned: a returned pending promise
    // escapes this try before rejecting and becomes an uncaught Lambda
    // rejection instead of a 400.
    if (seriesId && method === 'PUT' && path.endsWith('/review')) {
      return await seriesReview(event, seriesId, parseBody(event), actor);
    }
    if (seriesId && method === 'DELETE') {
      return await seriesDelete(seriesId, actor);
    }
    if (seriesId && method === 'GET') {
      return await seriesDetail(seriesId);
    }
    if (!seriesId && method === 'GET' && path.endsWith('/admin/event-series')) {
      return await seriesQueue();
    }

    if (eventId && method === 'POST' && path.endsWith('/cancel')) {
      return await cancelEventAsAdmin(eventId, parseBody(event), actor);
    }
    // Participant transfer / rescheduling (0080).
    if (eventId && method === 'GET' && path.endsWith('/transfer-options')) {
      return ok({ options: await eventTransferOptions(await getSupabase(), eventId) });
    }
    if (eventId && method === 'POST' && path.endsWith('/transfer-all')) {
      const body = parseBody(event);
      const target = String(body.targetEventId ?? '');
      if (!target) return badRequest('Choose the date to move everyone to.');
      return ok(await transferAllForEvent(await getSupabase(), eventId, target, parseTransferBody(body, actor)));
    }
    if (eventId && method === 'POST' && path.endsWith('/send-join-details')) {
      return await sendJoinDetailsAsAdmin(eventId, actor);
    }
    if (eventId && method === 'GET' && path.endsWith('/roster.csv')) {
      return await rosterCsv(eventId, actor);
    }
    if (eventId && method === 'GET' && path.endsWith('/roster')) {
      return await roster(eventId);
    }
    if (method === 'GET' && path.endsWith('/admin/registrations.csv')) {
      return await allRegistrationsCsv(event.queryStringParameters ?? {}, actor);
    }
    if (method === 'GET' && path.endsWith('/admin/audit-log')) {
      return await auditLog(event.queryStringParameters ?? {});
    }

    if (registrationId && chargeId && method === 'POST') {
      const body = parseBody(event);
      if (path.endsWith('/mark-paid')) return await markPaid(registrationId, chargeId, body, actor);
      if (path.endsWith('/waive')) return await settleWithout(registrationId, chargeId, body, actor, 'waived');
      if (path.endsWith('/void')) return await settleWithout(registrationId, chargeId, body, actor, 'void');
      return badRequest(`Unsupported action ${path}`);
    }

    if (registrationId && method === 'POST') {
      const body = parseBody(event);
      // Literal suffixes checked before '/cancel', which would otherwise also
      // match '/cancellation-decision' under endsWith.
      if (path.endsWith('/cancellation-decision')) {
        return await cancellationDecision(registrationId, body, actor);
      }
      if (path.endsWith('/transfer')) {
        const target = String(body.targetEventId ?? '');
        if (!target) return badRequest('Choose the date to move them to.');
        return ok(
          await transferEventRegistration(await getSupabase(), registrationId, target, parseTransferBody(body, actor)),
        );
      }
      if (path.endsWith('/refund-sent')) return await refundSent(registrationId, body, actor);
      if (path.endsWith('/close-refund')) {
        const closed = await closeRefund(await getSupabase(), 'event_registrations', registrationId, body.reason, actor);
        return ok(closed);
      }
      if (path.endsWith('/price-override')) return await priceOverride(registrationId, body, actor);
      if (path.endsWith('/cancel')) return await cancel(registrationId, body, actor);
      if (path.endsWith('/nudge')) return await nudge(registrationId, body, actor);
      return badRequest(`Unsupported action ${path}`);
    }

    if (registrationId && method === 'GET' && path.endsWith('/refund-assessment')) {
      return await refundAssessment(registrationId, event.queryStringParameters ?? {});
    }
    if (registrationId && method === 'GET') {
      return await registrationDetail(registrationId);
    }
    if (method === 'GET' && path.endsWith('/admin/registrations')) {
      return await queue(event.queryStringParameters ?? {});
    }

    return badRequest(`Unsupported route ${method} ${path}`);
  } catch (err) {
    if (err instanceof TicketingValidationError) return badRequest(err.message);
    if (err instanceof TransferError) return json(err.status, { error: err.message });
    if (err instanceof RefundClosureError) return json(err.status, { error: err.message });
    return serverError('adminRegistrations', err);
  }
}

function parseBody(event: APIGatewayProxyEventV2): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(event.body ?? '{}');
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

/**
 * Admin sends the joining details for an event.
 *
 * The facilitator hosting an event can already do this from their own
 * dashboard. This exists because not every event has a host — `facilitator_id`
 * is nullable and an admin-run event has nobody else to press the button — and
 * because an admin who corrects a bad link should not have to find the
 * facilitator to get anyone told about it.
 *
 * Audited, unlike the facilitator's own send: the shared admin key identifies
 * an office rather than a person (see lib/audit.ts), so "who mailed the roster
 * and when" is only answerable if it is written down.
 */
async function sendJoinDetailsAsAdmin(
  eventId: string,
  actor: AuditActor,
): Promise<APIGatewayProxyResultV2> {
  const supabase = await getSupabase();

  const { data: eventRow, error } = await supabase
    .from('events')
    .select('id, title, starts_at, ends_at, location, venue_details, format, join_url, join_instructions')
    .eq('id', eventId)
    .maybeSingle<{ id: string; title: string; join_url: string | null } & Record<string, unknown>>();
  if (error) throw error;
  if (!eventRow) return notFound('Event not found');
  if (!eventRow.join_url) return badRequest('Set a joining link before sending it out');

  const result = await sendJoinDetailsToRegistrants(supabase, {
    ...eventRow,
    id: eventId,
  } as Parameters<typeof sendJoinDetailsToRegistrants>[1]);

  await recordAudit(actor, {
    action: 'event.join_details_sent',
    targetTable: 'events',
    targetId: eventId,
    eventId,
    note:
      `${result.sent} registrant${result.sent === 1 ? '' : 's'} ` +
      `(${result.firstTime} first-time, ${result.resent} link-changed)`,
  });

  return ok(result);
}

/**
 * Cancels one event date (0054, step 3).
 *
 *   POST /admin/events/{eventId}/cancel   { reason }
 *
 * The shared logic — full refund of whatever was paid, void what wasn't, tell
 * everyone — lives in `event-cancellation.ts` so the facilitator's own cancel
 * (facilitator-portal.ts) cannot compute a different figure. This wrapper is
 * the admin authorization (already checked by `isAuthorizedAdmin` at the top
 * of the handler) and the audit row.
 */
async function cancelEventAsAdmin(
  eventId: string,
  body: Record<string, unknown>,
  actor: AuditActor,
): Promise<APIGatewayProxyResultV2> {
  const reason = String(body.reason ?? '').trim().slice(0, 500);
  if (!reason) return badRequest('Say why the date is being cancelled — registrants see this.');

  const supabase = await getSupabase();
  const result = await cancelEventDate(supabase, null, eventId, reason, 'admin');
  if (!result) return notFound('Event not found, or already cancelled');

  await recordAudit(actor, {
    action: 'event.cancelled',
    targetTable: 'events',
    targetId: eventId,
    eventId,
    amountCentavos: result.refundTotalCentavos || null,
    currency: result.currency,
    after: {
      registrations_cancelled: result.registrationsCancelled,
      refunds_owed: result.refundsOwed,
    },
    note: reason,
  });

  return ok(result);
}

async function roster(eventId: string): Promise<APIGatewayProxyResultV2> {
  const built = await buildRoster(await getSupabase(), eventId);
  if (!built) return notFound('Event not found');
  // buildRoster is shared with the facilitator's roster, which must not see
  // where reminders were addressed, so the admin view adds them here.
  const byRegistration = new Map(
    built.registrations.map((r) => [String(r.id), (r.charges ?? []) as ChargeRow[]]),
  );
  await attachReminders(await getSupabase(), byRegistration);
  return ok(built);
}

/**
 * The cross-event attention queue.
 *
 * Defaults to everything needing a human: a flagged registration, an overdue
 * payment, or a cancellation someone asked for and nobody has answered. That
 * default is the whole point of the screen — a list of every registration ever
 * is a report, not a queue.
 */
async function queue(query: Record<string, string | undefined>): Promise<APIGatewayProxyResultV2> {
  const supabase = await getSupabase();
  const now = new Date();

  // The embed is for display only (the refund queue below wants to show which
  // event a refund belongs to without a second round trip) — every filter in
  // this function still runs against the plain columns above it.
  let builder = supabase.from('event_registrations').select(`${REGISTRATION_COLUMNS}, events(title, starts_at, ends_at, location)`);

  if (query.eventId) builder = builder.eq('event_id', query.eventId);
  if (query.status) builder = builder.eq('status', query.status);

  const { data, error } = await builder
    .order('created_at', { ascending: false })
    .limit(500)
    .returns<RegistrationRow[]>();
  if (error) throw error;

  const rows = data ?? [];
  const byRegistration = await chargesFor(supabase, rows.map((r) => r.id));
  await attachReminders(supabase, byRegistration);
  let decorated = rows.map((r) => decorate(r, byRegistration.get(r.id) ?? [], now));

  // Unanswered cancellation requests only — a narrower queue than `flagged`,
  // for working through decisions rather than everything needing attention.
  if (query.cancelRequests === '1') {
    decorated = decorated.filter(
      (r) => r.cancellation_requested_at !== null && r.cancellation_decided_at === null,
    );
  } else if (query.refundsClosed === '1') {
    // Closed as "No refund needed" (0081): kept for the audit trail.
    decorated = decorated.filter((r) => r.refund_closed_at != null);
  } else if (query.refundsOwed === '1') {
    // Owed and not yet sent (0016's own predicate, mirrored here rather than
    // pushed into the query builder above — `queue()` already decorates in
    // memory for `flagged`, and a second in-memory filter costs nothing extra
    // against the same 500-row cap). Generalizes PayoutsTab's class refund
    // queue to events: a date cancelled under 0054 lands here the same way a
    // cancelled class seat lands in `adminListClassRegistrations`.
    decorated = decorated.filter((r) => Number(r.refund_centavos ?? 0) > 0 && r.refunded_at === null);
  } else if (query.flagged === '1') {
    decorated = decorated.filter(
      (r) =>
        r.flagged_at !== null ||
        Number(r.overdueCount ?? 0) > 0 ||
        (r.cancellation_requested_at !== null && r.cancellation_decided_at === null),
    );
  }

  return ok({ registrations: decorated });
}

async function registrationDetail(registrationId: string): Promise<APIGatewayProxyResultV2> {
  const supabase = await getSupabase();
  const now = new Date();

  const { data, error } = await supabase
    .from('event_registrations')
    .select(`${REGISTRATION_COLUMNS}, events(title, starts_at, ends_at, location)`)
    .eq('id', registrationId)
    .maybeSingle<RegistrationRow>();
  if (error) throw error;
  if (!data) return notFound('Registration not found');

  const byRegistration = await chargesFor(supabase, [registrationId]);
  await attachReminders(supabase, byRegistration);

  // The trail for this registration, so a money question is answerable without
  // leaving the row it is about.
  const { data: audit } = await supabase
    .from('admin_audit_log')
    .select('id, actor_source, actor_label, source_ip, action, amount_centavos, currency, note, before, after, created_at')
    .eq('target_id', registrationId)
    .order('created_at', { ascending: false })
    .limit(50);

  return ok({
    registration: decorate(data, byRegistration.get(registrationId) ?? [], now),
    audit: audit ?? [],
    transfers: await transfersFor(supabase, 'event', registrationId),
  });
}

/**
 * Every registration across every event in one CSV (Canny: "Registration Bulk
 * Download"). One row per registration with the event's title and date, so it
 * can be sorted or pivoted in a spreadsheet. Live registrations only unless
 * ?all=1, which adds cancelled/expired ones with their status. ?from/?to
 * (YYYY-MM-DD) filter by the event's start date.
 *
 * Personal-detail columns are the union across events; a column an event did
 * not ask for is blank. Audited like the per-event roster.
 */
async function allRegistrationsCsv(
  q: Record<string, string | undefined>,
  actor: AuditActor,
): Promise<APIGatewayProxyResultV2> {
  const supabase = await getSupabase();
  const now = new Date();
  const PAGE = 1000;
  type Row = RegistrationRow & {
    events: { title: string; starts_at: string | null } | null;
    created_at: string;
    discount_centavos: number | null;
    promo_codes: { code: string } | null;
  };
  const rows: Row[] = [];
  for (let from = 0; ; from += PAGE) {
    let b = supabase
      .from('event_registrations')
      .select(`${REGISTRATION_COLUMNS}, discount_centavos, promo_codes(code), events!inner(title, starts_at)`)
      .order('created_at', { ascending: true })
      .range(from, from + PAGE - 1);
    if (q.all !== '1') b = b.in('status', LIVE);
    if (q.from) b = b.gte('events.starts_at', `${q.from}T00:00:00+08:00`);
    if (q.to) b = b.lte('events.starts_at', `${q.to}T23:59:59+08:00`);
    const { data, error } = await b.returns<Row[]>();
    if (error) throw error;
    rows.push(...(data ?? []));
    if ((data ?? []).length < PAGE) break;
  }

  // Charges in chunks: a single IN of hundreds of UUIDs overflows the URL.
  const byRegistration = new Map<string, Awaited<ReturnType<typeof chargesFor>> extends Map<string, infer V> ? V : never>();
  for (let i = 0; i < rows.length; i += 150) {
    const part = await chargesFor(supabase, rows.slice(i, i + 150).map((r) => r.id));
    for (const [k, v] of part) byRegistration.set(k, v);
  }

  const detailKeys = [
    ...new Set(rows.flatMap((r) => Object.keys((r.registrant_details ?? {}) as Record<string, string>))),
  ].sort();
  const manila = (iso: string | null | undefined) =>
    iso ? new Date(iso).toLocaleString('en-PH', { timeZone: 'Asia/Manila', dateStyle: 'medium', timeStyle: 'short' }) : '';

  const header = [
    'Event', 'Event date', 'Registered', 'Seat', 'Name', 'Email', 'Phone', 'Status', 'Plan', 'Buddy of',
    'Promo code', 'Original price', 'Discount', 'Paid', 'Outstanding',
    ...detailKeys.map((k) => k.replace(/_/g, ' ')),
  ];
  const lines = rows.map((r) => {
    const charges = byRegistration.get(r.id) ?? [];
    const details = (r.registrant_details ?? {}) as Record<string, string>;
    return [
      r.events?.title ?? '',
      manila(r.events?.starts_at),
      manila(r.created_at),
      r.seat_no,
      r.registrant_name,
      r.registrant_email,
      r.registrant_phone ?? '',
      r.status,
      r.plan_name,
      buddyOf(r, rows),
      ...promoCells(r),
      (paidCentavos(charges) / 100).toFixed(2),
      (outstandingCentavos(charges) / 100).toFixed(2),
      ...detailKeys.map((k) => details[k] ?? ''),
    ];
  });

  await recordAudit(actor, {
    action: 'registrations.exported',
    targetTable: 'event_registrations',
    note: `${rows.length} registration${rows.length === 1 ? '' : 's'} across all events${q.all === '1' ? ' (incl. cancelled)' : ''}`,
  });

  const stamp = now.toISOString().slice(0, 10);
  return csvResponse(`hilom-registrations-${stamp}.csv`, header, lines);
}

/**
 * The roster as CSV, for the venue.
 *
 * Builds its own response object because `json()` in http.ts hard-codes
 * `Content-Type: application/json` — do not "tidy" this back into ok().
 *
 * The export is audited: this file carries dietary requirements, medical notes
 * and emergency contacts, and a record that it left the system is the only
 * trace that a PII export happened at all.
 */
/** Promo code, original price and discount columns (0062/0080). */
function promoCells(r: {
  total_centavos: number;
  discount_centavos?: number | null;
  promo_codes?: { code: string } | null;
}): string[] {
  const discount = r.discount_centavos ?? 0;
  return [
    r.promo_codes?.code ?? (discount > 0 ? '(deleted code)' : ''),
    ((r.total_centavos + discount) / 100).toFixed(2),
    (discount / 100).toFixed(2),
  ];
}

/** Buddy rate (0078): the buyer's name on a partner's row, so pairs stay visible. */
function buddyOf(r: object, rows: { id: string; registrant_name: string }[]): string {
  const leadId = (r as { covered_by_registration_id?: string | null }).covered_by_registration_id;
  const lead = leadId ? rows.find((x) => x.id === leadId) : null;
  return lead ? lead.registrant_name : '';
}

async function rosterCsv(eventId: string, actor: AuditActor): Promise<APIGatewayProxyResultV2> {
  const supabase = await getSupabase();
  const now = new Date();

  const { data: eventRow } = await supabase
    .from('events')
    .select('id, title, capacity, currency, starts_at')
    .eq('id', eventId)
    .maybeSingle<EventRow>();
  if (!eventRow) return notFound('Event not found');

  const { data: registrations, error } = await supabase
    .from('event_registrations')
    .select(`${REGISTRATION_COLUMNS}, discount_centavos, promo_codes(code)`)
    .eq('event_id', eventId)
    .in('status', LIVE)
    .order('seat_no', { ascending: true })
    .returns<(RegistrationRow & { discount_centavos: number | null; promo_codes: { code: string } | null })[]>();
  if (error) throw error;

  const rows = registrations ?? [];
  const byRegistration = await chargesFor(supabase, rows.map((r) => r.id));

  const detailKeys = [
    ...new Set(rows.flatMap((r) => Object.keys((r.registrant_details ?? {}) as Record<string, string>))),
  ].sort();

  const header = [
    'Seat', 'Name', 'Email', 'Phone', 'Status', 'Plan', 'Buddy of',
    'Promo code', 'Original price', 'Discount', 'Paid', 'Outstanding',
    ...detailKeys.map((k) => k.replace(/_/g, ' ')),
  ];

  const lines = rows.map((r) => {
    const charges = byRegistration.get(r.id) ?? [];
    const details = (r.registrant_details ?? {}) as Record<string, string>;
    return [
      r.seat_no,
      r.registrant_name,
      r.registrant_email,
      r.registrant_phone ?? '',
      r.status,
      r.plan_name,
      buddyOf(r, rows),
      ...promoCells(r),
      (paidCentavos(charges) / 100).toFixed(2),
      (outstandingCentavos(charges) / 100).toFixed(2),
      ...detailKeys.map((k) => details[k] ?? ''),
    ];
  });

  await recordAudit(actor, {
    action: 'event.roster_exported',
    targetTable: 'events',
    targetId: eventId,
    eventId,
    note: `${rows.length} attendee${rows.length === 1 ? '' : 's'}, including ${detailKeys.length} personal-detail column${detailKeys.length === 1 ? '' : 's'}`,
  });

  const stamp = now.toISOString().slice(0, 10);
  return csvResponse(`${csvSlug(String(eventRow.title))}-roster-${stamp}.csv`, header, lines);
}

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

/** Loads a registration and one of its charges, or the 404 to return. */
async function loadCharge(
  supabase: SupabaseClient,
  registrationId: string,
  chargeId: string,
): Promise<{ registration: RegistrationRow; charge: ChargeRow } | null> {
  const { data: registration, error } = await supabase
    .from('event_registrations')
    .select(REGISTRATION_COLUMNS)
    .eq('id', registrationId)
    .maybeSingle<RegistrationRow>();
  if (error) throw error;
  if (!registration) return null;

  const { data: charge, error: chargeError } = await supabase
    .from('registration_charges')
    .select(CHARGE_COLUMNS)
    // Scoped to the registration in the path, so a charge id from a different
    // registration cannot be acted on by guessing the pair.
    .eq('registration_id', registrationId)
    .eq('id', chargeId)
    .maybeSingle<ChargeRow>();
  if (chargeError) throw chargeError;
  if (!charge) return null;

  return { registration, charge };
}

/**
 * Records a payment that arrived outside PayMongo — a bank transfer, GCash, or
 * cash on the day.
 *
 * Routed through applyChargePayment rather than writing the row here, so the
 * registrant gets the same receipt and the same confirmation they would have
 * had online, and the deposit still confirms the place.
 */
async function markPaid(
  registrationId: string,
  chargeId: string,
  body: Record<string, unknown>,
  actor: AuditActor,
): Promise<APIGatewayProxyResultV2> {
  const supabase = await getSupabase();

  const method = String(body.method ?? '').trim().slice(0, 40);
  const reference = String(body.reference ?? '').trim().slice(0, 200);
  if (!method) return badRequest('How was it paid? (bank transfer, GCash, cash…)');
  if (!reference) {
    // Insisted on, not optional: an offline payment with no reference cannot be
    // matched against a bank statement later, which is the entire reason for
    // recording it here rather than in someone's inbox.
    return badRequest('A reference is required — the bank reference, receipt number, or similar.');
  }

  const paidAtRaw = body.paidAt ? new Date(String(body.paidAt)) : null;
  if (paidAtRaw && Number.isNaN(paidAtRaw.getTime())) return badRequest('That payment date is not valid.');

  const loaded = await loadCharge(supabase, registrationId, chargeId);
  if (!loaded) return notFound('Registration or payment not found');
  const { charge } = loaded;

  if (charge.status === 'paid') return conflict('That payment is already recorded as paid.');
  if (!isOutstanding(charge.status)) return conflict('That payment is no longer due.');

  const result = await applyChargePayment(chargeId, undefined, {
    method,
    reference,
    ...(paidAtRaw ? { paidAt: paidAtRaw.toISOString() } : {}),
  });

  await recordAudit(actor, {
    action: 'charge.mark_paid_offline',
    targetTable: 'registration_charges',
    targetId: registrationId,
    eventId: loaded.registration.event_id,
    amountCentavos: charge.amount_centavos,
    currency: charge.currency,
    before: { status: charge.status },
    after: { status: 'paid', method, reference },
    note: `${charge.label} received by ${method}`,
  });

  return ok({ chargeId, status: result.status, registrationConfirmed: result.registrationConfirmed });
}

/**
 * Settles a charge without money: forgiven, or cancelled as a duplicate.
 *
 * One function for both because the mechanics are identical and only the word
 * differs — and the word matters, which is why they stay separate values in
 * the enum. A waiver is money the business chose not to collect; a void is a
 * charge that should not have existed. Reporting them as one number would hide
 * the first inside the second.
 */
async function settleWithout(
  registrationId: string,
  chargeId: string,
  body: Record<string, unknown>,
  actor: AuditActor,
  outcome: 'waived' | 'void',
): Promise<APIGatewayProxyResultV2> {
  const supabase = await getSupabase();

  const reason = String(body.reason ?? '').trim().slice(0, 500);
  if (!reason) return badRequest('Why? A short reason is recorded against this.');

  const loaded = await loadCharge(supabase, registrationId, chargeId);
  if (!loaded) return notFound('Registration or payment not found');
  const { charge } = loaded;

  if (charge.status === 'paid') return conflict('That payment has already been made.');
  if (!isOutstanding(charge.status)) return conflict('That payment is no longer due.');

  const { data: claimed, error } = await supabase
    .from('registration_charges')
    .update({
      status: outcome,
      voided_at: new Date().toISOString(),
      void_reason: reason,
      flagged_at: null,
    })
    .eq('id', chargeId)
    // Compare-and-set: a payment that landed between the read above and this
    // write must win, not be overwritten by a waiver.
    .in('status', ['scheduled', 'awaiting_payment'])
    .select('id')
    .maybeSingle<{ id: string }>();
  if (error) throw error;
  if (!claimed) return conflict('That payment changed while you were working — reload and try again.');

  await recordAudit(actor, {
    action: outcome === 'waived' ? 'charge.waive' : 'charge.void',
    targetTable: 'registration_charges',
    targetId: registrationId,
    eventId: loaded.registration.event_id,
    // A waiver is money forgiven and belongs in the money view; a void is a
    // correction to a charge that should not have been there, and counting it
    // as forgiven revenue would be wrong.
    ...(outcome === 'waived'
      ? { amountCentavos: charge.amount_centavos, currency: charge.currency }
      : {}),
    before: { status: charge.status },
    after: { status: outcome },
    note: `${charge.label}: ${reason}`,
  });

  return ok({ chargeId, status: outcome });
}

/** The deposit charge's amount, or 0 if one is somehow absent. */
function depositCentavosOf(charges: ChargeRow[]): number {
  return charges.find((c) => c.is_deposit)?.amount_centavos ?? 0;
}

/** `nonRecoverableCentavos` from a query string or body: 0 default, or 'invalid'. */
function parseNonRecoverable(raw: unknown): number | 'invalid' {
  if (raw === undefined || raw === null || raw === '') return 0;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : 'invalid';
}

/**
 * `GET /admin/registrations/{id}/refund-assessment[?nonRecoverableCentavos=]`
 *
 * The Participant Agreement §III position for cancelling this registration
 * right now, so the admin screen starts from the contract rather than a blank
 * prompt. Read-only — `cancel` recomputes it server-side and never trusts a
 * number the client sends for this.
 */
async function refundAssessment(
  registrationId: string,
  query: Record<string, string | undefined>,
): Promise<APIGatewayProxyResultV2> {
  const nonRecoverable = parseNonRecoverable(query.nonRecoverableCentavos);
  if (nonRecoverable === 'invalid') {
    return badRequest('nonRecoverableCentavos must be a whole number of centavos.');
  }

  const supabase = await getSupabase();
  const { data: registration, error } = await supabase
    .from('event_registrations')
    .select('id, currency, status, event_id, events(starts_at)')
    .eq('id', registrationId)
    .maybeSingle<{
      id: string;
      currency: string;
      status: string;
      event_id: string;
      events: { starts_at: string } | null;
    }>();
  if (error) throw error;
  if (!registration || !registration.events) return notFound('Registration not found');

  const charges = (await chargesFor(supabase, [registrationId])).get(registrationId) ?? [];

  const assessment = assessRefund({
    eventStartsAt: registration.events.starts_at,
    now: new Date(),
    paidCentavos: paidCentavos(charges),
    depositCentavos: depositCentavosOf(charges),
    nonRecoverableCentavos: nonRecoverable,
    currency: registration.currency,
  });

  return ok({ registrationId, status: registration.status, assessment });
}

/**
 * Cancels a place and frees the seat.
 *
 * The refund is *recorded*, never executed — consistent with the standing
 * "manual revoke, no automation" rule and with how booking refunds work.
 *
 * The starting number, though, is no longer a guess: `assessRefund` applies
 * Participant Agreement §III (see event-ticketing.ts). When the caller sends
 * no `refundCentavos`, the tier's figure is used; when they send one, it wins
 * and the divergence from the tier is written to the audit trail and the
 * registration's notes. A tier-2 cancellation also produces a *credit* toward
 * a future retreat — recorded in the notes and told to the registrant, but
 * with no redemption mechanism yet, so a human still arranges it.
 */
async function cancel(
  registrationId: string,
  body: Record<string, unknown>,
  actor: AuditActor,
): Promise<APIGatewayProxyResultV2> {
  const supabase = await getSupabase();

  const reason = String(body.reason ?? '').trim().slice(0, 500);
  const refundRaw = body.refundCentavos;
  const refundOverride =
    refundRaw === undefined || refundRaw === null || refundRaw === '' ? null : Number(refundRaw);
  if (refundOverride !== null && (!Number.isInteger(refundOverride) || refundOverride < 0)) {
    return badRequest('A refund must be a whole number of centavos, or left blank.');
  }
  const nonRecoverable = parseNonRecoverable(body.nonRecoverableCentavos);
  if (nonRecoverable === 'invalid') {
    return badRequest('nonRecoverableCentavos must be a whole number of centavos, or left blank.');
  }

  const { data: registration, error } = await supabase
    .from('event_registrations')
    .select(`${REGISTRATION_COLUMNS}, events(title, starts_at, ends_at, location, venue_details, format)`)
    .eq('id', registrationId)
    .maybeSingle<RegistrationRow & { events: Record<string, unknown> | null }>();
  if (error) throw error;
  if (!registration) return notFound('Registration not found');
  if (registration.status === 'cancelled') return conflict('That registration is already cancelled.');

  const nowDate = new Date();
  const now = nowDate.toISOString();

  // Fetched before the update: only outstanding charges are about to change,
  // and the assessment is a function of the *paid* ones, which do not.
  const charges = (await chargesFor(supabase, [registrationId])).get(registrationId) ?? [];

  const eventStartsAt = (registration.events?.starts_at as string | undefined) ?? null;
  const assessment: RefundAssessment | null = eventStartsAt
    ? assessRefund({
        eventStartsAt,
        now: nowDate,
        paidCentavos: paidCentavos(charges),
        depositCentavos: depositCentavosOf(charges),
        nonRecoverableCentavos: nonRecoverable,
        currency: registration.currency,
      })
    : null;

  const refundCentavos = refundOverride ?? assessment?.refundCentavos ?? null;
  const creditCentavos = assessment?.creditCentavos ?? 0;

  // A note is worth keeping only when something still needs a human: a credit
  // to arrange, or an override to explain. A tier-matching cash refund is
  // already fully described by the audit row.
  const overridden =
    assessment !== null && refundOverride !== null && refundOverride !== assessment.refundCentavos;
  const noteParts: string[] = [];
  if (assessment) noteParts.push(`§III ${assessment.tier}: ${assessment.summary}`);
  if (creditCentavos > 0) noteParts.push('Retreat credit to arrange manually.');
  if (overridden) {
    noteParts.push(`Refund set to ${refundCentavos} (tier suggested ${assessment!.refundCentavos}).`);
  }
  const priorNotes = typeof registration.admin_notes === 'string' ? registration.admin_notes : '';
  const adminNotes =
    creditCentavos > 0 || overridden
      ? [priorNotes, `[${now.slice(0, 10)}] ${noteParts.join(' ')}`].filter(Boolean).join('\n')
      : (priorNotes || null);

  const { data: claimed, error: updateError } = await supabase
    .from('event_registrations')
    .update({
      status: 'cancelled',
      cancelled_at: now,
      cancelled_by: 'admin',
      cancellation_reason: reason || null,
      cancellation_decided_at: registration.cancellation_requested_at ? now : null,
      cancellation_decision: registration.cancellation_requested_at ? 'approved' : null,
      refund_centavos: refundCentavos,
      admin_notes: adminNotes,
      hold_expires_at: null,
      flagged_at: null,
      flag_reason: null,
    })
    .eq('id', registrationId)
    .neq('status', 'cancelled')
    .select('id')
    .maybeSingle<{ id: string }>();
  if (updateError) throw updateError;
  if (!claimed) return conflict('That registration changed while you were working — reload and try again.');

  // Nothing further is owed on a place nobody holds. Paid charges are left
  // exactly as they are: that money was received, and erasing the record of it
  // is not the same as returning it.
  await supabase
    .from('registration_charges')
    .update({ status: 'void', voided_at: now, void_reason: 'registration cancelled', flagged_at: null })
    .eq('registration_id', registrationId)
    .in('status', ['scheduled', 'awaiting_payment']);

  await recordAudit(actor, {
    action: 'registration.cancel',
    targetTable: 'event_registrations',
    targetId: registrationId,
    eventId: registration.event_id,
    ...(refundCentavos ? { amountCentavos: refundCentavos, currency: registration.currency } : {}),
    before: { status: registration.status, seat_no: registration.seat_no },
    after: {
      status: 'cancelled',
      refund_centavos: refundCentavos,
      ...(assessment
        ? {
            refund_tier: assessment.tier,
            refund_credit_centavos: creditCentavos,
            refund_tier_suggested_centavos: assessment.refundCentavos,
          }
        : {}),
    },
    note: reason || null,
  });

  const ev = registration.events;
  if (ev) {
    await sendRegistrationCancelled({
      registrationId,
      buyerEmail: registration.buyer_email,
      registrantName: registration.registrant_name,
      event: ev as never,
      registration: registration as never,
      charges: charges as never,
      refundCentavos,
      creditCentavos: creditCentavos || null,
      reason: reason || null,
    });
  }

  return ok({
    registrationId,
    status: 'cancelled',
    seatFreed: registration.seat_no,
    refundCentavos,
    ...(assessment ? { assessment } : {}),
  });
}

/**
 * Emails a registrant about an outstanding payment.
 *
 * Carries no PayMongo link on purpose — see sendPaymentNudge. This is the
 * "have you seen this?" that comes before any harder conversation, and it is
 * audited without an amount because nothing moved.
 */
async function nudge(
  registrationId: string,
  body: Record<string, unknown>,
  actor: AuditActor,
): Promise<APIGatewayProxyResultV2> {
  const supabase = await getSupabase();

  const { data: registration, error } = await supabase
    .from('event_registrations')
    .select(`${REGISTRATION_COLUMNS}, events(title, starts_at, ends_at, location, venue_details, format)`)
    .eq('id', registrationId)
    .maybeSingle<RegistrationRow & { events: Record<string, unknown> | null }>();
  if (error) throw error;
  if (!registration) return notFound('Registration not found');
  if (registration.status === 'cancelled') return conflict('That registration is cancelled.');

  const charges = (await chargesFor(supabase, [registrationId])).get(registrationId) ?? [];
  if (outstandingCentavos(charges) === 0) return conflict('There is nothing outstanding to chase.');
  if (!registration.events) return conflict('That event is missing.');

  const note = String(body.note ?? '').trim().slice(0, 500) || null;

  await sendPaymentNudge({
    registrationId,
    buyerEmail: registration.buyer_email,
    registrantName: registration.registrant_name,
    event: registration.events as never,
    registration: registration as never,
    charges: charges as never,
    note,
  });

  await recordAudit(actor, {
    action: 'registration.nudged',
    targetTable: 'event_registrations',
    targetId: registrationId,
    eventId: registration.event_id,
    note: note ?? 'payment reminder sent',
  });

  return ok({ registrationId, sent: true });
}

// ---------------------------------------------------------------------------

async function auditLog(query: Record<string, string | undefined>): Promise<APIGatewayProxyResultV2> {
  const supabase = await getSupabase();

  let builder = supabase
    .from('admin_audit_log')
    .select(
      'id, actor_source, actor_label, actor_sub, source_ip, action, target_table, target_id, ' +
        'event_id, amount_centavos, currency, before, after, note, created_at',
    );

  if (query.eventId) builder = builder.eq('event_id', query.eventId);
  if (query.targetId) builder = builder.eq('target_id', query.targetId);
  if (query.action) builder = builder.eq('action', query.action);
  // Inclusive on both ends: `to` is a date picker's last day, and a caller
  // expects that whole day's rows, not everything strictly before midnight.
  if (query.from) builder = builder.gte('created_at', query.from);
  if (query.to) builder = builder.lte('created_at', query.to);
  // The money view: everything that moved a number, which is the subset anyone
  // reconciling actually wants.
  if (query.money === '1') builder = builder.not('amount_centavos', 'is', null);

  const limit = Math.min(500, Math.max(1, Number(query.limit ?? 100) || 100));

  const { data, error } = await builder.order('created_at', { ascending: false }).limit(limit);
  if (error) throw error;

  return ok({ entries: data ?? [] });
}

// ---------------------------------------------------------------------------
// The cancellation lifecycle
// ---------------------------------------------------------------------------

/**
 * Answers a registrant's own cancellation request — yes or no.
 *
 * Approving delegates to `cancel`, which is the single place a place is ever
 * given up: one path to "cancelled" means the seat is freed, the schedule
 * voided, the refund recorded and the email sent identically whether an admin
 * initiated it or a registrant asked for it.
 *
 * Declining is the branch that did not exist before this. It stamps the
 * decision and leaves everything else exactly as it was — the place stays
 * held, the schedule stays due — and it takes the request out of the admin
 * queue, because an answered request is answered whichever way it went.
 */
async function cancellationDecision(
  registrationId: string,
  body: Record<string, unknown>,
  actor: AuditActor,
): Promise<APIGatewayProxyResultV2> {
  const decision = String(body.decision ?? '');
  if (decision !== 'approved' && decision !== 'declined') {
    return badRequest("Decision must be either 'approved' or 'declined'.");
  }

  const supabase = await getSupabase();

  const { data: registration, error } = await supabase
    .from('event_registrations')
    .select(`${REGISTRATION_COLUMNS}, events(title, starts_at, ends_at, location, venue_details, format)`)
    .eq('id', registrationId)
    .maybeSingle<RegistrationRow & { events: Record<string, unknown> | null }>();
  if (error) throw error;
  if (!registration) return notFound('Registration not found');

  if (!registration.cancellation_requested_at) {
    return conflict(
      'Nobody has asked to cancel this registration. Use "Cancel this place" if you need to cancel it anyway.',
    );
  }
  if (registration.cancellation_decided_at) {
    return conflict('That request has already been answered.');
  }

  if (decision === 'approved') {
    // The one path to cancelled. `cancel` already stamps decided_at and
    // decision='approved' when a request is outstanding.
    return await cancel(registrationId, body, actor);
  }

  const reason = String(body.reason ?? '').trim().slice(0, 500);
  const now = new Date().toISOString();

  const { data: claimed, error: updateError } = await supabase
    .from('event_registrations')
    .update({ cancellation_decided_at: now, cancellation_decision: 'declined' })
    .eq('id', registrationId)
    // Compare-and-set: a concurrent approval must win rather than be
    // overwritten by a decline arriving a moment later.
    .is('cancellation_decided_at', null)
    .select('id')
    .maybeSingle<{ id: string }>();
  if (updateError) throw updateError;
  if (!claimed) return conflict('That request was answered while you were working — reload and try again.');

  await recordAudit(actor, {
    action: 'registration.cancellation_declined',
    targetTable: 'event_registrations',
    targetId: registrationId,
    eventId: registration.event_id,
    before: { cancellation_requested_at: registration.cancellation_requested_at },
    after: { cancellation_decision: 'declined' },
    note: reason || null,
  });

  const ev = registration.events as { title?: string } | null;
  if (ev?.title) {
    await sendCancellationDeclined({
      to: registration.buyer_email,
      registrantName: registration.registrant_name,
      eventTitle: ev.title,
      reason: reason || null,
    }).catch((err) => console.error('[adminRegistrations] decline email failed', err));
  }

  return ok({ registrationId, decision: 'declined' });
}

/**
 * Records that a refund has actually been sent.
 *
 * Deliberately separate from deciding the amount. `refund_centavos` is what
 * someone judged was owed; `refunded_at` is the fact that money moved, and
 * only a human moving it can assert that. Keeping them apart is what makes
 * "refunds still to send" answerable at all — the admin money view reads
 * exactly that gap.
 *
 * A reference is required for the same reason an offline payment needs one:
 * without it, this is unmatchable against a bank statement later.
 */
async function refundSent(
  registrationId: string,
  body: Record<string, unknown>,
  actor: AuditActor,
): Promise<APIGatewayProxyResultV2> {
  const reference = String(body.reference ?? '').trim().slice(0, 200);
  if (!reference) {
    return badRequest('A reference is required — the bank reference or transfer id.');
  }

  const supabase = await getSupabase();

  const { data: registration, error } = await supabase
    .from('event_registrations')
    .select(REGISTRATION_COLUMNS)
    .eq('id', registrationId)
    .maybeSingle<RegistrationRow>();
  if (error) throw error;
  if (!registration) return notFound('Registration not found');

  if (!registration.refund_centavos || registration.refund_centavos <= 0) {
    return conflict('No refund is recorded against this registration.');
  }
  if (registration.refunded_at) {
    return conflict('That refund is already marked as sent.');
  }

  const { data: claimed, error: updateError } = await supabase
    .from('event_registrations')
    .update({ refunded_at: new Date().toISOString(), refund_reference: reference })
    .eq('id', registrationId)
    .is('refunded_at', null)
    .select('id')
    .maybeSingle<{ id: string }>();
  if (updateError) throw updateError;
  if (!claimed) return conflict('That refund was marked sent while you were working — reload and try again.');

  await recordAudit(actor, {
    action: 'registration.refund_sent',
    targetTable: 'event_registrations',
    targetId: registrationId,
    eventId: registration.event_id,
    amountCentavos: registration.refund_centavos,
    currency: registration.currency,
    after: { refund_reference: reference },
    note: `refund of ${registration.refund_centavos} sent, ref ${reference}`,
  });

  return ok({ registrationId, refundedAt: new Date().toISOString(), reference });
}

/**
 * Changes what a registration costs, after the fact.
 *
 * **A paid charge is never touched.** Money that arrived is a fact; an
 * override changes only what is still owed. So: everything outstanding is
 * voided, and the difference between the new total and what has already been
 * paid becomes a single new charge.
 *
 * The awkward case is an override *below* what someone has already paid. That
 * is an overpayment, and this does not try to be clever about it — it records
 * the difference as a refund owed and leaves it in the admin's refunds queue,
 * where a human decides what actually happens. Silently voiding the excess
 * would lose the fact that Hilom is holding money it no longer has a claim to.
 */
async function priceOverride(
  registrationId: string,
  body: Record<string, unknown>,
  actor: AuditActor,
): Promise<APIGatewayProxyResultV2> {
  const totalRaw = body.totalCentavos;
  const newTotal = Number(totalRaw);
  if (!Number.isInteger(newTotal) || newTotal < 0) {
    return badRequest('The new total must be a whole number of centavos.');
  }
  const reason = String(body.reason ?? '').trim().slice(0, 500);
  if (!reason) return badRequest('Why is the price changing? A short reason is recorded against this.');

  const supabase = await getSupabase();

  const { data: registration, error } = await supabase
    .from('event_registrations')
    .select(REGISTRATION_COLUMNS)
    .eq('id', registrationId)
    .maybeSingle<RegistrationRow>();
  if (error) throw error;
  if (!registration) return notFound('Registration not found');
  if (registration.status === 'cancelled') return conflict('That registration is cancelled.');

  const charges = (await chargesFor(supabase, [registrationId])).get(registrationId) ?? [];
  const paid = paidCentavos(charges);
  const outstanding = charges.filter((c) => isOutstanding(c.status));
  const now = new Date().toISOString();

  // The latest date anything was already due, so a reissued balance does not
  // silently become due sooner than what it replaced.
  const latestDue = outstanding.reduce<string | null>(
    (acc, c) => (acc === null || Date.parse(c.due_at) > Date.parse(acc) ? c.due_at : acc),
    null,
  );

  if (outstanding.length > 0) {
    const { error: voidError } = await supabase
      .from('registration_charges')
      .update({ status: 'void', voided_at: now, void_reason: `price changed: ${reason}`, flagged_at: null })
      .eq('registration_id', registrationId)
      .in('status', ['scheduled', 'awaiting_payment']);
    if (voidError) throw voidError;
  }

  const remaining = newTotal - paid;
  let reissuedChargeId: string | null = null;
  let overpaidCentavos = 0;

  if (remaining > 0) {
    const maxSeq = charges.reduce((acc, c) => Math.max(acc, c.seq), 0);
    const { data: reissued, error: insertError } = await supabase
      .from('registration_charges')
      .insert({
        registration_id: registrationId,
        event_id: registration.event_id,
        seq: maxSeq + 1,
        label: 'Adjusted balance',
        is_deposit: false,
        amount_centavos: remaining,
        currency: registration.currency,
        due_at: latestDue ?? now,
        status: 'scheduled',
      })
      .select('id')
      .maybeSingle<{ id: string }>();
    if (insertError) throw insertError;
    reissuedChargeId = reissued?.id ?? null;
  } else if (remaining < 0) {
    overpaidCentavos = -remaining;
  }

  const { error: regError } = await supabase
    .from('event_registrations')
    .update({
      total_centavos: newTotal,
      price_override_centavos: newTotal,
      price_override_reason: reason,
      // Added to whatever was already owed, not replacing it: an override
      // after a partial refund decision must not erase that decision.
      ...(overpaidCentavos > 0
        ? { refund_centavos: (registration.refund_centavos ?? 0) + overpaidCentavos }
        : {}),
    })
    .eq('id', registrationId);
  if (regError) throw regError;

  await recordAudit(actor, {
    action: 'registration.price_override',
    targetTable: 'event_registrations',
    targetId: registrationId,
    eventId: registration.event_id,
    amountCentavos: newTotal,
    currency: registration.currency,
    before: { total_centavos: registration.total_centavos, paid_centavos: paid },
    after: {
      total_centavos: newTotal,
      voided_charges: outstanding.length,
      reissued_centavos: remaining > 0 ? remaining : 0,
      overpaid_centavos: overpaidCentavos,
    },
    note: reason,
  });

  return ok({
    registrationId,
    totalCentavos: newTotal,
    paidCentavos: paid,
    reissuedChargeId,
    overpaidCentavos,
  });
}

// ---------------------------------------------------------------------------
// Event series review (0054)
// ---------------------------------------------------------------------------
//
// A series proposal is one decision spanning several `events` rows. Approving
// it is three things at once, all done here rather than by the admin visiting
// each date separately: set the revenue share, write the payment plan every
// date will sell against, and publish. Rejecting is one: say why, so
// `event_series.review_note` — shown verbatim on the facilitator's dashboard —
// is never empty.

interface SeriesRow {
  id: string;
  title: string;
  review_status: string;
  facilitator_id: string;
  proposed_price_centavos: number | null;
  proposed_capacity: number | null;
  facilitators?: {
    email: string;
    display_name: string;
    short_name: string | null;
    timezone: string;
    default_event_platform_fee_bps: number | null;
  } | null;
}

interface SeriesDateRow {
  id: string;
  starts_at: string;
  ends_at: string | null;
  currency: string;
}

const SERIES_COLUMNS =
  'id, facilitator_id, title, review_status, submitted_at, reviewed_at, review_note, ' +
  'proposed_price_centavos, proposed_capacity, platform_fee_bps, created_at, ' +
  // 0061. Pre-fills the review drawer's commission field.
  'facilitators:facilitator_id(email, display_name, short_name, timezone, default_event_platform_fee_bps)';

async function seriesQueue(): Promise<APIGatewayProxyResultV2> {
  const supabase = await getSupabase();
  const { data, error } = await supabase
    .from('event_series')
    .select(SERIES_COLUMNS)
    .order('submitted_at', { ascending: true, nullsFirst: false })
    .returns<SeriesRow[]>();
  if (error) throw error;
  return ok({ series: data ?? [] });
}

async function seriesDetail(seriesId: string): Promise<APIGatewayProxyResultV2> {
  const supabase = await getSupabase();
  const { data: series, error } = await supabase
    .from('event_series')
    .select(SERIES_COLUMNS)
    .eq('id', seriesId)
    .maybeSingle<SeriesRow>();
  if (error) throw error;
  if (!series) return notFound('Series not found');

  const { data: dates, error: datesError } = await supabase
    .from('events')
    .select('id, title, starts_at, ends_at, currency, status, review_status, capacity, platform_fee_bps')
    .eq('series_id', seriesId)
    .order('starts_at', { ascending: true });
  if (datesError) throw datesError;

  return ok({ series, dates: dates ?? [] });
}

/**
 * Approve or reject a series (0054), mirroring `review` in admin-events.ts at
 * the series level.
 *
 *   PUT /admin/event-series/{id}/review
 *   { decision: 'approve' | 'reject', note?, publish?,
 *     platform_fee_bps?, price_centavos?, capacity? }
 *
 * ## Approval writes money, not just a status
 *
 * A single event's review only ever flips `review_status` (and, with
 * `publish: true`, `status`) — its capacity and price were already set by an
 * admin when it was created. A series proposal has neither: the facilitator's
 * numbers in `proposed_price_centavos`/`proposed_capacity` are an ask, not a
 * plan (see 0055's comment on that column). So approving a series has to do
 * what creating a single admin event and configuring its ticketing would
 * otherwise take two screens to do — set capacity and `platform_fee_bps` on
 * every date, and write each one a "Full payment" plan — in the one step that
 * turns the proposal into something sellable.
 *
 * `platform_fee_bps` is required to approve. There is no default: 0055
 * deliberately gives events a null rate rather than falling back to the
 * facilitator's session commission, because an event is negotiated per
 * booking rather than inherited, and a silent default here would set a
 * revenue share nobody actually decided on.
 *
 * `price_centavos`/`capacity` are optional overrides — omitted, the
 * facilitator's own ask is used. Either can be zero-length omitted but not
 * absent-and-required: if neither the override nor the ask exists, there is
 * nothing to sell and the review is refused.
 */
async function seriesReview(
  event: APIGatewayProxyEventV2,
  seriesId: string,
  body: Record<string, unknown>,
  actor: AuditActor,
): Promise<APIGatewayProxyResultV2> {
  const decision = String(body.decision ?? '');
  if (decision !== 'approve' && decision !== 'reject') {
    return badRequest('decision must be either "approve" or "reject"');
  }

  const note = typeof body.note === 'string' ? body.note.trim().slice(0, 2000) : '';
  if (decision === 'reject' && !note) {
    return badRequest('Say why it was rejected — the facilitator sees this note.');
  }

  const supabase = await getSupabase();

  const { data: series, error: readError } = await supabase
    .from('event_series')
    .select(SERIES_COLUMNS)
    .eq('id', seriesId)
    .maybeSingle<SeriesRow>();
  if (readError) throw readError;
  if (!series) return notFound('Series not found');
  if (series.review_status === 'approved') return badRequest('This series has already been approved.');
  // Only a submitted series is reviewed. A draft may still be half-written
  // and a rejected one is waiting on the facilitator's changes.
  if (series.review_status !== 'submitted') {
    return badRequest('Only a series the facilitator has submitted can be reviewed.');
  }

  const { data: dates, error: datesError } = await supabase
    .from('events')
    .select('id, starts_at, ends_at, currency')
    .eq('series_id', seriesId)
    .order('starts_at', { ascending: true })
    .returns<SeriesDateRow[]>();
  if (datesError) throw datesError;
  // Only approval needs dates to price. A dateless proposal must still be
  // rejectable, or it sits in the review queue forever.
  if (decision === 'approve' && (!dates || dates.length === 0)) {
    return badRequest('This series has no dates — request changes so the facilitator can add them.');
  }

  const patch: Record<string, unknown> = {
    review_status: decision === 'approve' ? 'approved' : 'rejected',
    reviewed_at: new Date().toISOString(),
    review_note: note || null,
  };

  let platformFeeBps: number | null = null;
  let priceCentavos: number | null = null;
  let capacity: number | null = null;

  if (decision === 'approve') {
    platformFeeBps =
      body.platform_fee_bps !== undefined && body.platform_fee_bps !== null
        ? Number(body.platform_fee_bps)
        : null;
    if (platformFeeBps === null || !Number.isInteger(platformFeeBps) || platformFeeBps < 0 || platformFeeBps > 10_000) {
      return badRequest('Set a commission (0–10000 basis points) before approving.');
    }
    patch.platform_fee_bps = platformFeeBps;

    priceCentavos =
      body.price_centavos !== undefined && body.price_centavos !== null
        ? Number(body.price_centavos)
        : series.proposed_price_centavos;
    if (priceCentavos === null || !Number.isInteger(priceCentavos) || priceCentavos < 0) {
      return badRequest('Set a price before approving — the facilitator did not propose one.');
    }

    capacity =
      body.capacity !== undefined && body.capacity !== null ? Number(body.capacity) : series.proposed_capacity;
    if (capacity === null || !Number.isInteger(capacity) || capacity < 1) {
      return badRequest('Set a capacity before approving — the facilitator did not propose one.');
    }
  }

  // Plans are written first, while every date is still an unpublished draft.
  // Publishing first meant a plan failure left dates live with nothing to buy,
  // on a series already marked approved that could not be reviewed again. In
  // this order a failure changes nothing visible, and the review can be re-run
  // (replace_event_plans replaces rather than appends).
  if (decision === 'approve' && priceCentavos !== null) {
    const plans = validatePlans([
      {
        name: 'Full payment',
        kind: 'full',
        total_centavos: priceCentavos,
        currency: dates[0]?.currency || 'PHP',
        installments: [{ seq: 1, label: 'Full payment', amount_centavos: priceCentavos, is_deposit: true }],
      },
    ]);

    for (const date of dates) {
      const { error: planError } = await supabase.rpc('replace_event_plans', {
        p_event_id: date.id,
        p_plans: plans,
      });
      if (planError) throw planError;
    }
  }

  const eventsPatch: Record<string, unknown> = {
    review_status: patch.review_status,
    reviewed_at: patch.reviewed_at,
    review_note: patch.review_note,
  };
  if (decision === 'approve') {
    eventsPatch.ticketing_enabled = true;
    eventsPatch.capacity = capacity;
    eventsPatch.platform_fee_bps = platformFeeBps;
    if (body.publish === true) eventsPatch.status = 'published';
  } else {
    eventsPatch.status = 'draft';
  }

  const { error: eventsError } = await supabase.from('events').update(eventsPatch).eq('series_id', seriesId);
  if (eventsError) throw eventsError;

  // The series row last: until it reads approved, a failure above leaves the
  // review open to run again.
  const { data: updatedSeries, error: updateError } = await supabase
    .from('event_series')
    .update(patch)
    .eq('id', seriesId)
    .select(SERIES_COLUMNS)
    .maybeSingle<SeriesRow>();
  if (updateError) throw updateError;
  if (!updatedSeries) return notFound('Series not found');

  if (series.facilitators?.email) {
    await sendEventProposalDecision({
      to: series.facilitators.email,
      facilitatorName: series.facilitators.short_name || series.facilitators.display_name,
      eventTitle: series.title,
      approved: decision === 'approve',
      reviewNote: note || null,
      published: eventsPatch.status === 'published',
    }).catch((err: unknown) => {
      console.error('[adminRegistrations.seriesReview] decision email failed', { seriesId, err });
    });
  }

  await recordAudit(actor, {
    action: decision === 'approve' ? 'event_series.approved' : 'event_series.rejected',
    targetTable: 'event_series',
    targetId: seriesId,
    amountCentavos: decision === 'approve' ? priceCentavos : null,
    before: {
      review_status: series.review_status,
      proposed_price_centavos: series.proposed_price_centavos,
      proposed_capacity: series.proposed_capacity,
    },
    after: patch,
    note: decision === 'approve' ? `${dates.length} date(s) approved at ${platformFeeBps}bps` : note,
  });

  return ok({ series: updatedSeries, dateCount: dates.length });
}

/**
 *   DELETE /admin/event-series/{id}
 *
 * Permanently removes a series and its dates — for a duplicate or abandoned
 * proposal that "Request changes" would only bounce back to the facilitator.
 *
 * Refused once anyone has registered for any date: registrations and their
 * charges are the record of money people paid (0016 restricts deleting their
 * event for the same reason). Such a series is cancelled date by date instead.
 * No email is sent; the facilitator simply no longer sees it.
 */
async function seriesDelete(seriesId: string, actor: AuditActor): Promise<APIGatewayProxyResultV2> {
  const supabase = await getSupabase();

  const { data: series, error: readError } = await supabase
    .from('event_series')
    .select('id, title, review_status, facilitator_id')
    .eq('id', seriesId)
    .maybeSingle<{ id: string; title: string; review_status: string; facilitator_id: string }>();
  if (readError) throw readError;
  if (!series) return notFound('Series not found');

  const { data: dates, error: datesError } = await supabase
    .from('events')
    .select('id')
    .eq('series_id', seriesId)
    .returns<{ id: string }[]>();
  if (datesError) throw datesError;
  const dateIds = (dates ?? []).map((d) => d.id);

  if (dateIds.length > 0) {
    const { count, error: countError } = await supabase
      .from('event_registrations')
      .select('id', { count: 'exact', head: true })
      .in('event_id', dateIds);
    if (countError) throw countError;
    if ((count ?? 0) > 0) {
      return badRequest(
        `People have registered for this series (${count}). Cancel its dates instead — deleting would erase their payment records.`,
      );
    }
    // Plans block deleting their event (restrict); with no registrations
    // they hold no money, so they go first.
    const { error: plansError } = await supabase.from('event_payment_plans').delete().in('event_id', dateIds);
    if (plansError) throw plansError;
    const { error: eventsError } = await supabase.from('events').delete().in('id', dateIds);
    if (eventsError) throw eventsError;
  }

  const { error: deleteError } = await supabase.from('event_series').delete().eq('id', seriesId);
  if (deleteError) throw deleteError;

  await recordAudit(actor, {
    action: 'event_series.deleted',
    targetTable: 'event_series',
    targetId: seriesId,
    before: { title: series.title, review_status: series.review_status, facilitator_id: series.facilitator_id, dates: dateIds.length },
    after: null,
    note: `Deleted "${series.title}" with ${dateIds.length} date(s)`,
  });

  return ok({ deleted: true, dateCount: dateIds.length });
}
