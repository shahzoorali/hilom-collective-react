import { useCallback, useEffect, useState } from 'react';
import {
  adminListClasses,
  adminGetClassSessions,
  adminCancelClassSession,
  classPriceLabel,
  type AdminClass,
  type AdminClassSession,
} from '../../lib/booking';
import { money } from '../../components/Layout';
import { Meter } from './ui/Charts';
import { CalendarView, type CalendarItem } from './ui/CalendarView';
import { EmptyState } from './ui/EmptyState';
import { downloadCsv } from './ui/DataTable';
import { adminToast } from './ui/feedback';
import TransferPanel from './TransferPanel';
import { adminClassTransferOptions, adminTransferClassRegistration } from '../../lib/cms';

/**
 * Admin → Classes (docs/admin-dashboard-plan.md §5).
 *
 * The lever the panel never had: a facilitator could create a class, schedule
 * dates, see the roster and cancel one — an admin could do none of it. If a
 * facilitator stopped responding a week before a class, there was no way to
 * see who was booked or cancel it. The only class-shaped thing anywhere in
 * the panel was the refund queue inside Payouts.
 *
 * Cancel-a-date calls the exact same function the facilitator portal calls
 * (backend/src/lib/class-cancellation.ts), so a refund and an attendee email
 * are identical whoever pressed the button — see that file's header comment.
 */

