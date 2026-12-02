const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  configuredSeason,
  membershipCheckoutKey,
  redeemMembershipEntry,
  resolveMembershipPurchase,
  settleMembership,
  visibleMembership,
} = require('../lib/stripeMembership');

const uid = 'synthetic-member';
const now = new Date('2027-03-10T18:00:00.000Z');
const env = {
  STRIPE_MEMBERSHIP_SEASON_START: '2027-03-01T00:00:00Z',
  STRIPE_MEMBERSHIP_SEASON_END: '2027-07-01T00:00:00Z',
};
const season = configuredSeason(env);
const active = (tier = 'two_tournament') => ({
  ...season,
  tier,
  paymentId: 'cs_test_initial',
  remainingEntries: tier === 'two_tournament' ? 2 : null,
});
const payment = (override = {}) => ({
  id: 'cs_test_initial',
  uid,
  state: 'succeeded',
  type: 'membership',
  currency: 'cad',
  amount: 20,
  paid_at: now.toISOString(),
  ...override,
});
const intent = (override = {}) => ({
  uid,
  details: { tier: 'two_tournament', ...season, ...override },
});

function makeStore(pass) {
  const memberKey = `stripeMemberships/${uid}`;
  const refs = (path) => ({ path, collection: (name) => collection(`${path}/${name}`) });
  const collection = (name) => ({ doc: (id) => refs(`${name}/${id}`) });
  const db = { doc: refs, collection };
  const rows = new Map([[`users/${uid}`, { name: 'Synthetic Member' }]]);
  if (pass) rows.set(memberKey, pass);
  return {
    db,
    rows,
    pass: () => rows.get(memberKey),
    async run(fn) {
      const writes = [];
      const tx = {
        async get(ref) {
          assert.equal(writes.length, 0, 'Firestore transactions read before writing');
          const current = rows.get(ref.path);
          return { exists: rows.has(ref.path), data: () => current, get: (field) => current?.[field] };
        },
        set(ref, data) {
          writes.push(() => rows.set(ref.path, data));
        },
        create(ref, data) {
          writes.push(() => {
            assert.equal(rows.has(ref.path), false, 'Redemption can only be created once');
            rows.set(ref.path, data);
          });
        },
        update(ref, data) {
          writes.push(() => rows.set(ref.path, { ...rows.get(ref.path), ...data }));
        },
      };
      const result = await fn(tx, db);
      for (const write of writes) write();
      return result;
    },
  };
}

test('purchase terms and eligibility are governed by the configured UTC season', () => {
  assert.deepEqual(season, { seasonStart: '2027-03-01T00:00:00.000Z', seasonEnd: '2027-07-01T00:00:00.000Z' });
  assert.equal(configuredSeason({}), null);
  assert.equal(configuredSeason({ ...env, STRIPE_MEMBERSHIP_SEASON_END: '2027-06-31T00:00:00Z' }), null);
  assert.equal(configuredSeason({ ...env, STRIPE_MEMBERSHIP_SEASON_END: '2027-03-01T00:00:00Z' }), null);

  const free = { tier: 'free', validUntil: null, remainingEntries: null, offers: [] };
  assert.deepEqual(visibleMembership(null, season, new Date('2027-02-28T23:59:59.999Z')), free);
  assert.deepEqual(visibleMembership(active(), season, new Date(season.seasonEnd)), free);
  assert.deepEqual(visibleMembership(null, season, new Date('2027-06-30T23:30:00.000Z')), free);
  assert.deepEqual(visibleMembership(null, season, now).offers, [
    { tier: 'full_season', amountCents: 6000, label: 'Full Season Pass' },
    { tier: 'two_tournament', amountCents: 2000, label: '2 Tournament Pass' },
  ]);
});

