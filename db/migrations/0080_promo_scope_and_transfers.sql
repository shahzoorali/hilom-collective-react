-- Two Canny requests in one migration:
--
--   1. "Enable Promo Codes for Events" — 0062 already lets a code discount an
--      event ticket. This adds what that request asked for on top:
--        * a start date (`starts_at`) alongside the existing expiry,
--        * a redemption limit (`max_redemptions`), counted across courses and
--          events by promo_code_redemptions(),
--        * scoping a code to particular events (`event_ids`; null = every
--          event, the 0062 behaviour),
--        * 100% codes for complimentary places. A charge must be more than
--          zero (0016), so a free place has no charges at all and is
--          confirmed on the spot — the same shape a buddy-rate partner
--          already has (0078).
--
--   2. "Admin: Participant Transfer / Rescheduling" — moves a registration
--      to another event date or class session without cancelling it, keeping
--      every payment row. Logged in registration_transfers.

-- ---------------------------------------------------------------------------
-- 1. Promo codes
-- ---------------------------------------------------------------------------
alter table public.promo_codes
  add column if not exists starts_at timestamptz,
  add column if not exists max_redemptions int check (max_redemptions is null or max_redemptions > 0),
  add column if not exists event_ids uuid[];

comment on column public.promo_codes.starts_at is
  'Code is refused before this instant (0080). Null = valid immediately.';
comment on column public.promo_codes.max_redemptions is
  'How many times the code can be used in total, courses and events together '
  '(0080). Null = unlimited. See promo_code_redemptions().';
comment on column public.promo_codes.event_ids is
  'The events this code works on (0080). Null = every event, provided '
  'applies_to_events is on. Ignored for courses.';

-- What counts as a use: a course order that was not refunded, and an event
-- place that is held, confirmed or attended. An abandoned or expired checkout
-- gives its use back.
create or replace function public.promo_code_redemptions(p_promo_code_id uuid)
returns int
language sql
stable
security definer
set search_path = ''
as $$
  select
    (select count(*)::int from public.orders
      where promo_code_id = p_promo_code_id and status <> 'refunded')
  + (select count(*)::int from public.event_registrations
      where promo_code_id = p_promo_code_id
        and status in ('pending_payment', 'confirmed', 'completed'));
$$;

revoke all on function public.promo_code_redemptions(uuid) from public, anon, authenticated;
grant execute on function public.promo_code_redemptions(uuid) to service_role;

drop function if exists public.claim_event_seat(uuid, uuid, text, text, jsonb, jsonb, int, int, uuid);

create or replace function public.claim_event_seat(
  p_event_id       uuid,
  p_plan_id        uuid,
  p_buyer_email    text,
  p_buyer_sub      text,
  p_registrant     jsonb,
  p_charges        jsonb,
  p_hold_minutes   int,
  p_total_centavos int default null,
  -- Only the code, never an amount (see 0062).
  p_promo_code_id  uuid default null
) returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_event    public.events%rowtype;
  v_plan     public.event_payment_plans%rowtype;
  v_promo    public.promo_codes%rowtype;
  v_taken    int;
  v_seat     int;
  v_sum      int;
  v_total    int;
  v_discount int := 0;
  v_comp     boolean := false;
  v_reg_id   uuid;
  v_hold     timestamptz := now() + make_interval(mins => p_hold_minutes);
