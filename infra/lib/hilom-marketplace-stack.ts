/**
 * Hilom marketplace — facilitators, bookings, ticketed events, and the people
 * directory.
 *
 * Split out of the single backend stack when it hit CloudFormation's 500
 * resource ceiling. Routes attach to the core stack's HTTP API, so no URL
 * changed.
 *
 * **Functions are split by audience, not by resource.** Public directory, the
 * client's own bookings, the facilitator's dashboard, and admin each get their
 * own Lambda. That split is the authorization boundary — each function has
 * exactly one way of establishing who is calling — so a route wired to the
 * wrong function fails closed rather than leaking a calendar.
 *
 * **The two sweeps are scheduled, not routed.** Nothing calls them over HTTP;
 * their EventBridge rules live here with them.
 */
import * as cdk from 'aws-cdk-lib/core';
import * as apigw from 'aws-cdk-lib/aws-apigatewayv2';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as events from 'aws-cdk-lib/aws-events';
import * as eventsTargets from 'aws-cdk-lib/aws-events-targets';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as kms from 'aws-cdk-lib/aws-kms';
import { Construct } from 'constructs';
import {
  ADMIN_KEY_SECRET_NAME,
  DEFAULT_ALERT_EMAIL,
  DEFAULT_CHECKOUT_PAYMENT_METHODS,
  DEFAULT_COGNITO_SPA_CLIENT_ID,
  DEFAULT_COGNITO_USER_POOL_ID,
  DEFAULT_API_BASE_URL,
  DEFAULT_FRONTEND_URL,
  DEFAULT_PARTICIPANT_AGREEMENT_EVENT_IDS,
  lambdaFactory,
  routeAttacher,
  sesSendPolicy,
  SES_REGION,
  SES_EVENTS_TOPIC_NAME,
  type HilomCommonProps,
} from './hilom-shared';
import * as sns from 'aws-cdk-lib/aws-sns';

export interface HilomMarketplaceStackProps extends HilomCommonProps {
  /** The core stack's HTTP API. Routes are attached to it, not to a new one. */
  readonly httpApiId: string;
  /** Core-owned. An applicant's profile photo is written here, same as CMS media. */
  readonly mediaBucket: s3.IBucket;
  /** `https://dxxxx.cloudfront.net` — stored on every media_assets row. */
  readonly mediaCdnBase: string;
  /** Core-owned. Encrypts facilitator OAuth tokens; both stacks decrypt with it. */
  readonly integrationTokenKey: kms.IKey;
}

export class HilomMarketplaceStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: HilomMarketplaceStackProps) {
    super(scope, id, props);

    const supabaseSecret = secretsmanager.Secret.fromSecretNameV2(this, 'SupabaseSecret', 'hilom/supabase');
    const cognitoSecret = secretsmanager.Secret.fromSecretNameV2(this, 'CognitoSecret', 'hilom/cognito');
    const paymongoSecretId = props.paymongoSecretId ?? 'hilom/paymongo/test';
    const paymongoSecret = secretsmanager.Secret.fromSecretNameV2(this, 'PayMongoSecret', paymongoSecretId);
    // Imported by name, never created here — the core stack owns the only copy.
    const adminKeySecret = secretsmanager.Secret.fromSecretNameV2(
      this,
      'AdminApiKey',
      ADMIN_KEY_SECRET_NAME,
    );

    const cognitoUserPoolId = props.cognitoUserPoolId ?? DEFAULT_COGNITO_USER_POOL_ID;
    const cognitoSpaClientId = props.cognitoSpaClientId ?? DEFAULT_COGNITO_SPA_CLIENT_ID;
    const cognitoUserPoolArn = `arn:aws:cognito-idp:${this.region}:${this.account}:userpool/${cognitoUserPoolId}`;

    const makeFn = lambdaFactory(this, {
      corsOrigin: props.corsOrigin ?? '*',
      adminKeySecretName: ADMIN_KEY_SECRET_NAME,
    });

