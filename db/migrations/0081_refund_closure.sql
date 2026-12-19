-- "No refund needed" (Canny: "Admin Payouts – Refund Closure Option").
--
-- A cancelled class seat or event place gets `refund_centavos` and then waits
-- in the refund queue until someone records a refund as sent. Some never get
-- one: a test booking, a non-refundable cancellation, a waived refund. Until
-- now the only way out was to type a made-up reference into "Mark refunded",
-- which records a refund that never happened.
--
-- Closing moves the amount out of `refund_centavos` and into
-- `refund_waived_centavos`. Every "owed" rule in the system is
-- `refund_centavos > 0 and refunded_at is null` (admin-queues.ts, the
-- v_refund_lines view in 0070, the people and roster totals, payout
-- clawbacks), so a closed refund drops out of all of them at once: it leaves
-- the owed total, raises no Finance exception, is not counted as an accrual
-- refund, and no payout is clawed back for it. No refund transaction or
-- adjustment is recorded. The original amount, the reason and who closed it
-- stay on the row for the audit trail.
--
-- A refund is either sent or closed, never both.

alter table public.class_registrations
  add column if not exists refund_closed_at timestamptz,
  add column if not exists refund_closed_reason text,
  add column if not exists refund_closed_by text,
  add column if not exists refund_waived_centavos int check (refund_waived_centavos >= 0);

alter table public.event_registrations
  add column if not exists refund_closed_at timestamptz,
  add column if not exists refund_closed_reason text,
  add column if not exists refund_closed_by text,
  add column if not exists refund_waived_centavos int check (refund_waived_centavos >= 0);

alter table public.class_registrations drop constraint if exists class_registrations_refund_sent_or_closed;
alter table public.class_registrations add constraint class_registrations_refund_sent_or_closed
  check (refund_closed_at is null or refunded_at is null);

alter table public.event_registrations drop constraint if exists event_registrations_refund_sent_or_closed;
alter table public.event_registrations add constraint event_registrations_refund_sent_or_closed
  check (refund_closed_at is null or refunded_at is null);

comment on column public.class_registrations.refund_waived_centavos is
  'What was owed when an admin closed the refund as "No refund needed" (0081). '
  'refund_centavos is cleared at the same moment so nothing counts it as owed.';
comment on column public.event_registrations.refund_waived_centavos is
  'What was owed when an admin closed the refund as "No refund needed" (0081). '
  'refund_centavos is cleared at the same moment so nothing counts it as owed.';
