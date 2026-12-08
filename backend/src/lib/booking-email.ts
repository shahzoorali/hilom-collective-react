/**
 * Booking notifications.
 *
 * Follows `enrollment-email.ts` exactly: SESv2 from ap-south-1 (the identity
 * with production access — see the long note in that file for why not
 * ap-southeast-1), and best-effort throughout. A send failure must never take
 * down a confirmation: by the time these run the money has moved and the slot
 * is held, and losing an email is recoverable in a way that losing a booking
 * is not.
 *
 * Both sides are notified on every state change. A facilitator who finds out
 * about a cancellation by sitting in an empty meeting room does not stay on the
 * platform, and that is a failure mode email is the entire fix for.
 *
 * Every template here composes from `email-layout.ts` rather than writing its
 * own markup — see that file for why email HTML looks the way it does.
 */
import { SESv2Client, SendEmailCommand } from '@aws-sdk/client-sesv2';
import { renderEmail, renderText, escapeHtml, p, note, details, button, link } from './email-layout.js';
import { renderInvite, type InviteMethod } from './ical.js';
import { sendWithInvite } from './email-mime.js';
import { shortName } from './names.js';

const sesClient = new SESv2Client({ region: 'ap-south-1' });

const SENDER = 'Hilom Collective <kumusta@hilomcollective.com>';

const ACCOUNT_BOOKINGS_URL = 'https://www.hilomcollective.com/account/bookings';
const FACILITATOR_BOOKINGS_URL = 'https://www.hilomcollective.com/facilitator/bookings';

/** Where every admin alert in this file goes — the shared team inbox. */
const ADMIN_ALERT_EMAIL = 'kumusta@hilomcollective.com';

/**
 * Formats an instant for a human, in a named zone, with the zone shown.
 *
 * The zone label is not decoration. A Manila facilitator with a client in
 * Sydney is the normal case, and "3:00 PM" without a zone is how someone
 * misses their session — so every rendered time in this file carries one.
 */
export function formatWhen(startsAt: string | Date, timezone: string): string {
  const date = startsAt instanceof Date ? startsAt : new Date(startsAt);
  return new Intl.DateTimeFormat('en-PH', {
    timeZone: timezone,
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  }).format(date);
}

/**
 * Whether a second rendering of the same instant would actually tell the
 * reader anything.
 *
 * Two zones with the same offset at that moment — Manila and Singapore, or
 * Manila and a client who is also in Manila — produce identical strings, and
 * "3:00 PM (3:00 PM for your client)" is noise that trains people to stop
 * reading the line that matters. Compared at the instant rather than by name
 * because the answer changes across a DST boundary: Sydney is +2 from Manila in
 * July and +3 in January.
 */
function zonesDiffer(at: Date, a: string, b: string): boolean {
  try {
    return formatWhen(at, a) !== formatWhen(at, b);
  } catch {
    // An unrecognised IANA name from an old browser. Better to show one
    // labelled time than to throw inside a notification.
    return false;
  }
}

/**
 * The session time in the reader's own zone, with the other party's beside it.
 *
 * This is the fix for the asymmetry every template here used to have: both
 * copies of every email rendered the facilitator's zone, so the client was the
 * one converting. Now each recipient's copy leads with their own time, and
 * carries the other's as context — which is also what makes "can we move it an
 * hour earlier?" a conversation two people can have without a converter.
 *
 * Degrades to a single time whenever the other zone is unknown (a booking from
 * before 0028) or identical, rather than guessing.
 */
export function formatWhenFor(
  startsAt: string | Date,
  viewerTimezone: string,
  other: { timezone?: string | null; label: string },
): string {
  const at = startsAt instanceof Date ? startsAt : new Date(startsAt);
  const mine = formatWhen(at, viewerTimezone);
  if (!other.timezone || !zonesDiffer(at, viewerTimezone, other.timezone)) return mine;

  // Time only for the second rendering: the date is usually the same and,
  // when it is not, the short zone label makes that legible without repeating
  // the whole "Thursday, 12 March 2026".
  const theirs = new Intl.DateTimeFormat('en-PH', {
    timeZone: other.timezone,
    weekday: 'short',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  }).format(at);

  return `${mine} — ${theirs} ${other.label}`;
}

async function send(to: string, subject: string, text: string, html: string): Promise<void> {
  try {
    await sesClient.send(
      new SendEmailCommand({
        FromEmailAddress: SENDER,
        Destination: { ToAddresses: [to] },
        Content: {
          Simple: {
            Subject: { Data: subject },
            Body: { Text: { Data: text }, Html: { Data: html } },
          },
        },
      }),
    );
  } catch (err) {
    console.warn('[booking-email] send failed — the booking itself is unaffected', {
      to,
      subject,
      message: err instanceof Error ? err.message : String(err),
    });
  }
}

export interface BookingEmailContext {
  clientEmail: string;
  clientName?: string | null;
  facilitatorEmail: string;
  facilitatorName: string;
  serviceTitle: string;
  startsAt: string;
  /** The facilitator's zone — leads their copy of the email. */
  facilitatorTimezone: string;
  /**
   * The client's zone, captured at booking time (0028). Leads their copy, and
   * appears beside the facilitator's time on theirs. Null for a booking taken
   * before that column existed, which falls back to a single labelled time.
   */
  clientTimezone?: string | null;
  meetingUrl?: string | null;
  isFree: boolean;
  /**
   * True when this session has an intake form the client has not filled in.
   * The reminder is the last useful moment to ask (0032) — for wellness work
   * the answers are often screening rather than paperwork.
   */
  intakePending?: boolean;
  /**
   * Needed only for the calendar-invite attachment (confirmed, rescheduled,
   * cancelled) — the stable id an invite's UID is built from, and the
   * session's real end. Optional so every other template that builds a
   * context inline (the reminder, the proposal email) does not have to name
   * fields it never uses.
   */
  bookingId?: string;
  endsAt?: string;
}

/**
 * The two renderings of a booking's time, one per recipient.
 *
 * Every template takes both, so no template can accidentally reuse the
 * facilitator's zone for the client's copy — which is exactly what all of them
 * did before 0028.
 */
function bothWhen(ctx: BookingEmailContext, startsAt: string | Date = ctx.startsAt) {
  return {
    forClient: formatWhenFor(startsAt, ctx.clientTimezone || ctx.facilitatorTimezone, {
      // Only labelled as the facilitator's time when we are actually leading
      // with the client's own zone; otherwise the single time already is theirs.
      timezone: ctx.clientTimezone ? ctx.facilitatorTimezone : null,
      label: `for ${ctx.facilitatorName}`,
    }),
    forFacilitator: formatWhenFor(startsAt, ctx.facilitatorTimezone, {
      timezone: ctx.clientTimezone,
      label: 'for your client',
    }),
  };
}

/** The join row, which is either a link or an honest admission there isn't one. */
function joinDetail(meetingUrl?: string | null): { label: string; value: string } {
  return {
    label: 'Join',
    value: meetingUrl ? link(meetingUrl, meetingUrl) : 'Your facilitator will send joining details.',
  };
}

/**
 * The calendar-invite attachment for a confirmed, rescheduled or cancelled
 * booking — the same file goes to both recipients, since a calendar app
 * shows each their own RSVP controls off the same ORGANIZER/ATTENDEE pair.
 *
 * Null when the context has no `bookingId` — a caller that never populated
 * it (there is none left, but the field is optional) gets an ordinary email
 * rather than a broken one.
 */
function inviteIcs(ctx: BookingEmailContext, method: InviteMethod): string | null {
  if (!ctx.bookingId) return null;

  return renderInvite({
    method,
    // Matches the subscribable feed's UID convention (facilitators.ts), so a
    // calendar app that already holds this event from the feed recognises
    // the invite as the same one rather than adding a duplicate.
    uid: `booking-${ctx.bookingId}@hilomcollective.com`,
    // Epoch seconds: monotonic across confirm → reschedule → cancel without
    // this module having to track a counter anywhere.
    sequence: Math.floor(Date.now() / 1000),
    startsAt: ctx.startsAt,
    endsAt: ctx.endsAt ?? ctx.startsAt,
    summary: ctx.serviceTitle,
    description:
      `With ${ctx.facilitatorName} — via Hilom Collective.` +
      (ctx.meetingUrl ? `
Join: ${ctx.meetingUrl}` : ''),
    location: ctx.meetingUrl,
    organizer: { email: ctx.facilitatorEmail, name: ctx.facilitatorName },
    attendee: { email: ctx.clientEmail, name: ctx.clientName },
  });
}

