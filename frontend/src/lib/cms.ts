/**
 * CMS API client — public reads and admin writes.
 *
 * Kept separate from api.ts, which is commerce-shaped (products, checkout,
 * orders). Both use the same `apiFetch` helper and the same `x-admin-key`
 * header convention as the existing admin calls.
 */
import { apiFetch } from './api';
import type { Block } from '../cms/blocks';
import { compressImage, type CompressResult } from './image-compress';

// --- public ---

export interface CmsPage {
  slug: string;
  title: string;
  seo_title: string | null;
  seo_description: string | null;
  blocks: Block[];
  published_at: string | null;
}

export interface MenuLink {
  label: string;
  href: string;
  target: 'self' | 'blank';
  /** 'button' renders the item as a primary CTA in the nav; 'link' (default)
   *  is a plain nav link. Absent on older payloads — treat as 'link'. */
  style?: 'link' | 'button';
  children: MenuLink[];
}

export interface FormFieldDef {
  name: string;
  label: string;
  type: 'text' | 'email' | 'textarea' | 'checkboxGroup' | 'select';
  required: boolean;
  options?: string[];
  help?: string;
  half?: boolean;
}

export interface CmsForm {
  slug: string;
  name: string;
  fields: FormFieldDef[];
  submit_label: string;
  success_message: string;
  requires_captcha: boolean;
}

export interface EventFacilitator {
  name: string;
  title: string | null;
  bio: string | null;
  photo_url: string | null;
  photo_alt: string | null;
}

export interface EventGalleryImage {
  url: string;
  alt: string;
}

export interface CmsEvent {
  id: string;
  title: string;
  subtitle: string | null;
  description: string | null;
  /** Short blurb for listing cards. Falls back to the description's first
   *  paragraph when unset — see excerptFrom() in cms/BlockRenderer.tsx. */
  excerpt: string | null;
  image_url: string | null;
  image_alt: string | null;
  location: string | null;
  starts_at: string;
  ends_at: string | null;
  link_url: string | null;
  link_label: string | null;
  note: string | null;
  /** True when the event sells places on-site rather than linking out. */
  ticketing_enabled?: boolean;
  facilitators?: EventFacilitator[];
  gallery?: EventGalleryImage[];
}

export const getPage = (slug: string) =>
  apiFetch<{ page: CmsPage }>(`/pages/${encodeURIComponent(slug)}`).then((r) => r.page);

export const listPages = () =>
  apiFetch<{ pages: { slug: string; title: string }[] }>('/pages').then((r) => r.pages);

/** Menus and the editable site settings, in one request — see backend/handlers/menus.ts. */
export const getMenus = () =>
  apiFetch<{ menus: Record<string, MenuLink[]>; settings?: Record<string, unknown> }>('/menus');

export const getForm = (slug: string) =>
  apiFetch<{ form: CmsForm }>(`/forms/${encodeURIComponent(slug)}`).then((r) => r.form);

export const getEvents = () =>
  apiFetch<{ upcoming: CmsEvent[]; past: CmsEvent[] }>('/events');

