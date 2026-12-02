const admin = require('firebase-admin');
const { onCall, HttpsError } = require('firebase-functions/v2/https');
const { defineSecret } = require('firebase-functions/params');
const { requireAuth } = require('./lib/callable');
const { readStripeSecret } = require('./lib/checkoutSession');
const { REGION } = require('./lib/constants');
const { requirePaidProject, startPaidCheckout } = require('./lib/stripePaidCheckout');
const {
  configuredSeason,
  memberRef,
  membershipCheckoutKey,
  newPass,
  resolveMembershipPurchase,
  visibleMembership,
} = require('./lib/stripeMembership');

const stripeSecret = defineSecret('STRIPE_SECRET_KEY');

exports.getStripeMembership = onCall({ region: REGION }, async (request) => {
  const uid = requireAuth(request);
  try {
    requirePaidProject();
  } catch (error) {
    if (!(error instanceof HttpsError) || error.code !== 'failed-precondition') throw error;
    return visibleMembership(null, null, new Date());
  }
  const db = admin.firestore();
  const pass = (await memberRef(db, uid).get()).data();
  return visibleMembership(pass, configuredSeason(), new Date());
});

exports.createStripeMembershipCheckout = onCall({ region: REGION, secrets: [stripeSecret] }, async (request) => {
  const uid = requireAuth(request);
  requirePaidProject();
  const tier = request.data?.tier;
  newPass(tier);
  const season = configuredSeason();
  if (!season) throw new HttpsError('failed-precondition', 'The membership season is not configured.');
  const db = admin.firestore();
  return startPaidCheckout({
    db,
    uid,
    key: membershipCheckoutKey(uid, season),
    kind: 'membership',
    request,
    secretKey: readStripeSecret(stripeSecret),
    matches: (intent) => intent.details?.tier === tier,
    resolve: (tx) => resolveMembershipPurchase(tx, db, { uid, tier, season, now: new Date() }),
  });
});