/** Sent to both parties the moment a booking becomes `confirmed`. */
export async function sendBookingConfirmed(ctx: BookingEmailContext): Promise<void> {
  const when = bothWhen(ctx);
  const joinLine = ctx.meetingUrl ? `Join here: ${ctx.meetingUrl}` : 'Your facilitator will send joining details.';
  const rescheduleNote = ctx.isFree
    ? 'This is a complimentary call — a short conversation to see whether this facilitator is the right fit for you.'
    : 'You can reschedule or cancel from your Hilom account, up to 24 hours before the session starts.';

  const clientHtml = renderEmail({
    preheader: `${ctx.serviceTitle} with ${ctx.facilitatorName} — ${when.forClient}`,
    heading: 'Your session is confirmed',
    body:
      p(`You're booked in with <strong>${escapeHtml(ctx.facilitatorName)}</strong>. Here are the details.`) +
      details([
        { label: 'Session', value: escapeHtml(ctx.serviceTitle) },
        { label: 'With', value: escapeHtml(ctx.facilitatorName) },
        { label: 'When', value: escapeHtml(when.forClient) },
        joinDetail(ctx.meetingUrl),
      ]) +
      button('View your bookings', ACCOUNT_BOOKINGS_URL) +
      note(rescheduleNote),
  });

  const clientText = renderText(`Your session is confirmed: ${ctx.serviceTitle} with ${ctx.facilitatorName}`, [
    `When: ${when.forClient}`,
    joinLine,
    '',
    rescheduleNote,
    '',
    `See your bookings: ${ACCOUNT_BOOKINGS_URL}`,
  ]);

  const facilitatorHtml = renderEmail({
    preheader: `${ctx.clientName || ctx.clientEmail} booked ${ctx.serviceTitle} — ${when.forFacilitator}`,
    heading: 'You have a new booking',
    body:
      p('Someone has booked a session with you.') +
      details([
        { label: 'Session', value: escapeHtml(ctx.serviceTitle) },
        {
          label: 'Client',
          value: `${escapeHtml(ctx.clientName || ctx.clientEmail)} (${escapeHtml(ctx.clientEmail)})`,
        },
        { label: 'When', value: escapeHtml(when.forFacilitator) },
        joinDetail(ctx.meetingUrl),
      ]) +
      button('Open your calendar', FACILITATOR_BOOKINGS_URL),
  });

  const facilitatorText = renderText(`New booking: ${ctx.serviceTitle}`, [
    `Client: ${ctx.clientName || ctx.clientEmail} (${ctx.clientEmail})`,
    `When: ${when.forFacilitator}`,
    joinLine,
    '',
    `See your calendar: ${FACILITATOR_BOOKINGS_URL}`,
  ]);

  // The invite goes out with the notification rather than instead of it: a
  // recipient whose client doesn't understand text/calendar still gets the
  // ordinary confirmation with the "Add to calendar" links on the page.
  const ics = inviteIcs(ctx, 'REQUEST');

  await Promise.all([
    ics
      ? sendWithInvite({
          to: ctx.clientEmail,
          from: SENDER,
          subject: `Session confirmed: ${ctx.serviceTitle}`,
          text: clientText,
          html: clientHtml,
          ics,
          icsMethod: 'REQUEST',
        })
      : send(ctx.clientEmail, `Session confirmed: ${ctx.serviceTitle}`, clientText, clientHtml),
    ics
      ? sendWithInvite({
          to: ctx.facilitatorEmail,
          from: SENDER,
          subject: `New booking: ${ctx.serviceTitle}`,
          text: facilitatorText,
          html: facilitatorHtml,
          ics,
          icsMethod: 'REQUEST',
        })
      : send(ctx.facilitatorEmail, `New booking: ${ctx.serviceTitle}`, facilitatorText, facilitatorHtml),
  ]);
}

/**
 * Sent to both parties shortly before the session.
 *
 * Leads with the join button rather than pointing at the dashboard, because
 * the whole job of this email is to be the thing someone opens as the session
 * starts — one that says "go and look somewhere else for the link" has failed
 * at exactly the wrong moment.
 *
 * The client's copy deliberately does not offer rescheduling. By the time this
 * lands, the 24-hour window has closed (see canReschedule in
 * booking-domain.ts), so inviting them to move it would be inviting a click
 * into a refusal.
 */
export async function sendBookingReminder(ctx: BookingEmailContext): Promise<void> {
  const when = bothWhen(ctx);
  const joinLine = ctx.meetingUrl ? `Join here: ${ctx.meetingUrl}` : 'Your facilitator will send joining details.';

  const clientHtml = renderEmail({
    preheader: `${ctx.serviceTitle} with ${ctx.facilitatorName} — ${when.forClient}`,
    heading: 'Your session is coming up',
    body:
      p(`A reminder that you're seeing <strong>${escapeHtml(ctx.facilitatorName)}</strong> tomorrow.`) +
      details([
        { label: 'Session', value: escapeHtml(ctx.serviceTitle) },
        { label: 'With', value: escapeHtml(ctx.facilitatorName) },
        { label: 'When', value: escapeHtml(when.forClient) },
      ]) +
      (ctx.intakePending
        ? note(
            'Your facilitator has a short form they would like you to fill in before this ' +
              `session. You can do that at ${link('your bookings', ACCOUNT_BOOKINGS_URL)}.`,
          )
        : '') +
      (ctx.meetingUrl ? button('Join the session', ctx.meetingUrl) : '') +
      note(
        ctx.meetingUrl
          ? "If you can't make it, let your facilitator know as soon as you can."
          : "Your facilitator will send joining details. If you can't make it, let them know as soon as you can.",
      ),
  });

  const clientText = renderText(`Coming up: ${ctx.serviceTitle} with ${ctx.facilitatorName}`, [
    `When: ${when.forClient}`,
    joinLine,
    ...(ctx.intakePending
      ? ['', `Your facilitator has a short form to fill in first: ${ACCOUNT_BOOKINGS_URL}`]
      : []),
    '',
    "If you can't make it, let your facilitator know as soon as you can.",
  ]);

  const facilitatorHtml = renderEmail({
    preheader: `${ctx.serviceTitle} with ${ctx.clientName || ctx.clientEmail} — ${when.forFacilitator}`,
    heading: 'A session is coming up',
    body:
      p("A reminder of tomorrow's session.") +
      details([
        { label: 'Session', value: escapeHtml(ctx.serviceTitle) },
        {
          label: 'Client',
          value: `${escapeHtml(ctx.clientName || ctx.clientEmail)} (${escapeHtml(ctx.clientEmail)})`,
        },
        { label: 'When', value: escapeHtml(when.forFacilitator) },
      ]) +
      (ctx.meetingUrl ? button('Join the session', ctx.meetingUrl) : ''),
  });

  const facilitatorText = renderText(`Coming up: ${ctx.serviceTitle}`, [
    `Client: ${ctx.clientName || ctx.clientEmail} (${ctx.clientEmail})`,
    `When: ${when.forFacilitator}`,
    joinLine,
  ]);

  await Promise.all([
    send(ctx.clientEmail, `Reminder: ${ctx.serviceTitle} tomorrow`, clientText, clientHtml),
    send(ctx.facilitatorEmail, `Reminder: ${ctx.serviceTitle} tomorrow`, facilitatorText, facilitatorHtml),
  ]);
}