    // ---- facilitator marketplace ----
    const facilitatorsPublic = makeFn('FacilitatorsPublicFn', 'handlers/facilitators.ts', 'handler');
    const bookings = makeFn('BookingsFn', 'handlers/bookings.ts', 'handler');
    // Group classes (0049). Its own function rather than a branch of
    // `bookings`: a class seat races against a seat count under a row lock,
    // a booking races against the calendar's exclusion constraint, and one
    // function with two concurrency models is where mistakes hide.
    const classes = makeFn('ClassesFn', 'handlers/classes.ts', 'handler');
    const facilitatorPortal = makeFn('FacilitatorPortalFn', 'handlers/facilitator-portal.ts', 'handler');
    const facilitatorUploads = makeFn('FacilitatorUploadsFn', 'handlers/facilitator-uploads.ts', 'handler');
    const facilitatorIntegrations = makeFn(
      'FacilitatorIntegrationsFn',
      'handlers/facilitator-integrations.ts',
      'handler',
    );

    // ---- connected meeting accounts (Google Meet / Zoom) ----
    //
    // The key that encrypts facilitator OAuth tokens is core-owned (see the
    // note on its prop). What is done with those tokens is split across
    // functions in this stack — connect/refresh in facilitatorIntegrations,
    // meeting creation and lifecycle sync reached from bookings, the
    // facilitator portal and admin — so each is granted decrypt below.
    const integrationTokenKey = props.integrationTokenKey;

    const googleMeetSecret = secretsmanager.Secret.fromSecretNameV2(
      this,
      'GoogleMeetSecret',
      'hilom/google-meet',
    );
    const zoomSecret = secretsmanager.Secret.fromSecretNameV2(this, 'ZoomSecret', 'hilom/zoom');
    const adminFacilitators = makeFn('AdminFacilitatorsFn', 'handlers/admin-facilitators.ts', 'handler');