begin
  select * into v_event from public.events where id = p_event_id for update;
  if not found then
    raise exception 'event_not_found' using errcode = 'P0002';
  end if;

  if not v_event.ticketing_enabled or v_event.status <> 'published' then
    raise exception 'ticketing_closed' using errcode = 'P0001';
  end if;
  if v_event.capacity is null then
    raise exception 'capacity_not_configured' using errcode = 'P0001';
  end if;
  if v_event.registration_opens_at is not null and now() < v_event.registration_opens_at then
    raise exception 'registration_not_open' using errcode = 'P0001';
  end if;
  if v_event.registration_closes_at is not null and now() > v_event.registration_closes_at then
    raise exception 'registration_closed' using errcode = 'P0001';
  end if;

  select * into v_plan from public.event_payment_plans
   where id = p_plan_id and event_id = p_event_id and is_active;
  if not found then
    raise exception 'plan_not_available' using errcode = 'P0001';
  end if;
  if (v_plan.available_from is not null and now() < v_plan.available_from)
     or (v_plan.available_until is not null and now() > v_plan.available_until) then
    raise exception 'plan_not_available' using errcode = 'P0001';
  end if;

  select coalesce(sum((c->>'amount_centavos')::int), 0) into v_sum
    from jsonb_array_elements(coalesce(p_charges, '[]'::jsonb)) c;

  if v_plan.is_pay_what_you_want then
    if p_promo_code_id is not null then
      raise exception 'promo_not_applicable' using errcode = 'P0001';
    end if;
    if p_total_centavos is null then
      raise exception 'amount_required' using errcode = 'P0001';
    end if;
    if p_total_centavos <= 0 then
      raise exception 'amount_below_minimum' using errcode = 'P0001';
    end if;
    if p_total_centavos < coalesce(v_plan.min_centavos, 1) then
      raise exception 'amount_below_minimum' using errcode = 'P0001';
    end if;
    if v_sum <> p_total_centavos then
      raise exception 'charge_total_mismatch' using errcode = 'P0001';
    end if;
    v_total := p_total_centavos;
  else
    if p_promo_code_id is not null then
      if v_plan.kind <> 'full' then
        raise exception 'promo_not_applicable' using errcode = 'P0001';
      end if;
      -- Locked so two buyers cannot both take the last use of a limited code.
      select * into v_promo from public.promo_codes where id = p_promo_code_id for update;
      if not found or not v_promo.is_active or not v_promo.applies_to_events
         or (v_promo.expires_at is not null and v_promo.expires_at < now())
         or (v_promo.starts_at is not null and v_promo.starts_at > now())
         or (v_promo.event_ids is not null and not (p_event_id = any (v_promo.event_ids))) then
        raise exception 'promo_invalid' using errcode = 'P0001';
      end if;
      if v_promo.max_redemptions is not null
         and public.promo_code_redemptions(v_promo.id) >= v_promo.max_redemptions then
        raise exception 'promo_used_up' using errcode = 'P0001';
      end if;
      v_discount := case
        when v_promo.discount_type = 'percent'
          then round(v_plan.total_centavos * v_promo.discount_value / 100.0)::int
        else least(v_promo.discount_value, v_plan.total_centavos)
      end;
      -- A code that covers the whole price is a complimentary place: no
      -- charges (a charge must be > 0), confirmed straight away.
      v_comp := v_plan.total_centavos - v_discount <= 0;
    end if;
    v_total := v_plan.total_centavos - v_discount;
    if v_sum <> v_total then
      raise exception 'charge_total_mismatch' using errcode = 'P0001';
    end if;
  end if;

  update public.event_registrations
     set status = 'expired'
   where event_id = p_event_id
     and status = 'pending_payment'
     and hold_expires_at < now();

  select count(*) into v_taken
    from public.event_registrations
   where event_id = p_event_id
     and status in ('pending_payment', 'confirmed');

  if v_taken >= v_event.capacity then
    raise exception 'sold_out' using errcode = 'P0001';
  end if;

  select min(g) into v_seat
    from generate_series(1, v_event.capacity) g
   where not exists (
     select 1 from public.event_registrations r
      where r.event_id = p_event_id
        and r.seat_no = g
        and r.status in ('pending_payment', 'confirmed'));

  insert into public.event_registrations (
    event_id, plan_id, buyer_email, buyer_cognito_sub,
    registrant_name, registrant_email, registrant_phone, registrant_details,
    status, seat_no, plan_name, plan_kind, total_centavos, currency, hold_expires_at,
    confirmed_at, promo_code_id, discount_centavos
  ) values (
    p_event_id, p_plan_id, lower(p_buyer_email), p_buyer_sub,
    p_registrant->>'name', lower(p_registrant->>'email'), p_registrant->>'phone',
    coalesce(p_registrant->'details', '{}'::jsonb),
    case when v_comp then 'confirmed'::public.registration_status else 'pending_payment' end,
    v_seat, v_plan.name, v_plan.kind,
    v_total, v_plan.currency,
    case when v_comp then null else v_hold end,
    case when v_comp then now() end,
    case when v_discount > 0 then p_promo_code_id end, v_discount
  ) returning id into v_reg_id;

  if not v_comp then
    insert into public.registration_charges (
      registration_id, event_id, seq, label, is_deposit,
      amount_centavos, currency, due_at, status
    )
    select v_reg_id,
           p_event_id,
           (c->>'seq')::int,
           c->>'label',
           coalesce((c->>'is_deposit')::boolean, false),
           (c->>'amount_centavos')::int,
           v_plan.currency,
           (c->>'due_at')::timestamptz,
           case when coalesce((c->>'is_deposit')::boolean, false)
                then 'awaiting_payment'::public.charge_status
                else 'scheduled'::public.charge_status
           end
      from jsonb_array_elements(p_charges) c;
  end if;

  return v_reg_id;