/** Sent to both parties on cancellation, whoever initiated it. */
export async function sendBookingCancelled(
  ctx: BookingEmailContext,
  detail: { cancelledBy: string; refundNote: string },
): Promise<void> {
  const when = bothWhen(ctx);
  // Named explicitly rather than "client or else facilitator": an admin
  // cancellation is a third case, and falling through to "the facilitator"
  // would tell both parties the facilitator pulled out of a session they had
  // no part in cancelling.
  const who =
    detail.cancelledBy === 'client'
      ? 'the client'
      : detail.cancelledBy === 'admin'
        ? 'Hilom Collective'
        : 'the facilitator';

  // One body, rendered twice — the two copies differ only in whose zone leads
  // the "Was" line. Cheaper than two templates that then drift apart.
  const render = (was: string) => ({
    html: renderEmail({
      preheader: `${ctx.serviceTitle} on ${was} was cancelled`,
      heading: 'This session has been cancelled',
      body:
        p(`The session below was cancelled by ${escapeHtml(who)}.`) +
        details([
          { label: 'Session', value: escapeHtml(ctx.serviceTitle) },
          { label: 'Was', value: escapeHtml(was) },
        ]) +
        note(escapeHtml(detail.refundNote)),
    }),
    text: renderText(`Cancelled: ${ctx.serviceTitle}`, [
      `When: ${was}`,
      `Cancelled by ${who}.`,
      '',
      detail.refundNote,
    ]),
  });

  const forClient = render(when.forClient);
  const forFacilitator = render(when.forFacilitator);

  // CANCEL tells the recipient's calendar app to remove the event it already
  // holds from the REQUEST sent at confirmation — this is what actually
  // clears a cancelled session off someone's calendar rather than leaving it
  // to linger there looking live.
  const ics = inviteIcs(ctx, 'CANCEL');

  await Promise.all([
    ics
      ? sendWithInvite({
          to: ctx.clientEmail,
          from: SENDER,
          subject: `Cancelled: ${ctx.serviceTitle}`,
          text: forClient.text,
          html: forClient.html,
          ics,
          icsMethod: 'CANCEL',
        })
      : send(ctx.clientEmail, `Cancelled: ${ctx.serviceTitle}`, forClient.text, forClient.html),
    ics
      ? sendWithInvite({
          to: ctx.facilitatorEmail,
          from: SENDER,
          subject: `Cancelled: ${ctx.serviceTitle}`,
          text: forFacilitator.text,
          html: forFacilitator.html,
          ics,
          icsMethod: 'CANCEL',
        })
      : send(ctx.facilitatorEmail, `Cancelled: ${ctx.serviceTitle}`, forFacilitator.text, forFacilitator.html),
  ]);
}

/** Sent to both parties when a booking moves to a new time. */
export async function sendBookingRescheduled(
  ctx: BookingEmailContext,
  previousStartsAt: string,
): Promise<void> {
  // Both instants in both zones. The old time matters as much as the new one
  // here — someone reading this has the old one written down somewhere.
  const previous = bothWhen(ctx, previousStartsAt);
  const next = bothWhen(ctx);

  const render = (was: string, now: string) => ({
    html: renderEmail({
      preheader: `${ctx.serviceTitle} moved to ${now}`,
      heading: 'This session has moved',
      body:
        p('The session below has been rescheduled. Nothing was charged again.') +
        details([
          { label: 'Session', value: escapeHtml(ctx.serviceTitle) },
          { label: 'Was', value: `<span style="text-decoration:line-through;">${escapeHtml(was)}</span>` },
          { label: 'Now', value: escapeHtml(now) },
          joinDetail(ctx.meetingUrl),
        ]) +
        button('View your bookings', ACCOUNT_BOOKINGS_URL),
    }),
    text: renderText(`Moved: ${ctx.serviceTitle}`, [
      `Was: ${was}`,
      `Now: ${now}`,
      ctx.meetingUrl ? `Join here: ${ctx.meetingUrl}` : 'Your facilitator will send joining details.',
      '',
      'Nothing was charged again.',
    ]),
  });

  const forClient = render(previous.forClient, next.forClient);
  const forFacilitator = render(previous.forFacilitator, next.forFacilitator);

  // Same UID, a higher SEQUENCE, the new time: this is what makes a
  // reschedule move the *existing* entry in someone's calendar app rather
  // than leave the old time sitting there alongside a second one.
  const ics = inviteIcs(ctx, 'REQUEST');

  await Promise.all([
    ics
      ? sendWithInvite({
          to: ctx.clientEmail,
          from: SENDER,
          subject: `Moved: ${ctx.serviceTitle}`,
          text: forClient.text,
          html: forClient.html,
          ics,
          icsMethod: 'REQUEST',
        })
      : send(ctx.clientEmail, `Moved: ${ctx.serviceTitle}`, forClient.text, forClient.html),
    ics
      ? sendWithInvite({
          to: ctx.facilitatorEmail,
          from: SENDER,
          subject: `Moved: ${ctx.serviceTitle}`,
          text: forFacilitator.text,
          html: forFacilitator.html,
          ics,
          icsMethod: 'REQUEST',
        })
      : send(ctx.facilitatorEmail, `Moved: ${ctx.serviceTitle}`, forFacilitator.text, forFacilitator.html),
  ]);
}

/**
 * Sent to the client when their facilitator offers a new time.
 *
 * The offer is not a change — nothing moves until the client accepts (see
 * 0029) — so the language here is an ask, not a notification. Getting that
 * wrong would be worse than not building the feature: a client who reads
 * "your session has moved" and does not click anything would turn up at the
 * old time.
 */
export async function sendRescheduleProposed(
  ctx: BookingEmailContext,
  detail: { proposedStartsAt: string; note?: string | null },
): Promise<void> {
  const current = bothWhen(ctx);
  const proposed = bothWhen(ctx, detail.proposedStartsAt);

  const html = renderEmail({
    preheader: `${ctx.facilitatorName} has asked to move ${ctx.serviceTitle} to ${proposed.forClient}`,
    heading: 'Your facilitator has suggested a new time',
    body:
      p(
        `<strong>${escapeHtml(ctx.facilitatorName)}</strong> has asked whether you could move ` +
          `your session. Nothing has changed yet — your booking stays exactly where it is until ` +
          `you accept.`,
      ) +
      details([
        { label: 'Session', value: escapeHtml(ctx.serviceTitle) },
        { label: 'Currently', value: escapeHtml(current.forClient) },
        { label: 'Suggested', value: `<strong>${escapeHtml(proposed.forClient)}</strong>` },
      ]) +
      (detail.note ? note(escapeHtml(detail.note)) : '') +
      button('Accept or decline', ACCOUNT_BOOKINGS_URL) +
      note(
        "If the new time doesn't work, decline and your session stays as it is — you can always " +
          'cancel or move it yourself under the usual policy.',
      ),
  });

  const text = renderText(`${ctx.facilitatorName} suggested a new time for ${ctx.serviceTitle}`, [
    `Currently: ${current.forClient}`,
    `Suggested: ${proposed.forClient}`,
    ...(detail.note ? ['', detail.note] : []),
    '',
    'Nothing changes until you accept.',
    `Accept or decline: ${ACCOUNT_BOOKINGS_URL}`,
  ]);

  await send(ctx.clientEmail, `A new time for ${ctx.serviceTitle}?`, text, html);
}

/**
 * Sent to the facilitator when the client turns a proposed time down.
 *
 * Says plainly that the original session still stands, because the useful
 * information is not the refusal — it is that the hour they were trying to
 * free is still on their calendar and they need another plan for it.
 */
export async function sendRescheduleDeclined(ctx: BookingEmailContext): Promise<void> {
  const when = bothWhen(ctx);

  const html = renderEmail({
    preheader: `${ctx.clientName || ctx.clientEmail} kept the original time for ${ctx.serviceTitle}`,
    heading: 'Your suggested time was declined',
    body:
      p(
        `${escapeHtml(ctx.clientName || ctx.clientEmail)} has kept the original time. The session ` +
          'below is still going ahead as booked.',
      ) +
      details([
        { label: 'Session', value: escapeHtml(ctx.serviceTitle) },
        { label: 'When', value: escapeHtml(when.forFacilitator) },
      ]) +
      button('Open your bookings', FACILITATOR_BOOKINGS_URL),
  });

  const text = renderText(`Declined: new time for ${ctx.serviceTitle}`, [
    `${ctx.clientName || ctx.clientEmail} kept the original time.`,
    `When: ${when.forFacilitator}`,
    '',
    `Your bookings: ${FACILITATOR_BOOKINGS_URL}`,
  ]);

  await send(ctx.facilitatorEmail, `Declined: new time for ${ctx.serviceTitle}`, text, html);
}

/**
 * Sent to the other party when someone writes in a booking's thread (0034).
 *
 * Carries the message body rather than only "you have a new message". The
 * whole point of in-platform messaging is that neither side has to hand over a
 * personal address, and an email that says nothing forces a trip to the site to
 * read one sentence — which is exactly the friction that sends people back to
 * mailing each other directly.
 *
 * Consecutive messages from the same person collapse into one notification;
 * see NOTIFICATION_QUIET_MINUTES in booking-messages.ts.
 */
