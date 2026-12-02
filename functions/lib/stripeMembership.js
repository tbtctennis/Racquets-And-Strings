const { createHash } = require('node:crypto');
const { HttpsError } = require('firebase-functions/v2/https');

const MEMBERSHIP_COLLECTION = 'stripeMemberships';
const PASSES = Object.freeze({
  full_season: Object.freeze({ amountCents: 6000, label: 'Full Season Pass' }),
  two_tournament: Object.freeze({ amountCents: 2000, label: '2 Tournament Pass' }),
});
const OFFERS = Object.entries(PASSES).map(([tier, pass]) => Object.freeze({ tier, ...pass }));
const TOURNAMENT_CREDITS = 2;
// Stripe requires at least 30 minutes before a custom Checkout expiry.
const CHECKOUT_BUFFER_MS = 31 * 60 * 1000;

function milliseconds(value) {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
  if (typeof value === 'string') return Date.parse(value);
  return typeof value?.toMillis === 'function' ? value.toMillis() : NaN;
}

function utcTimestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value)) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  const iso = new Date(ms).toISOString();
  return iso.slice(0, 19) === value.slice(0, 19) ? iso : null;
}

function membershipSeason(seasonStart, seasonEnd) {
  const start = utcTimestamp(seasonStart);
  const end = utcTimestamp(seasonEnd);
  return start && end && Date.parse(start) < Date.parse(end) ? { seasonStart: start, seasonEnd: end } : null;
}

function configuredSeason(env = process.env) {
  return membershipSeason(env.STRIPE_MEMBERSHIP_SEASON_START, env.STRIPE_MEMBERSHIP_SEASON_END);
}

function inSeason(season, at) {
  const time = milliseconds(at);
  return !!season && time >= Date.parse(season.seasonStart) && time < Date.parse(season.seasonEnd);
}

function seasonOpenForPurchase(season, now) {
  return inSeason(season, now) && Date.parse(season.seasonEnd) - milliseconds(now) >= CHECKOUT_BUFFER_MS;
}

function overlappingSeasons(a, b) {
  return Date.parse(a.seasonStart) < Date.parse(b.seasonEnd) && Date.parse(b.seasonStart) < Date.parse(a.seasonEnd);
}

function memberRef(db, uid) {
  return db.collection(MEMBERSHIP_COLLECTION).doc(uid);
}

function newPass(tier) {
  if (typeof tier !== 'string' || !Object.hasOwn(PASSES, tier))
    throw new HttpsError('invalid-argument', 'Choose a paid membership pass.');
  return PASSES[tier];
}

function membershipCheckoutKey(uid, season) {
  return createHash('sha256')
    .update(JSON.stringify(['membership', uid, season.seasonStart]))
    .digest('hex');
}

function validPass(pass, now) {
  return !!pass?.paymentId && Object.hasOwn(PASSES, pass.tier) && inSeason(pass, now);
}

function visibleMembership(pass, season, now) {
  if (validPass(pass, now)) {
    return {
      tier: pass.tier,
      validUntil: pass.seasonEnd,
      remainingEntries: pass.tier === 'two_tournament' ? remainingCredits(pass) : null,
      offers: [],
    };
  }

  return {
    tier: 'free',
    validUntil: null,
    remainingEntries: null,
    offers: seasonOpenForPurchase(season, now) && canPurchase(pass, season) ? OFFERS : [],
  };
}

function remainingCredits(pass) {
  const n = pass.remainingEntries;
  return Number.isInteger(n) && n > 0 && n <= TOURNAMENT_CREDITS ? n : 0;
}

function canPurchase(current, season) {
  if (!current) return true;
  const existing = membershipSeason(current.seasonStart, current.seasonEnd);
  return !!existing && !overlappingSeasons(existing, season);
}

async function resolveMembershipPurchase(tx, db, { uid, tier, season, now }) {
  if (!seasonOpenForPurchase(season, now))
    throw new HttpsError('failed-precondition', 'Membership purchases are closed for this season.');
  const pass = newPass(tier);
  const [memberSnap, userSnap] = await Promise.all([tx.get(memberRef(db, uid)), tx.get(db.doc(`users/${uid}`))]);
  if (!userSnap.exists)
    throw new HttpsError('failed-precondition', 'Complete your member profile before purchasing a pass.');
  if (!canPurchase(memberSnap.data(), season))
    throw new HttpsError('failed-precondition', 'You already purchased a pass for this or an overlapping season.');
  return {
    amountCents: pass.amountCents,
    productName: pass.label,
    expiresAt: Date.parse(season.seasonEnd),
    userName: String(userSnap.get('name') || '').trim(),
    details: { tier, ...season },
  };
}

async function settleMembership(tx, db, intent, payment, now) {
  const { tier, seasonStart, seasonEnd } = intent.details || {};
  const season = membershipSeason(seasonStart, seasonEnd);
  const offer = Object.hasOwn(PASSES, tier) ? PASSES[tier] : null;
  if (
    !season ||
    !offer ||
    payment.uid !== intent.uid ||
    payment.type !== 'membership' ||
    payment.currency !== 'cad' ||
    payment.state !== 'succeeded' ||
    payment.amount !== offer.amountCents / 100
  )
    return { reviewReason: 'The paid membership does not match the approved pass.' };
  const ref = memberRef(db, intent.uid);
  const current = (await tx.get(ref)).data();
  if (current?.paymentId === payment.id) return {};
  if (!inSeason(season, payment.paid_at) || !inSeason(season, now))
    return { reviewReason: 'The membership season is no longer available.' };
  if (!canPurchase(current, season))
    return { reviewReason: 'A different pass already covers this or an overlapping season.' };

  tx.set(ref, {
    ...season,
    tier,
    paymentId: payment.id,
    remainingEntries: tier === 'two_tournament' ? TOURNAMENT_CREDITS : null,
  });
  return {};
}

async function redeemMembershipEntry(tx, db, { uid, eventId, now, eventStartsAt }) {
  const ref = memberRef(db, uid);
  const pass = (await tx.get(ref)).data();
  if (!validPass(pass, now) || !inSeason(pass, eventStartsAt)) return false;
  const credits = remainingCredits(pass);
  if (pass.tier === 'two_tournament' && credits === 0) return false;

  const key = createHash('sha256')
    .update(JSON.stringify([pass.seasonStart, eventId]))
    .digest('hex');
  const redemption = ref.collection('entryRedemptions').doc(key);
  if ((await tx.get(redemption)).exists) return false;
  tx.create(redemption, { eventId, paymentId: pass.paymentId, redeemedAt: new Date(milliseconds(now)).toISOString() });
  if (pass.tier === 'two_tournament') tx.update(ref, { remainingEntries: credits - 1 });
  return true;
}

module.exports = {
  configuredSeason,
  memberRef,
  membershipCheckoutKey,
  newPass,
  redeemMembershipEntry,
  resolveMembershipPurchase,
  settleMembership,
  visibleMembership,
};
