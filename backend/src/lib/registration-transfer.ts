/**
 * Admin participant transfer / rescheduling (0080, Canny "Feature Request for
 * Admin: Participant Transfer / Rescheduling").
 *
 * Moves a place to another event date or class session without cancelling
 * it. The database functions (transfer_event_registration,
 * transfer_class_registration) do the move under row locks — capacity, seat
 * numbers, charges travelling with the place, the transfer log — and this
 * module adds what the database cannot: the emails and the audit entry.
 *
 * A price difference is never charged or refunded here. It is returned,
 * logged, and (for events) flags the registration so an admin settles it.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { recordAudit, type AuditActor } from './audit.js';
import {
  sendRegistrationTransferred,
  sendTransferHostAlert,
  eventLabel,
  type EmailEvent,
} from './registration-email.js';
import { sendClassMoved } from './booking-email.js';

export class TransferError extends Error {
  constructor(
    message: string,
    readonly status: number = 409,
  ) {
    super(message);
    this.name = 'TransferError';
  }
}

const ERRORS: Record<string, string> = {
  registration_not_found: 'Registration not found.',
  event_not_found: 'That event no longer exists.',
  session_not_found: 'That session no longer exists.',
  transfer_buddy_with_buyer: 'This is a buddy place. Move the person who paid and their buddy moves too.',
  transfer_not_active: 'Only a held or confirmed place can be moved.',
  transfer_same_event: 'They are already on that date.',
  transfer_target_closed: 'That date is not open (unpublished, cancelled or not scheduled).',
  transfer_target_past: 'That date has already happened.',
  transfer_target_full: 'That date is full. Tick "allow over capacity" to move them anyway.',
  transfer_other_host:
    'That date is run by a different host. Their earnings were split for this host, so move them to one of this host’s dates.',
  transfer_already_registered: 'They already have a place on that session.',
};

function mapError(err: { message?: string } | null): never {
  const message = err?.message ?? '';
  const known = Object.keys(ERRORS).find((code) => message.includes(code));
  if (known) throw new TransferError(ERRORS[known] ?? message, known.endsWith('not_found') ? 404 : 409);
  throw err;
}

export interface TransferResult {
  moved: number;
  seats: { registrationId: string; from: number; to: number }[];
  priceDifferenceCentavos: number;
  capacityOverridden: boolean;
}

export interface TransferInput {
  reason: string;
  overrideCapacity: boolean;
  /** Email the participant and the host. Default true. */
  notify: boolean;
  actor: AuditActor;
}

const EVENT_EMAIL_COLUMNS =
  'id, title, starts_at, ends_at, location, venue_details, format, join_url, join_instructions, facilitator_id, currency';

type EventForEmail = EmailEvent & { id: string; facilitator_id: string | null; currency: string };

/** Upcoming, published dates an event place could move to, with places left. */
export async function eventTransferOptions(supabase: SupabaseClient, fromEventId: string) {
  const { data: from, error: fromError } = await supabase
    .from('events')
    .select('id, facilitator_id, series_id')
    .eq('id', fromEventId)
    .maybeSingle<{ id: string; facilitator_id: string | null; series_id: string | null }>();
  if (fromError) throw fromError;
  if (!from) throw new TransferError('Event not found', 404);

  const { data: events, error } = await supabase
    .from('events')
    .select('id, title, starts_at, ends_at, capacity, facilitator_id, series_id, ticketing_enabled')
    .eq('status', 'published')
    .is('cancelled_at', null)
    .gte('starts_at', new Date().toISOString())
    .neq('id', fromEventId)
    .order('starts_at', { ascending: true })
    .limit(200)
    .returns<
      {
        id: string;
        title: string;
        starts_at: string;
        ends_at: string | null;
        capacity: number | null;
        facilitator_id: string | null;
        series_id: string | null;
        ticketing_enabled: boolean;
      }[]
    >();
  if (error) throw error;

  const ids = (events ?? []).map((e) => e.id);
  const taken = new Map<string, number>();
  if (ids.length > 0) {
    const { data: live, error: liveError } = await supabase
      .from('event_registrations')
      .select('event_id')
      .in('event_id', ids)
      .in('status', ['pending_payment', 'confirmed']);
    if (liveError) throw liveError;
    for (const row of live ?? []) taken.set(row.event_id as string, (taken.get(row.event_id as string) ?? 0) + 1);
  }

  return (events ?? []).map((e) => ({
    id: e.id,
    title: e.title,
    startsAt: e.starts_at,
    endsAt: e.ends_at,
    capacity: e.capacity,
    taken: taken.get(e.id) ?? 0,
    remaining: e.capacity == null ? null : Math.max(0, e.capacity - (taken.get(e.id) ?? 0)),
    sameSeries: from.series_id != null && e.series_id === from.series_id,
    sameHost: e.facilitator_id === from.facilitator_id,
  }));
}