export async function sendNewMessage(
  ctx: BookingEmailContext,
  detail: { toClient: boolean; fromName: string; body: string },
): Promise<void> {
  const when = bothWhen(ctx);
  const inbox = detail.toClient ? ACCOUNT_BOOKINGS_URL : FACILITATOR_BOOKINGS_URL;
  const sessionWhen = detail.toClient ? when.forClient : when.forFacilitator;

  const html = renderEmail({
    preheader: `${detail.fromName}: ${detail.body.slice(0, 120)}`,
    heading: `A message from ${detail.fromName}`,
    body:
      // Pre-wrapped: a message typed with line breaks should arrive with them,
      // and `escapeHtml` leaves newlines alone.
      `<div style="white-space:pre-wrap;margin:0 0 1rem;">${escapeHtml(detail.body)}</div>` +
      details([
        { label: 'About', value: escapeHtml(ctx.serviceTitle) },
        { label: 'Session', value: escapeHtml(sessionWhen) },
      ]) +
      button('Reply', inbox) +
      note('Replying here keeps the conversation attached to the session for both of you.'),
  });

  const text = renderText(`A message from ${detail.fromName}`, [
    detail.body,
    '',
    `About: ${ctx.serviceTitle}`,
    `Session: ${sessionWhen}`,
    '',
    `Reply: ${inbox}`,
  ]);

  await send(
    detail.toClient ? ctx.clientEmail : ctx.facilitatorEmail,
    `${detail.fromName} sent you a message about ${ctx.serviceTitle}`,
    text,
    html,
  );
}

/**
 * Sent to the buyer when a multi-session package is paid for (0035).
 *
 * The one thing this email has to convey is that nothing is booked yet. A
 * package is a right to schedule, not a session, and someone who reads
 * "confirmed" and waits for a calendar invite will still be waiting in three
 * weeks — so the call to action is "book your first session", not "view your
 * booking".
 */
export async function sendPackagePurchased(
  ctx: BookingEmailContext,
  detail: { sessionsTotal: number },
): Promise<void> {
  const sessions = `${detail.sessionsTotal} sessions`;

  const html = renderEmail({
    preheader: `${sessions} with ${ctx.facilitatorName} — book the first one whenever you're ready`,
    heading: 'Your package is ready',
    body:
      p(
        `You have <strong>${escapeHtml(sessions)}</strong> with ` +
          `<strong>${escapeHtml(ctx.facilitatorName)}</strong>. Nothing is scheduled yet — pick your ` +
          'times as you go, one session at a time.',
      ) +
      details([
        { label: 'Package', value: escapeHtml(ctx.serviceTitle) },
        { label: 'With', value: escapeHtml(ctx.facilitatorName) },
        { label: 'Sessions', value: escapeHtml(sessions) },
      ]) +
      button('Book your first session', ACCOUNT_BOOKINGS_URL) +
      note(
        'Your remaining sessions are always shown on your bookings page. Cancelling a session ' +
          'returns it to your package rather than refunding it.',
      ),
  });

  const text = renderText(`Your package with ${ctx.facilitatorName} is ready`, [
    `You have ${sessions}. Nothing is scheduled yet.`,
    '',
    `Package: ${ctx.serviceTitle}`,
    '',
    `Book your first session: ${ACCOUNT_BOOKINGS_URL}`,
  ]);

  await Promise.all([
    send(ctx.clientEmail, `Your ${ctx.serviceTitle} package is ready`, text, html),
    // The facilitator is told too: a package is committed work, and knowing it
    // is sold before any session is scheduled is the point.
    send(
      ctx.facilitatorEmail,
      `Package sold: ${ctx.serviceTitle}`,
      renderText(`${ctx.clientName || ctx.clientEmail} bought your ${ctx.serviceTitle} package`, [
        `${sessions}, none scheduled yet — they'll book them as they go.`,
        '',
        `Your calendar: ${FACILITATOR_BOOKINGS_URL}`,
      ]),
      renderEmail({
        preheader: `${ctx.clientName || ctx.clientEmail} bought ${sessions}`,
        heading: 'A package was bought',
        body:
          p(
            `<strong>${escapeHtml(ctx.clientName || ctx.clientEmail)}</strong> bought your ` +
              `${escapeHtml(ctx.serviceTitle)} package. Nothing is scheduled yet — they will book ` +
              'each session as they go.',
          ) +
          details([
            { label: 'Package', value: escapeHtml(ctx.serviceTitle) },
            { label: 'Client', value: escapeHtml(ctx.clientName || ctx.clientEmail) },
            { label: 'Sessions', value: escapeHtml(sessions) },
          ]) +
          button('Open your calendar', FACILITATOR_BOOKINGS_URL),
      }),
    ),
  ]);
}

/**
 * Sent to the client after a session, asking how it went (0013).
 *
 * Sent once, from the completion sweep, and never chased. A review is a favour
 * a client does the marketplace, and the difference between asking once and
 * asking repeatedly is the difference between a request and a nuisance — the
 * second email would cost more goodwill than the review is worth.
 *
 * Deliberately does not preview the facilitator's rating or mention the
 * average. This is a question about one session, and framing it as a
 * contribution to someone's score is how a rating becomes a popularity number
 * rather than a report.
 */
export async function sendReviewRequest(ctx: BookingEmailContext): Promise<void> {
  const first = shortName(ctx.facilitatorName);

  const html = renderEmail({
    preheader: `How was your session with ${ctx.facilitatorName}?`,
    heading: 'How was your session?',
    body:
      p(
        `You saw <strong>${escapeHtml(ctx.facilitatorName)}</strong> for ` +
          `${escapeHtml(ctx.serviceTitle)}. If you have a minute, a few words about how it went ` +
          `helps the next person decide whether ${escapeHtml(first)} is right for them.`,
      ) +
      button('Leave a review', ACCOUNT_BOOKINGS_URL) +
      note(
        'Reviews are read by us before they appear, and are shown with your first name and last ' +
          'initial. You can change or remove yours at any time.',
      ),
  });

  const text = renderText(`How was your session with ${ctx.facilitatorName}?`, [
    `A few words about ${ctx.serviceTitle} helps the next person decide.`,
    '',
    `Leave a review: ${ACCOUNT_BOOKINGS_URL}`,
    '',
    'Reviews are read before they appear, and shown with your first name and last initial.',
  ]);

  await send(ctx.clientEmail, `How was your session with ${ctx.facilitatorName}?`, text, html);
}

const HELP_BASE = 'https://www.hilomcollective.com/help';

/**
 * The first guides a newly approved facilitator should read, in setup order.
 * Slugs are Help Centre articles (admin → Help Centre); renaming one there
 * breaks its link here, so keep them in step.
 */
const FACILITATOR_GETTING_STARTED = [
  { title: 'Setting up your profile', slug: 'setting-up-your-profile' },
  { title: 'Creating your services', slug: 'creating-your-services' },
  { title: 'Setting your availability', slug: 'setting-your-availability' },
  { title: 'Earnings and payouts', slug: 'earnings-and-payouts' },
];

/** Sent when an admin approves a facilitator application. Doubles as the welcome email. */
export async function sendFacilitatorApproved(to: string, displayName: string): Promise<void> {
  const dashboard = 'https://www.hilomcollective.com/facilitator';
  const guide = `${HELP_BASE}/for-facilitators`;
  const articleUrl = (slug: string) => `${HELP_BASE}/for-facilitators/${slug}`;

  const html = renderEmail({
    preheader: 'Set up your services and availability to go live on Hilom.',
    heading: `You're approved, ${displayName}`,
    body:
      p('Welcome to Hilom Collective. Your facilitator account is ready.') +
      p(
        'Before clients can find you, set up the sessions you offer and the hours you keep. ' +
          "We'll publish your profile to the directory once it's ready.",
      ) +
      button('Set up your profile', dashboard) +
      p('<strong>Getting started</strong> — a few short guides worth reading first:') +
      p(FACILITATOR_GETTING_STARTED.map((a) => `• ${link(a.title, articleUrl(a.slug))}`).join('<br>')) +
      p(
        `The full ${link('facilitator guide', guide)} covers bookings, events, classes and more. ` +
          "It's also under Help in your dashboard.",
      ) +
      note('Once your profile is published, clients can find and book you directly.'),
  });

  const text = renderText(`You're approved, ${displayName}.`, [
    'Welcome to Hilom Collective. Your facilitator account is ready.',
    '',
    'Set up your services and availability before you go live:',
    dashboard,
    '',
    'Getting started — a few short guides worth reading first:',
    ...FACILITATOR_GETTING_STARTED.map((a) => `- ${a.title}: ${articleUrl(a.slug)}`),
    '',
    `The full facilitator guide: ${guide}`,
    '',
    'Once your profile is published, clients can find and book you.',
  ]);

  await send(to, 'Welcome to Hilom — your facilitator application is approved', text, html);
}

