const { onCall } = require('firebase-functions/v2/https');
const { defineSecret } = require('firebase-functions/params');
const admin = require('firebase-admin');
const { requireAuth } = require('./lib/callable');
const { readStripeSecret } = require('./lib/checkoutSession');
const { REGION } = require('./lib/constants');
const { startPaidCheckout } = require('./lib/stripePaidCheckout');
const { redeemMembershipEntry } = require('./lib/stripeMembership');
const { startTournamentEntry } = require('./lib/stripeTournament');

const stripeSecret = defineSecret('STRIPE_SECRET_KEY');

exports.createStripeTournamentCheckout = onCall({ region: REGION, secrets: [stripeSecret] }, (request) =>
  startTournamentEntry({
    request,
    uid: requireAuth(request),
    db: admin.firestore(),
    getSecret: () => readStripeSecret(stripeSecret),
    startPaidCheckout,
    redeemMembershipEntry,
  }),
);