/** Moves one event place (and any buddy place on it) to another date. */
export async function transferEventRegistration(
  supabase: SupabaseClient,
  registrationId: string,
  targetEventId: string,
  input: TransferInput,
): Promise<TransferResult> {
  const { data: before, error: beforeError } = await supabase
    .from('event_registrations')
    .select('id, event_id')
    .eq('id', registrationId)
    .maybeSingle<{ id: string; event_id: string }>();
  if (beforeError) throw beforeError;
  if (!before) throw new TransferError('Registration not found', 404);

  const { data, error } = await supabase.rpc('transfer_event_registration', {
    p_registration_id: registrationId,
    p_target_event_id: targetEventId,
    p_override_capacity: input.overrideCapacity,
    p_reason: input.reason,
    p_actor: input.actor.label,
  });
  if (error) mapError(error);
  const result = data as TransferResult;

  const [from, to] = await Promise.all([loadEvent(supabase, before.event_id), loadEvent(supabase, targetEventId)]);

  await recordAudit(input.actor, {
    action: 'registration.transfer',
    targetTable: 'event_registrations',
    targetId: registrationId,
    eventId: targetEventId,
    before: { eventId: before.event_id, seats: result.seats.map((s) => s.from) },
    after: { eventId: targetEventId, seats: result.seats.map((s) => s.to) },
    note:
      `Moved from ${from ? eventLabel(from) : before.event_id} to ${to ? eventLabel(to) : targetEventId}: ${input.reason}` +
      (result.capacityOverridden ? ' (over capacity)' : '') +
      (result.priceDifferenceCentavos !== 0
        ? ` — price difference ${(result.priceDifferenceCentavos / 100).toFixed(2)} flagged for review`
        : ''),
  });

  if (input.notify && from && to) {
    await notifyEventTransfer(supabase, result, from, to, input.reason);
  }
  return result;
}

/**
 * Moves every live place on one date to another (an event postponed). Each
 * place goes through the same function as a single move; a place that cannot
 * move is reported, not fatal, so one problem row does not strand the rest.
 */