test('both plans use one purchase key per member and season with server-owned amounts', async () => {
  const { run, rows, db } = makeStore();
  const resolve = (tier) => run((tx) => resolveMembershipPurchase(tx, db, { uid, tier, season, now }));
  const fullSeason = await resolve('full_season');
  assert.equal(fullSeason.amountCents, 6000);
  assert.equal(fullSeason.expiresAt, Date.parse(season.seasonEnd));
  assert.equal((await resolve('two_tournament')).amountCents, 2000);
  assert.equal((await resolve('two_tournament')).userName, 'Synthetic Member');
  assert.equal(membershipCheckoutKey(uid, season), membershipCheckoutKey(uid, { ...season, seasonEnd: null }));
  assert.notEqual(membershipCheckoutKey(uid, season), membershipCheckoutKey('another-member', season));
  assert.notEqual(membershipCheckoutKey(uid, season), membershipCheckoutKey(uid, { seasonStart: season.seasonEnd }));
  await assert.rejects(resolve('free'), { code: 'invalid-argument' });
  rows.delete(`users/${uid}`);
  await assert.rejects(resolve('full_season'), { code: 'failed-precondition' });
});

test('settlement activates a matching paid pass and rejects overlaps without resetting credits on replay', async () => {
  const { run, pass, db } = makeStore();
  const original = payment();
  assert.deepEqual(await run((tx) => settleMembership(tx, db, intent(), original, now)), {});
  assert.deepEqual(visibleMembership(pass(), season, now), {
    tier: 'two_tournament',
    validUntil: season.seasonEnd,
    remainingEntries: 2,
    offers: [],
  });
  assert.equal(
    await run((tx) => redeemMembershipEntry(tx, db, { uid, eventId: 'draw-event-a', now, eventStartsAt: now })),
    true,
  );
  assert.deepEqual(await run((tx) => settleMembership(tx, db, intent(), original, now)), {});
  assert.equal(pass().remainingEntries, 1);
  const alternative = payment({ id: 'cs_test_second', amount: 60 });
  assert.match(
    (await run((tx) => settleMembership(tx, db, intent({ tier: 'full_season' }), alternative, now))).reviewReason,
    /overlapping season/,
  );
  await assert.rejects(
    run((tx) => resolveMembershipPurchase(tx, db, { uid, tier: 'full_season', season, now })),
    {
      code: 'failed-precondition',
    },
  );
});

test('settlement rejects mismatched payments and closed seasons without writing an entitlement', async () => {
  const { run, pass, db } = makeStore();
  for (const override of [{ uid: 'someone-else' }, { amount: 10 }, { currency: 'usd' }, { type: 'donation' }]) {
    const rejected = await run((tx) => settleMembership(tx, db, intent(), payment(override), now));
    assert.match(rejected.reviewReason, /does not match/);
  }
  const end = new Date(season.seasonEnd);
  const expired = await run((tx) => settleMembership(tx, db, intent(), payment(), end));
  assert.match(expired.reviewReason, /no longer available/);
  assert.equal(pass(), undefined);
});

test('2 Tournament Pass covers two distinct eligible in-season entries', async () => {
  const { run, pass, db } = makeStore(active());
  const redeem = (eventId, eventStartsAt = now) =>
    run((tx) => redeemMembershipEntry(tx, db, { uid, eventId, now, eventStartsAt }));
  assert.equal(await redeem('outside-season', new Date(season.seasonEnd)), false);
  assert.equal(await redeem('event-a'), true);
  assert.equal(await redeem('event-a'), false);
  assert.equal(pass().remainingEntries, 1);
  assert.equal(await redeem('event-b'), true);
  assert.equal(await redeem('event-c'), false);
  assert.equal(visibleMembership(pass(), season, now).remainingEntries, 0);
});

test('Full Season pass can cover another distinct event without consuming a limited credit', async () => {
  const { run, pass, db } = makeStore(active('full_season'));
  const redeem = (eventId) => run((tx) => redeemMembershipEntry(tx, db, { uid, eventId, now, eventStartsAt: now }));
  assert.equal(await redeem('event-a'), true);
  assert.equal(await redeem('event-a'), false);
  assert.equal(await redeem('event-b'), true);
  assert.equal(await redeem('event-c'), true);
  assert.equal(pass().remainingEntries, null);
});