export const submitForm = (slug: string, data: Record<string, unknown>) =>
  apiFetch<{ ok: true; message: string }>(`/forms/${encodeURIComponent(slug)}/submissions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });

// --- admin ---

/**
 * The name the operator typed at sign-in, recorded against money-affecting
 * admin actions in the audit log.
 *
 * This is an attestation, not authentication: the admin key is shared, so
 * anyone holding it can type any name. It is worth sending anyway — an audit
 * row reading "Rina · shared key session · 112.198.x.x" is the difference
 * between a usable reconciliation trail and "someone did this". The admin UI
 * labels it honestly for the same reason.
 */
export const ADMIN_ACTOR_STORAGE = 'hilom.adminActor';

export const adminActor = (): string => sessionStorage.getItem(ADMIN_ACTOR_STORAGE) ?? '';

const adminInit = (adminKey: string, method?: string, body?: unknown): RequestInit => {
  const actor = adminActor();
  return {
    method,
    headers: {
      'x-admin-key': adminKey,
      ...(actor ? { 'x-admin-actor': actor } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  };
};

/** `trash` and `scheduled` share the enum `published`/`draft` already used
 *  everywhere status is checked — see db/migrations/0009 for why. */
export type AdminContentStatus = 'draft' | 'published' | 'scheduled' | 'trash';

export interface AdminPage {
  id: string;
  slug: string;
  title: string;
  status: AdminContentStatus;
  seo_title: string | null;
  seo_description: string | null;
  is_system: boolean;
  updated_at: string;
  published_at: string | null;
  scheduled_at: string | null;
  deleted_at: string | null;
  /** What to restore to on untrash — only meaningful while status is 'trash'. */
  previous_status: AdminContentStatus | null;
  draft_blocks?: Block[];
  published_blocks?: Block[];
}

export const adminListPages = (adminKey: string) =>
  apiFetch<{ pages: AdminPage[] }>('/admin/pages', adminInit(adminKey)).then((r) => r.pages);

export const adminListTrashedPages = (adminKey: string) =>
  apiFetch<{ pages: AdminPage[] }>('/admin/pages/trash', adminInit(adminKey)).then((r) => r.pages);

export const adminGetPage = (adminKey: string, pageId: string) =>
  apiFetch<{ page: AdminPage }>(`/admin/pages/${pageId}`, adminInit(adminKey)).then((r) => r.page);

export const adminCreatePage = (adminKey: string, body: { title: string; slug?: string }) =>
  apiFetch<{ page: AdminPage }>('/admin/pages', adminInit(adminKey, 'POST', body)).then((r) => r.page);

export const adminUpdatePage = (
  adminKey: string,
  pageId: string,
  patch: { title?: string; slug?: string; seo_title?: string; seo_description?: string },
) =>
  apiFetch<{ page: AdminPage }>(`/admin/pages/${pageId}`, adminInit(adminKey, 'PATCH', patch)).then(
    (r) => r.page,
  );

export const adminSaveDraft = (adminKey: string, pageId: string, blocks: Block[]) =>
  apiFetch<{ page: AdminPage }>(
    `/admin/pages/${pageId}/draft`,
    adminInit(adminKey, 'PUT', { blocks }),
  ).then((r) => r.page);

/** `scheduledAt` in the future schedules instead of publishing immediately —
 *  a past/present value (or omitting it) publishes right away. */
export const adminPublishPage = (adminKey: string, pageId: string, scheduledAt?: string) =>
  apiFetch<{ page: AdminPage }>(
    `/admin/pages/${pageId}/publish`,
    adminInit(adminKey, 'POST', scheduledAt ? { scheduledAt } : undefined),
  ).then((r) => r.page);

/** Also cancels a pending schedule — both are "back to draft" server-side. */
export const adminUnpublishPage = (adminKey: string, pageId: string) =>
  apiFetch<{ page: AdminPage }>(`/admin/pages/${pageId}/unpublish`, adminInit(adminKey, 'POST')).then(
    (r) => r.page,
  );

/** Moves a page to trash (soft delete) — not the permanent kind. */
export const adminTrashPage = (adminKey: string, pageId: string) =>
  apiFetch<{ page: AdminPage }>(`/admin/pages/${pageId}`, adminInit(adminKey, 'DELETE')).then((r) => r.page);

export const adminUntrashPage = (adminKey: string, pageId: string) =>
  apiFetch<{ page: AdminPage }>(`/admin/pages/${pageId}/untrash`, adminInit(adminKey, 'POST')).then(
    (r) => r.page,
  );

/** Only valid on a page already in trash — irreversible. */
export const adminPermanentlyDeletePage = (adminKey: string, pageId: string) =>
  apiFetch<{ deleted: boolean }>(`/admin/pages/${pageId}/permanent`, adminInit(adminKey, 'DELETE'));

export const adminDuplicatePage = (adminKey: string, pageId: string) =>
  apiFetch<{ page: AdminPage }>(`/admin/pages/${pageId}/duplicate`, adminInit(adminKey, 'POST')).then(
    (r) => r.page,
  );

export interface PageRevision {
  id: string;
  note: string | null;
  created_at: string;
}

export const adminListRevisions = (adminKey: string, pageId: string) =>
  apiFetch<{ revisions: PageRevision[] }>(`/admin/pages/${pageId}/revisions`, adminInit(adminKey)).then(
    (r) => r.revisions,
  );

export const adminRestoreRevision = (adminKey: string, pageId: string, revisionId: string) =>
  apiFetch<{ page: AdminPage }>(
    `/admin/pages/${pageId}/revisions/${revisionId}/restore`,
    adminInit(adminKey, 'POST'),
  ).then((r) => r.page);

export interface AdminMenu {
  key: string;
  label: string;
  items: (MenuLink & { visible: boolean })[];
}

export const adminGetSiteSettings = (adminKey: string) =>
  apiFetch<{ settings: Record<string, unknown> }>('/admin/site-settings', adminInit(adminKey)).then(
    (r) => r.settings,
  );

/** Replaces one setting's value wholesale, matching the menu editor's save. */
export const adminSaveSiteSetting = (adminKey: string, key: string, value: unknown) =>
  apiFetch<{ settings: Record<string, unknown> }>(
    `/admin/site-settings/${encodeURIComponent(key)}`,
    adminInit(adminKey, 'PUT', value as Record<string, unknown>),
  ).then((r) => r.settings);

export const adminGetMenus = (adminKey: string) =>
  apiFetch<{ menus: AdminMenu[] }>('/admin/menus', adminInit(adminKey)).then((r) => r.menus);

export const adminSaveMenu = (adminKey: string, key: string, items: unknown[]) =>
  apiFetch<{ menus: AdminMenu[] }>(`/admin/menus/${key}`, adminInit(adminKey, 'PUT', { items })).then(
    (r) => r.menus,
  );

export interface MediaAsset {
  id: string;
  url: string;
  filename: string;
  content_type: string;
  bytes: number | null;
  width: number | null;
  height: number | null;
  alt: string | null;
  created_at: string;
}

export const adminListMedia = (adminKey: string, q?: string) =>
  apiFetch<{ media: MediaAsset[] }>(
    `/admin/media${q ? `?q=${encodeURIComponent(q)}` : ''}`,
    adminInit(adminKey),
  ).then((r) => r.media);

export const adminUpdateMedia = (adminKey: string, mediaId: string, alt: string) =>
  apiFetch<{ media: MediaAsset }>(`/admin/media/${mediaId}`, adminInit(adminKey, 'PATCH', { alt })).then(
    (r) => r.media,
  );

export const adminDeleteMedia = (adminKey: string, mediaId: string) =>
  apiFetch<{ deleted: boolean }>(`/admin/media/${mediaId}`, adminInit(adminKey, 'DELETE'));

/**
 * Presign → PUT straight to S3 → confirm. The file never passes through the
 * API, so a 10 MB upload doesn't have to fit in a Lambda request body.
 */
/**
 * Uploads one image to the media library.
 *
 * The file is compressed to WebP first — before the presign, because the
 * presigned URL binds ContentType and ContentLength, so anything re-encoded
 * afterwards would be rejected by S3. `compressImage` hands back the original
 * untouched for GIFs, undecodable files and cases where WebP came out bigger,
 * so this path is always the same shape whether or not compression happened.
 *
 * The caller gets the compression outcome through `onCompressed`, which is how
 * the media library reports "2.8 MB → 143 KB" without this function needing to
 * know anything about the UI.
 */
export async function adminUploadMedia(
  adminKey: string,
  original: File,
  onCompressed?: (result: CompressResult) => void,
): Promise<MediaAsset> {
  const compressed = await compressImage(original);
  onCompressed?.(compressed);
  const file = compressed.file;

  const { uploadUrl, key, cacheControl } = await apiFetch<{
    uploadUrl: string;
    key: string;
    cacheControl?: string;
  }>(
    '/admin/media/upload-url',
    adminInit(adminKey, 'POST', { filename: file.name, contentType: file.type, bytes: file.size }),
  );

  // Whatever the presign bound is bound into the signature, so it has to go out
  // on the PUT verbatim or S3 rejects it. Cache-Control is what S3 then stores
  // against the object and CloudFront serves to every visitor.
  //
  // Optional so this deploys safely ahead of the backend that started sending
  // it: an older API returns no `cacheControl`, and sending the header anyway
  // against a signature that never bound it is what would fail the upload.
  const put = await fetch(uploadUrl, {
    method: 'PUT',
    headers: cacheControl
      ? { 'Content-Type': file.type, 'Cache-Control': cacheControl }
      : { 'Content-Type': file.type },
    body: file,
  });
  if (!put.ok) throw new Error(`Upload failed (${put.status})`);

  // S3 has no idea how big the image is in pixels; the browser does, and the
  // library uses it to show sensible thumbnails. compressImage already decoded
  // the file, so it hands the dimensions back rather than decoding twice.
  const dimensions =
    compressed.width && compressed.height
      ? { width: compressed.width, height: compressed.height }
      : await measure(file);

  const { media } = await apiFetch<{ media: MediaAsset }>(
    '/admin/media',
    adminInit(adminKey, 'POST', { key, filename: file.name, ...dimensions }),
  );
  return media;
}

async function measure(file: File): Promise<{ width?: number; height?: number }> {
  try {
    const bitmap = await createImageBitmap(file);
    const size = { width: bitmap.width, height: bitmap.height };
    bitmap.close();
    return size;
  } catch {
    return {};
  }
}

export interface AdminForm {
  id: string;
  slug: string;
  name: string;
  fields: FormFieldDef[];
  submit_label: string;
  success_message: string;
  notify_email: string | null;
  requires_captcha: boolean;
  submission_count?: number;
}

export interface FormSubmission {
  id: string;
  data: Record<string, unknown>;
  is_spam: boolean;
  created_at: string;
}

export const adminListForms = (adminKey: string) =>
  apiFetch<{ forms: AdminForm[] }>('/admin/forms', adminInit(adminKey)).then((r) => r.forms);

export const adminCreateForm = (adminKey: string, body: { name: string; slug?: string }) =>
  apiFetch<{ form: AdminForm }>('/admin/forms', adminInit(adminKey, 'POST', body)).then((r) => r.form);

export const adminUpdateForm = (adminKey: string, formId: string, patch: Partial<AdminForm>) =>
  apiFetch<{ form: AdminForm }>(`/admin/forms/${formId}`, adminInit(adminKey, 'PUT', patch)).then(
    (r) => r.form,
  );

export const adminListSubmissions = (adminKey: string, formId: string) =>
  apiFetch<{ submissions: FormSubmission[] }>(
    `/admin/forms/${formId}/submissions`,
    adminInit(adminKey),
  ).then((r) => r.submissions);

export const adminDeleteSubmission = (adminKey: string, formId: string, submissionId: string) =>
  apiFetch<{ deleted: boolean }>(
    `/admin/forms/${formId}/submissions/${submissionId}`,
    adminInit(adminKey, 'DELETE'),
  );

export const adminDeleteForm = (adminKey: string, formId: string, force?: boolean) =>
  apiFetch<{ deleted: boolean }>(
    `/admin/forms/${formId}${force ? '?force=1' : ''}`,
    adminInit(adminKey, 'DELETE'),
  );

export interface AdminEvent extends CmsEvent {
  image_id: string | null;
  status: 'draft' | 'published';
  /** Moderation, independent of `status` (0048). */
  review_status: 'draft' | 'submitted' | 'approved' | 'rejected';
  submitted_by: string | null;
  submitted_at: string | null;
  reviewed_at: string | null;
  review_note: string | null;
  created_at: string;
  updated_at: string;
  facilitators: EventFacilitator[];
  gallery: EventGalleryImage[];
  // Ticketing (migration 0016). Null/false on every listing-only event, which
  // is every event that existed before ticketing shipped.
  ticketing_enabled: boolean;
  format: EventFormat | null;
  capacity: number | null;
  currency: string;
  registration_opens_at: string | null;
  registration_closes_at: string | null;
  hold_minutes: number;
  venue_details: string | null;
  terms_html: string | null;
  medical_disclaimer_html: string | null;
  liability_consent_html: string | null;
  registrant_fields: string[];
  // The host and the joining link (migration 0045). `facilitator_id` is the
  // marketplace facilitator running this, distinct from the `facilitators`
  // display roster above; `join_url` is admin-visible here and nowhere public.
  facilitator_id: string | null;
  join_url: string | null;
  join_instructions: string | null;
  // Derived, and only computed by the list endpoint — a single-event read does
  // not carry them. Present only on ticketed events, because "0 of 0 seats" is
  // a misleading thing to say about a listing.
  /** Seats held right now: pending_payment + confirmed. */
  seats_taken?: number;
  /** Payment plans currently switched on. Zero means nothing is for sale. */
  active_plan_count?: number;
  // Cancellation (0054, step 3). Distinct from `status`: cancelling also sets
  // status to draft to stop new sales, but only this pair says *why*.
  cancelled_at: string | null;
  cancel_reason: string | null;
  // A facilitator's pending edit to an already-approved event (0058). The
  // live fields above are unaffected until this is decided.
  pending_changes: Record<string, unknown> | null;
  edit_submitted_at: string | null;
  edit_reviewed_at: string | null;
  edit_review_note: string | null;
  /** Raw hits on this date's ticket page (0063) — not unique visitors. */
  view_count: number;
  /** What the facilitator asked for when proposing (0068). An ask, not a plan. */
  proposed_registration: 'listing' | 'hilom' | null;
  proposed_price_centavos: number | null;
  proposed_capacity: number | null;
  proposed_registration_closes_on: string | null;
}

export type EventFormat = 'residential' | 'virtual' | 'day';
export type PaymentPlanKind = 'full' | 'installment';

/** Fields an event may ask a registrant for, beyond name/email/phone. */
export const REGISTRANT_FIELDS = [
  'dietary',
  'emergency_contact',
  'emergency_phone',
  'room_preference',
  'medical_notes',
  'accessibility_needs',
  'pronouns',
  'how_did_you_hear',
] as const;

export const REGISTRANT_FIELD_LABELS: Record<string, string> = {
  dietary: 'Dietary requirements',
  emergency_contact: 'Emergency contact name',
  emergency_phone: 'Emergency contact number',
  room_preference: 'Room preference',
  medical_notes: 'Medical notes',
  accessibility_needs: 'Accessibility needs',
  pronouns: 'Pronouns',
  how_did_you_hear: 'How did you hear about us?',
};

export interface AdminInstallment {
  id?: string;
  seq: number;
  label: string;
  amount_centavos: number;
  /** Absolute due date as a Manila calendar day. Null for the deposit. */
  due_at: string | null;
  due_offset_days: number | null;
  is_deposit: boolean;
}

export interface AdminPlan {
  /** 2 = buddy rate: one payment for two people (0078). */
  seats?: number;
  id?: string;
  name: string;
  description: string | null;
  kind: PaymentPlanKind;
  total_centavos: number;
  currency: string;
  available_from: string | null;
  available_until: string | null;
  is_active: boolean;
  sort_order: number;
  installments: AdminInstallment[];
  /** The registrant names the amount (migration 0047). Single-payment only. */
  is_pay_what_you_want?: boolean;
  /** Floor in centavos. Required and positive when PWYW — free is not an option. */
  min_centavos?: number | null;
  /** Preset amounts offered as buttons on the registration page. */
  suggested_centavos?: number[] | null;
  /** Read-only, returned by the API: how many people are on this plan. */
  registration_count?: number;
  /** True once anyone has registered — money and schedule become immutable. */
  schedule_locked?: boolean;
}

/** The write shape: image travels as one {id,url,alt} object (same MediaRef
 *  every media field uses), not the three flattened columns the read shape
 *  returns — the backend's validateEvent expects `image`, not `image_url`. */
export type AdminEventInput = {
  title: string;
  subtitle?: string;
  description?: string;
  excerpt?: string;
  image?: { id: string; url: string; alt: string };
  location?: string;
  starts_at: string;
  ends_at?: string;
  link_url?: string;
  link_label?: string;
  note?: string;
  status?: 'draft' | 'published';
  // Ticketing. Omitted entirely by the listing-only form; the backend's
  // validateTicketing returns null when none of these keys are present, so a
  // save from that form cannot clear a configured event's capacity.
  ticketing_enabled?: boolean;
  format?: EventFormat | null;
  capacity?: number | null;
  registration_opens_at?: string | null;
  registration_closes_at?: string | null;
  hold_minutes?: number;
  venue_details?: string | null;
  terms_html?: string | null;
  medical_disclaimer_html?: string | null;
  liability_consent_html?: string | null;
  registrant_fields?: string[];
  facilitator_id?: string | null;
  join_url?: string | null;
  join_instructions?: string | null;
  facilitators?: EventFacilitator[];
  gallery?: EventGalleryImage[];
};

export const adminListEvents = (adminKey: string) =>
  apiFetch<{ events: AdminEvent[] }>('/admin/events', adminInit(adminKey)).then((r) => r.events);

export const adminCreateEvent = (adminKey: string, input: AdminEventInput) =>
  apiFetch<{ event: AdminEvent }>('/admin/events', adminInit(adminKey, 'POST', input)).then((r) => r.event);

export const adminUpdateEvent = (adminKey: string, eventId: string, input: AdminEventInput) =>
  apiFetch<{ event: AdminEvent }>(
    `/admin/events/${eventId}`,
    adminInit(adminKey, 'PUT', input),
  ).then((r) => r.event);

/**
 * Publishes or unpublishes an event without touching anything else.
 *
 * Deliberately not `adminUpdateEvent(key, id, { ...event, status })`: that
 * would send a whole event body rebuilt from a list row, and any field the
 * list does not carry — or carries stale — would be written back over the
 * real one. The backend recognises a status-only body and patches just the
 * column.
 */
export const adminSetEventStatus = (adminKey: string, eventId: string, status: 'draft' | 'published') =>
  apiFetch<{ event: AdminEvent }>(
    `/admin/events/${eventId}`,
    adminInit(adminKey, 'PUT', { status }),
  ).then((r) => r.event);

/**
 * Approves or rejects a facilitator's event proposal (0048).
 *
 * `publish` is separate from `approve` because they are separate decisions:
 * the 0048 check constraint makes publication *possible* after approval, never
 * automatic. Rejection requires a note — the backend refuses without one, and
 * it is the only explanation the facilitator ever sees.
 */
export const adminReviewEvent = (
  adminKey: string,
  eventId: string,
  decision: 'approve' | 'reject',
  options: { note?: string; publish?: boolean; platformFeeBps?: number } = {},
) =>
  apiFetch<{ event: AdminEvent }>(
    `/admin/events/${eventId}/review`,
    adminInit(adminKey, 'PUT', {
      decision,
      note: options.note,
      publish: options.publish,
      platform_fee_bps: options.platformFeeBps,
    }),
  ).then((r) => r.event);

export const adminDeleteEvent = (adminKey: string, eventId: string) =>
  apiFetch<{ deleted: boolean }>(`/admin/events/${eventId}`, adminInit(adminKey, 'DELETE'));

/**
 * Approves or rejects a facilitator's proposed edit to an already-approved
 * event (0058). Mirrors `adminReviewEvent`, but never touches publication —
 * the event stays exactly as published either way.
 */
export const adminReviewEventEdit = (
  adminKey: string,
  eventId: string,
  decision: 'approve' | 'reject',
  note?: string,
) =>
  apiFetch<{ event: AdminEvent }>(
    `/admin/events/${eventId}/review-edit`,
    adminInit(adminKey, 'PUT', { decision, note }),
  ).then((r) => r.event);

/**
 * Cancels one date (0054, step 3) — full refund of whatever was paid, shared
 * with the facilitator's own cancel. See `lib/event-cancellation.ts`.
 */
export const adminCancelEvent = (adminKey: string, eventId: string, reason: string) =>
  apiFetch<{
    cancelled: boolean;
    title: string;
    registrationsCancelled: number;
    refundsOwed: number;
    refundTotalCentavos: number;
    currency: string;
  }>(`/admin/events/${eventId}/cancel`, adminInit(adminKey, 'POST', { reason }));

// ---------------------------------------------------------------------------
// Event series (0054) — a facilitator's multi-date proposal, reviewed once
// ---------------------------------------------------------------------------

export interface AdminEventSeries {
  id: string;
  facilitator_id: string;
  title: string;
  review_status: 'draft' | 'submitted' | 'approved' | 'rejected';
  submitted_at: string | null;
  reviewed_at: string | null;
  review_note: string | null;
  proposed_price_centavos: number | null;
  proposed_capacity: number | null;
  platform_fee_bps: number | null;
  created_at: string;
  facilitators: {
    email: string;
    display_name: string;
    short_name: string | null;
    timezone: string;
    /** Pre-fills the review drawer's commission field (0061). Not a rate anything is paid against. */
    default_event_platform_fee_bps: number | null;
  } | null;
}

export interface AdminSeriesDate {
  id: string;
  title: string;
  starts_at: string;
  ends_at: string | null;
  currency: string;
  status: 'draft' | 'published';
  review_status: string;
  capacity: number | null;
  platform_fee_bps: number | null;
}

export const adminListEventSeries = (adminKey: string) =>
  apiFetch<{ series: AdminEventSeries[] }>('/admin/event-series', adminInit(adminKey)).then((r) => r.series);

export const adminGetEventSeries = (adminKey: string, seriesId: string) =>
  apiFetch<{ series: AdminEventSeries; dates: AdminSeriesDate[] }>(
    `/admin/event-series/${seriesId}`,
    adminInit(adminKey),
  );

/**
 * Approves or rejects a series (0054), mirroring `adminReviewEvent`.
 *
 * Approving is the one call that also prices the event: `platformFeeBps` is
 * required, and `priceCentavos`/`capacity` default to what the facilitator
 * asked for when omitted. It writes a "Full payment" plan onto every date and,
 * with `publish: true`, publishes all of them in the same step.
 */
export const adminReviewEventSeries = (
  adminKey: string,
  seriesId: string,
  decision: 'approve' | 'reject',
  options: {
    note?: string;
    publish?: boolean;
    platformFeeBps?: number;
    priceCentavos?: number;
    capacity?: number;
  } = {},
) =>
  apiFetch<{ series: AdminEventSeries; dateCount: number }>(
    `/admin/event-series/${seriesId}/review`,
    adminInit(adminKey, 'PUT', {
      decision,
      note: options.note,
      publish: options.publish,
      platform_fee_bps: options.platformFeeBps,
      price_centavos: options.priceCentavos,
      capacity: options.capacity,
    }),
  );

/** Permanent. Refused once anyone has registered for one of its dates. */
export const adminDeleteEventSeries = (adminKey: string, seriesId: string) =>
  apiFetch<{ deleted: true; dateCount: number }>(`/admin/event-series/${seriesId}`, adminInit(adminKey, 'DELETE'));

export const adminGetEventPlans = (adminKey: string, eventId: string) =>
  apiFetch<{ plans: AdminPlan[] }>(
    `/admin/events/${eventId}/plans`,
    adminInit(adminKey),
  ).then((r) => r.plans);

/**
 * Writes the whole plan set at once.
 *
 * Not a per-plan endpoint: the database's totals trigger is deferred to commit,
 * so a schedule has to arrive complete or it never adds up. See
 * replace_event_plans in migration 0017.
 */
export const adminReplaceEventPlans = (adminKey: string, eventId: string, plans: AdminPlan[]) =>
  apiFetch<{ plans: AdminPlan[] }>(
    `/admin/events/${eventId}/plans`,
    adminInit(adminKey, 'PUT', { plans }),
  ).then((r) => r.plans);

// --- blog (public) ---

export interface BlogCategory {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  position: number;
}

export interface BlogPost {
  id: string;
  slug: string;
  title: string;
  excerpt: string | null;
  image_url: string | null;
  image_alt: string | null;
  author_name: string | null;
  author_image_url: string | null;
  category_id: string | null;
  categories: { slug: string; name: string } | null;
  tags: string[];
  published_at: string;
}

export interface BlogPostDetail extends BlogPost {
  blocks: Block[];
  seo_title: string | null;
  seo_description: string | null;
}

export interface BlogListResponse {
  posts: BlogPost[];
  total: number;
  page: number;
  pageSize: number;
}

export const getPosts = (params?: { page?: number; category?: string; tag?: string }) => {
  const search = new URLSearchParams();
  if (params?.page && params.page > 1) search.set('page', String(params.page));
  if (params?.category) search.set('category', params.category);
  if (params?.tag) search.set('tag', params.tag);
  const qs = search.toString();
  return apiFetch<BlogListResponse>(`/posts${qs ? `?${qs}` : ''}`);
};

export const getPost = (slug: string) =>
  apiFetch<{ post: BlogPostDetail; related: BlogPost[] }>(`/posts/${encodeURIComponent(slug)}`);

export const getCategories = () =>
  apiFetch<{ categories: BlogCategory[] }>('/categories').then((r) => r.categories);

// --- blog (admin) ---

export interface AdminPost {
  id: string;
  slug: string;
  title: string;
  excerpt: string | null;
  image_id: string | null;
  image_url: string | null;
  image_alt: string | null;
  author_name: string | null;
  author_image_url: string | null;
  category_id: string | null;
  categories?: { slug: string; name: string } | null;
  tags: string[];
  seo_title: string | null;
  seo_description: string | null;
  status: AdminContentStatus;
  created_at: string;
  updated_at: string;
  published_at: string | null;
  scheduled_at: string | null;
  deleted_at: string | null;
  /** What to restore to on untrash — only meaningful while status is 'trash'. */
  previous_status: AdminContentStatus | null;
  draft_blocks?: Block[];
  published_blocks?: Block[];
}

export const adminListPosts = (adminKey: string) =>
  apiFetch<{ posts: AdminPost[] }>('/admin/posts', adminInit(adminKey)).then((r) => r.posts);

export const adminListTrashedPosts = (adminKey: string) =>
  apiFetch<{ posts: AdminPost[] }>('/admin/posts/trash', adminInit(adminKey)).then((r) => r.posts);

export const adminGetPost = (adminKey: string, postId: string) =>
  apiFetch<{ post: AdminPost }>(`/admin/posts/${postId}`, adminInit(adminKey)).then((r) => r.post);

export const adminCreatePost = (adminKey: string, body: { title: string; slug?: string }) =>
  apiFetch<{ post: AdminPost }>('/admin/posts', adminInit(adminKey, 'POST', body)).then((r) => r.post);

export const adminUpdatePost = (
  adminKey: string,
  postId: string,
  patch: Record<string, unknown>,
) =>
  apiFetch<{ post: AdminPost }>(`/admin/posts/${postId}`, adminInit(adminKey, 'PATCH', patch)).then(
    (r) => r.post,
  );

export const adminSavePostDraft = (adminKey: string, postId: string, blocks: Block[]) =>
  apiFetch<{ post: AdminPost }>(
    `/admin/posts/${postId}/draft`,
    adminInit(adminKey, 'PUT', { blocks }),
  ).then((r) => r.post);

/** `scheduledAt` in the future schedules instead of publishing immediately —
 *  a past/present value (or omitting it) publishes right away. */
export const adminPublishPost = (adminKey: string, postId: string, scheduledAt?: string) =>
  apiFetch<{ post: AdminPost }>(
    `/admin/posts/${postId}/publish`,
    adminInit(adminKey, 'POST', scheduledAt ? { scheduledAt } : undefined),
  ).then((r) => r.post);

/** Also cancels a pending schedule — both are "back to draft" server-side. */
export const adminUnpublishPost = (adminKey: string, postId: string) =>
  apiFetch<{ post: AdminPost }>(`/admin/posts/${postId}/unpublish`, adminInit(adminKey, 'POST')).then(
    (r) => r.post,
  );

/** Moves a post to trash (soft delete) — not the permanent kind. */
export const adminTrashPost = (adminKey: string, postId: string) =>
  apiFetch<{ post: AdminPost }>(`/admin/posts/${postId}`, adminInit(adminKey, 'DELETE')).then((r) => r.post);

export const adminUntrashPost = (adminKey: string, postId: string) =>
  apiFetch<{ post: AdminPost }>(`/admin/posts/${postId}/untrash`, adminInit(adminKey, 'POST')).then(
    (r) => r.post,
  );

/** Only valid on a post already in trash — irreversible. */
export const adminPermanentlyDeletePost = (adminKey: string, postId: string) =>
  apiFetch<{ deleted: boolean }>(`/admin/posts/${postId}/permanent`, adminInit(adminKey, 'DELETE'));

export const adminDuplicatePost = (adminKey: string, postId: string) =>
  apiFetch<{ post: AdminPost }>(`/admin/posts/${postId}/duplicate`, adminInit(adminKey, 'POST')).then(
    (r) => r.post,
  );

export interface PostRevision {
  id: string;
  note: string | null;
  created_at: string;
}

export const adminListPostRevisions = (adminKey: string, postId: string) =>
  apiFetch<{ revisions: PostRevision[] }>(`/admin/posts/${postId}/revisions`, adminInit(adminKey)).then(
    (r) => r.revisions,
  );

export const adminRestorePostRevision = (adminKey: string, postId: string, revisionId: string) =>
  apiFetch<{ post: AdminPost }>(
    `/admin/posts/${postId}/revisions/${revisionId}/restore`,
    adminInit(adminKey, 'POST'),
  ).then((r) => r.post);

// --- categories (admin) ---

export interface AdminCategory extends BlogCategory {
  created_at: string;
  updated_at: string;
}

export const adminListCategories = (adminKey: string) =>
  apiFetch<{ categories: AdminCategory[] }>('/admin/categories', adminInit(adminKey)).then((r) => r.categories);

export const adminCreateCategory = (adminKey: string, body: { name: string; slug?: string; description?: string; position?: number }) =>
  apiFetch<{ category: AdminCategory }>('/admin/categories', adminInit(adminKey, 'POST', body)).then((r) => r.category);

export const adminUpdateCategory = (adminKey: string, categoryId: string, body: { name: string; slug?: string; description?: string; position?: number }) =>
  apiFetch<{ category: AdminCategory }>(`/admin/categories/${categoryId}`, adminInit(adminKey, 'PATCH', body)).then((r) => r.category);

export const adminDeleteCategory = (adminKey: string, categoryId: string) =>
  apiFetch<{ deleted: boolean }>(`/admin/categories/${categoryId}`, adminInit(adminKey, 'DELETE'));

// --- event registrations (admin) ---

export type AdminChargeStatus =
  | 'scheduled'
  | 'awaiting_payment'
  | 'paid'
  | 'waived'
  | 'void'
  | 'refunded';

export interface AdminCharge {
  id: string;
  registration_id: string;
  seq: number;
  label: string;
  is_deposit: boolean;
  amount_centavos: number;
  currency: string;
  due_at: string;
  status: AdminChargeStatus;
  paid_at: string | null;
  paid_method: string | null;
  paid_reference: string | null;
  receipt_no: string | null;
  flagged_at: string | null;
  void_reason: string | null;
  paymongo_payment_id: string | null;
  /** Automatic payment reminders that actually left the system, oldest first. */
  reminders?: AdminChargeReminder[];
}

export interface AdminChargeReminder {
  tier: 'due_in_7d' | 'due_today' | 'overdue_3d' | 'overdue_7d';
  sent_at: string;
  sent_to: string | null;
  /** What SES reported after sending. Null for reminders sent before tracking began. */
  delivery_status?: 'sent' | 'delivered' | 'bounced' | 'complained' | 'rejected' | 'delayed' | null;
  delivery_detail?: string | null;
}

export interface AdminRegistration {
  id: string;
  event_id: string;
  status: 'pending_payment' | 'confirmed' | 'expired' | 'cancelled' | 'completed';
  seat_no: number;
  buyer_email: string;
  registrant_name: string;
  registrant_email: string;
  registrant_phone: string | null;
  registrant_details: Record<string, string>;
  plan_name: string;
  plan_kind: 'full' | 'installment';
  total_centavos: number;
  currency: string;
  confirmed_at: string | null;
  flagged_at: string | null;
  flag_reason: string | null;
  cancellation_requested_at: string | null;
  cancellation_reason: string | null;
  cancellation_decided_at: string | null;
  cancelled_at: string | null;
  refund_centavos: number | null;
  refunded_at: string | null;
  refund_closed_at?: string | null;
  refund_closed_reason?: string | null;
  refund_closed_by?: string | null;
  refund_waived_centavos?: number | null;
  admin_notes: string | null;
  created_at: string;
  charges: AdminCharge[];
  paidCentavos: number;
  outstandingCentavos: number;
  overdueCentavos: number;
  overdueCount: number;
  nextDue: AdminCharge | null;
  events?: { title: string; starts_at: string; ends_at: string | null; location: string | null } | null;
}

export interface WaitlistEntry {
  id: string;
  name: string;
  email: string;
  phone: string | null;
  status: 'waiting' | 'notified';
  joined_at: string;
  notified_at: string | null;
}

export interface RosterMoney {
  currency: string;
  capacity: number;
  placesTaken: number;
  placesFree: number;
  collectedCentavos: number;
  outstandingCentavos: number;
  overdueCentavos: number;
  expectedCentavos: number;
  cancelledPaidCentavos: number;
  refundsOwedCentavos: number;
}

export interface AuditEntry {
  id: string;
  actor_source: 'shared_key' | 'cognito' | 'system';
  actor_label: string;
  /** Cognito subject, only when actor_source is 'cognito' — a verified identity, not an attestation. */
  actor_sub: string | null;
  source_ip: string | null;
  action: string;
  target_table: string;
  target_id: string | null;
  event_id: string | null;
  amount_centavos: number | null;
  currency: string | null;
  before: unknown;
  after: unknown;
  note: string | null;
  created_at: string;
}

export const adminGetRoster = (adminKey: string, eventId: string) =>
  apiFetch<{ event: AdminEvent; registrations: AdminRegistration[]; money: RosterMoney; waitlistCount: number; waitlist: WaitlistEntry[] }>(
    `/admin/events/${eventId}/roster`,
    adminInit(adminKey),
  );

/**
 * Admin emails the joining details for an event.
 *
 * The same send the facilitator's dashboard offers. It exists here too because
 * `events.facilitator_id` is nullable — an admin-run event has no host to press
 * the button — and because an admin who corrects a bad link should not have to
 * go and find the facilitator to get anyone told about it.
 *
 * No "is this an update?" flag: the server decides that per registrant from
 * what each of them has actually been sent.
 */
export const adminSendJoinDetails = (adminKey: string, eventId: string) =>
  apiFetch<{ sent: number; firstTime: number; resent: number }>(
    `/admin/events/${encodeURIComponent(eventId)}/send-join-details`,
    adminInit(adminKey, 'POST', {}),
  );

export const adminListRegistrations = (adminKey: string, params: Record<string, string> = {}) => {
  const qs = new URLSearchParams(params).toString();
  return apiFetch<{ registrations: AdminRegistration[] }>(
    `/admin/registrations${qs ? `?${qs}` : ''}`,
    adminInit(adminKey),
  ).then((r) => r.registrations);
};

export const adminGetRegistration = (adminKey: string, registrationId: string) =>
  apiFetch<{ registration: AdminRegistration; audit: AuditEntry[]; transfers?: TransferLogEntry[] }>(
    `/admin/registrations/${registrationId}`,
    adminInit(adminKey),
  );

export const adminMarkChargePaid = (
  adminKey: string,
  registrationId: string,
  chargeId: string,
  body: { method: string; reference: string; paidAt?: string },
) =>
  apiFetch<{ chargeId: string; status: string }>(
    `/admin/registrations/${registrationId}/charges/${chargeId}/mark-paid`,
    adminInit(adminKey, 'POST', body),
  );

export const adminSettleChargeWithout = (
  adminKey: string,
  registrationId: string,
  chargeId: string,
  outcome: 'waive' | 'void',
  reason: string,
) =>
  apiFetch<{ chargeId: string; status: string }>(
    `/admin/registrations/${registrationId}/charges/${chargeId}/${outcome}`,
    adminInit(adminKey, 'POST', { reason }),
  );

/** Participant Agreement §III refund position — mirrors backend RefundAssessment. */
export interface RefundAssessment {
  tier: 'gt_60_days' | '31_to_60_days' | '30_days_or_fewer';
  daysUntilEvent: number;
  paidCentavos: number;
  depositCentavos: number;
  nonRecoverableCentavos: number;
  refundCentavos: number;
  creditCentavos: number;
  forfeitCentavos: number;
  currency: string;
  summary: string;
}

/**
 * The §III refund position for cancelling this registration now. Read-only —
 * `cancel` recomputes it server-side; this just lets the admin screen show the
 * contract's number before they commit.
 */
export const adminGetRefundAssessment = (
  adminKey: string,
  registrationId: string,
  nonRecoverableCentavos?: number,
) => {
  const qs =
    nonRecoverableCentavos && nonRecoverableCentavos > 0
      ? `?nonRecoverableCentavos=${nonRecoverableCentavos}`
      : '';
  return apiFetch<{ registrationId: string; status: string; assessment: RefundAssessment }>(
    `/admin/registrations/${registrationId}/refund-assessment${qs}`,
    adminInit(adminKey),
  );
};

export const adminCancelRegistration = (
  adminKey: string,
  registrationId: string,
  body: { reason?: string; refundCentavos?: number | null; nonRecoverableCentavos?: number | null },
) =>
  apiFetch<{
    registrationId: string;
    status: string;
    seatFreed: number;
    refundCentavos: number | null;
    assessment?: RefundAssessment;
  }>(`/admin/registrations/${registrationId}/cancel`, adminInit(adminKey, 'POST', body));

export const adminNudgeRegistration = (adminKey: string, registrationId: string, note?: string) =>
  apiFetch<{ registrationId: string; sent: boolean }>(
    `/admin/registrations/${registrationId}/nudge`,
    adminInit(adminKey, 'POST', { note }),
  );

export const adminListAuditLog = (adminKey: string, params: Record<string, string> = {}) => {
  const qs = new URLSearchParams(params).toString();
  return apiFetch<{ entries: AuditEntry[] }>(
    `/admin/audit-log${qs ? `?${qs}` : ''}`,
    adminInit(adminKey),
  ).then((r) => r.entries);
};

/** One line of the dashboard's "money in" figure — see admin-overview.ts. */
export interface RevenueLine {
  source: 'courses' | 'events' | 'sessions' | 'packages' | 'classes';
  label: string;
  centavos: number;
  count: number;
}

export interface AdminOverview {
  generatedAt: string;
  queues: {
    facilitatorApplications: number;
    reviewsPending: number;
    eventProposals: number;
    classRefundsOwed: number;
    bookingRefundsOwed: number;
    overdueRegistrations: number;
    stuckOrders: number;
    latePayments?: number;
  };
  money: {
    days: number;
    since: string;
    basis: string;
    currency: string;
    totalCentavos: number;
    bySource: RevenueLine[];
  };
}

export const adminGetOverview = (adminKey: string, days = 7) =>
  apiFetch<AdminOverview>(`/admin/overview?days=${days}`, adminInit(adminKey));

/** Paid after the hold lapsed and not honoured automatically (0079). */
export interface LatePayment {
  id: string;
  kind: 'booking' | 'class' | 'event_registration';
  source_id: string;
  paymongo_payment_id: string;
  amount_centavos: number | null;
  currency: string;
  client_email: string | null;
  detail: string | null;
  created_at: string;
}

export const adminListLatePayments = (adminKey: string) =>
  apiFetch<{ latePayments: LatePayment[] }>('/admin/late-payments', adminInit(adminKey)).then((r) => r.latePayments);

export const adminResolveLatePayment = (adminKey: string, id: string, note: string) =>
  apiFetch<{ resolved: true }>(`/admin/late-payments/${id}/resolve`, adminInit(adminKey, 'POST', { note }));

/** The CSV export is a download, so it bypasses apiFetch and its JSON parsing. */
export const adminRosterCsvUrl = (eventId: string) => `/admin/events/${eventId}/roster.csv`;

export const adminDecideCancellation = (
  adminKey: string,
  registrationId: string,
  body: {
    decision: 'approved' | 'declined';
    reason?: string;
    refundCentavos?: number | null;
    nonRecoverableCentavos?: number | null;
  },
) =>
  apiFetch<{ registrationId: string; decision: string }>(
    `/admin/registrations/${registrationId}/cancellation-decision`,
    adminInit(adminKey, 'POST', body),
  );

/** Records that a refund actually moved — separate from deciding its amount. */
export const adminMarkRefundSent = (adminKey: string, registrationId: string, reference: string) =>
  apiFetch<{ registrationId: string; refundedAt: string; reference: string }>(
    `/admin/registrations/${registrationId}/refund-sent`,
    adminInit(adminKey, 'POST', { reference }),
  );

/** Closes an owed event refund as "No refund needed". Records a reason; no refund is recorded. */
export const adminCloseRefund = (adminKey: string, registrationId: string, reason: string) =>
  apiFetch<{ id: string; closedAt: string; waivedCentavos: number }>(
    `/admin/registrations/${registrationId}/close-refund`,
    adminInit(adminKey, 'POST', { reason }),
  );

export const adminOverridePrice = (
  adminKey: string,
  registrationId: string,
  body: { totalCentavos: number; reason: string },
) =>
  apiFetch<{
    registrationId: string;
    totalCentavos: number;
    paidCentavos: number;
    overpaidCentavos: number;
  }>(`/admin/registrations/${registrationId}/price-override`, adminInit(adminKey, 'POST', body));

// --- admin: people ---

/**
 * A person, assembled from every table that knows their email.
 *
 * There is no users table behind this (db/migrations/0022 says why), so a
 * person exists here exactly as long as one of their records does. `scope` on
 * the list response says the same thing in words, and the UI shows it —
 * a directory called "People" that quietly omits some of them would be worse
 * than no directory.
 */
export type PersonSource =
  | 'course_order'
  | 'event_registration'
  | 'event_attendee'
  | 'booking'
  | 'enquiry'
  | 'class_registration';

export interface Person {
  email: string;
  full_name: string | null;
  /** Set only for someone who has actually signed in at least once. */
  cognito_sub: string | null;
  sources: PersonSource[];
  course_orders: number;
  event_registrations: number;
  events_attending: number;
  bookings: number;
  enquiries: number;
  classes: number;
  lifetime_centavos: number;
  first_seen_at: string;
  last_seen_at: string;
}

export type PersonChargeStatus =
  | 'scheduled'
  | 'awaiting_payment'
  | 'paid'
  | 'waived'
  | 'void'
  | 'refunded';

/** One instalment on a registration's schedule, as the People screen shows it. */
export interface PersonCharge {
  id: string;
  seq: number;
  label: string;
  is_deposit: boolean;
  amount_centavos: number;
  currency: string;
  due_at: string;
  status: PersonChargeStatus;
  paid_at: string | null;
  paid_method: string | null;
  paid_reference: string | null;
  receipt_no: string | null;
  flagged_at: string | null;
  void_reason: string | null;
}

/** One dated event in a person's history, oldest first. Built server-side. */
export interface PersonActivityItem {
  at: string;
  kind: 'order' | 'event' | 'payment' | 'reminder' | 'class' | 'booking' | 'enquiry';
  title: string;
  detail?: string;
  amount_centavos?: number | null;
  currency?: string;
  tone: 'ok' | 'warn' | 'bad' | 'info';
}

export interface PersonDetail {
  person: Person;
  /** Everything that happened to this person, oldest first. */
  activity: PersonActivityItem[];
  /** Totals across every record below, computed server-side. */
  money: {
    registrations_paid_centavos: number;
    registrations_outstanding_centavos: number;
    registrations_overdue_centavos: number;
    refunds_owed_centavos: number;
  };
  orders: {
    id: string;
    amount_centavos: number;
    currency: string;
    status: string;
    created_at: string;
    updated_at: string;
    paymongo_payment_id: string | null;
    error_detail: string | null;
    products: { name: string } | null;
  }[];
  registrations: {
    id: string;
    event_id: string;
    status: string;
    seat_no: number;
    buyer_email: string;
    registrant_name: string;
    registrant_email: string;
    plan_name: string;
    plan_kind: 'full' | 'installment';
    total_centavos: number;
    currency: string;
    created_at: string;
    flagged_at: string | null;
    refund_centavos: number | null;
    refunded_at: string | null;
    refund_reference: string | null;
    events: { title: string; starts_at: string } | null;
    charges: PersonCharge[];
    paid_centavos: number;
    outstanding_centavos: number;
    overdue_centavos: number;
    overdue_count: number;
    next_due: PersonCharge | null;
  }[];
  bookings: {
    id: string;
    status: string;
    starts_at: string;
    price_centavos: number;
    currency: string;
    created_at: string;
    paymongo_payment_id: string | null;
    refund_centavos: number | null;
    refunded_at: string | null;
    refund_reference: string | null;
    facilitators: { display_name: string } | null;
  }[];
  classRegistrations: {
    id: string;
    session_id: string;
    status: string;
    seat_no: number;
    price_centavos: number;
    currency: string;
    created_at: string;
    refund_centavos: number | null;
    refunded_at: string | null;
    refund_reference: string | null;
    facilitators: { display_name: string } | null;
    facilitator_class_sessions: {
      starts_at: string;
      ends_at: string;
      facilitator_classes: { title: string } | null;
    } | null;
  }[];
  enquiries: {
    id: string;
    data: Record<string, unknown>;
    created_at: string;
    forms: { name: string } | null;
  }[];
}

export type PeopleSort = 'recent' | 'oldest' | 'value' | 'name' | 'email';

export const adminListPeople = (
  adminKey: string,
  params: { q?: string; source?: string; sort?: PeopleSort } = {},
) => {
  const qs = new URLSearchParams(
    Object.entries(params).filter(([, v]) => v) as [string, string][],
  ).toString();
  return apiFetch<{ people: Person[]; truncated: boolean; scope: string }>(
    `/admin/people${qs ? `?${qs}` : ''}`,
    adminInit(adminKey),
  );
};

export const adminGetPerson = (adminKey: string, email: string) =>
  apiFetch<PersonDetail>(`/admin/people/${encodeURIComponent(email)}`, adminInit(adminKey));

// --- Cognito user pool (Admin → Accounts) ---
//
// A read of the pool itself, so accounts that have never transacted — and are
// therefore absent from People — still have somewhere to be seen. Read-only:
// the backend grants no Cognito write actions.

export interface CognitoAccount {
  username: string;
  sub: string | null;
  email: string | null;
  email_verified: boolean;
  name: string | null;
  /** CONFIRMED, UNCONFIRMED, FORCE_CHANGE_PASSWORD, RESET_REQUIRED, … */
  status: string | null;
  enabled: boolean;
  created_at: string | null;
  last_modified_at: string | null;
}

export interface CognitoAccountDetail {
  user: CognitoAccount & { attributes: { name: string; value: string }[] };
  groups: { name: string; description: string | null }[];
}

export const adminListCognitoUsers = (
  adminKey: string,
  params: { q?: string; token?: string } = {},
) => {
  const qs = new URLSearchParams(
    Object.entries(params).filter(([, v]) => v) as [string, string][],
  ).toString();
  return apiFetch<{ users: CognitoAccount[]; nextToken: string | null; scope: string }>(
    `/admin/cognito/users${qs ? `?${qs}` : ''}`,
    adminInit(adminKey),
  );
};

export const adminGetCognitoUser = (adminKey: string, username: string) =>
  apiFetch<CognitoAccountDetail>(
    `/admin/cognito/users/${encodeURIComponent(username)}`,
    adminInit(adminKey),
  );

// ---------------------------------------------------------------------------
// Participant transfer / rescheduling (0080)
// ---------------------------------------------------------------------------

/** A date a place could move to. `remaining` is null for an uncapped event. */
export interface TransferOption {
  id: string;
  title: string;
  startsAt: string;
  endsAt: string | null;
  capacity: number | null;
  taken: number;
  remaining: number | null;
  /** Events: same multi-date series. */
  sameSeries?: boolean;
  /** Events: same host (a different host is refused once money is split). */
  sameHost?: boolean;
  /** Classes: same class (other sessions are by the same facilitator). */
  sameClass?: boolean;
  priceCentavos?: number;
  currency?: string;
}

export interface TransferResult {
  moved: number;
  seats: { registrationId: string; from: number; to: number }[];
  priceDifferenceCentavos: number;
  capacityOverridden: boolean;
}

export interface TransferLogEntry {
  id: string;
  from_id: string;
  to_id: string;
  from_seat: number | null;
  to_seat: number | null;
  price_difference_centavos: number;
  capacity_overridden: boolean;
  reason: string;
  actor: string;
  created_at: string;
}

export interface TransferRequest {
  reason: string;
  overrideCapacity: boolean;
  notify: boolean;
}

export const adminEventTransferOptions = (adminKey: string, eventId: string) =>
  apiFetch<{ options: TransferOption[] }>(`/admin/events/${eventId}/transfer-options`, adminInit(adminKey)).then(
    (r) => r.options,
  );

export const adminTransferRegistration = (
  adminKey: string,
  registrationId: string,
  body: TransferRequest & { targetEventId: string },
) => apiFetch<TransferResult>(`/admin/registrations/${registrationId}/transfer`, adminInit(adminKey, 'POST', body));

export const adminTransferAllForEvent = (
  adminKey: string,
  eventId: string,
  body: TransferRequest & { targetEventId: string },
) =>
  apiFetch<{
    moved: { registrationId: string; name: string; priceDifferenceCentavos: number }[];
    failed: { registrationId: string; name: string; error: string }[];
  }>(`/admin/events/${eventId}/transfer-all`, adminInit(adminKey, 'POST', body));

export const adminClassTransferOptions = (adminKey: string, registrationId: string) =>
  apiFetch<{ options: TransferOption[]; transfers: TransferLogEntry[] }>(
    `/admin/class-registrations/${encodeURIComponent(registrationId)}/transfer-options`,
    adminInit(adminKey),
  );

export const adminTransferClassRegistration = (
  adminKey: string,
  registrationId: string,
  body: TransferRequest & { targetSessionId: string },
) =>
  apiFetch<TransferResult>(
    `/admin/class-registrations/${encodeURIComponent(registrationId)}/transfer`,
    adminInit(adminKey, 'POST', body),
  );