/**
 * Tells a facilitator that automatic meeting-link creation failed for a
 * confirmed session and they need to send a link by hand.
 *
 * Only sent when there was no fallback — the service has an integrated
 * provider but no backup `meeting_url`. It goes *alongside* the normal "new
 * booking" email, not instead of it: the client has a real, paid, confirmed
 * session, and the gap is only that nobody has a way to join yet.
 */
export async function sendMeetingLinkFailed(ctx: {
  facilitatorEmail: string;
  facilitatorName: string;
  facilitatorTimezone: string;
  clientName: string;
  clientTimezone?: string | null;
  serviceTitle: string;
  startsAt: string | Date;
}): Promise<void> {
  // Both zones here too: this email's whole purpose is "go and message your
  // client", and the first thing they will write is the time.
  const when = formatWhenFor(ctx.startsAt, ctx.facilitatorTimezone, {
    timezone: ctx.clientTimezone,
    label: 'for your client',
  });

  const html = renderEmail({
    preheader: `Action needed: ${ctx.serviceTitle} on ${when} has no meeting link yet`,
    heading: 'A booking needs a meeting link',
    body:
      p(
        `We couldn't create the video link for your upcoming session automatically, and you ` +
          `don't have a backup link set on this service.`,
      ) +
      details([
        { label: 'Session', value: escapeHtml(ctx.serviceTitle) },
        { label: 'Client', value: escapeHtml(ctx.clientName) },
        { label: 'When', value: escapeHtml(when) },
      ]) +
      p(
        `Please message the client with a joining link before the session, and check your ` +
          `connected account under Connections. Adding a backup link to the service will ` +
          `prevent this next time.`,
      ) +
      button('Open your bookings', FACILITATOR_BOOKINGS_URL),
  });

  const text = renderText('A booking needs a meeting link', [
    "We couldn't create the video link for your session automatically, and no backup link is set.",
    '',
    `Session: ${ctx.serviceTitle}`,
    `Client: ${ctx.clientName}`,
    `When: ${when}`,
    '',
    'Send the client a joining link before the session, and check Connections in your dashboard.',
    FACILITATOR_BOOKINGS_URL,
  ]);

  await send(ctx.facilitatorEmail, `Action needed: meeting link for ${ctx.serviceTitle}`, text, html);
}

/**
 * Sent when an admin publishes a facilitator's profile — the moment their
 * profile actually becomes visible in the directory and bookable by clients,
 * distinct from `sendFacilitatorApproved` (dashboard access granted, nothing
 * public yet). Without this a facilitator learns they've gone live only by
 * noticing, or by a client turning up.
 */
export async function sendFacilitatorPublished(to: string, displayName: string, slug: string): Promise<void> {
  const profileUrl = `https://www.hilomcollective.com/facilitators/${slug}`;
  const dashboard = 'https://www.hilomcollective.com/facilitator';

  const html = renderEmail({
    preheader: 'Your profile is live — clients can now find and book you.',
    heading: `You're live, ${displayName}`,
    body:
      p('Your profile has been published and is now visible in the Hilom Collective directory.') +
      p('Clients can find you and book a session directly from your profile.') +
      button('View your profile', profileUrl) +
      note(
        `Manage your services and availability any time from ${link('your dashboard', dashboard)}. ` +
          `Questions? See ${link('Managing your bookings', `${HELP_BASE}/for-facilitators/managing-your-bookings`)} ` +
          `or the full ${link('facilitator guide', `${HELP_BASE}/for-facilitators`)}.`,
      ),
  });

  const text = renderText(`You're live, ${displayName}.`, [
    'Your profile has been published and is now visible in the Hilom Collective directory.',
    'Clients can find you and book a session directly from your profile.',
    '',
    `View your profile: ${profileUrl}`,
    `Your dashboard: ${dashboard}`,
    `Facilitator guide: ${HELP_BASE}/for-facilitators`,
  ]);

  await send(to, 'Your Hilom profile is now live', text, html);
}

const FACILITATOR_EARNINGS_URL = 'https://www.hilomcollective.com/facilitator/earnings';

const peso = (centavos: number, currency = 'PHP'): string =>
  new Intl.NumberFormat('en-PH', { style: 'currency', currency, minimumFractionDigits: 2 }).format(
    centavos / 100,
  );

/**
 * A period like "1–15 September 2026", or "26 August – 3 September 2026".
 *
 * Exported for the test that pins the exclusive-end handling and the
 * same-month collapse — both easy to get subtly wrong.
 */
export function formatPeriod(startIso: string, endIso: string): string {
  const start = new Date(startIso);
  // period_end is exclusive (see 0013), so the last covered day is the one before.
  const end = new Date(new Date(endIso).getTime() - 86_400_000);
  const day = (d: Date) => new Intl.DateTimeFormat('en-PH', { day: 'numeric', timeZone: 'Asia/Manila' }).format(d);
  const monthYear = (d: Date) =>
    new Intl.DateTimeFormat('en-PH', { month: 'long', year: 'numeric', timeZone: 'Asia/Manila' }).format(d);
  return monthYear(start) === monthYear(end)
    ? `${day(start)}–${day(end)} ${monthYear(end)}`
    : `${day(start)} ${monthYear(start)} – ${day(end)} ${monthYear(end)}`;
}

/**
 * Tells a facilitator a payout has been sent.
 *
 * Hilom transfers each facilitator's share by hand, so this is the "the money
 * has left our account" moment — the one a marketplace most needs to feel
 * reliable, and which was previously silent (a facilitator only found out by
 * opening the Earnings tab).
 *
 * Shows the same arithmetic the Earnings tab and the admin Payouts screen show
 * — gross, minus Hilom's fee, minus the payment-processing cost, equals the
 * amount transferred — so the number is never a surprise and any question is
 * answerable from the email itself.
 */
export async function sendPayoutPaid(ctx: {
  facilitatorEmail: string;
  facilitatorName: string;
  periodStart: string;
  periodEnd: string;
  grossCentavos: number;
  platformFeeCentavos: number;
  processingFeeCentavos: number;
  netCentavos: number;
  currency: string;
  reference: string | null;
}): Promise<void> {
  const period = formatPeriod(ctx.periodStart, ctx.periodEnd);
  const amount = peso(ctx.netCentavos, ctx.currency);

  const rows = [
    { label: 'For sessions in', value: period },
    { label: 'Gross', value: peso(ctx.grossCentavos, ctx.currency) },
    { label: 'Hilom platform fee', value: `−${peso(ctx.platformFeeCentavos, ctx.currency)}` },
    ...(ctx.processingFeeCentavos > 0
      ? [{ label: 'Payment processing', value: `−${peso(ctx.processingFeeCentavos, ctx.currency)}` }]
      : []),
    { label: 'Transferred to you', value: amount },
    ...(ctx.reference ? [{ label: 'Reference', value: escapeHtml(ctx.reference) }] : []),
  ];

  const html = renderEmail({
    preheader: `${amount} for your sessions in ${period} is on its way.`,
    heading: 'You’ve been paid',
    body:
      p(
        `Hi ${escapeHtml(ctx.facilitatorName)}, we’ve transferred <strong>${amount}</strong> to your ` +
          `registered bank account for your completed sessions in ${escapeHtml(period)}.`,
      ) +
      details(rows) +
      button('See your earnings', FACILITATOR_EARNINGS_URL) +
      note('Bank transfers usually arrive within one to three working days. If it hasn’t landed after that, reply to this email.'),
  });

  const text = renderText('You’ve been paid', [
    `Hi ${ctx.facilitatorName},`,
    '',
    `We’ve transferred ${amount} to your registered bank account for your completed sessions in ${period}.`,
    '',
    `For sessions in: ${period}`,
    `Gross: ${peso(ctx.grossCentavos, ctx.currency)}`,
    `Hilom platform fee: -${peso(ctx.platformFeeCentavos, ctx.currency)}`,
    ...(ctx.processingFeeCentavos > 0
      ? [`Payment processing: -${peso(ctx.processingFeeCentavos, ctx.currency)}`]
      : []),
    `Transferred to you: ${amount}`,
    ...(ctx.reference ? [`Reference: ${ctx.reference}`] : []),
    '',
    'Bank transfers usually arrive within one to three working days.',
    '',
    `See your earnings: ${FACILITATOR_EARNINGS_URL}`,
  ]);

  await send(ctx.facilitatorEmail, `You've been paid — ${amount}`, text, html);
}

