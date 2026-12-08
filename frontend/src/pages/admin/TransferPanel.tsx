import { useEffect, useState } from 'react';
import { money } from '../../components/Layout';
import type { TransferOption, TransferRequest, TransferResult } from '../../lib/cms';
import { adminConfirm } from './ui/feedback';

/**
 * Move a place to another date or session (0080, Canny "Participant Transfer
 * / Rescheduling"). Shared by event registrations (one place, or everyone on
 * a postponed date) and group-class seats.
 *
 * The payment stays valid: nothing is cancelled, refunded or charged. A price
 * difference is shown here and flagged for an admin to settle by hand.
 */
export default function TransferPanel({
  title,
  loadOptions,
  onSubmit,
  onDone,
  onCancel,
  currentPriceCentavos,
  currency = 'PHP',
  people = 1,
}: {
  /** e.g. "Move Ana Cruz to another date". */
  title: string;
  loadOptions: () => Promise<TransferOption[]>;
  onSubmit: (targetId: string, body: TransferRequest) => Promise<TransferResult | { moved: unknown[]; failed: { name: string; error: string }[] }>;
  onDone: (message: string) => void;
  onCancel: () => void;
  /** What this place was priced at, for the class price-difference preview. */
  currentPriceCentavos?: number;
  currency?: string;
  /** How many places move (a buddy pair is 2; a whole date is its roster). */
  people?: number;
}) {
  const [options, setOptions] = useState<TransferOption[] | null>(null);
  const [targetId, setTargetId] = useState('');
  const [reason, setReason] = useState('');
  const [override, setOverride] = useState(false);
  const [notify, setNotify] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    loadOptions()
      .then(setOptions)
      .catch((e: Error) => {
        setOptions([]);
        setError(e.message);
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const target = options?.find((o) => o.id === targetId) ?? null;
  const tooFull = !!target && target.remaining !== null && target.remaining < people;
  const priceDiff =
    target?.priceCentavos != null && currentPriceCentavos != null ? target.priceCentavos - currentPriceCentavos : 0;

  const when = (iso: string) =>
    new Date(iso).toLocaleString('en-PH', { timeZone: 'Asia/Manila', dateStyle: 'medium', timeStyle: 'short' });

  async function submit() {
    if (!target) return setError('Choose where to move them.');
    if (!reason.trim()) return setError('Give a short reason — it is recorded with the transfer.');
    if (tooFull && !override) return setError('That date is full. Tick "allow over capacity" to move them anyway.');
    const ok = await adminConfirm({
      title: `Move to ${target.title}, ${when(target.startsAt)}?`,
      body:
        `Their payment carries over — nothing is cancelled, refunded or charged.` +
        (notify ? ' They and the host are emailed the new details.' : ' Nobody is emailed.') +
        (priceDiff !== 0 ? `\n\nPrice difference: ${money(priceDiff, currency)} — settle it by hand.` : ''),
      confirmLabel: 'Move',
    });
    if (!ok) return;

    setBusy(true);
    setError(null);
    try {
      const result = await onSubmit(target.id, { reason: reason.trim(), overrideCapacity: override, notify });
      if ('failed' in result) {
        const msg =
          `Moved ${result.moved.length}.` +
          (result.failed.length ? ` Could not move ${result.failed.map((f) => `${f.name} (${f.error})`).join('; ')}.` : '');
        onDone(msg);
      } else {
        const diff = result.priceDifferenceCentavos;
        onDone(
          `Moved to ${target.title}, ${when(target.startsAt)}.` +
            (diff !== 0 ? ` Price difference ${money(diff, currency)} flagged for review.` : '') +
            (result.capacityOverridden ? ' (over capacity)' : ''),
        );
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="panel" style={{ margin: '10px 0', padding: 12 }}>
      <strong>{title}</strong>
      {error && (
        <div className="alert alert-error small" style={{ marginTop: 8 }}>
          {error}
        </div>
      )}
      {options === null ? (
        <div className="spinner" aria-label="Loading" />
      ) : options.length === 0 ? (
        <p className="small muted">No upcoming dates to move to.</p>
      ) : (
        <div style={{ display: 'grid', gap: 8, marginTop: 8 }}>
          <select value={targetId} onChange={(e) => setTargetId(e.target.value)}>
            <option value="">Choose a date…</option>
            {options.map((o) => (
              <option key={o.id} value={o.id} disabled={o.sameHost === false}>
                {o.title} — {when(o.startsAt)} —{' '}
                {o.remaining === null ? 'no limit' : `${o.remaining} of ${o.capacity} left`}
                {o.sameSeries || o.sameClass ? ' ★' : ''}
                {o.sameHost === false ? ' (different host)' : ''}
                {o.priceCentavos != null ? ` — ${money(o.priceCentavos, o.currency ?? currency)}` : ''}
              </option>
            ))}
          </select>
          <span className="small muted">★ same series or class. Dates run by a different host can’t take a paid place.</span>

          {tooFull && (
            <label className="small" style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
              <input type="checkbox" checked={override} onChange={(e) => setOverride(e.target.checked)} />
              Allow over capacity ({target!.remaining} left, moving {people})
            </label>
          )}
          {priceDiff !== 0 && (
            <div className="alert alert-info small">
              That session is priced {money(Math.abs(priceDiff), currency)} {priceDiff > 0 ? 'more' : 'less'}. Nothing is
              charged or refunded automatically — settle the difference by hand.
            </div>
          )}

          <input
            placeholder="Reason (recorded), e.g. Event postponed by the host"
            value={reason}
            maxLength={500}
            onChange={(e) => setReason(e.target.value)}
          />
          <label className="small" style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
            <input type="checkbox" checked={notify} onChange={(e) => setNotify(e.target.checked)} />
            Email the participant (with the updated calendar invite) and the host
          </label>
          <div style={{ display: 'flex', gap: 8 }}>
            <button type="button" className="btn btn-primary small" disabled={busy || !targetId} onClick={() => void submit()}>
              {busy ? 'Moving…' : 'Move'}
            </button>
            <button type="button" className="btn btn-ghost small" disabled={busy} onClick={onCancel}>
              Cancel
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
