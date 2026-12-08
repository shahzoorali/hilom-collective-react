import { API_BASE } from '../config';
import { ensureFreshSession, idToken } from './auth';

export interface Product {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  price_centavos: number;
  currency: string;
  thumbnail_url: string | null;
  image_url: string | null;
  moodle_course_ids: number[];
}

export interface CourseSummary {
  moodle_course_id: number;
  fullname: string;
  shortname: string;
  summary: string | null;
  content_html: string | null;
  image_url: string | null;
  enrolled_count: number | null;
}

export interface ProductDetail extends Product {
  moodle_course_ids: number[];
  courses: CourseSummary[];
}

export interface AdminOrder {
  id: string;
  paymongo_payment_id: string;
  product_id: string;
  buyer_email: string;
  amount_centavos: number;
  currency: string;
  status: string;
  /** Null when SSO identity was never created — the "logged in but sees nothing" case. */
  cognito_user_sub: string | null;
  moodle_user_id: number | null;
  error_detail: string | null;
  created_at: string;
  /** When the status last changed, which is how long a stuck order has been stuck. */
  updated_at: string;
  product_name: string | null;
  product_slug: string | null;
  /** Courses this sale should have granted — what to check in Moodle. */
  moodle_course_ids: number[];
}

export interface OrderRefund {
  id: string;
  amount_centavos: number | null;
  status: string | null;
  created_at: string | null;
}

export interface OrderPayment {
  id: string;
  status: string | null;
  /** e.g. "gcash", "card", "qrph". Null if PayMongo did not report one. */
  method: string | null;
  amount_centavos: number | null;
  fee_centavos: number | null;
  net_centavos: number | null;
  currency: string | null;
  paid_at: string | null;
  description: string | null;
  billing_name: string | null;
  billing_email: string | null;
  billing_phone: string | null;
  refunds: OrderRefund[];
  refunded_centavos: number;
}

/**
 * Live transaction detail, read from PayMongo at request time rather than from
 * our own tables — fees and refund state change after capture, so a local copy
 * would be stale exactly when support needs it. `available: false` carries a
 * human-readable reason instead of throwing.
 */
export type OrderPaymentResult =
  | { available: true; payment: OrderPayment }
  | { available: false; reason: string };

export const adminGetOrderPayment = (adminKey: string, orderId: string) =>
  apiFetch<OrderPaymentResult>(`/admin/orders/${orderId}/payment`, {
    headers: { 'x-admin-key': adminKey },
  });

/** Shared fetch wrapper: prefixes API_BASE and turns a non-2xx into the
 *  backend's `error` message rather than an opaque status code. Exported so the
 *  CMS client in cms.ts uses the same error handling. */
/**
 * Every call to our own API.
 *
 * A 401 on an authenticated call means the token we sent was rejected — most
 * often because it aged out between being read and being received. Rather than
 * surfacing that as "sign in to continue" to someone who *is* signed in, the
 * session is renewed once and the request replayed with the new token. Only
 * once, and only when a refresh genuinely produced one, so a request the
 * backend rejects for any other reason still fails immediately.
 */
export async function apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
  let res = await fetch(`${API_BASE}${path}`, init);

  if (res.status === 401 && authorizationOf(init) !== null && (await ensureFreshSession())) {
    const token = idToken();
    if (token) {
      res = await fetch(`${API_BASE}${path}`, {
        ...init,
        headers: { ...headersOf(init), Authorization: `Bearer ${token}` },
      });
    }
  }

  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error ?? `Request failed (${res.status})`);
  }
  return res.json() as Promise<T>;
}

/** `init.headers` as a plain object, whichever of the three shapes it came in as. */
function headersOf(init?: RequestInit): Record<string, string> {
  const h = init?.headers;
  if (!h) return {};
  if (h instanceof Headers) return Object.fromEntries(h.entries());
  if (Array.isArray(h)) return Object.fromEntries(h);
  return { ...h } as Record<string, string>;
}

function authorizationOf(init?: RequestInit): string | null {
  const entry = Object.entries(headersOf(init)).find(([k]) => k.toLowerCase() === 'authorization');
  return entry?.[1] ?? null;
}

export const listProducts = () => apiFetch<{ products: Product[] }>('/products').then((r) => r.products);

export const getProduct = (slug: string) =>
  apiFetch<{ product: ProductDetail }>(`/products/${encodeURIComponent(slug)}`).then((r) => r.product);

