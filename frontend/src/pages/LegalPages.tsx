/**
 * Terms and Conditions, Refund & Cancellation Policy, and Contact.
 *
 * Same arrangement as PrivacyPolicy: each is the fallback behind a CMS page of
 * the same slug (`terms`, `refund-policy`, `contact`), so staff can take over
 * the wording in the admin without a deploy. Until a CMS page is published,
 * this is what visitors get.
 *
 * The refund wording states what the system actually does — see
 * docs/refund-runbook.md, docs/participant-agreement.md and
 * describeRefundPolicy in backend/src/lib/booking-domain.ts. If a rule there
 * changes, change it here too.
 */
import { Link } from 'react-router-dom';

export const BUSINESS = {
  name: 'Hilom Collective',
  email: 'kumusta@hilomcollective.com',
  address: 'B1 L22 Genesis Ave. Juana 6, Brgy. San Francisco, 4024 Biñan, Laguna, Philippines',
} as const;

const LAST_UPDATED = 'December 5, 2026';

/** Narrow measure: legal text at the site's full container width is unreadable. */
const prose: React.CSSProperties = { width: 'min(70ch, 100%)' };

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section style={{ marginTop: '2.5rem' }}>
      <h2>{title}</h2>
      {children}
    </section>
  );
}

function LegalShell({
  title,
  lede,
  children,
}: {
  title: string;
  lede: string;
  children: React.ReactNode;
}) {
  return (
    <>
      <section className="hero">
        <div className="container">
          <h1>{title}</h1>
          <p className="lede">{lede}</p>
        </div>
      </section>
      <section className="cv-band cv-band--white">
        <div className="container">
          <div style={prose}>
            <p className="muted">
              <strong>Last Updated:</strong> {LAST_UPDATED}
            </p>
            {children}
          </div>
        </div>
      </section>
    </>
  );
}

export function Terms() {
  return (
    <LegalShell
      title="Terms and Conditions"
      lede="The terms for using the Hilom Collective website and buying from it."
    >
      <p>
        These terms apply when you use hilomcollective.com, our Learning Management System, and
        anything you buy through them. By creating an account or paying for something, you agree to
        them. Please read them together with our <Link to="/privacy-policy">Privacy Policy</Link>{' '}
        and our <Link to="/refund-policy">Refund &amp; Cancellation Policy</Link>.
      </p>

      <Section title="1. What Hilom Collective offers">
        <p>
          Hilom Collective is a holistic wellness platform rooted in Filipino life. Through this
          website you can:
        </p>
        <ul>
          <li>buy self-paced online courses, which you take on our Hilom Learning Hub;</li>
          <li>
            book one-to-one sessions, group classes, packages of sessions and events run by
            independent facilitators and by Hilom;
          </li>
          <li>register for retreats and other in-person or online events.</li>
        </ul>
        <p>
          Our content is educational and supportive. It is not medical care, psychotherapy,
          diagnosis or crisis treatment, and it does not replace professional advice. If you are in
          crisis, please contact local emergency services or a licensed professional.
        </p>
      </Section>

      <Section title="2. Facilitators">
        <p>
          Sessions, classes and some events are delivered by independent facilitators listed on the
          platform. Hilom provides the platform, takes bookings and payments, and handles refunds as
          described in our Refund &amp; Cancellation Policy. Each facilitator is responsible for
          how they deliver their own sessions.
        </p>
      </Section>

      <Section title="3. Your account">
        <p>
          You need an account to buy or book. Give us accurate information and keep your sign-in
          details to yourself. You are responsible for what happens under your account. You must be
          at least 18 years old to buy from us, or have a parent or guardian do so for you.
        </p>
      </Section>

      <Section title="4. Prices and payment">
        <p>
          All prices are charged in Philippine pesos (₱, PHP). Visitors outside the Philippines
          may see prices shown in US dollars for convenience; these are approximate, and the
          amount charged is the peso price shown at checkout. If your card is in another
          currency, your card issuer converts it at its own rate and may add fees. Payments are
          processed by PayMongo, a Bangko Sentral ng Pilipinas-regulated payment provider. We
          accept credit and debit cards (Visa, Mastercard) and QR Ph, which you complete in
          your own banking or e-wallet app.
        </p>
        <p>
          <strong>No recurring or automatic charges.</strong> We do not store your payment details
          and nothing is ever charged to you automatically. Some packages and events let you pay in
          instalments. Each instalment is a separate payment that you choose to make. We send
          reminders before one is due, but we never charge you without you completing the payment
          yourself. If an instalment is not paid by its due date, we may release your seat or slot
          after notice to you.
        </p>
      </Section>

      <Section title="5. Course access">
        <p>
          When your payment is confirmed, you are enrolled in the course or courses you bought.
          Access is permanent and does not expire. Course materials are for your personal use. You
          may not copy, resell, share your login, or publish the content.
        </p>
      </Section>

      <Section title="6. Seats, bookings and holds">
        <p>
          When you start paying for a class, event or session, we hold your seat or slot for a
          limited time (usually about twenty minutes). If payment is not completed in that time the
          hold is released. Your place is confirmed only once we receive your payment and send you a
          confirmation.
        </p>
      </Section>

      <Section title="7. Cancellations and refunds">
        <p>
          How cancellations and refunds work is set out in our{' '}
          <Link to="/refund-policy">Refund &amp; Cancellation Policy</Link>, which forms part of
          these terms.
        </p>
      </Section>

      <Section title="8. Conduct">
        <p>
          Be respectful toward facilitators, staff and other participants. Do not harass anyone, do
          not record sessions or other people without consent, and do not use the platform for
          anything unlawful. We may suspend an account or remove a participant who seriously or
          repeatedly breaks these rules.
        </p>
      </Section>

      <Section title="9. Our liability">
        <p>
          We take care in running the platform but cannot promise it will always be available or
          error-free. To the extent the law allows, Hilom Collective is not liable for indirect or
          consequential loss. Nothing in these terms limits any right you have under Philippine
          consumer law that cannot legally be limited.
        </p>
      </Section>

      <Section title="10. Changes and governing law">
        <p>
          We may update these terms. The date at the top shows the latest version, and the version
          in force when you pay is the one that applies to that purchase. These terms are governed by
          the laws of the Philippines.
        </p>
      </Section>

      <Section title="11. Contact">
        <p>
          Questions about these terms? Email <a href={`mailto:${BUSINESS.email}`}>{BUSINESS.email}</a>{' '}
          or see our <Link to="/contact">Contact</Link> page.
        </p>
      </Section>
    </LegalShell>
  );
}

