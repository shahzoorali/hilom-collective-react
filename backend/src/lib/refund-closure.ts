/**
 * Closes an owed refund as "No refund needed" (0081).
 *
 * For a cancelled class seat or event place that will never be refunded: a
 * test booking, a non-refundable cancellation, a waived refund. It records a
 * reason and who closed it, moves the amount into `refund_waived_centavos`
 * and clears `refund_centavos`, which is what every "owed" rule keys on. No
 * refund is recorded as sent and no payment or ledger entry is written.
 *
 * Compare-and-set on the write, like marking a refund sent: two admins
 * working the queue at once cannot both act on the same row, and a refund
 * that was just sent cannot be closed under the person who sent it.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { recordAudit, type AuditActor } from './audit.js';

export type RefundTable = 'class_registrations' | 'event_registrations';

export class RefundClosureError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'RefundClosureError';
  }
}

export async function closeRefund(
  supabase: SupabaseClient,
  table: RefundTable,
  registrationId: string,
  reasonRaw: unknown,
  actor: AuditActor,
): Promise<{ id: string; closedAt: string; waivedCentavos: number }> {
  const reason = typeof reasonRaw === 'string' ? reasonRaw.trim().slice(0, 500) : '';
  if (!reason) throw new RefundClosureError('Give a reason — it is kept with the closed refund.', 400);

  const select =
    table === 'event_registrations'
      ? 'id, event_id, refund_centavos, refunded_at, refund_closed_at'
      : 'id, refund_centavos, refunded_at, refund_closed_at';
  const { data: row, error } = await supabase
    .from(table)
    .select(select)
    .eq('id', registrationId)
    .maybeSingle<{
      id: string;
      event_id?: string;
      refund_centavos: number | null;
      refunded_at: string | null;
      refund_closed_at: string | null;
    }>();
  if (error) throw error;
  if (!row) throw new RefundClosureError('Registration not found', 404);
  if (row.refund_closed_at) throw new RefundClosureError('This refund is already closed.', 409);
  if (row.refunded_at) throw new RefundClosureError('This refund was already sent, so it cannot be closed.', 409);
  if (!row.refund_centavos || row.refund_centavos <= 0) {
    throw new RefundClosureError('No refund is owed on this registration.', 400);
  }

  const owed = row.refund_centavos;
  const closedAt = new Date().toISOString();
  const { data: closed, error: updateError } = await supabase
    .from(table)
    .update({
      refund_waived_centavos: owed,
      refund_centavos: null,
      refund_closed_at: closedAt,
      refund_closed_reason: reason,
      refund_closed_by: actor.label,
    })
    .eq('id', registrationId)
    .eq('refund_centavos', owed)
    .is('refunded_at', null)
    .is('refund_closed_at', null)
    .select('id')
    .maybeSingle<{ id: string }>();
  if (updateError) throw updateError;
  if (!closed) {
    throw new RefundClosureError('That refund changed while you were working — reload and try again.', 409);
  }

  // No amountCentavos: that field marks money that moved, and nothing did.
  await recordAudit(actor, {
    action: table === 'event_registrations' ? 'registration.refund_closed' : 'class_registration.refund_closed',
    targetTable: table,
    targetId: registrationId,
    eventId: row.event_id ?? null,
    before: { refund_centavos: owed },
    after: { refund_centavos: null, refund_waived_centavos: owed },
    note: `Closed as no refund needed (${owed / 100} not refunded): ${reason}`,
  });

  return { id: registrationId, closedAt, waivedCentavos: owed };
}