export interface CheckoutSession {
  sessionId: string;
  /** PayMongo-hosted page where the buyer actually pays (QRPh QR lives here). */
  checkoutUrl: string;
  amountCentavos: number;
  currency: string;
  productName: string;
  discountCentavos: number;
}

export type PromoPreview =
  | { valid: true; code: string; discountCentavos: number; finalAmountCentavos: number; currency: string }
  | { valid: false; error: string };

/** Live preview of a promo code's discount before the buyer commits to paying. */
export const previewPromoCode = (slug: string, promoCode: string) =>
  apiFetch<PromoPreview>('/checkout/preview-promo', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ slug, promoCode }),
  });

/**
 * Returned instead of a CheckoutSession when the buyer's account already has a
 * fulfilled order covering this product (or an overlapping course, e.g. they
 * bought the bundle and are now looking at one of its courses) — nothing to
 * pay for, just send them to the course.
 */
export interface AlreadyOwned {
  alreadyOwned: true;
  accessUrl: string;
}

/**
 * Note there is no `email` parameter: the backend takes the buyer's address
 * from the verified id_token, so the browser cannot name who is being enrolled.
 * `name` is cosmetic — it only labels the PayMongo receipt. `promoCode` is
 * re-validated and re-priced server-side — this is a convenience, not the
 * source of truth for the amount charged.
 */
export const createCheckoutSession = (slug: string, name?: string, promoCode?: string) => {
  const token = idToken();
  if (!token) throw new Error('Sign in to continue');
  return apiFetch<CheckoutSession | AlreadyOwned>('/checkout/create-session', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ slug, name, promoCode }),
  });
};

export interface OrderStatus {
  status: 'pending' | 'paid_pending_enrollment' | 'fulfilled' | 'failed' | 'refunded';
  productName: string | null;
  productSlug: string | null;
  /** Deep link to the purchased course (or /my/ for a bundle). Null until fulfilled. */
  accessUrl: string | null;
}

export const getOrderStatus = (paymentId: string) =>
  apiFetch<OrderStatus>(`/orders/status/${encodeURIComponent(paymentId)}`);

/**
 * Preferred over getOrderStatus from the browser: PayMongo hides `payments[]`
 * from public-key clients, so the browser knows its intent id but never its
 * payment id. The backend resolves one to the other with the secret key.
 */
export const getOrderStatusByIntent = (intentId: string) =>
  apiFetch<OrderStatus>(`/orders/status-by-intent/${encodeURIComponent(intentId)}`);

/**
 * Hosted-checkout equivalent: the browser is redirected back knowing only its
 * checkout session id, so the backend resolves session -> payment id.
 */
export const getOrderStatusBySession = (sessionId: string) =>
  apiFetch<OrderStatus>(`/orders/status-by-session/${encodeURIComponent(sessionId)}`);