    // ---- applicant credential documents ----
    //
    // A separate bucket from the CMS media bucket, and the separation is the
    // security control rather than housekeeping.
    //
    // `MediaBucket` sits behind a CloudFront distribution whose *default
    // behaviour* covers the whole bucket, so every object in it is fetchable
    // by anyone holding the key. A "private/" prefix there would be private in
    // name only. What gets uploaded here is somebody's diploma or professional
    // licence, carrying their full legal name — so it goes somewhere with no
    // distribution in front of it at all, and admin reads it through a
    // five-minute signed URL minted per request.
    //
    // Deliberately has no public read policy, no CORS GET, and no CDN. The
    // only two principals that can touch it are the two functions below.
    const facilitatorDocsBucket = new s3.Bucket(this, 'FacilitatorDocsBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      // Vetting evidence for a real person's application. Tearing down the
      // stack must not destroy the basis on which someone was approved.
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      cors: [
        {
          // PUT only. The browser uploads straight to S3 via a presigned URL
          // and never reads back — a GET rule here would be the beginning of
          // the public-bucket problem this bucket exists to avoid.
          allowedMethods: [s3.HttpMethods.PUT],
          allowedOrigins: [props.corsOrigin ?? '*'],
          allowedHeaders: ['*'],
          maxAge: 3000,
        },
      ],
      lifecycleRules: [
        {
          id: 'abort-incomplete-uploads',
          abortIncompleteMultipartUploadAfter: cdk.Duration.days(1),
        },
      ],
    });
    // Scheduled, not routed: releases lapsed slot holds and marks delivered
    // sessions completed so they become payable.
    const bookingSweep = makeFn('BookingSweepFn', 'handlers/booking-sweep.ts', 'handler');

    // ---- ticketed events ----
    // Buyer-facing registration, and the public read the registration page
    // loads. The latter is a second export of the same handler file that serves
    // GET /events — which itself lives in the CMS stack.
    const eventRegistrations = makeFn('EventRegistrationsFn', 'handlers/event-registrations.ts', 'handler');
    const eventsTicketing = makeFn('EventsTicketingFn', 'handlers/events.ts', 'ticketing');
    // Admin side of the same tables: roster, money, offline payments,
    // cancellations and the audit trail.
    const adminRegistrations = makeFn('AdminRegistrationsFn', 'handlers/admin-registrations.ts', 'handler');
    // Scheduled, not routed: releases lapsed holds, flags overdue instalments,
    // sends the four reminder tiers, and completes past events. Never touches
    // status on a missed payment — see the header comment in
    // registration-sweep.ts for why that is the product rule, not a gap.
    const registrationSweep = makeFn('RegistrationSweepFn', 'handlers/registration-sweep.ts', 'handler');
    // Records SES delivery outcomes on reminders. Subscribed across regions to
    // the topic HilomSesEventsStack owns in SES_REGION.
    const sesEvents = makeFn('SesEventsFn', 'handlers/ses-events.ts', 'handler');
    // The cross-source people directory. Read-only, and no SES grant: it never
    // contacts anybody, it only says who there is to contact.
    const adminPeople = makeFn('AdminPeopleFn', 'handlers/admin-people.ts', 'handler');
    // The user pool itself — the accounts People cannot show because they have
    // no Postgres row yet. Read-only; the IAM policy below grants only list/get.
    const adminCognito = makeFn('AdminCognitoFn', 'handlers/admin-cognito.ts', 'handler');
    // The dashboard: one count-only read per queue, using the same predicates
    // as the screens those queues link to. See lib/admin-queues.ts.
    const adminOverview = makeFn('AdminOverviewFn', 'handlers/admin-overview.ts', 'handler');
    // The admin lever over group classes the panel never had (0049 shipped
    // with no admin screen at all). Cancellation calls the same
    // lib/class-cancellation.ts the facilitator portal calls, so it needs the
    // same SES grant below.
    const adminClasses = makeFn('AdminClassesFn', 'handlers/admin-classes.ts', 'handler');
    // Admin → Finance (0070): sales register, P&L, payables, reconciliation,
    // expenses and split rules. The nightly sweep keeps payment_ledger in step
    // with PayMongo (fees and payouts) for anything the webhook capture missed.
    const adminFinance = makeFn('AdminFinanceFn', 'handlers/admin-finance.ts', 'handler');
    const financeSweep = makeFn('FinanceSweepFn', 'handlers/finance-sweep.ts', 'handler');

    // ---- grants ----
    for (const fn of [
      facilitatorsPublic, bookings, facilitatorPortal, facilitatorUploads, facilitatorIntegrations,
      adminFacilitators, bookingSweep,
      eventRegistrations, eventsTicketing, adminRegistrations, registrationSweep, adminPeople,
      classes, adminOverview, adminClasses, sesEvents, adminFinance, financeSweep,
    ]) {
      supabaseSecret.grantRead(fn);
    }

    const sesEventsTopicArn = `arn:aws:sns:${SES_REGION}:${this.account}:${SES_EVENTS_TOPIC_NAME}`;
    new sns.CfnSubscription(this, 'SesEventsSubscription', {
      topicArn: sesEventsTopicArn,
      region: SES_REGION,
      protocol: 'lambda',
      endpoint: sesEvents.functionArn,
    });
    sesEvents.addPermission('SesEventsInvoke', {
      principal: new iam.ServicePrincipal('sns.amazonaws.com'),
      sourceArn: sesEventsTopicArn,
    });

    // facilitatorIntegrations writes tokens, so it needs encrypt as well as
    // decrypt. The other three only ever read a token back to create, move or
    // delete a meeting — decrypt only. Everyone who can reach a facilitator's
    // Zoom credentials is in this one list.
    integrationTokenKey.grantEncryptDecrypt(facilitatorIntegrations);
    for (const fn of [bookings, facilitatorPortal, adminFacilitators]) {
      integrationTokenKey.grantDecrypt(fn);
    }
    for (const fn of [facilitatorIntegrations, bookings, facilitatorPortal, adminFacilitators]) {
      googleMeetSecret.grantRead(fn);
      zoomSecret.grantRead(fn);
      fn.addEnvironment('INTEGRATION_TOKEN_KEY_ID', integrationTokenKey.keyArn);
    }
    facilitatorIntegrations.addEnvironment('API_BASE_URL', props.apiBaseUrl ?? DEFAULT_API_BASE_URL);
    // The portal hands the facilitator their calendar feed URL, which is an
    // address on this API rather than on the site.
    facilitatorPortal.addEnvironment('API_BASE_URL', props.apiBaseUrl ?? DEFAULT_API_BASE_URL);
    facilitatorIntegrations.addEnvironment('FRONTEND_URL', props.frontendUrl ?? DEFAULT_FRONTEND_URL);

    // Presigning can only sign what the signing role may itself do, so these
    // grants are both what makes an upload URL work and what bounds it.
    // Neither function is granted delete on the docs bucket: an application's
    // supporting evidence is not something a request should be able to erase.
    props.mediaBucket.grantPut(facilitatorUploads);
    props.mediaBucket.grantRead(facilitatorUploads); // HeadObject on confirm
    facilitatorDocsBucket.grantPut(facilitatorUploads);
    facilitatorDocsBucket.grantRead(facilitatorUploads);
    facilitatorUploads.addEnvironment('MEDIA_BUCKET', props.mediaBucket.bucketName);
    facilitatorUploads.addEnvironment('MEDIA_CDN_BASE', props.mediaCdnBase);
    facilitatorUploads.addEnvironment('FACILITATOR_DOCS_BUCKET', facilitatorDocsBucket.bucketName);

    // Read-only, and only so the review screen can mint a signed URL.
    facilitatorDocsBucket.grantRead(adminFacilitators);
    adminFacilitators.addEnvironment('FACILITATOR_DOCS_BUCKET', facilitatorDocsBucket.bucketName);
    // Expense receipts live in the same private, CDN-less bucket under
    // finance-receipts/ — invoices carry bank details and names, so they get
    // the same treatment as credential documents: presigned PUT, five-minute
    // signed GET, nothing public.
    facilitatorDocsBucket.grantPut(adminFinance, 'finance-receipts/*');
    facilitatorDocsBucket.grantRead(adminFinance, 'finance-receipts/*');
    adminFinance.addEnvironment('FINANCE_RECEIPTS_BUCKET', facilitatorDocsBucket.bucketName);

    // Both accept an admin-group token *or* the legacy shared key, so both need
    // to be able to read the key to compare against.
    adminKeySecret.grantRead(adminFacilitators);
    adminKeySecret.grantRead(adminRegistrations);
    adminKeySecret.grantRead(adminPeople);
    adminKeySecret.grantRead(adminCognito);
    adminKeySecret.grantRead(adminOverview);
    adminKeySecret.grantRead(adminClasses);
    adminKeySecret.grantRead(adminFinance);

    // Reads the pool's region and id from the shared Cognito secret, then lists
    // and gets users. No write actions — see the header comment in
    // admin-cognito.ts for why this screen stays read-only.
    cognitoSecret.grantRead(adminCognito);
    adminCognito.addToRolePolicy(
      new iam.PolicyStatement({
        actions: [
          'cognito-idp:ListUsers',
          'cognito-idp:AdminGetUser',
          'cognito-idp:AdminListGroupsForUser',
        ],
        resources: [cognitoUserPoolArn],
      }),
    );

    // Booking creation and event registration both open a PayMongo checkout
    // session, exactly as course checkout does. Grant and env var travel
    // together for the reason the paymongoSecretId prop documents: the grant
    // alone controls nothing at runtime, so a function with the grant but no
    // env var silently reads the *test* secret while holding a live grant.
    // bookingSweep: closes the PayMongo checkout of every hold it lapses (0079).
    for (const fn of [bookings, eventRegistrations, classes, adminFinance, financeSweep, bookingSweep]) {
      paymongoSecret.grantRead(fn);
      fn.addEnvironment('PAYMONGO_SECRET_ID', paymongoSecretId);
    }

    // Every function that authenticates a caller from a Cognito id token needs
    // the pool id and SPA client id to build the verifier.
    for (const fn of [
      bookings, facilitatorPortal, facilitatorUploads, facilitatorIntegrations, adminFacilitators,
      eventRegistrations, classes, adminClasses, adminFinance,
    ]) {
      fn.addEnvironment('COGNITO_USER_POOL_ID', cognitoUserPoolId);
      fn.addEnvironment('COGNITO_SPA_CLIENT_ID', cognitoSpaClientId);
    }

    // Approving or suspending a facilitator moves their Cognito group
    // membership, which is what actually grants or revokes dashboard access.
    // The groups themselves are declared in the core stack.
    adminFacilitators.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['cognito-idp:AdminAddUserToGroup', 'cognito-idp:AdminRemoveUserFromGroup'],
        resources: [cognitoUserPoolArn],
      }),
    );
    cognitoSecret.grantRead(adminFacilitators);

    // Booking confirmations, cancellations, reschedules, registration
    // receipts, reminders and the facilitator approval email. Granted per
    // function, so omitting one is a silent runtime failure rather than a
    // deploy error — which is exactly how a scheduled reminder ends up failing
    // with AccessDenied where nobody is watching a response code.
    //
    // paymongoWebhook and enrollmentRetryConsumer are absent because they live
    // in the core stack and are granted the same statement there.
    // `classes` sends the joining confirmation for a *free* class, which
    // confirms inline rather than through the webhook. The paid path is
    // granted in the core stack with paymongoWebhook, so only this half needs
    // adding here -- and omitting it would have meant free joiners silently
    // getting nothing while paid ones got their email, which is the hardest
    // shape of this bug to notice.
    for (const fn of [
      bookings, facilitatorPortal, adminFacilitators, bookingSweep,
      eventRegistrations, adminRegistrations, registrationSweep, classes,
      adminClasses,
    ]) {
      fn.addToRolePolicy(sesSendPolicy(this));
    }

    // The booking flow needs the same www-qualified origin as course checkout
    // for its PayMongo success/cancel URLs — see the note in checkout.ts about
    // why the apex domain breaks the return path — and the same activated
    // payment methods, since it opens sessions on the same account.
    for (const fn of [bookings, eventRegistrations, classes]) {
      fn.addEnvironment('FRONTEND_URL', props.frontendUrl ?? DEFAULT_FRONTEND_URL);
      fn.addEnvironment('CHECKOUT_PAYMENT_METHODS', props.checkoutPaymentMethods ?? DEFAULT_CHECKOUT_PAYMENT_METHODS);
    }

    // Same address the DLQ alarm already notifies — one inbox for "something
    // needs a human", not a second one to remember to check.
    registrationSweep.addEnvironment('ADMIN_ALERT_EMAIL', props.alertEmail ?? DEFAULT_ALERT_EMAIL);
    // eventRegistrations also sends one of these — the cancellation-request
    // alert — the moment someone asks, rather than only via the sweep.
    eventRegistrations.addEnvironment('ADMIN_ALERT_EMAIL', props.alertEmail ?? DEFAULT_ALERT_EMAIL);

    // Marking a payment received offline goes through applyChargePayment, so an
    // admin-recorded deposit for the retreat sends the same confirmation email
    // — agreement PDF attached — as a PayMongo one. Same gate as the core
    // stack's webhook and retry consumer.
    adminRegistrations.addEnvironment(
      'PARTICIPANT_AGREEMENT_EVENT_IDS',
      props.participantAgreementEventIds ?? DEFAULT_PARTICIPANT_AGREEMENT_EVENT_IDS,
    );

    // Five minutes bounds how long an abandoned checkout can keep a slot past
    // its 20-minute hold, which is the number that actually matters to someone
    // watching for an opening.
    new events.Rule(this, 'BookingSweepRule', {
      schedule: events.Schedule.rate(cdk.Duration.minutes(5)),
      targets: [new eventsTargets.LambdaFunction(bookingSweep)],
    });

    // Same cadence and the same reasoning: five minutes bounds how long an
    // abandoned deposit checkout can keep a place past its hold, and a reminder
    // window is a day wide, so a missed cycle here is harmless either way.
    // 02:00 Manila. PayMongo settles payouts daily, so once a night is enough
    // for the ledger to pick up payout ids and late fees.
    new events.Rule(this, 'FinanceSweepRule', {
      schedule: events.Schedule.cron({ minute: '0', hour: '18' }),
      targets: [new eventsTargets.LambdaFunction(financeSweep)],
    });

    new events.Rule(this, 'RegistrationSweepRule', {
      schedule: events.Schedule.rate(cdk.Duration.minutes(5)),
      targets: [new eventsTargets.LambdaFunction(registrationSweep)],
    });

    // -----------------------------------------------------------------
    // Routes on the core stack's API.
    // -----------------------------------------------------------------
    const httpApi = apigw.HttpApi.fromHttpApiAttributes(this, 'HilomHttpApi', {
      httpApiId: props.httpApiId,
    });
    const attach = routeAttacher(this, httpApi);
    const { GET, POST, PUT, PATCH, DELETE } = apigw.HttpMethod;

    attach(facilitatorPortal, 'FacilitatorPortalInt', [
      // `/facilitators/apply` must out-specify `/facilitators/{slug}` or an
      // application POST would be read as a facilitator whose slug is "apply".
      // API Gateway prefers the exact match; listing it first is convention.
      // GET is the applicant's own status, and like POST it is open to any
      // signed-in user — the statuses it exists to report (applied, rejected,
      // suspended) are precisely the ones with no `facilitator` group.
      //
      // POST listed first deliberately: routeAttacher's HttpLambdaIntegration
      // is parented under whichever route binds it first, so putting GET
      // ahead of the original POST would rename that shared integration and
      // cascade a logical-id change across every other route on this same
      // Lambda. Keeping POST first is a no-op diff; swap it and `cdk diff`
      // shows 8+ unrelated routes "changing".
      ['/facilitators/apply', [POST, GET]],
      ['/facilitator/me', [GET, PUT]],
      ['/facilitator/services', [GET, POST]],
      ['/facilitator/services/{serviceId}', [PUT, DELETE]],
      ['/facilitator/availability', [GET, PUT]],
      ['/facilitator/slot-preview', [GET]],
      ['/facilitator/calendar-feed', [GET, POST, DELETE]],
      ['/facilitator/blackouts', [GET, POST]],
      ['/facilitator/blackouts/{blackoutId}', [DELETE]],
      ['/facilitator/bookings', [GET, POST]],
      ['/facilitator/packages', [GET]],
      ['/facilitator/bookings/{bookingId}/notes', [PUT]],
      ['/facilitator/messages', [GET]],
      ['/facilitator/bookings/{bookingId}/messages', [GET, POST]],
      ['/facilitator/clients', [GET]],
      ['/facilitator/clients/{clientEmail}', [GET, PUT]],
      ['/facilitator/bookings/{bookingId}/cancel', [POST]],
      ['/facilitator/bookings/{bookingId}/no-show', [POST]],
      ['/facilitator/bookings/{bookingId}/propose-time', [POST]],
      ['/facilitator/bookings/{bookingId}/withdraw-proposal', [POST]],
      ['/facilitator/earnings', [GET]],
      // Events this facilitator hosts (0045's events.facilitator_id): their
      // roster, and the joining link they hand out. Authorized the same way as
      // every route above — by the facilitator row behind the token, never by
      // the id in the path.
      // POST creates a proposal; PUT on the id saves it (0048).
      ['/facilitator/events', [GET, POST]],
      ['/facilitator/events/{eventId}', [PUT]],
      ['/facilitator/events/{eventId}/submit', [PUT]],
      ['/facilitator/events/{eventId}/roster', [GET]],
      ['/facilitator/events/{eventId}/join-link', [PUT]],
      ['/facilitator/events/{eventId}/send-join-details', [POST]],
      ['/facilitator/events/{eventId}/cancel', [POST]],
      // Multi-date proposals (0054). A series is a grouping over the same
      // events rows above, so it shares their ownership check but not their
      // route prefix, and must be listed separately.
      ['/facilitator/event-series', [GET, POST]],
      ['/facilitator/event-series/{seriesId}', [GET, PUT]],
      ['/facilitator/event-series/{seriesId}/dates', [PUT]],
      ['/facilitator/event-series/{seriesId}/submit', [PUT]],
      // Group classes they teach (0049).
      ['/facilitator/classes', [GET, POST]],
      ['/facilitator/classes/{classId}', [PUT, DELETE]],
      ['/facilitator/classes/{classId}/sessions', [GET, POST]],
      ['/facilitator/classes/sessions/{sessionId}', [DELETE, PUT]],
      // The digital partnership agreement (0066). Open to any signed-in user,
      // like /facilitators/apply: applicants sign before they have the group.
      ['/facilitators/agreement', [GET, POST]],
      ['/facilitators/agreement/pdf', [GET]],
    ]);

    // A separate function from the portal above, following this stack's rule
    // that functions split by audience: everything on the portal requires the
    // `facilitator` group, while these two are open to any signed-in user
    // because an applicant is by definition not in that group yet. Keeping
    // them apart means the portal's group check stays unconditional.
    attach(facilitatorUploads, 'FacilitatorUploadsInt', [
      ['/facilitator/upload-url', [POST]],
      ['/facilitator/upload', [POST]],
    ]);

    // Its own function again, by the same audience rule: `/callback` is reached
    // by an OAuth provider redirecting a browser, with no bearer token, so it
    // cannot live behind the portal's unconditional group check. Keeping it
    // separate means that check stays unconditional.
    attach(facilitatorIntegrations, 'FacilitatorIntegrationsInt', [
      ['/facilitator/integrations', [GET]],
      ['/facilitator/integrations/{provider}', [DELETE]],
      ['/facilitator/integrations/{provider}/start', [POST]],
      ['/facilitator/integrations/{provider}/callback', [GET]],
    ]);

    attach(facilitatorsPublic, 'FacilitatorsPublicInt', [
      ['/facilitators', [GET]],
      ['/facilitators/{slug}', [GET]],
      ['/facilitators/{slug}/availability', [GET]],
      // Unauthenticated by necessity: a calendar client polls with no session
      // and no way to send a bearer token, so the secret is the token in the
      // path. See 0030_facilitator_calendar_token.sql.
      ['/facilitator-calendar/{token}', [GET]],
    ]);

    attach(bookings, 'BookingsInt', [
      ['/bookings', [POST]],
      ['/packages', [POST]],
      ['/packages/{packageId}/charges/{chargeId}/pay', [POST]],
      ['/me/packages', [GET]],
      ['/bookings/{bookingId}/status', [GET]],
      ['/bookings/{bookingId}/cancel', [POST]],
      ['/bookings/{bookingId}/reschedule', [POST]],
      ['/bookings/{bookingId}/intake', [GET, PUT]],
      ['/bookings/{bookingId}/messages', [GET, POST]],
      ['/bookings/{bookingId}/review', [GET, PUT]],
      ['/bookings/{bookingId}/accept-time', [POST]],
      ['/bookings/{bookingId}/decline-time', [POST]],
      ['/me/bookings', [GET]],
    ]);

    attach(classes, 'ClassesInt', [
      ['/classes/{facilitatorSlug}', [GET]],
      ['/classes/session/{sessionId}', [GET]],
      ['/classes/session/{sessionId}/join', [POST]],
      ['/classes/registration/{registrationId}/review', [GET, PUT]],
      ['/me/classes', [GET]],
    ]);

    attach(adminFacilitators, 'AdminFacilitatorsInt', [
      ['/admin/facilitators', [GET, POST]],
      ['/admin/facilitators/{facilitatorId}', [GET, PATCH]],
      ['/admin/facilitators/{facilitatorId}/certificate', [GET]],
      ['/admin/facilitators/{facilitatorId}/agreement', [GET]],
      ['/admin/facilitator-agreements', [GET, POST]],
      ['/admin/facilitator-agreements/{agreementVersion}', [PATCH]],
      ['/admin/bookings', [GET]],
      ['/admin/reviews', [GET]],
      ['/admin/reviews/{reviewId}', [PATCH]],
      ['/admin/bookings/{bookingId}/cancel', [POST]],
      ['/admin/bookings/{bookingId}/refund', [POST]],
      // Group class registrations and their refund queue (0051).
      ['/admin/class-registrations', [GET]],
      ['/admin/class-registrations/{registrationId}/refund', [POST]],
      // "No refund needed" (0081).
      ['/admin/class-registrations/{registrationId}/close-refund', [POST]],
      // Participant transfer / rescheduling (0080).
      ['/admin/class-registrations/{registrationId}/transfer-options', [GET]],
      ['/admin/class-registrations/{registrationId}/transfer', [POST]],
      ['/admin/payouts', [GET, POST]],
      ['/admin/payouts/{payoutId}', [PATCH]],
    ]);

    attach(eventsTicketing, 'EventsTicketingInt', [['/events/{eventId}/ticketing', [GET]]]);

    attach(adminRegistrations, 'AdminRegistrationsInt', [
      // `/admin/events/{eventId}` itself is served by the CMS stack; these two
      // out-specify it and win on match specificity, across stacks.
      ['/admin/events/{eventId}/roster', [GET]],
      ['/admin/events/{eventId}/roster.csv', [GET]],
      // Admin's own copy of the facilitator dashboard's send. Needed because
      // events.facilitator_id is nullable — an admin-run event has no host to
      // press the button.
      ['/admin/events/{eventId}/send-join-details', [POST]],
      // Cancel one date (0054, step 3) — full refund of whatever was paid,
      // shared with the facilitator's own cancel via lib/event-cancellation.ts.
      ['/admin/events/{eventId}/cancel', [POST]],
      // Participant transfer / rescheduling (0080): options, and move everyone.
      ['/admin/events/{eventId}/transfer-options', [GET]],
      ['/admin/events/{eventId}/transfer-all', [POST]],
      ['/admin/audit-log', [GET]],
      ['/admin/registrations', [GET]],
      ['/admin/registrations.csv', [GET]],
      ['/admin/registrations/{registrationId}/cancel', [POST]],
      ['/admin/registrations/{registrationId}/cancellation-decision', [POST]],
      ['/admin/registrations/{registrationId}/refund-assessment', [GET]],
      ['/admin/registrations/{registrationId}/refund-sent', [POST]],
      ['/admin/registrations/{registrationId}/close-refund', [POST]],
      ['/admin/registrations/{registrationId}/price-override', [POST]],
      ['/admin/registrations/{registrationId}/nudge', [POST]],
      ['/admin/registrations/{registrationId}/transfer', [POST]],
      ['/admin/registrations/{registrationId}/charges/{chargeId}/mark-paid', [POST]],
      ['/admin/registrations/{registrationId}/charges/{chargeId}/waive', [POST]],
      ['/admin/registrations/{registrationId}/charges/{chargeId}/void', [POST]],
      ['/admin/registrations/{registrationId}', [GET]],
      // Multi-date event proposals (0054) — see the note at the top of
      // admin-registrations.ts for why the review lives here.
      ['/admin/event-series', [GET]],
      ['/admin/event-series/{seriesId}', [GET, DELETE]],
      ['/admin/event-series/{seriesId}/review', [PUT]],
    ]);

    attach(adminPeople, 'AdminPeopleInt', [
      ['/admin/people.csv', [GET]],
      ['/admin/people', [GET]],
      ['/admin/people/{email}', [GET]],
    ]);

    attach(adminCognito, 'AdminCognitoInt', [
      ['/admin/cognito/users', [GET]],
      ['/admin/cognito/users/{username}', [GET]],
    ]);

    attach(adminOverview, 'AdminOverviewInt', [
      ['/admin/overview', [GET]],
      ['/admin/late-payments', [GET]],
      ['/admin/late-payments/{id}/resolve', [POST]],
    ]);

    // Sub-routes are matched inside the handler; see the header of admin-finance.ts.
    attach(adminFinance, 'AdminFinanceInt', [['/admin/finance/{proxy+}', [GET, POST, PUT, DELETE]]]);

    attach(adminClasses, 'AdminClassesInt', [
      ['/admin/classes', [GET]],
      ['/admin/classes/{classId}/sessions', [GET]],
      ['/admin/classes/sessions/{sessionId}/cancel', [POST]],
    ]);

    attach(eventRegistrations, 'EventRegistrationsInt', [
      ['/events/{eventId}/register', [POST]],
      // A sold-out date's "notify me" list (0054, Phase 2) — not a held seat, see 0060.
      ['/events/{eventId}/waitlist', [POST]],
      // Previews a promo code's discount before checkout (0062).
      ['/events/{eventId}/promo-check', [POST]],
      ['/me/registrations', [GET]],
      ['/registrations/{registrationId}/status', [GET]],
      ['/registrations/{registrationId}/pay-balance', [POST]],
      ['/registrations/{registrationId}/registrant', [PUT]],
      ['/registrations/{registrationId}/cancel-request', [POST]],
      ['/registrations/{registrationId}/charges/{chargeId}/pay', [POST]],
      ['/registrations/{registrationId}/charges/{chargeId}/receipt', [GET]],
      // Review of a hosted event (0050). Before the bare {registrationId}
      // route, which would otherwise also match this shape.
      ['/registrations/{registrationId}/review', [GET, PUT]],
      ['/registrations/{registrationId}', [GET]],
    ]);
  }
}