/**
 * Tells someone the group class they paid for has been cancelled (0049/0051).
 *
 * Until this existed a cancelled class was silent: the seat was released, the
 * refund was queued, and the only way to find out was to open your account and
 * notice. Somebody who had arranged their Thursday around a class deserves to
 * be told, and told before they turn up.
 *
 * ## It states the refund in the same breath
 *
 * The one question this email exists to pre-empt is "what happens to my
 * money", and the honest answer is unusual enough to need saying: a person at
 * Hilom issues it by hand, so it is not instant. That matches the help centre
 * (`if-a-class-is-cancelled`) word for word on the two things people act on —
 * a few working days, chase after a week — because a client comparing the two
 * and finding different promises trusts neither.
 *
 * A free class says so instead. "You will be refunded ₱0" is worse than
 * nothing.
 *
 * ## The facilitator's reason is included verbatim when there is one
 *
 * It is the difference between a cancellation someone understands and one that
 * reads as being dropped. Escaped, because it is free text a facilitator typed.
 */
export async function sendClassCancelled(input: {
  to: string;
  clientName: string | null;
  className: string;
  facilitatorName: string;
  startsAt: string;
  /** Client-local where known; falls back to Manila, like the rest of this file. */
  timezone: string;
  refundCentavos: number;
  currency: string;
  reason: string | null;
}): Promise<void> {
  const { to, clientName, className, facilitatorName, startsAt, timezone, refundCentavos, currency, reason } = input;

  const when = new Intl.DateTimeFormat('en-PH', {
    timeZone: timezone || 'Asia/Manila',
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    hour: 'numeric',
    minute: '2-digit',
  }).format(new Date(startsAt));

  const greeting = clientName ? `Hi ${escapeHtml(shortName(clientName))},` : 'Hi,';
  const paid = refundCentavos > 0;
  const amount = peso(refundCentavos, currency);

  const refundHtml = paid
    ? p(
        `You will be refunded in full — <strong>${escapeHtml(amount)}</strong>. Hilom issues refunds by hand, ` +
          'so please allow a few working days for it to reach the account you paid from.',
      ) + note('If it has not arrived within a week, reply to this email and we will find it.')
    : p('Nothing was charged for this class, so there is nothing to refund.');

  const html = renderEmail({
    preheader: `${className} on ${when} has been cancelled.`,
    heading: 'Your class has been cancelled',
    body:
      p(greeting) +
      p(
        `<strong>${escapeHtml(className)}</strong> with ${escapeHtml(facilitatorName)}, on ${escapeHtml(when)}, ` +
          'has been cancelled. Your place has been released.',
      ) +
      (reason ? note(`${escapeHtml(facilitatorName)} said: “${escapeHtml(reason)}”`) : '') +
      refundHtml +
      p('We are sorry for the disruption.'),
  });

  const text = renderText('Your class has been cancelled', [
    clientName ? `Hi ${shortName(clientName)},` : 'Hi,',
    '',
    `${className} with ${facilitatorName}, on ${when}, has been cancelled. Your place has been released.`,
    ...(reason ? ['', `${facilitatorName} said: "${reason}"`] : []),
    '',
    ...(paid
      ? [
          `You will be refunded in full - ${amount}. Hilom issues refunds by hand, so please allow`,
          'a few working days. If it has not arrived within a week, reply to this email.',
        ]
      : ['Nothing was charged for this class, so there is nothing to refund.']),
    '',
    'We are sorry for the disruption.',
  ]);

  await send(to, `Cancelled: ${className}`, text, html);
}

/**
 * Tells a facilitator what Hilom decided about the event they proposed (0048).
 *
 * Without this, a decision was silent. The proposal flow deliberately makes a
 * rejection note mandatory — an admin cannot reject without writing one —
 * and that note then reached nobody until the facilitator happened to open
 * their dashboard and look. A required explanation that nobody is told about
 * is a form of politeness with no recipient.
 *
 * ## Approval and rejection are one function, not two
 *
 * They share a subject, a recipient, a link and a shape, and the thing that
 * differs is two paragraphs. Two functions would mean two places to keep the
 * link correct and two places for the wording to drift apart.
 *
 * ## The note is reproduced exactly
 *
 * Escaped, because an admin typed it, and unedited, because paraphrasing
 * someone's reason for a rejection is how "the dates clash with the retreat"
 * becomes "your event was not suitable".
 */
export async function sendEventProposalDecision(input: {
  to: string;
  facilitatorName: string;
  eventTitle: string;
  approved: boolean;
  /** Required on a rejection; ignored on an approval. */
  reviewNote: string | null;
  /** Only meaningful when approved and published. */
  published: boolean;
}): Promise<void> {
  const { to, facilitatorName, eventTitle, approved, reviewNote, published } = input;

  const dashboard = 'https://www.hilomcollective.com/facilitator/events';
  const greeting = `Hi ${escapeHtml(shortName(facilitatorName))},`;

  const body = approved
    ? p(greeting) +
      p(`<strong>${escapeHtml(eventTitle)}</strong> has been approved.`) +
      p(
        published
          ? 'It is live on the Hilom events page now, and people can register.'
          : 'It is approved but not published yet — we will put it on the events page shortly.',
      ) +
      // The one thing they can still change, and the one thing they cannot.
      // Worth saying here because this is the moment the rules change.
      note(
        'You can edit the description, image and joining details yourself, any time. Changing the ' +
          'title, date, location or format sends that change to us for a quick check before it goes ' +
          'live — the event stays exactly as it is now on the site until we do.',
      ) +
      button('Open your event', dashboard)
    : p(greeting) +
      p(`We have not published <strong>${escapeHtml(eventTitle)}</strong> yet, and we would like some changes first.`) +
      (reviewNote ? note(`<strong>What we would like changed:</strong><br>${escapeHtml(reviewNote)}`) : '') +
      p(
        'Your event is editable again in your dashboard. Make the changes and send it back to us — ' +
          'it goes straight back into the queue.',
      ) +
      button('Edit your event', dashboard);

  const html = renderEmail({
    preheader: approved
      ? `${eventTitle} has been approved.`
      : `${eventTitle} needs a few changes before we can publish it.`,
    heading: approved ? 'Your event is approved' : 'A few changes first',
    body,
  });

  const text = renderText(approved ? 'Your event is approved' : 'A few changes first', [
    `Hi ${shortName(facilitatorName)},`,
    '',
    ...(approved
      ? [
          `${eventTitle} has been approved.`,
          published
            ? 'It is live on the Hilom events page now, and people can register.'
            : 'It is approved but not published yet - we will put it on the events page shortly.',
          '',
          'You can still edit the joining link and instructions yourself at any time.',
          'The title, date and description are now fixed - they are what people are registering for.',
        ]
      : [
          `We have not published ${eventTitle} yet, and we would like some changes first.`,
          ...(reviewNote ? ['', 'What we would like changed:', reviewNote] : []),
          '',
          'Your event is editable again in your dashboard. Make the changes and send it back to us.',
        ]),
    '',
    dashboard,
  ]);

  await send(
    to,
    approved ? `Approved: ${eventTitle}` : `Changes needed: ${eventTitle}`,
    text,
    html,
  );
}

/**
 * Tells an admin a facilitator wants to change the title, date, location or
 * format of an event that is already approved (0058).
 *
 * The live event is untouched while this waits — the changed fields are
 * listed here precisely so an admin can judge the edit without having to
 * diff the event against whatever it looked like before.
 */