end;
$$;

revoke all on function public.claim_event_seat(uuid, uuid, text, text, jsonb, jsonb, int, int, uuid)
  from public, anon, authenticated;
grant execute on function public.claim_event_seat(uuid, uuid, text, text, jsonb, jsonb, int, int, uuid)
  to service_role;

-- ---------------------------------------------------------------------------
-- 2. Transfers
-- ---------------------------------------------------------------------------
create table if not exists public.registration_transfers (
  id         uuid primary key default gen_random_uuid(),
  kind       text not null check (kind in ('event', 'class')),
  -- event_registrations.id or class_registrations.id, per `kind`.
  registration_id uuid not null,
  -- events.id or facilitator_class_sessions.id, per `kind`.
  from_id    uuid not null,
  to_id      uuid not null,
  from_seat  int,
  to_seat    int,
  -- Target price minus what this person's place was priced at. Never charged
  -- or refunded automatically — flagged for an admin to settle.
  price_difference_centavos int not null default 0,
  capacity_overridden boolean not null default false,
  reason     text not null,
  actor      text not null,
  created_at timestamptz not null default now()
);

create index if not exists registration_transfers_registration_idx
  on public.registration_transfers (kind, registration_id, created_at desc);

alter table public.registration_transfers enable row level security;
grant select, insert on public.registration_transfers to service_role;

