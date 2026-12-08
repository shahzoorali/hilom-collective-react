/**
 * Admin → Registrations: who has a place, who has paid, and what needs a human.
 *
 * The default filter is **Needs attention**, not "everything". A list of every
 * registration ever is a report; the thing an operator opens this screen to do
 * is find the person whose payment is late or whose cancellation nobody has
 * answered. Same reasoning as BookingsTab defaulting to "refunds due".
 *
 * Every action that moves money asks for confirmation and a reason, and both
 * are recorded in the audit trail shown at the bottom of a registration. The
 * audit's actor is the name typed at sign-in, which is an attestation and not
 * authentication — the UI says so rather than implying more than a shared key
 * can prove.
 */
import { Fragment, useCallback, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { money } from '../../components/Layout';
import { API_BASE } from '../../config';
import {
  adminListEvents,
  adminGetRoster,
  adminListRegistrations,
  adminGetRegistration,
  adminMarkChargePaid,
  adminSettleChargeWithout,
  adminCancelRegistration,
  adminGetRefundAssessment,
  adminNudgeRegistration,
  adminDecideCancellation,
  adminMarkRefundSent,
  adminOverridePrice,
  adminActor,
  adminEventTransferOptions,
  adminTransferRegistration,
  adminTransferAllForEvent,
  type TransferLogEntry,
  type AdminEvent,
  type AdminRegistration,
  type AdminCharge,
  type AdminChargeReminder,
  type RosterMoney,
  type AuditEntry,
  type RefundAssessment,
  type WaitlistEntry,
} from '../../lib/cms';
import WaitlistPanel from '../../components/WaitlistPanel';
import { adminConfirm } from './ui/feedback';
import TransferPanel from './TransferPanel';

type Filter = 'attention' | 'overdue' | 'all' | 'confirmed' | 'cancelled';

const FILTERS: { key: Filter; label: string }[] = [
  { key: 'attention', label: 'Needs attention' },
  { key: 'overdue', label: 'Overdue' },
  { key: 'confirmed', label: 'Confirmed' },
  { key: 'cancelled', label: 'Cancelled' },
  { key: 'all', label: 'Everything' },
];

/** Kept in step with LIVE_REGISTRATION_STATUSES in backend/src/lib/admin-queues.ts. */
const OVERDUE_LIVE_STATUSES = ['pending_payment', 'confirmed', 'completed'];

const manilaDate = (iso: string) =>
  new Intl.DateTimeFormat('en-PH', {
    timeZone: 'Asia/Manila',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  }).format(new Date(iso));

export default function RegistrationsTab({ adminKey }: { adminKey: string }) {
  // `?event=` is how the Events screen hands over: its rows link here with the
  // event already chosen, so "12 registered" and the roster you land on are
  // the same twelve people.
  const [searchParams, setSearchParams] = useSearchParams();
  const linkedEventId = searchParams.get('event') ?? '';

  const [events, setEvents] = useState<AdminEvent[]>([]);
  const [eventId, setEventId] = useState<string>(linkedEventId);
  // Arriving from a specific event means "show me this roster", so the default
  // "needs attention" filter would answer a question nobody asked — and an
  // empty screen is a poor reply to a link that promised twelve people.
  // `?filter=overdue` is the dashboard's hand-over. It must land on exactly
  // the set the dashboard counted, not the broader "needs attention" queue,
  // or the card says 2 and the screen shows 5.
  const linkedFilter = FILTERS.find((f) => f.key === searchParams.get('filter'))?.key;
  const [filter, setFilter] = useState<Filter>(linkedFilter ?? (linkedEventId ? 'all' : 'attention'));
  const [registrations, setRegistrations] = useState<AdminRegistration[] | null>(null);
  const [money_, setMoney] = useState<RosterMoney | null>(null);
  const [waitlist, setWaitlist] = useState<WaitlistEntry[]>([]);
  const [openId, setOpenId] = useState<string | null>(null);
  // Lapsed and cancelled places are noise on a roster that is mostly read for
  // who holds a seat, so "Everything" folds them away until asked.
  const [showReleased, setShowReleased] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [moveAllOpen, setMoveAllOpen] = useState(false);

  // Only ticketed events have a roster; a listing-only event has nothing here.
  useEffect(() => {
    adminListEvents(adminKey)
      .then((all) => {
        const ticketed = all.filter((e) => e.ticketing_enabled);
        setEvents(ticketed);
        // Not when arriving with `?filter=`: the dashboard counted across every
        // event, so dropping the operator into one event's roster would show a
        // subset of what the card promised.
        if (ticketed.length > 0 && !eventId && !linkedFilter) setEventId(ticketed[0]!.id);
      })
      .catch((e: Error) => setError(e.message));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [adminKey]);

  const load = useCallback(async () => {
    setError(null);
    try {
      if (eventId) {
        const res = await adminGetRoster(adminKey, eventId);
        setRegistrations(res.registrations);
        setMoney(res.money);
        setWaitlist(res.waitlist);
      } else {
        setRegistrations(await adminListRegistrations(adminKey));
        setMoney(null);
        setWaitlist([]);
      }
    } catch (e) {
      setError((e as Error).message);
    }
  }, [adminKey, eventId]);

  useEffect(() => void load(), [load]);

  const shown = useMemo(() => {
    const all = registrations ?? [];
    if (filter === 'all') {
      // Seat numbers are reissued once a place is released, so a lapsed #2 and
      // the live #2 can coexist. Holders first, released places after, each
      // group keeping the incoming (seat) order.
      const holders = all.filter((r) => !isReleased(r));
      return showReleased ? [...holders, ...all.filter(isReleased)] : holders;
    }
    if (filter === 'confirmed') return all.filter((r) => r.status === 'confirmed');
    if (filter === 'cancelled') return all.filter((r) => r.status === 'cancelled');
    // Same rule as the dashboard's count (backend/src/lib/admin-queues.ts,
    // countOverdueRegistrations): an overdue instalment on a seat still held.
    // A cancelled or expired place owes nothing anybody is chasing.
    if (filter === 'overdue') {
      return all.filter((r) => r.overdueCount > 0 && OVERDUE_LIVE_STATUSES.includes(r.status));
    }
    return all.filter(
      (r) =>
        r.flagged_at !== null ||
        r.overdueCount > 0 ||
        (r.cancellation_requested_at !== null && r.cancellation_decided_at === null),
    );
  }, [registrations, filter, showReleased]);

  const releasedCount = (registrations ?? []).filter(isReleased).length;

  function flash(message: string) {
    setNotice(message);
    setTimeout(() => setNotice(null), 4000);
  }

  return (
    <div>
      <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap', marginBottom: 16 }}>
        <select
          value={eventId}
          onChange={(e) => {
            setEventId(e.target.value);
            // Keep the URL honest, so a reload or a back button lands on the
            // roster being looked at rather than whichever event sorts first.
            setSearchParams(e.target.value ? { event: e.target.value } : {}, { replace: true });
          }}
          style={{ maxWidth: 320 }}
        >
          <option value="">All ticketed events</option>
          {events.map((e) => (
            <option key={e.id} value={e.id}>
              {e.title}
            </option>
          ))}
        </select>

        {FILTERS.map((f) => (
          <button
            key={f.key}
            type="button"
            className={filter === f.key ? 'btn btn-primary' : 'btn btn-ghost'}
            onClick={() => setFilter(f.key)}
            style={{ padding: '6px 12px' }}
          >
            {f.label}
            {f.key === 'attention' && attentionCount(registrations) > 0 && ` (${attentionCount(registrations)})`}
          </button>
        ))}

        {eventId && (
          <a
            className="btn btn-ghost"
            style={{ padding: '6px 12px' }}
            href={`${API_BASE}/admin/events/${eventId}/roster.csv`}
            onClick={(e) => {
              // The CSV needs the admin key, which a plain <a> cannot send.
              // Fetching it here keeps the header and hands the browser a blob.
              e.preventDefault();
              void downloadCsv(adminKey, eventId).catch((err: Error) => setError(err.message));
            }}
          >
            Export roster (CSV)
          </a>
        )}
        {eventId && (
          <button
            type="button"
            className="btn btn-ghost"
            style={{ padding: '6px 12px' }}
            title="Event postponed? Move every held or confirmed place to another date"
            onClick={() => setMoveAllOpen((v) => !v)}
          >
            Move everyone to another date…
          </button>
        )}
        {!eventId && (
          <button
            type="button"
            className="btn btn-ghost"
            style={{ padding: '6px 12px' }}
            title="Every registration across all events, with event name and date"
            onClick={() => void downloadCsv(adminKey, null).catch((err: Error) => setError(err.message))}
          >
            Download all registrations (CSV)
          </button>
        )}
      </div>

      {error && <div className="alert alert-error">{error}</div>}
      {notice && <div className="alert alert-success">{notice}</div>}

      {eventId && moveAllOpen && (
        <TransferPanel
          key={eventId}
          title={`Move everyone on ${events.find((e) => e.id === eventId)?.title ?? 'this date'} to another date`}
          people={(registrations ?? []).filter((r) => r.status === 'pending_payment' || r.status === 'confirmed').length}
          loadOptions={() => adminEventTransferOptions(adminKey, eventId)}
          onSubmit={(targetEventId, body) => adminTransferAllForEvent(adminKey, eventId, { ...body, targetEventId })}
          onDone={(message) => {
            setMoveAllOpen(false);
            flash(message);
            void load();
          }}
          onCancel={() => setMoveAllOpen(false)}
        />
      )}

      {money_ && <MoneySummary money={money_} />}

      {registrations === null && !error && <div className="spinner" aria-label="Loading" />}

      {registrations !== null && shown.length === 0 && (
        <div className="panel">
          <p style={{ margin: 0 }}>
            {filter === 'attention'
              ? 'Nothing needs attention — every payment is on schedule.'
              : 'No registrations here yet.'}
          </p>
        </div>
      )}

      {filter === 'all' && releasedCount > 0 && (
        <button
          type="button"
          className="btn btn-ghost"
          style={{ padding: '6px 12px', marginBottom: 10 }}
          onClick={() => setShowReleased((v) => !v)}
        >
          {showReleased ? 'Hide' : 'Show'} {releasedCount} lapsed or cancelled
        </button>
      )}

      <div style={{ display: 'grid', gap: 10 }}>
        {shown.map((r, i) => (
          <Fragment key={r.id}>
            {filter === 'all' && isReleased(r) && (i === 0 || !isReleased(shown[i - 1]!)) && (
              <div className="small muted" style={{ marginTop: 8 }}>
                Lapsed and cancelled — these no longer hold a seat number
              </div>
            )}
            <RegistrationRow
              adminKey={adminKey}
              registration={r}
              open={openId === r.id}
              onToggle={() => setOpenId(openId === r.id ? null : r.id)}
              onChanged={(message) => {
                flash(message);
                void load();
              }}
              onError={setError}
            />
          </Fragment>
        ))}
      </div>

      {eventId && (
        <WaitlistPanel entries={waitlist} eventTitle={events.find((e) => e.id === eventId)?.title ?? 'event'} />
      )}
    </div>
  );
}

/** A lapsed or cancelled place no longer holds its seat number. */
const isReleased = (r: AdminRegistration) => r.status === 'expired' || r.status === 'cancelled';

const attentionCount = (rows: AdminRegistration[] | null) =>
  (rows ?? []).filter(
    (r) =>
      r.flagged_at !== null ||
      r.overdueCount > 0 ||
      (r.cancellation_requested_at !== null && r.cancellation_decided_at === null),
  ).length;

/** Fetches the CSV with the admin header, then hands the browser a blob. */
async function downloadCsv(adminKey: string, eventId: string | null): Promise<void> {
  // No event selected → every registration across every event.
  const path = eventId ? `/admin/events/${eventId}/roster.csv` : '/admin/registrations.csv';
  const res = await fetch(`${API_BASE}${path}`, {
    headers: { 'x-admin-key': adminKey, ...(adminActor() ? { 'x-admin-actor': adminActor() } : {}) },
  });
  if (!res.ok) throw new Error(eventId ? 'Could not export the roster.' : 'Could not export registrations.');
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = res.headers.get('content-disposition')?.match(/filename="(.+)"/)?.[1] ?? 'roster.csv';
  a.click();
  URL.revokeObjectURL(url);
}

function MoneySummary({ money: m }: { money: RosterMoney }) {
  const cards = [
    { label: 'Places', value: `${m.placesTaken} of ${m.capacity}`, hint: `${m.placesFree} free` },
    { label: 'Collected', value: money(m.collectedCentavos, m.currency) },
    { label: 'Outstanding', value: money(m.outstandingCentavos, m.currency) },
    {
      label: 'Overdue',
      value: money(m.overdueCentavos, m.currency),
      danger: m.overdueCentavos > 0,
    },
    { label: 'Expected total', value: money(m.expectedCentavos, m.currency) },
    ...(m.refundsOwedCentavos > 0
      ? [{ label: 'Refunds to send', value: money(m.refundsOwedCentavos, m.currency), danger: true }]
      : []),
  ];

  return (
    <div className="admin-stats-grid" style={{ marginBottom: 16 }}>
      {cards.map((c) => (
        <div className="admin-stat-card" key={c.label}>
          <div className="small muted">{c.label}</div>
          <div style={{ fontSize: '1.25rem', fontWeight: 700, color: c.danger ? 'var(--danger)' : undefined }}>
            {c.value}
          </div>
          {c.hint && <div className="small muted">{c.hint}</div>}
        </div>
      ))}
    </div>
  );
}

function RegistrationRow({
  adminKey,
  registration: r,
  open,
  onToggle,
  onChanged,
  onError,
}: {
  adminKey: string;
  registration: AdminRegistration;
  open: boolean;
  onToggle: () => void;
  onChanged: (message: string) => void;
  onError: (message: string) => void;
}) {
  const [audit, setAudit] = useState<AuditEntry[]>([]);
  const [transfers, setTransfers] = useState<TransferLogEntry[]>([]);
  const [moving, setMoving] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    adminGetRegistration(adminKey, r.id)
      .then((res) => {
        setAudit(res.audit);
        setTransfers(res.transfers ?? []);
      })
      .catch(() => setAudit([]));
  }, [open, adminKey, r.id]);

  // A buddy's place moves with the person who paid (0078).
  const isBuddyPartner = Boolean((r as { covered_by_registration_id?: string | null }).covered_by_registration_id);
  const canMove = (r.status === 'pending_payment' || r.status === 'confirmed') && !isBuddyPartner;

  async function run(label: string, fn: () => Promise<unknown>) {
    setBusy(true);
    try {
      await fn();
      onChanged(label);
    } catch (e) {
      onError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  /**
   * Walks the operator through the Participant Agreement §III refund position
   * before a cancel or an approval: fetches the tier, offers a
   * non-recoverable-cost figure where §III allows one, and pre-fills the cash
   * refund with the contract's number rather than a blank. Returns the values
   * to send, or null if they backed out.
   */
  async function promptRefund(
    intro: string,
  ): Promise<{ refundCentavos: number; nonRecoverableCentavos: number | null } | null> {
    let assessment: RefundAssessment;
    try {
      ({ assessment } = await adminGetRefundAssessment(adminKey, r.id));
    } catch (e) {
      onError((e as Error).message);
      return null;
    }

    let nonRecoverableCentavos: number | null = null;
    if (assessment.tier === 'gt_60_days') {
      const nr = window.prompt(
        `${assessment.summary}\n\n` +
          'Non-recoverable third-party costs already paid, in pesos — deducted on top of the ' +
          'deposit. Leave blank for none.',
        '',
      );
      if (nr === null) return null;
      if (nr.trim()) {
        const c = Math.round(Number(nr) * 100);
        if (!Number.isFinite(c) || c < 0) {
          onError('That non-recoverable amount is not a number.');
          return null;
        }
        nonRecoverableCentavos = c;
        try {
          ({ assessment } = await adminGetRefundAssessment(adminKey, r.id, c));
        } catch (e) {
          onError((e as Error).message);
          return null;
        }
      }
    }

    const creditLine =
      assessment.creditCentavos > 0
        ? `\n\nSeparately, a retreat credit of ${money(assessment.creditCentavos, assessment.currency)} ` +
          'is owed toward a future Hilom retreat (12 months) — arranged by hand, not by this form.'
        : '';

    const refundPesos = window.prompt(
      `${intro}\n\n${assessment.summary}${creditLine}\n\n` +
        'Cash refund in pesos — recorded only, a person still sends it. The figure below matches ' +
        'the agreement; change it only for a deliberate exception.',
      (assessment.refundCentavos / 100).toString(),
    );
    if (refundPesos === null) return null;
    const refundCentavos = refundPesos.trim() ? Math.round(Number(refundPesos) * 100) : 0;
    if (!Number.isFinite(refundCentavos) || refundCentavos < 0) {
      onError('That refund amount is not a number.');
      return null;
    }
    return { refundCentavos, nonRecoverableCentavos };
  }

  return (
    <div className="card" style={{ padding: 0, overflow: 'hidden' }}>
      <button
        type="button"
        onClick={onToggle}
        style={{
          width: '100%',
          textAlign: 'left',
          background: 'none',
          border: 0,
          padding: 14,
          cursor: 'pointer',
          display: 'flex',
          gap: 12,
          alignItems: 'center',
          flexWrap: 'wrap',
        }}
      >
        <span style={{ minWidth: 34 }} className="small muted">
          {isReleased(r) ? '—' : `#${r.seat_no}`}
        </span>
        <span style={{ flex: 1, minWidth: 180 }}>
          <strong>{r.registrant_name}</strong>
          <br />
          <span className="small muted">{r.registrant_email}</span>
        </span>
        <span className="small" style={{ minWidth: 150 }}>
          {money(r.paidCentavos, r.currency)} paid
          {r.total_centavos > 0 && (
            <span
              className="progress"
              style={{ display: 'block', margin: '4px 0 2px', maxWidth: 140 }}
              title={`${Math.round((r.paidCentavos / r.total_centavos) * 100)}% of ${money(r.total_centavos, r.currency)}`}
            >
              <span
                style={{
                  width: `${Math.min(100, (r.paidCentavos / r.total_centavos) * 100)}%`,
                  background: r.overdueCount > 0 ? '#b23a24' : undefined,
                }}
              />
            </span>
          )}
          {r.outstandingCentavos > 0 && (
            <>
              <br />
              <span className="muted">{money(r.outstandingCentavos, r.currency)} left</span>
            </>
          )}
        </span>
        <RowPill registration={r} />
      </button>

      {open && (
        <div style={{ padding: '0 14px 14px', borderTop: '1px solid var(--line)' }}>
          <p className="small muted" style={{ marginTop: 10 }}>
            {r.plan_name} · registered {manilaDate(r.created_at)}
            {r.flag_reason && ` · flagged: ${r.flag_reason}`}
          </p>

          {r.cancellation_requested_at && !r.cancellation_decided_at && (
            <div className="alert alert-info small">
              <div style={{ marginBottom: 8 }}>
                Cancellation requested {manilaDate(r.cancellation_requested_at)}
                {r.cancellation_reason && `: "${r.cancellation_reason}"`}
              </div>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="btn btn-ghost small"
                  disabled={busy}
                  onClick={() => {
                    void (async () => {
                      const picked = await promptRefund(
                        `Approve — cancel ${r.registrant_name}'s place and free seat #${r.seat_no}.`,
                      );
                      if (!picked) return;
                      await run('Cancellation approved — the place is free again.', () =>
                        adminDecideCancellation(adminKey, r.id, {
                          decision: 'approved',
                          reason: r.cancellation_reason ?? undefined,
                          refundCentavos: picked.refundCentavos,
                          nonRecoverableCentavos: picked.nonRecoverableCentavos,
                        }),
                      );
                    })();
                  }}
                >
                  Approve
                </button>
                <button
                  type="button"
                  className="btn btn-ghost small"
                  disabled={busy}
                  onClick={() => {
                    const reason = window.prompt(
                      'Decline this request.\n\n' +
                        'Their place stays held and payments stay due. What should we tell them?',
                    );
                    if (reason === null) return;
                    void run('Request declined — the registrant has been told.', () =>
                      adminDecideCancellation(adminKey, r.id, { decision: 'declined', reason }),
                    );
                  }}
                >
                  Decline
                </button>
              </div>
            </div>
          )}

          <table style={{ width: '100%', borderCollapse: 'collapse', marginBottom: 12 }}>
            <tbody>
              {[...r.charges]
                .sort((a, b) => a.seq - b.seq)
                .map((c) => (
                  <ChargeAdminRow
                    key={c.id}
                    charge={c}
                    busy={busy}
                    onMarkPaid={() => {
                      const method = window.prompt('How was it paid? (bank transfer, GCash, cash)');
                      if (!method) return;
                      const reference = window.prompt('Reference — bank reference, receipt number, etc.');
                      if (!reference) return;
                      void run('Payment recorded — the registrant has been emailed a receipt.', () =>
                        adminMarkChargePaid(adminKey, r.id, c.id, { method, reference }),
                      );
                    }}
                    onWaive={() => {
                      const reason = window.prompt('Why is this being waived? (recorded in the audit trail)');
                      if (!reason) return;
                      void run('Payment waived.', () =>
                        adminSettleChargeWithout(adminKey, r.id, c.id, 'waive', reason),
                      );
                    }}
                    onVoid={() => {
                      const reason = window.prompt('Why is this being voided? (recorded in the audit trail)');
                      if (!reason) return;
                      void run('Payment voided.', () =>
                        adminSettleChargeWithout(adminKey, r.id, c.id, 'void', reason),
                      );
                    }}
                  />
                ))}
            </tbody>
          </table>

          {moving && (
            <TransferPanel
              title={`Move ${r.registrant_name} to another date`}
              loadOptions={() => adminEventTransferOptions(adminKey, r.event_id)}
              onSubmit={(targetEventId, body) => adminTransferRegistration(adminKey, r.id, { ...body, targetEventId })}
              onDone={(message) => {
                setMoving(false);
                onChanged(message);
              }}
              onCancel={() => setMoving(false)}
              currency={r.currency}
            />
          )}

          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            {canMove && !moving && (
              <button type="button" className="btn btn-ghost small" disabled={busy} onClick={() => setMoving(true)}>
                Move to another date
              </button>
            )}
            {isBuddyPartner && (
              <span className="small muted">Buddy place — moves with the person who paid.</span>
            )}
            {r.outstandingCentavos > 0 && r.status !== 'cancelled' && (
              <button
                type="button"
                className="btn btn-ghost small"
                disabled={busy}
                onClick={() => {
                  const note = window.prompt('Anything to add to the reminder? (optional)') ?? '';
                  void run('Reminder sent.', () => adminNudgeRegistration(adminKey, r.id, note || undefined));
                }}
              >
                Send a payment reminder
              </button>
            )}

            {r.status !== 'cancelled' && (
              <button
                type="button"
                className="btn btn-ghost small"
                disabled={busy}
                onClick={() => {
                  void (async () => {
                    const reason = window.prompt(
                      'Why is this being cancelled? (recorded, and emailed to them)',
                    );
                    if (reason === null) return;
                    const picked = await promptRefund(
                      `Cancel ${r.registrant_name}'s place and free seat #${r.seat_no}?`,
                    );
                    if (!picked) return;
                    if (
                      !(await adminConfirm({
                        title: `Cancel ${r.registrant_name}'s place?`,
                        body: `Seat #${r.seat_no} is freed and they are emailed.\n\nRefund recorded: ${picked.refundCentavos ? money(picked.refundCentavos, r.currency) : 'none'}`,
                        confirmLabel: 'Cancel their place',
                        danger: true,
                      }))
                    ) {
                      return;
                    }
                    await run('Registration cancelled and the place freed.', () =>
                      adminCancelRegistration(adminKey, r.id, {
                        reason,
                        refundCentavos: picked.refundCentavos,
                        nonRecoverableCentavos: picked.nonRecoverableCentavos,
                      }),
                    );
                  })();
                }}
              >
                Cancel this place
              </button>
            )}

            {r.status !== 'cancelled' && (
              <button
                type="button"
                className="btn btn-ghost small"
                disabled={busy}
                onClick={async () => {
                  const pesos = window.prompt(
                    `Change what this registration costs.\n\n` +
                      `Currently ${money(r.total_centavos, r.currency)}, of which ` +
                      `${money(r.paidCentavos, r.currency)} is paid.\n\n` +
                      'New total, in pesos:',
                    (r.total_centavos / 100).toFixed(2),
                  );
                  if (pesos === null) return;
                  const totalCentavos = Math.round(Number(pesos) * 100);
                  if (!Number.isFinite(totalCentavos) || totalCentavos < 0) {
                    onError('That total is not a number.');
                    return;
                  }
                  const reason = window.prompt('Why is the price changing? (recorded in the audit trail)');
                  if (!reason) return;
                  const remaining = totalCentavos - r.paidCentavos;
                  const consequence =
                    remaining > 0
                      ? `They will owe ${money(remaining, r.currency)}, replacing what is scheduled now.`
                      : remaining < 0
                        ? `They have overpaid by ${money(-remaining, r.currency)} — that goes into refunds owed.`
                        : 'Nothing further will be owed.';
                  if (!(await adminConfirm({ title: `Change the total to ${money(totalCentavos, r.currency)}?`, body: consequence, confirmLabel: 'Change price' }))) return;
                  void run('Price updated.', () =>
                    adminOverridePrice(adminKey, r.id, { totalCentavos, reason }),
                  );
                }}
              >
                Change the price
              </button>
            )}
          </div>

          {r.refund_centavos != null && r.refund_centavos > 0 && (
            <p className="small" style={{ color: r.refunded_at ? 'var(--muted)' : 'var(--danger)' }}>
              Refund of {money(r.refund_centavos, r.currency)}{' '}
              {r.refunded_at ? (
                `sent ${manilaDate(r.refunded_at)}`
              ) : (
                <>
                  — not yet sent
                  <button
                    type="button"
                    className="linklike small"
                    disabled={busy}
                    style={{ marginLeft: 8 }}
                    onClick={() => {
                      const reference = window.prompt(
                        `Mark ${money(r.refund_centavos!, r.currency)} as sent.\n\n` +
                          'Bank reference or transfer id:',
                      );
                      if (!reference) return;
                      void run('Refund marked as sent.', () =>
                        adminMarkRefundSent(adminKey, r.id, reference),
                      );
                    }}
                  >
                    Mark as sent
                  </button>
                </>
              )}
            </p>
          )}

          {transfers.length > 0 && (
            <div className="small" style={{ marginTop: 10 }}>
              <strong>Transfers</strong>
              <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
                {transfers.map((t) => (
                  <li key={t.id}>
                    {manilaDate(t.created_at)} by {t.actor}: seat #{t.from_seat ?? '—'} → #{t.to_seat ?? '—'} — {t.reason}
                    {t.capacity_overridden && ' (over capacity)'}
                    {t.price_difference_centavos !== 0 &&
                      ` · price difference ${money(t.price_difference_centavos, r.currency)}`}
                  </li>
                ))}
              </ul>
            </div>
          )}

          <AuditTrail entries={audit} />
        </div>
      )}
    </div>
  );
}

function RowPill({ registration: r }: { registration: AdminRegistration }) {
  if (r.status === 'cancelled') return <span className="pill pill-bad">Cancelled</span>;
  if (r.status === 'expired') return <span className="pill">Lapsed</span>;
  if (r.status === 'pending_payment') return <span className="pill pill-warn">Holding</span>;
  if (r.cancellation_requested_at && !r.cancellation_decided_at) {
    return <span className="pill pill-warn">Cancel requested</span>;
  }
  if (r.overdueCount > 0) return <span className="pill pill-bad">Overdue</span>;
  if (r.flagged_at) return <span className="pill pill-warn">Flagged</span>;
  if (r.outstandingCentavos === 0) return <span className="pill pill-ok">Paid in full</span>;
  return <span className="pill pill-ok">Confirmed</span>;
}

function ChargeAdminRow({
  charge: c,
  busy,
  onMarkPaid,
  onWaive,
  onVoid,
}: {
  charge: AdminCharge;
  busy: boolean;
  onMarkPaid: () => void;
  onWaive: () => void;
  onVoid: () => void;
}) {
  const payable = c.status === 'scheduled' || c.status === 'awaiting_payment';
  const overdue = payable && Date.parse(c.due_at) < Date.now();

  return (
    <tr style={{ borderTop: '1px solid var(--line)' }}>
      <td style={{ padding: '8px 0' }}>
        <span className="small">{c.label}</span>
        <br />
        <span className="small muted">
          {c.status === 'paid' && c.paid_at
            ? `Paid ${manilaDate(c.paid_at)}${c.paid_method ? ` · ${c.paid_method}` : ''}${c.paid_reference ? ` · ${c.paid_reference}` : ''}${c.receipt_no ? ` · ${c.receipt_no}` : ''}`
            : c.is_deposit
              ? 'Due at registration'
              : `Due ${manilaDate(c.due_at)}`}
          {c.void_reason && ` · ${c.void_reason}`}
        </span>
        <ReminderLine charge={c} />
      </td>
      <td className="small" style={{ padding: '8px 0', textAlign: 'right', whiteSpace: 'nowrap' }}>
        {money(c.amount_centavos, c.currency)}
      </td>
      <td style={{ padding: '8px 0 8px 10px', textAlign: 'right', whiteSpace: 'nowrap' }}>
        {c.status === 'paid' && <span className="pill pill-ok">Paid</span>}
        {c.status === 'waived' && <span className="pill">Waived</span>}
        {c.status === 'void' && <span className="pill">Void</span>}
        {payable && (
          <>
            <span className={overdue ? 'pill pill-bad' : 'pill pill-warn'}>{overdue ? 'Overdue' : 'Due'}</span>
            <button type="button" className="linklike small" disabled={busy} onClick={onMarkPaid} style={{ marginLeft: 8 }}>
              Mark paid
            </button>
            <button type="button" className="linklike small" disabled={busy} onClick={onWaive} style={{ marginLeft: 8 }}>
              Waive
            </button>
            <button type="button" className="linklike small" disabled={busy} onClick={onVoid} style={{ marginLeft: 8 }}>
              Void
            </button>
          </>
        )}
      </td>
    </tr>
  );
}

const REMINDER_LABEL: Record<AdminChargeReminder['tier'], string> = {
  due_in_7d: '7 days before',
  due_today: 'due date',
  overdue_3d: '3 days overdue',
  overdue_7d: '7 days overdue',
};

const DELIVERY_LABEL: Record<string, string> = {
  delivered: 'delivered',
  bounced: 'bounced',
  complained: 'marked as spam',
  rejected: 'rejected',
  delayed: 'delayed',
};
const DELIVERY_PROBLEM = ['bounced', 'complained', 'rejected'];

/**
 * The automatic reminders the sweep has sent for this charge. A row only
 * exists once the email actually left — a failed send deletes its claim.
 */
function ReminderLine({ charge: c }: { charge: AdminCharge }) {
  const sent = c.reminders ?? [];
  if (sent.length === 0) {
    if (c.status !== 'scheduled' && c.status !== 'awaiting_payment') return null;
    return (
      <>
        <br />
        <span className="small muted">No reminders sent yet</span>
      </>
    );
  }
  return (
    <>
      <br />
      <span className="small muted">
        Reminded:{' '}
        {sent.map((r, i) => (
          <span key={r.tier} title={[r.sent_to && `Sent to ${r.sent_to}`, r.delivery_detail].filter(Boolean).join(' — ') || undefined}>
            {i > 0 && ' · '}
            {manilaDate(r.sent_at)} ({REMINDER_LABEL[r.tier]})
            {r.delivery_status && r.delivery_status !== 'sent' && (
              <>
                {' — '}
                <span style={DELIVERY_PROBLEM.includes(r.delivery_status) ? { color: 'var(--danger-fg)', fontWeight: 600 } : undefined}>
                  {DELIVERY_LABEL[r.delivery_status]}
                </span>
              </>
            )}
          </span>
        ))}
        {sent[sent.length - 1].sent_to && ` → ${sent[sent.length - 1].sent_to}`}
      </span>
    </>
  );
}

/**
 * What happened to this registration, and who says so.
 *
 * The actor is labelled with its source, because under a shared key a name is
 * something the operator typed — corroborated by the IP and nothing else. Not
 * spelling that out would make the log look like proof of who acted.
 */
function AuditTrail({ entries }: { entries: AuditEntry[] }) {
  if (entries.length === 0) return null;
  return (
    <details style={{ marginTop: 12 }}>
      <summary className="small muted" style={{ cursor: 'pointer' }}>
        History ({entries.length})
      </summary>
      <table style={{ width: '100%', borderCollapse: 'collapse', marginTop: 8 }}>
        <tbody>
          {entries.map((a) => (
            <tr key={a.id} style={{ borderTop: '1px solid var(--line)' }}>
              <td className="small" style={{ padding: '6px 0' }}>
                <code style={{ fontSize: '0.85em' }}>{a.action}</code>
                {a.note && (
                  <>
                    <br />
                    <span className="muted">{a.note}</span>
                  </>
                )}
              </td>
              <td className="small muted" style={{ padding: '6px 0', textAlign: 'right', whiteSpace: 'nowrap' }}>
                {a.amount_centavos != null && (
                  <>
                    {money(a.amount_centavos, a.currency ?? 'PHP')}
                    <br />
                  </>
                )}
                {manilaDate(a.created_at)}
                <br />
                <span title={a.source_ip ?? ''}>
                  {a.actor_label}
                  {a.actor_source === 'shared_key' && ' · shared key'}
                  {a.actor_source === 'system' && ' · automatic'}
                </span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </details>
  );
}