export async function sendEventEditSubmitted(input: {
  facilitatorName: string;
  eventTitle: string;
  changedFields: string[];
}): Promise<void> {
  const { facilitatorName, eventTitle, changedFields } = input;
  const reviewUrl = 'https://www.hilomcollective.com/admin/events';

  const body =
    p(`<strong>${escapeHtml(shortName(facilitatorName))}</strong> wants to change <strong>${escapeHtml(eventTitle)}</strong>.`) +
    note(`Changed: ${escapeHtml(changedFields.join(', '))}. The live event is unaffected until you decide.`) +
    button('Review it', reviewUrl);

  const html = renderEmail({
    preheader: `${facilitatorName} proposed a change to ${eventTitle}.`,
    heading: 'A change is waiting on your review',
    body,
  });

  const text = renderText('A change is waiting on your review', [
    `${facilitatorName} wants to change ${eventTitle}.`,
    `Changed: ${changedFields.join(', ')}. The live event is unaffected until you decide.`,
    '',
    reviewUrl,
  ]);

  await send(ADMIN_ALERT_EMAIL, `Change proposed: ${eventTitle}`, text, html);
}

/** Tells the facilitator whether their proposed edit to a live event was approved. */
export async function sendEventEditDecision(input: {
  to: string;
  facilitatorName: string;
  eventTitle: string;
  approved: boolean;
  reviewNote: string | null;
}): Promise<void> {
  const { to, facilitatorName, eventTitle, approved, reviewNote } = input;
  const dashboard = 'https://www.hilomcollective.com/facilitator/events';
  const greeting = `Hi ${escapeHtml(shortName(facilitatorName))},`;

  const body = approved
    ? p(greeting) +
      p(`Your change to <strong>${escapeHtml(eventTitle)}</strong> is live.`) +
      button('View your event', dashboard)
    : p(greeting) +
      p(`We have not made your change to <strong>${escapeHtml(eventTitle)}</strong> — it stays as it is.`) +
      (reviewNote ? note(`<strong>Why:</strong><br>${escapeHtml(reviewNote)}`) : '') +
      p('You can propose the change again with any adjustments from your dashboard.') +
      button('Open your event', dashboard);

  const html = renderEmail({
    preheader: approved ? `Your change to ${eventTitle} is live.` : `Your change to ${eventTitle} was not made.`,
    heading: approved ? 'Your change is live' : 'Change not made',
    body,
  });

  const text = renderText(approved ? 'Your change is live' : 'Change not made', [
    `Hi ${shortName(facilitatorName)},`,
    '',
    approved
      ? `Your change to ${eventTitle} is live.`
      : `We have not made your change to ${eventTitle} — it stays as it is.`,
    ...(!approved && reviewNote ? ['', 'Why:', reviewNote] : []),
    '',
    dashboard,
  ]);

  await send(to, approved ? `Live: your change to ${eventTitle}` : `Not made: your change to ${eventTitle}`, text, html);
}

/**
 * Tells an admin a facilitator has submitted an event (series) for review.
 *
 * `submitProposal` had no alert until now — a submission only ever surfaced as
 * a count in the admin queue, so a proposal sat unreviewed until someone
 * happened to open the Events tab. Every other admin-facing decision in this
 * codebase (a payout, a class cancellation, a registration) gets a push; this
 * is that push for events.
 *
 * Best-effort, like the decision email it mirrors: a failed send must not
 * block the facilitator's submission from going through.
 */
export async function sendEventProposalSubmitted(input: {
  facilitatorName: string;
  seriesTitle: string;
  dateCount: number;
  firstDate: string;
  proposedPriceCentavos: number | null;
  timezone: string;
}): Promise<void> {
  const { facilitatorName, seriesTitle, dateCount, firstDate, proposedPriceCentavos, timezone } = input;
  const reviewUrl = 'https://www.hilomcollective.com/admin/events?status=submitted';

  const priceLine =
    proposedPriceCentavos === null
      ? 'No price was proposed.'
      : `Proposed at ${(proposedPriceCentavos / 100).toFixed(2)} PHP per date.`;

  const body =
    p(`<strong>${escapeHtml(shortName(facilitatorName))}</strong> submitted <strong>${escapeHtml(seriesTitle)}</strong> for review.`) +
    p(`${dateCount} date${dateCount === 1 ? '' : 's'}, starting ${escapeHtml(formatWhen(firstDate, timezone))}.`) +
    note(priceLine) +
    button('Review it', reviewUrl);

  const html = renderEmail({
    preheader: `${facilitatorName} submitted ${seriesTitle} for review.`,
    heading: 'A new event proposal',
    body,
  });

  const text = renderText('A new event proposal', [
    `${facilitatorName} submitted ${seriesTitle} for review.`,
    `${dateCount} date${dateCount === 1 ? '' : 's'}, starting ${formatWhen(firstDate, timezone)}.`,
    priceLine,
    '',
    reviewUrl,
  ]);

  await send(ADMIN_ALERT_EMAIL, `New event proposal: ${seriesTitle}`, text, html);
}

/**
 * Confirms a place in a group class (0049).
 *
 * This did not exist until it was reported missing, and its absence was worse
 * than a gap: the confirmation screen told people "we have emailed them to
 * you" while nothing was sent. Someone who joined a free class got no record
 * of it at all -- no time, no link, nothing to find later -- and the one place
 * the details lived was a page they had already navigated away from.
 *
 * ## It carries the joining link
 *
 * For an online class this is the whole point of the email. It is the same
 * rule events follow for `join_url` (0045) and services for `meeting_url`
 * (0011): the link is withheld from every public read and released only to
 * someone whose place is confirmed. This send is that release, so it must not
 * be called for a seat that is still `pending_payment`.
 *
 * ## A free class gets the same email as a paid one
 *
 * Free classes confirm instantly with no checkout, so this is the only message
 * a free joiner will ever receive. It would be easy to treat it as the lesser
 * case and send a stub; it is actually the case that depends on this email
 * most, because there is no payment receipt behind it.
 */
export async function sendClassJoined(input: {
  to: string;
  clientName: string | null;
  className: string;
  classDescription: string | null;
  facilitatorName: string;
  startsAt: string;
  durationMinutes: number;
  /** The facilitator's zone. A class has no per-client timezone the way a booking does. */
  timezone: string;
  deliveryMode: string;
  location: string | null;
  /** Released here and only here among the class emails. Null for an in-person class. */
  meetingUrl: string | null;
  pricePaidCentavos: number;
  currency: string;
}): Promise<void> {
  const {
    to,
    clientName,
    className,
    classDescription,
    facilitatorName,
    startsAt,
    durationMinutes,
    timezone,
    deliveryMode,
    location,
    meetingUrl,
    pricePaidCentavos,
    currency,
  } = input;

  const when = new Intl.DateTimeFormat('en-PH', {
    timeZone: timezone || 'Asia/Manila',
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    hour: 'numeric',
    minute: '2-digit',
  }).format(new Date(startsAt));

  const greeting = clientName ? `Hi ${escapeHtml(shortName(clientName))},` : 'Hi,';

  const rows = [
    { label: 'Class', value: escapeHtml(className) },
    { label: 'With', value: escapeHtml(facilitatorName) },
    { label: 'When', value: escapeHtml(when) },
    { label: 'Length', value: `${durationMinutes} minutes` },
    ...(deliveryMode !== 'online' && location
      ? [{ label: 'Where', value: escapeHtml(location) }]
      : []),
    {
      label: 'Paid',
      value: pricePaidCentavos > 0 ? escapeHtml(peso(pricePaidCentavos, currency)) : 'Free',
    },
  ];

  // The button is the link, and the bare URL is printed underneath it, because
  // people copy this into a calendar entry by hand and a button cannot be
  // copied. Same reasoning as the event registration screen.
  const joinBlock = meetingUrl
    ? button('Join the class', meetingUrl) +
      p(
        `<span style="word-break:break-all">${escapeHtml(meetingUrl)}</span>`,
      ) +
      note('Keep this link -- it is also on your account, under Group classes.')
    : note('Your place is on your account, under Group classes.');

  const html = renderEmail({
    preheader: `${className} with ${facilitatorName}, ${when}.`,
    heading: "You're in",
    body:
      p(greeting) +
      p(`Your place at <strong>${escapeHtml(className)}</strong> is confirmed.`) +
      details(rows) +
      (classDescription ? p(escapeHtml(classDescription)) : '') +
      joinBlock,
  });

  const text = renderText("You're in", [
    clientName ? `Hi ${shortName(clientName)},` : 'Hi,',
    '',
    `Your place at ${className} is confirmed.`,
    '',
    `With: ${facilitatorName}`,
    `When: ${when}`,
    `Length: ${durationMinutes} minutes`,
    ...(deliveryMode !== 'online' && location ? [`Where: ${location}`] : []),
    `Paid: ${pricePaidCentavos > 0 ? peso(pricePaidCentavos, currency) : 'Free'}`,
    '',
    ...(meetingUrl
      ? ['Join the class:', meetingUrl, '', 'It is also on your account, under Group classes.']
      : ['Your place is on your account, under Group classes.']),
  ]);

  await send(to, `You're in: ${className}`, text, html);
}