-- Moves an event place (and any buddy place riding on it, 0078) to another
-- event. Payments stay where they are: the charges move with the place, so
-- nobody pays twice and Finance still sees one sale.
create or replace function public.transfer_event_registration(
  p_registration_id   uuid,
  p_target_event_id   uuid,
  p_override_capacity boolean,
  p_reason            text,
  p_actor             text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_reg     public.event_registrations%rowtype;
  v_from    public.events%rowtype;
  v_to      public.events%rowtype;
  v_ids     uuid[];
  v_n       int;
  v_taken   int;
  v_over    boolean := false;
  v_id      uuid;
  v_seat    int;
  v_seats   jsonb := '[]'::jsonb;
  v_price   int;
  v_diff    int := 0;
  v_old_seat int;
begin
  select * into v_reg from public.event_registrations where id = p_registration_id for update;
  if not found then
    raise exception 'registration_not_found' using errcode = 'P0002';
  end if;
  if v_reg.covered_by_registration_id is not null then
    raise exception 'transfer_buddy_with_buyer' using errcode = 'P0001';
  end if;
  if v_reg.status not in ('pending_payment', 'confirmed') then
    raise exception 'transfer_not_active' using errcode = 'P0001';
  end if;
  if v_reg.event_id = p_target_event_id then
    raise exception 'transfer_same_event' using errcode = 'P0001';
  end if;

  -- Both events locked, always in the same order, so two transfers running in
  -- opposite directions cannot deadlock. The same lock claim_event_seat takes.
  perform 1 from public.events
   where id in (v_reg.event_id, p_target_event_id)
   order by id
     for update;

  select * into v_from from public.events where id = v_reg.event_id;
  select * into v_to from public.events where id = p_target_event_id;
  if v_to.id is null then
    raise exception 'event_not_found' using errcode = 'P0002';
  end if;
  if v_to.status <> 'published' or v_to.cancelled_at is not null then
    raise exception 'transfer_target_closed' using errcode = 'P0001';
  end if;
  if coalesce(v_to.ends_at, v_to.starts_at) < now() then
    raise exception 'transfer_target_past' using errcode = 'P0001';
  end if;
  -- A host's earnings were split for the original event. Moving the money to
  -- another host's event would pay the wrong person.
  if v_from.facilitator_id is distinct from v_to.facilitator_id
     and exists (select 1 from public.registration_charges
                  where registration_id = v_reg.id and facilitator_net_centavos is not null) then
    raise exception 'transfer_other_host' using errcode = 'P0001';
  end if;

  select array_agg(id order by id = v_reg.id desc, id) into v_ids
    from public.event_registrations
   where (id = v_reg.id or covered_by_registration_id = v_reg.id)
     and status in ('pending_payment', 'confirmed');
  v_n := coalesce(array_length(v_ids, 1), 0);

  select count(*) into v_taken from public.event_registrations
   where event_id = p_target_event_id and status in ('pending_payment', 'confirmed');
  if v_to.capacity is not null and v_taken + v_n > v_to.capacity then
    if not p_override_capacity then
      raise exception 'transfer_target_full' using errcode = 'P0001';
    end if;
    v_over := true;
  end if;

  foreach v_id in array v_ids loop
    select seat_no into v_old_seat from public.event_registrations where id = v_id;
    -- Lowest free number; past capacity only when the admin overrode it.
    select min(g) into v_seat
      from generate_series(1, greatest(coalesce(v_to.capacity, 0), v_taken) + v_n) g
     where not exists (
       select 1 from public.event_registrations r
        where r.event_id = p_target_event_id
          and r.seat_no = g
          and r.status in ('pending_payment', 'confirmed'));

    update public.event_registrations
       set event_id = p_target_event_id,
           seat_no = v_seat,
           -- The "coming up" reminder belongs to the new date.
           reminder_sent_at = null
     where id = v_id;

    update public.registration_charges set event_id = p_target_event_id where registration_id = v_id;

    v_seats := v_seats || jsonb_build_object('registrationId', v_id, 'from', v_old_seat, 'to', v_seat);
  end loop;

  -- What the same place costs on the new date, for a full-price comparison.
  select min(total_centavos) into v_price
    from public.event_payment_plans
   where event_id = p_target_event_id and is_active and kind = 'full'
     and not is_pay_what_you_want and seats = greatest(v_n, 1);
  if v_price is not null then
    v_diff := v_price - (v_reg.total_centavos + v_reg.discount_centavos);
  end if;
  if v_diff <> 0 then
    update public.event_registrations
       set flagged_at = now(), flag_reason = 'transfer_price_difference'
     where id = v_reg.id;
  end if;

  insert into public.registration_transfers (
    kind, registration_id, from_id, to_id, from_seat, to_seat,
    price_difference_centavos, capacity_overridden, reason, actor
  ) values (
    'event', v_reg.id, v_from.id, v_to.id, v_reg.seat_no,
    (select seat_no from public.event_registrations where id = v_reg.id),
    v_diff, v_over, p_reason, p_actor
  );

  return jsonb_build_object(
    'moved', v_n, 'seats', v_seats,
    'priceDifferenceCentavos', v_diff, 'capacityOverridden', v_over);
end;
$$;

revoke all on function public.transfer_event_registration(uuid, uuid, boolean, text, text)
  from public, anon, authenticated;
grant execute on function public.transfer_event_registration(uuid, uuid, boolean, text, text)
  to service_role;

-- Moves a class seat to another session taught by the same facilitator
-- (their payout ledger is per facilitator, 0051).
create or replace function public.transfer_class_registration(
  p_registration_id   uuid,
  p_target_session_id uuid,
  p_override_capacity boolean,
  p_reason            text,
  p_actor             text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_reg   public.class_registrations%rowtype;
  v_to    public.facilitator_class_sessions%rowtype;
  v_taken int;
  v_over  boolean := false;
  v_seat  int;
  v_diff  int;
begin
  select * into v_reg from public.class_registrations where id = p_registration_id for update;
  if not found then
    raise exception 'registration_not_found' using errcode = 'P0002';
  end if;
  if v_reg.status not in ('pending_payment', 'confirmed') then
    raise exception 'transfer_not_active' using errcode = 'P0001';
  end if;
  if v_reg.session_id = p_target_session_id then
    raise exception 'transfer_same_event' using errcode = 'P0001';
  end if;

  perform 1 from public.facilitator_class_sessions
   where id in (v_reg.session_id, p_target_session_id)
   order by id
     for update;

  select * into v_to from public.facilitator_class_sessions where id = p_target_session_id;
  if v_to.id is null then
    raise exception 'session_not_found' using errcode = 'P0002';
  end if;
  if v_to.status <> 'scheduled' then
    raise exception 'transfer_target_closed' using errcode = 'P0001';
  end if;
  if v_to.starts_at <= now() then
    raise exception 'transfer_target_past' using errcode = 'P0001';
  end if;
  if v_to.facilitator_id <> v_reg.facilitator_id then
    raise exception 'transfer_other_host' using errcode = 'P0001';
  end if;
  if exists (select 1 from public.class_registrations
              where session_id = p_target_session_id
                and lower(client_email) = lower(v_reg.client_email)
                and status in ('pending_payment', 'confirmed')) then
    raise exception 'transfer_already_registered' using errcode = 'P0001';
  end if;

  select count(*) into v_taken from public.class_registrations
   where session_id = p_target_session_id and status in ('pending_payment', 'confirmed');
  if v_taken + 1 > v_to.capacity then
    if not p_override_capacity then
      raise exception 'transfer_target_full' using errcode = 'P0001';
    end if;
    v_over := true;
  end if;

  select min(g) into v_seat
    from generate_series(1, greatest(v_to.capacity, v_taken) + 1) g
   where not exists (
     select 1 from public.class_registrations r
      where r.session_id = p_target_session_id
        and r.seat_no = g
        and r.status in ('pending_payment', 'confirmed'));

  update public.class_registrations
     set session_id = p_target_session_id, seat_no = v_seat
   where id = v_reg.id;

  v_diff := v_to.price_centavos - v_reg.price_centavos;

  insert into public.registration_transfers (
    kind, registration_id, from_id, to_id, from_seat, to_seat,
    price_difference_centavos, capacity_overridden, reason, actor
  ) values (
    'class', v_reg.id, v_reg.session_id, v_to.id, v_reg.seat_no, v_seat,
    v_diff, v_over, p_reason, p_actor
  );

  return jsonb_build_object(
    'moved', 1, 'seats', jsonb_build_array(jsonb_build_object('registrationId', v_reg.id, 'from', v_reg.seat_no, 'to', v_seat)),
    'priceDifferenceCentavos', v_diff, 'capacityOverridden', v_over);
end;
$$;

revoke all on function public.transfer_class_registration(uuid, uuid, boolean, text, text)
  from public, anon, authenticated;
grant execute on function public.transfer_class_registration(uuid, uuid, boolean, text, text)
  to service_role;