export async function transferAllForEvent(
  supabase: SupabaseClient,
  fromEventId: string,
  targetEventId: string,
  input: TransferInput,
) {
  const { data: leads, error } = await supabase
    .from('event_registrations')
    .select('id, registrant_name')
    .eq('event_id', fromEventId)
    .in('status', ['pending_payment', 'confirmed'])
    .is('covered_by_registration_id', null)
    .order('seat_no', { ascending: true })
    .returns<{ id: string; registrant_name: string }[]>();
  if (error) throw error;

  const moved: { registrationId: string; name: string; priceDifferenceCentavos: number }[] = [];
  const failed: { registrationId: string; name: string; error: string }[] = [];
  for (const lead of leads ?? []) {
    try {
      // Host is told once at the end, not per person.
      const r = await transferEventRegistration(supabase, lead.id, targetEventId, { ...input, notify: false });
      moved.push({ registrationId: lead.id, name: lead.registrant_name, priceDifferenceCentavos: r.priceDifferenceCentavos });
      if (input.notify) {
        const [from, to] = await Promise.all([loadEvent(supabase, fromEventId), loadEvent(supabase, targetEventId)]);
        if (from && to) await notifyEventTransfer(supabase, r, from, to, input.reason, { host: false });
      }
    } catch (err) {
      failed.push({
        registrationId: lead.id,
        name: lead.registrant_name,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (input.notify && moved.length > 0) {
    const [from, to] = await Promise.all([loadEvent(supabase, fromEventId), loadEvent(supabase, targetEventId)]);
    if (from && to) await notifyHosts(supabase, from, to, moved.map((m) => m.name), input.reason);
  }
  return { moved, failed };
}

async function loadEvent(supabase: SupabaseClient, eventId: string): Promise<EventForEmail | null> {
  const { data } = await supabase
    .from('events')
    .select(EVENT_EMAIL_COLUMNS)
    .eq('id', eventId)
    .maybeSingle<EventForEmail>();
  return data ?? null;
}

async function notifyEventTransfer(
  supabase: SupabaseClient,
  result: TransferResult,
  from: EventForEmail,
  to: EventForEmail,
  reason: string,
  opts: { host: boolean } = { host: true },
): Promise<void> {
  const ids = result.seats.map((s) => s.registrationId);
  const { data: regs } = await supabase
    .from('event_registrations')
    .select('id, registrant_name, registrant_email, buyer_email, covered_by_registration_id')
    .in('id', ids)
    .returns<
      {
        id: string;
        registrant_name: string;
        registrant_email: string;
        buyer_email: string;
        covered_by_registration_id: string | null;
      }[]
    >();

  for (const reg of regs ?? []) {
    try {
      // The buyer's row goes to the buyer (every other registration email
      // does); a buddy's row goes to the buddy, who has no account (0078).
      await sendRegistrationTransferred({
        to: reg.covered_by_registration_id ? reg.registrant_email : reg.buyer_email,
        registrantName: reg.registrant_name,
        registrationId: reg.id,
        fromLabel: eventLabel(from),
        event: to,
      });
    } catch (err) {
      console.warn('[registration-transfer] attendee email failed', { registrationId: reg.id, err });
    }
  }

  if (opts.host) {
    await notifyHosts(supabase, from, to, (regs ?? []).map((r) => r.registrant_name), reason);
  }
}

/** The host of each date (once if it is the same host). Admin-run dates have none. */
async function notifyHosts(
  supabase: SupabaseClient,
  from: EventForEmail,
  to: EventForEmail,
  names: string[],
  reason: string,
): Promise<void> {
  const hostIds = [...new Set([from.facilitator_id, to.facilitator_id].filter((id): id is string => Boolean(id)))];
  for (const hostId of hostIds) {
    try {
      const { data: host } = await supabase
        .from('facilitators')
        .select('email, display_name, short_name')
        .eq('id', hostId)
        .maybeSingle<{ email: string | null; display_name: string; short_name: string | null }>();
      if (!host?.email) continue;
      await sendTransferHostAlert({
        to: host.email,
        hostName: host.short_name || host.display_name,
        names,
        fromLabel: eventLabel(from),
        toLabel: eventLabel(to),
        reason,
      });
    } catch (err) {
      console.warn('[registration-transfer] host email failed', { hostId, err });
    }
  }
}

// ---------------------------------------------------------------------------
// Group classes
// ---------------------------------------------------------------------------

/** Upcoming sessions by the same facilitator a class seat could move to. */
export async function classTransferOptions(supabase: SupabaseClient, registrationId: string) {
  const { data: reg, error } = await supabase
    .from('class_registrations')
    .select('id, session_id, facilitator_id, facilitator_class_sessions(class_id)')
    .eq('id', registrationId)
    .maybeSingle<{
      id: string;
      session_id: string;
      facilitator_id: string;
      facilitator_class_sessions: { class_id: string } | null;
    }>();
  if (error) throw error;
  if (!reg) throw new TransferError('Registration not found', 404);

  const { data: sessions, error: sessionsError } = await supabase
    .from('facilitator_class_sessions')
    .select('id, class_id, starts_at, ends_at, capacity, price_centavos, currency, facilitator_classes(title)')
    .eq('facilitator_id', reg.facilitator_id)
    .eq('status', 'scheduled')
    .gt('starts_at', new Date().toISOString())
    .neq('id', reg.session_id)
    .order('starts_at', { ascending: true })
    .limit(200)
    .returns<
      {
        id: string;
        class_id: string;
        starts_at: string;
        ends_at: string;
        capacity: number;
        price_centavos: number;
        currency: string;
        facilitator_classes: { title: string } | null;
      }[]
    >();
  if (sessionsError) throw sessionsError;

  const ids = (sessions ?? []).map((s) => s.id);
  const taken = new Map<string, number>();
  if (ids.length > 0) {
    const { data: live, error: liveError } = await supabase
      .from('class_registrations')
      .select('session_id')
      .in('session_id', ids)
      .in('status', ['pending_payment', 'confirmed']);
    if (liveError) throw liveError;
    for (const row of live ?? []) {
      taken.set(row.session_id as string, (taken.get(row.session_id as string) ?? 0) + 1);
    }
  }

  return (sessions ?? []).map((s) => ({
    id: s.id,
    title: s.facilitator_classes?.title ?? 'Class',
    startsAt: s.starts_at,
    endsAt: s.ends_at,
    capacity: s.capacity,
    taken: taken.get(s.id) ?? 0,
    remaining: Math.max(0, s.capacity - (taken.get(s.id) ?? 0)),
    priceCentavos: s.price_centavos,
    currency: s.currency,
    sameClass: s.class_id === reg.facilitator_class_sessions?.class_id,
  }));
}

export async function transferClassRegistration(
  supabase: SupabaseClient,
  registrationId: string,
  targetSessionId: string,
  input: TransferInput,
): Promise<TransferResult> {
  const { data: before, error: beforeError } = await supabase
    .from('class_registrations')
    .select('id, session_id, facilitator_class_sessions(starts_at)')
    .eq('id', registrationId)
    .maybeSingle<{ id: string; session_id: string; facilitator_class_sessions: { starts_at: string } | null }>();
  if (beforeError) throw beforeError;
  if (!before) throw new TransferError('Registration not found', 404);

  const { data, error } = await supabase.rpc('transfer_class_registration', {
    p_registration_id: registrationId,
    p_target_session_id: targetSessionId,
    p_override_capacity: input.overrideCapacity,
    p_reason: input.reason,
    p_actor: input.actor.label,
  });
  if (error) mapError(error);
  const result = data as TransferResult;

  await recordAudit(input.actor, {
    action: 'class_registration.transfer',
    targetTable: 'class_registrations',
    targetId: registrationId,
    before: { sessionId: before.session_id },
    after: { sessionId: targetSessionId },
    note:
      `${input.reason}` +
      (result.capacityOverridden ? ' (over capacity)' : '') +
      (result.priceDifferenceCentavos !== 0
        ? ` — price difference ${(result.priceDifferenceCentavos / 100).toFixed(2)} to review`
        : ''),
  });

  if (input.notify) {
    try {
      const { data: reg } = await supabase
        .from('class_registrations')
        .select(
          'client_email, client_name, ' +
            'facilitator_class_sessions!inner(starts_at, meeting_url, facilitator_classes!inner(title)), ' +
            'facilitators!inner(email, display_name, short_name, timezone)',
        )
        .eq('id', registrationId)
        .maybeSingle<{
          client_email: string;
          client_name: string | null;
          facilitator_class_sessions: { starts_at: string; meeting_url: string | null; facilitator_classes: { title: string } };
          facilitators: { email: string | null; display_name: string; short_name: string | null; timezone: string | null };
        }>();
      if (reg) {
        const session = reg.facilitator_class_sessions;
        const host = reg.facilitators;
        await sendClassMoved({
          to: reg.client_email,
          clientName: reg.client_name,
          className: session.facilitator_classes.title,
          facilitatorName: host.display_name,
          fromStartsAt: before.facilitator_class_sessions?.starts_at ?? session.starts_at,
          startsAt: session.starts_at,
          timezone: host.timezone || 'Asia/Manila',
          meetingUrl: session.meeting_url,
        });
        if (host.email) {
          const fmt = (iso: string) =>
            new Date(iso).toLocaleString('en-PH', { timeZone: host.timezone || 'Asia/Manila', dateStyle: 'medium', timeStyle: 'short' });
          await sendTransferHostAlert({
            to: host.email,
            hostName: host.short_name || host.display_name,
            names: [reg.client_name || reg.client_email],
            fromLabel: `${session.facilitator_classes.title} — ${fmt(before.facilitator_class_sessions?.starts_at ?? session.starts_at)}`,
            toLabel: `${session.facilitator_classes.title} — ${fmt(session.starts_at)}`,
            reason: input.reason,
          });
        }
      }
    } catch (err) {
      console.warn('[registration-transfer] class emails failed', { registrationId, err });
    }
  }
  return result;
}

/** The transfer log for one registration, newest first. */
export async function transfersFor(supabase: SupabaseClient, kind: 'event' | 'class', registrationId: string) {
  const { data, error } = await supabase
    .from('registration_transfers')
    .select('id, from_id, to_id, from_seat, to_seat, price_difference_centavos, capacity_overridden, reason, actor, created_at')
    .eq('kind', kind)
    .eq('registration_id', registrationId)
    .order('created_at', { ascending: false });
  if (error) throw error;
  return data ?? [];
}

/** Reads `{ reason, overrideCapacity, notify }` from a request body. */
export function parseTransferBody(
  body: Record<string, unknown>,
  actor: AuditActor,
): TransferInput {
  const reason = String(body.reason ?? '').trim().slice(0, 500);
  if (!reason) throw new TransferError('Give a short reason — it is recorded with the transfer.', 400);
  return {
    reason,
    overrideCapacity: body.overrideCapacity === true,
    notify: body.notify !== false,
    actor,
  };
}