export const submitCommunityForm = (body: {
  firstName: string;
  lastName: string;
  email: string;
  interests: string[];
  message: string;
  marketingConsent: boolean;
  captchaToken: string;
}) =>
  apiFetch<{ sent: boolean }>('/community/submit', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

// --- admin ---

export const adminListOrders = (adminKey: string, status?: string) =>
  apiFetch<{ orders: AdminOrder[] }>(`/admin/orders${status ? `?status=${status}` : ''}`, {
    headers: { 'x-admin-key': adminKey },
  }).then((r) => r.orders);

export const adminSyncCourses = (adminKey: string) =>
  apiFetch<{
    synced: number;
    drafted: { id: string; name: string; slug: string; moodle_course_id: number }[];
    last_synced_at: string | null;
  }>('/admin/sync-courses', {
    method: 'POST',
    headers: { 'x-admin-key': adminKey },
  });

export const adminRetryEnrollment = (adminKey: string, orderId: string) =>
  apiFetch<{ orderId: string; status: string }>(`/admin/retry-enrollment/${orderId}`, {
    method: 'POST',
    headers: { 'x-admin-key': adminKey },
  });

export interface RevokeResult {
  orderId: string;
  status: string;
  revokedCourseIds: number[];
  /** Courses kept because another live order for this buyer still grants them. */
  retainedCourseIds: number[];
}

export interface AdminProduct {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  price_centavos: number;
  currency: string;
  thumbnail_url: string | null;
  is_active: boolean;
  product_courses: { moodle_course_id: number }[];
}

export const adminListProducts = (adminKey: string) =>
  apiFetch<{ products: AdminProduct[] }>('/admin/products', {
    headers: { 'x-admin-key': adminKey },
  }).then((r) => r.products);

export const adminUpdateProduct = (
  adminKey: string,
  productId: string,
  patch: {
    price_centavos?: number;
    is_active?: boolean;
    name?: string;
    description?: string;
    thumbnail_url?: string | null;
    slug?: string;
  },
) =>
  apiFetch<{ product: AdminProduct }>(`/admin/products/${productId}`, {
    method: 'PATCH',
    headers: { 'x-admin-key': adminKey, 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  }).then((r) => r.product);

export const adminRevokeAccess = (adminKey: string, orderId: string) =>
  apiFetch<RevokeResult>(`/admin/revoke-access/${orderId}`, {
    method: 'POST',
    headers: { 'x-admin-key': adminKey },
  });

export interface AdminPromoCode {
  id: string;
  code: string;
  label: string | null;
  discount_type: 'percent' | 'fixed';
  discount_value: number;
  is_active: boolean;
  /** Also discounts event tickets, paid in full only (0062). */
  applies_to_events: boolean;
  expires_at: string | null;
  /** Not valid before this (0080). */
  starts_at: string | null;
  /** Total uses allowed, courses and events together; null = unlimited (0080). */
  max_redemptions: number | null;
  /** Only these events; null = every event (0080). */
  event_ids: string[] | null;
  /** Uses so far (list endpoint only). */
  redemptions?: number;
  created_at: string;
  updated_at: string;
}

/** Fields an admin can set on a promo code, on create or edit. */
export interface AdminPromoCodeFields {
  code: string;
  label: string | null;
  discount_type: 'percent' | 'fixed';
  discount_value: number;
  is_active: boolean;
  applies_to_events: boolean;
  expires_at: string | null;
  starts_at: string | null;
  max_redemptions: number | null;
  event_ids: string[] | null;
}

export const adminListPromoCodes = (adminKey: string) =>
  apiFetch<{ promoCodes: AdminPromoCode[] }>('/admin/promo-codes', {
    headers: { 'x-admin-key': adminKey },
  }).then((r) => r.promoCodes);

export const adminCreatePromoCode = (
  adminKey: string,
  body: Pick<AdminPromoCodeFields, 'code' | 'discount_type' | 'discount_value'> &
    Partial<Omit<AdminPromoCodeFields, 'code' | 'discount_type' | 'discount_value' | 'label'>> & { label?: string },
) =>
  apiFetch<{ promoCode: AdminPromoCode }>('/admin/promo-codes', {
    method: 'POST',
    headers: { 'x-admin-key': adminKey, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }).then((r) => r.promoCode);

export const adminUpdatePromoCode = (
  adminKey: string,
  promoCodeId: string,
  patch: Partial<AdminPromoCodeFields>,
) =>
  apiFetch<{ promoCode: AdminPromoCode }>(`/admin/promo-codes/${promoCodeId}`, {
    method: 'PATCH',
    headers: { 'x-admin-key': adminKey, 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  }).then((r) => r.promoCode);

export const adminDeletePromoCode = (adminKey: string, promoCodeId: string) =>
  apiFetch<{ deleted: true }>(`/admin/promo-codes/${promoCodeId}`, {
    method: 'DELETE',
    headers: { 'x-admin-key': adminKey },
  });

export const listCourses = () =>
  apiFetch<{ courses: CourseSummary[]; last_synced_at: string | null }>('/courses');

/**
 * Which Moodle course ids the signed-in buyer already has permanent access
 * to — drives the "already own it" ribbon/CTA on the catalog and product
 * pages. Resolves to an empty list when signed out rather than throwing:
 * there is nothing to own yet, and the storefront should render normally.
 */
export const getMyOwnedCourses = (): Promise<number[]> => {
  const token = idToken();
  if (!token) return Promise.resolve([]);
  return apiFetch<{ courseIds: number[] }>('/me/owned-courses', {
    headers: { Authorization: `Bearer ${token}` },
  }).then((r) => r.courseIds);
};

/**
 * Renames the signed-in account — Cognito, and the buyer's Moodle account
 * with it, so the name on a course page matches the name here.
 *
 * `moodleSynced` is false for someone who has no Moodle account yet (signed up
 * but never bought). That is a normal save, not a partial one — the name they
 * just set is what `core_user_create_users` will use at first purchase — so the
 * caller reports success either way and uses the flag only for wording.
 */
export const updateMyProfile = (givenName: string, familyName: string) => {
  const token = idToken();
  if (!token) return Promise.reject(new Error('Sign in to continue'));
  return apiFetch<{ givenName: string; familyName: string; moodleSynced: boolean }>('/me/profile', {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ givenName, familyName }),
  });
};