const manilaDate = (iso: string) =>
  new Intl.DateTimeFormat('en-PH', {
    timeZone: 'Asia/Manila',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(new Date(iso));

export default function ClassesTab({ adminKey }: { adminKey: string }) {
  const [classes, setClasses] = useState<AdminClass[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [view, setView] = useState<'list' | 'calendar'>('list');
  const [calItems, setCalItems] = useState<CalendarItem[] | null>(null);

  const reload = useCallback(() => {
    adminListClasses(adminKey)
      .then(setClasses)
      .catch((e: Error) => setError(e.message));
  }, [adminKey]);

  useEffect(reload, [reload]);

  function flash(message: string) {
    adminToast.success(message);
  }

  // The calendar needs every class's dates, which the list endpoint does not
  // carry — fetched once, on first switch to the calendar.
  useEffect(() => {
    if (view !== 'calendar' || calItems || !classes) return;
    Promise.all(
      classes.map((c) =>
        adminGetClassSessions(adminKey, c.id)
          .then((r) =>
            r.sessions.map<CalendarItem>((s) => ({
              id: `${c.id}:${s.id}`,
              at: s.starts_at,
              label: `${c.title} (${s.seatsTaken}/${s.capacity})`,
              tone: s.status === 'cancelled' ? 'bad' : !s.meetsMinimum && s.status === 'scheduled' ? 'warn' : 'ok',
            })),
          )
          .catch(() => [] as CalendarItem[]),
      ),
    ).then((all) => setCalItems(all.flat()));
  }, [view, calItems, classes, adminKey]);

  return (
    <div className="panel">
      <div className="page-head" style={{ marginBottom: '0.25rem' }}>
        <h2>Classes</h2>
        <div className="seg" role="group" aria-label="View">
          <button type="button" aria-pressed={view === 'list'} onClick={() => setView('list')}>List</button>
          <button type="button" aria-pressed={view === 'calendar'} onClick={() => setView('calendar')}>Calendar</button>
        </div>
      </div>
      <p className="small muted" style={{ marginTop: 0, marginBottom: '1.25rem' }}>
        Every group class any facilitator teaches. Open one to see its scheduled dates and who has
        joined, and to cancel a date if the facilitator can't run it.
      </p>

      {error && <div className="alert alert-error" style={{ marginBottom: 14 }}>{error}</div>}
      {classes === null && !error && (
        <div style={{ display: 'grid', gap: 10 }} aria-hidden="true">
          {[0, 1, 2].map((i) => (
            <div key={i} className="panel" style={{ padding: '0.9rem 1.1rem' }}>
              <span className="skeleton" style={{ width: '40%', height: '1em' }} />
              <span className="skeleton" style={{ width: '25%', height: '0.8em', marginTop: 6 }} />
            </div>
          ))}
        </div>
      )}

      {classes !== null && classes.length === 0 && (
        <EmptyState icon="yoga" title="No classes yet" body="Group classes appear here once a facilitator creates one." />
      )}

      {view === 'calendar' && classes !== null && classes.length > 0 && (
        calItems ? (
          <CalendarView
            items={calItems}
            onPick={(id) => {
              setOpenId(id.split(':')[0]);
              setView('list');
            }}
          />
        ) : (
          <p className="small muted">Loading every class's dates…</p>
        )
      )}

      {view === 'list' && classes !== null && classes.length > 0 && (
        <div style={{ display: 'grid', gap: 10 }}>
          {classes.map((c) => {
            const open = openId === c.id;
            return (
              <div key={c.id} className="panel" style={{ padding: 0 }}>
                <button
                  type="button"
                  onClick={() => setOpenId(open ? null : c.id)}
                  aria-expanded={open}
                  style={{
                    width: '100%',
                    background: 'none',
                    border: 0,
                    padding: '0.9rem 1.1rem',
                    textAlign: 'left',
                    cursor: 'pointer',
                    display: 'flex',
                    gap: 12,
                    alignItems: 'center',
                    flexWrap: 'wrap',
                  }}
                >
                  <span style={{ flex: '1 1 240px', minWidth: 0 }}>
                    <strong style={{ display: 'block' }}>
                      {c.title}
                      {!c.is_active && (
                        <span className="pill" style={{ marginLeft: 8 }}>
                          Deactivated
                        </span>
                      )}
                    </strong>
                    <span className="small muted">
                      {c.facilitators?.display_name ?? 'Unknown facilitator'} ·{' '}
                      {classPriceLabel(c, money)} · up to {c.max_joiners}
                    </span>
                  </span>

                  <span style={{ textAlign: 'right', minWidth: 160 }}>
                    {c.nextSessionAt ? (
                      <>
                        <span style={{ display: 'block' }}>Next: {manilaDate(c.nextSessionAt)}</span>
                        <span className="small muted" style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
                          <Meter value={c.nextSessionSeatsTaken ?? 0} max={c.max_joiners} label="Seats taken, next date" /> ·{' '}
                          {c.upcomingSessionCount} upcoming
                        </span>
                      </>
                    ) : (
                      <span className="small muted">No upcoming dates</span>
                    )}
                  </span>

                  <span aria-hidden style={{ color: 'var(--muted)' }}>
                    {open ? '▲' : '▼'}
                  </span>
                </button>

                {open && (
                  <div style={{ padding: '0 1.1rem 1.1rem', borderTop: '1px solid var(--line)' }}>
                    <ClassSessions
                      adminKey={adminKey}
                      classId={c.id}
                      onError={setError}
                      onCancelled={(message) => {
                        flash(message);
                        reload();
                      }}
                    />
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function ClassSessions({
  adminKey,
  classId,
  onError,
  onCancelled,
}: {
  adminKey: string;
  classId: string;
  onError: (message: string | null) => void;
  onCancelled: (message: string) => void;
}) {
  const [sessions, setSessions] = useState<AdminClassSession[] | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  /** Seat being moved to another session (0080). */
  const [movingId, setMovingId] = useState<string | null>(null);

  const reload = useCallback(() => {
    adminGetClassSessions(adminKey, classId)
      .then((r) => setSessions(r.sessions))
      .catch((e: Error) => onError(e.message));
  }, [adminKey, classId, onError]);

  useEffect(reload, [reload]);

  async function cancel(session: AdminClassSession) {
    const reason = window.prompt(
      `Cancel the ${manilaDate(session.starts_at)} date?\n\n` +
        `${session.seatsTaken} seat${session.seatsTaken === 1 ? '' : 's'} will be released, and ` +
        `anyone who paid will be emailed and added to the refund queue.\n\n` +
        `Reason (shown to attendees):`,
    );
    if (reason === null) return;

    setBusyId(session.id);
    onError(null);
    try {
      const r = await adminCancelClassSession(adminKey, session.id, reason.trim() || undefined);
      onCancelled(
        `Cancelled. ${r.registrationsCancelled} registration${r.registrationsCancelled === 1 ? '' : 's'} released` +
          (r.refundsOwed > 0 ? `, ${money(r.refundTotalCentavos)} now owed to ${r.refundsOwed} of them.` : '.'),
      );
      reload();
    } catch (e) {
      onError((e as Error).message);
    } finally {
      setBusyId(null);
    }
  }

  if (sessions === null) return <p className="small muted" style={{ marginTop: 10 }}>Loading dates…</p>;
  if (sessions.length === 0) return <p className="small muted">No dates have been scheduled.</p>;

  return (
    <div style={{ display: 'grid', gap: 8, marginTop: 10 }}>
      {sessions.map((s) => {
        const live = s.roster.filter((r) => r.status !== 'cancelled');
        return (
          <div key={s.id} className="panel" style={{ background: 'var(--panel-alt, transparent)' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
              <span>
                <strong style={{ display: 'block' }}>{manilaDate(s.starts_at)}</strong>
                <span className="small muted" style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
                  <Meter value={s.seatsTaken} max={s.capacity} />
                  {!s.meetsMinimum && s.status === 'scheduled' && <span className="pill pill-warn">below minimum ({s.min_joiners})</span>}
                </span>
              </span>

              <span>
                {s.status === 'cancelled' && <span className="pill pill-bad">Cancelled</span>}
                {s.status === 'completed' && <span className="pill pill-ok">Completed</span>}
                {s.status === 'scheduled' && <span className="pill pill-warn">Scheduled</span>}
              </span>

              {live.length > 0 && (
                <button
                  type="button"
                  className="btn btn-ghost small"
                  onClick={() =>
                    downloadCsv(
                      `roster-${s.starts_at.slice(0, 10)}`,
                      ['name', 'email', 'status', 'refund_owed'],
                      live.map((r) => [
                        r.client_name ?? '',
                        r.client_email,
                        r.status,
                        r.refund_centavos && !r.refunded_at ? (r.refund_centavos / 100).toFixed(2) : '',
                      ]),
                    )
                  }
                >
                  Export roster
                </button>
              )}
              {s.status === 'scheduled' && (
                <button
                  type="button"
                  className="btn btn-ghost small"
                  style={{ color: '#8c2f1d', borderColor: '#f5c6bd' }}
                  onClick={() => void cancel(s)}
                  disabled={busyId === s.id}
                >
                  {busyId === s.id ? 'Cancelling…' : 'Cancel this date'}
                </button>
              )}
            </div>

            {s.cancelled_at && (
              <p className="small muted" style={{ margin: '6px 0 0' }}>
                Cancelled {manilaDate(s.cancelled_at)}
                {s.cancellation_reason ? ` — ${s.cancellation_reason}` : ''}
              </p>
            )}

            {live.length > 0 && (
              <div style={{ marginTop: 10, display: 'grid', gap: 2 }}>
                {live.map((seat) => (
                  <div key={seat.id}>
                  <div
                    className="small"
                    style={{ display: 'flex', justifyContent: 'space-between', gap: 8, padding: '3px 0' }}
                  >
                    <span>
                      {seat.client_name ?? seat.client_email}
                      {seat.status === 'pending_payment' && (
                        <span className="muted"> — checkout not finished</span>
                      )}
                    </span>
                    {seat.refund_centavos != null && seat.refund_centavos > 0 && (
                      <span className={seat.refunded_at ? 'muted' : ''} style={{ color: seat.refunded_at ? undefined : 'var(--danger-fg)' }}>
                        {money(seat.refund_centavos)} {seat.refunded_at ? 'refunded' : 'owed'}
                      </span>
                    )}
                    {s.status === 'scheduled' &&
                      (seat.status === 'pending_payment' || seat.status === 'confirmed') &&
                      movingId !== seat.id && (
                        <button type="button" className="linklike small" onClick={() => setMovingId(seat.id)}>
                          Move to another session
                        </button>
                      )}
                  </div>
                  {movingId === seat.id && (
                    <TransferPanel
                      title={`Move ${seat.client_name ?? seat.client_email} to another session`}
                      loadOptions={() => adminClassTransferOptions(adminKey, seat.id).then((r) => r.options)}
                      onSubmit={(targetSessionId, body) =>
                        adminTransferClassRegistration(adminKey, seat.id, { ...body, targetSessionId })
                      }
                      onDone={(message) => {
                        setMovingId(null);
                        onCancelled(message);
                        reload();
                      }}
                      onCancel={() => setMovingId(null)}
                      currentPriceCentavos={s.price_centavos}
                      currency={s.currency}
                    />
                  )}
                  </div>
                ))}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