/**
 * Tells admin and the class's facilitator that a seat was just confirmed.
 *
 * `sendClassJoined` only ever reached the person who joined, so a paid seat was
 * invisible to the team inbox and to the facilitator until they opened a
 * dashboard. One call sends both; the facilitator copy omits money (their cut
 * is a payout question) and the meeting link (it is on their own dashboard).
 * `facilitatorEmail` null skips that copy.
 */
export async function sendClassSeatAlerts(input: {
  facilitatorEmail: string | null;
  facilitatorName: string;
  className: string;
  clientName: string | null;
  clientEmail: string;
  startsAt: string;
  timezone: string;
  pricePaidCentavos: number;
  currency: string;
  registrationId: string;
}): Promise<void> {
  const {
    facilitatorEmail,
    facilitatorName,
    className,
    clientName,
    clientEmail,
    startsAt,
    timezone,
    pricePaidCentavos,
    currency,
    registrationId,
  } = input;

  const who = clientName || clientEmail;
  const when = formatWhen(startsAt, timezone || 'Asia/Manila');
  const paid = pricePaidCentavos > 0 ? peso(pricePaidCentavos, currency) : 'Free';

  const adminHeading = `Class seat ${pricePaidCentavos > 0 ? 'paid' : 'joined'}: ${className}`;
  const adminRows = [
    { label: 'Client', value: escapeHtml(who) },
    { label: 'Email', value: escapeHtml(clientEmail) },
    { label: 'Class', value: escapeHtml(className) },
    { label: 'Facilitator', value: escapeHtml(facilitatorName) },
    { label: 'When', value: escapeHtml(when) },
    { label: 'Paid', value: escapeHtml(paid) },
  ];
  await send(
    ADMIN_ALERT_EMAIL,
    adminHeading,
    renderText(adminHeading, [
      `${who} (${clientEmail}) took a seat in ${className} with ${facilitatorName}.`,
      `When: ${when}`,
      `Paid: ${paid}`,
      `(registration ${registrationId})`,
    ]),
    renderEmail({
      heading: adminHeading,
      body:
        p(`${escapeHtml(who)} took a seat in <strong>${escapeHtml(className)}</strong>.`) +
        details(adminRows) +
        button('Review in admin', 'https://www.hilomcollective.com/admin/classes'),
    }),
  );

  if (!facilitatorEmail) return;

  const hostHeading = `New seat: ${className}`;
  const hostRows = [
    { label: 'Who', value: escapeHtml(who) },
    { label: 'Email', value: escapeHtml(clientEmail) },
    { label: 'Class', value: escapeHtml(className) },
    { label: 'When', value: escapeHtml(when) },
  ];
  await send(
    facilitatorEmail,
    hostHeading,
    renderText(hostHeading, [
      `Hi ${facilitatorName},`,
      '',
      `${who} (${clientEmail}) has a confirmed seat in ${className}.`,
      `When: ${when}`,
      '',
      'https://www.hilomcollective.com/facilitator/classes',
    ]),
    renderEmail({
      heading: hostHeading,
      body:
        p(`Hi ${escapeHtml(facilitatorName)}, ${escapeHtml(who)} has a confirmed seat in <strong>${escapeHtml(className)}</strong>.`) +
        details(hostRows) +
        button('Open your classes', 'https://www.hilomcollective.com/facilitator/classes'),
    }),
  );
}

/**
 * Admin: a payment arrived for a hold that had already lapsed and could not be
 * honoured automatically (0079). Someone has to refund or rebook by hand.
 */
export async function sendLatePaymentAlert(input: {
  kind: string;
  sourceId: string;
  paymentId: string;
  amountCentavos: number | null;
  currency: string;
  clientEmail: string | null;
  detail: string;
}): Promise<void> {
  const { kind, sourceId, paymentId, amountCentavos, currency, clientEmail, detail } = input;
  const label = kind === 'class' ? 'class seat' : kind === 'booking' ? 'session booking' : 'event place';
  const amount = amountCentavos != null ? peso(amountCentavos, currency) : 'unknown amount';
  const heading = `Paid but not booked: ${amount} for a ${label}`;
  const url = 'https://www.hilomcollective.com/admin#late-payments';
  const rows = [
    { label: 'Client', value: escapeHtml(clientEmail ?? 'unknown') },
    { label: 'Amount', value: escapeHtml(amount) },
    { label: 'What', value: escapeHtml(label) },
    { label: 'Why', value: escapeHtml(detail) },
    { label: 'PayMongo payment', value: escapeHtml(paymentId) },
    { label: 'Record', value: escapeHtml(sourceId) },
  ];
  await send(
    ADMIN_ALERT_EMAIL,
    heading,
    renderText(heading, [
      `${clientEmail ?? 'Someone'} paid ${amount} after their ${label} hold had expired, and it could not be confirmed automatically.`,
      `Why: ${detail}`,
      `PayMongo payment: ${paymentId}`,
      `Record: ${sourceId}`,
      'Refund them or book them in by hand, then mark it resolved:',
      url,
    ]),
    renderEmail({
      heading,
      body:
        p(`${escapeHtml(clientEmail ?? 'Someone')} paid after their ${label} hold had expired, and it could not be confirmed automatically. Refund them or book them in by hand.`) +
        details(rows) +
        button('Open late payments', url),
    }),
  );
}

/**
 * Admin moved a class seat to another session (0080). The payment carries
 * over; this gives the new time and, for an online class, the new link.
 */
export async function sendClassMoved(input: {
  to: string;
  clientName: string | null;
  className: string;
  facilitatorName: string;
  fromStartsAt: string;
  startsAt: string;
  timezone: string;
  meetingUrl: string | null;
}): Promise<void> {
  const fmt = (iso: string) =>
    new Intl.DateTimeFormat('en-PH', {
      timeZone: input.timezone || 'Asia/Manila',
      weekday: 'long',
      day: 'numeric',
      month: 'long',
      hour: 'numeric',
      minute: '2-digit',
    }).format(new Date(iso));
  const from = fmt(input.fromStartsAt);
  const when = fmt(input.startsAt);
  const greeting = input.clientName ? `Hi ${shortName(input.clientName)},` : 'Hi,';
  const heading = 'Your class has moved';

  const html = renderEmail({
    preheader: `${input.className} is now ${when}.`,
    heading,
    body:
      p(escapeHtml(greeting)) +
      p(
        `We have moved your place at <strong>${escapeHtml(input.className)}</strong> from ` +
          `${escapeHtml(from)} to a new session. Your payment carries over — there is nothing to pay again.`,
      ) +
      details([
        { label: 'Class', value: escapeHtml(input.className) },
        { label: 'With', value: escapeHtml(input.facilitatorName) },
        { label: 'New time', value: escapeHtml(when) },
      ]) +
      (input.meetingUrl
        ? button('Join the class', input.meetingUrl) +
          p(`<span style="word-break:break-all">${escapeHtml(input.meetingUrl)}</span>`)
        : '') +
      note('If the new time does not work for you, reply to this email.'),
  });

  const text = renderText(heading, [
    greeting,
    '',
    `We have moved your place at ${input.className} from ${from} to a new session.`,
    `New time: ${when}`,
    `With: ${input.facilitatorName}`,
    ...(input.meetingUrl ? ['', 'Join the class:', input.meetingUrl] : []),
    '',
    'Your payment carries over — there is nothing to pay again.',
  ]);

  await send(input.to, `Your class has moved: ${input.className}`, text, html);
}
