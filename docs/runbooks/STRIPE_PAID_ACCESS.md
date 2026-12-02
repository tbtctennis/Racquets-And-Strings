# Stripe paid access in staging

The entry and membership features use the existing signed Stripe HTTP webhook and Stripe-hosted
Checkout in CAD test mode. Ledger writes and fulfilment run together in a Firestore transaction.
A browser redirect can show that verification is in progress. It cannot fulfil a purchase.

## Stage the test

1. Use the authorized R&S Stripe sandbox and isolated Firebase project. Set
   `STRIPE_PAID_PROJECT_ID` to the exact Functions project ID. The paid feature refuses the
   production project. The configured staging origin is
   `https://racquets-and-strings-staging.web.app`.
2. Bind `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` in Firebase Secret Manager for the
   staging Functions. Use sandbox credentials with the required Checkout permissions. Register
   the `stripeWebhook` HTTPS endpoint for `checkout.session.completed`,
   `checkout.session.expired`, `checkout.session.async_payment_succeeded` and
   `checkout.session.async_payment_failed`. Open checkouts can be resumed until Stripe closes
   the session. Keep the webhook configured while outstanding checkouts exist.
3. Set `STRIPE_MEMBERSHIP_SEASON_START` and `STRIPE_MEMBERSHIP_SEASON_END` as ISO UTC timestamps.
   Purchases close before the season ends so Stripe can expire Checkout in time.
4. Use the event editor to set the entry fee on a test tournament. Its `stripe_entry_fee_cents`
   field uses whole CAD cents. Set zero or leave the field absent to keep the existing free
   registration. Existing participant placement remains the seating authority.

## Verify

Run `npm run test:functions:integration -- --stripe-only` for the synthetic-provider rehearsal. Run the full
local gate with `npm run verify`. In the Stripe sandbox, exercise a test-card success, decline,
3-D Secure, abandonment, and webhook redelivery. Verify one ledger record, and exactly one
resulting enrollment or entitlement. Verify that the legacy contribution path still works.

Check that the Free tier shows the two correct paid offers during the configured season.
Purchase a 2 Tournament Pass, register in two distinct eligible tournaments, and confirm that
the next paid tournament goes to Checkout. Verify that the Full Season Pass covers eligible
tournaments inside its configured season. Check that paid registrations use the existing
seating workflow. Check that one player's fee does not enroll a doubles partner.

## Resolve a payment that could not be fulfilled

A verified charge that can no longer fulfil its purchase appears in the member's payment history.
The protected `stripePaidCheckoutReviews` collection records the reason and references. A
staging operator should reconcile the provider payment and resolve or refund it in Stripe.
The self-service contribution cancellation controls apply to contributions. Paid entry and pass
refund handling needs a separate release decision and hosted acceptance.

Staging acceptance requires the club account and deploy access. Payments in this test
implementation do not send an email.