export function RefundPolicy() {
  return (
    <LegalShell
      title="Refund & Cancellation Policy"
      lede="What happens when you cancel, when we cancel, and how refunds are paid."
    >
      <p>
        Refunds at Hilom Collective are processed by a person, not automatically. Please allow a few
        working days after a refund is approved. To ask for a refund or to cancel, email{' '}
        <a href={`mailto:${BUSINESS.email}`}>{BUSINESS.email}</a> from the address you booked with,
        and include what you bought.
      </p>

      <Section title="Online courses">
        <p>
          If a course purchase is refunded, it is refunded in full for that order (we do not do
          partial refunds on a course), and your access to the course or courses on that order is
          removed. If you hold the same course through a separate purchase, that other purchase is
          not affected. Email us with your order details and we will review your request.
        </p>
      </Section>

      <Section title="One-to-one sessions">
        <p>
          Each facilitator sets how much notice a session needs. The terms shown on the session
          page when you book are the ones that apply, and they follow this pattern:
        </p>
        <ul>
          <li>cancel with enough notice and you receive a full refund;</li>
          <li>cancel closer to the session and you may receive a half refund;</li>
          <li>cancel later than that and the session is not refundable.</li>
        </ul>
        <p>
          If no notice period is shown for a session, a full refund applies when you cancel at least
          24 hours before it starts, and a half refund when you cancel at least 12 hours before.
          You can see what a cancellation will cost you before you confirm it in your account.
        </p>
      </Section>

      <Section title="Group classes">
        <p>
          If the facilitator cancels a class, Hilom refunds you in full. The refund is sent by hand,
          so please allow a few working days. Classes are shown as going ahead once the minimum
          number of participants has joined, and the class page tells you that minimum.
        </p>
      </Section>

      <Section title="Retreats and multi-session events">
        <p>
          Retreats and some events have their own participant agreement, which you accept before
          paying. For retreats such as Return to Self, the following applies to a cancellation by
          the participant:
        </p>
        <ul>
          <li>
            <strong>More than 60 days before the event:</strong> payments are refunded less the
            downpayment and any non-recoverable cost already paid for your booking.
          </li>
          <li>
            <strong>31 to 60 days before:</strong> 50% of payments is credited once toward another
            Hilom retreat within twelve months. The downpayment and balance are forfeited.
          </li>
          <li>
            <strong>30 days or fewer before, including non-attendance or early departure:</strong>{' '}
            payments are non-refundable, except where required by law.
          </li>
        </ul>
        <p>
          If Hilom cancels an event for a reason within its control, you may choose a transfer to a
          rescheduled event or a refund of what you paid. If an event cannot go ahead because of
          events beyond our control, we will offer a reschedule, a credit, or a refund less
          documented non-recoverable third-party costs, as far as the law permits.
        </p>
      </Section>

      <Section title="Instalment payments and packages">
        <p>
          If you pay in instalments, an unpaid instalment may lead to your seat or slot being
          released after notice. Amounts already paid are treated under the rules for that class,
          event or package above. We never charge an instalment automatically.
        </p>
      </Section>

      <Section title="Late or duplicate payments">
        <p>
          If a payment reaches us after your seat hold has expired and the seat has gone, or if you
          are charged twice, we will refund the payment in full.
        </p>
      </Section>

      <Section title="How refunds are paid">
        <p>
          Refunds are sent back to you by the same route you paid with, or another method we agree
          with you. We will email you when it has been sent. If you have not heard from us within a
          week of approval, write to <a href={`mailto:${BUSINESS.email}`}>{BUSINESS.email}</a>.
        </p>
      </Section>
    </LegalShell>
  );
}

export function Contact() {
  return (
    <LegalShell
      title="Contact Us"
      lede="Questions, bookings, refunds or feedback: we would love to hear from you."
    >
      <Section title="Reach us">
        <p>
          <strong>Email:</strong> <a href={`mailto:${BUSINESS.email}`}>{BUSINESS.email}</a>
          <br />
          <strong>Business address:</strong> {BUSINESS.address}
        </p>
        <p>
          We reply by email, usually within a few working days. For anything about a payment, include
          the email address you booked with and what you bought.
        </p>
      </Section>

      <Section title="What we do">
        <p>
          Hilom Collective is a holistic wellness platform rooted in Filipino life. We sell
          self-paced online courses, and we take bookings for sessions, group classes, events and
          retreats with independent facilitators. All prices are in Philippine pesos (₱).
        </p>
      </Section>

      <Section title="Helpful pages">
        <ul>
          <li>
            <Link to="/refund-policy">Refund &amp; Cancellation Policy</Link>
          </li>
          <li>
            <Link to="/terms">Terms and Conditions</Link>
          </li>
          <li>
            <Link to="/privacy-policy">Privacy Policy</Link>
          </li>
          <li>
            <Link to="/help">Help centre</Link>
          </li>
        </ul>
      </Section>
    </LegalShell>
  );
}
