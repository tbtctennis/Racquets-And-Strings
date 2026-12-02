const assert = require('node:assert/strict');
const { test } = require('node:test');
const { entryRegistrationKey, startTournamentEntry, settleTournamentEntry } = require('../lib/stripeTournament');

const UID = 'synthetic-member';
const EVENT = 'synthetic-tournament';
const NOW = new Date('2026-12-02T18:00:00Z');
const entry = {
  eventId: EVENT,
  choice: 'Singles',
  division: "Men's",
  success_url: 'http://localhost:3000/events',
  cancel_url: 'http://localhost:3000/events',
};
const event = {
  type: 'Tournaments',
  title: 'Synthetic Open',
  stripe_entry_fee_cents: 2500,
  start_date: '2026-12-05',
  end_date: '2026-12-20',
  join_last_date: '2026-12-02',
};
const paidAt = NOW.toISOString();

function firestoreFixture(data = {}) {
  const docs = new Map(
    Object.entries({
      [`events/${EVENT}`]: event,
      [`users/${UID}`]: { name: 'Synthetic Member' },
      [`stats/${UID}`]: { skill_level: 3.5, league: "Men's" },
      ...data,
    }),
  );
  const writes = new Map();
  const db = {
    doc: (path) => ({ path }),
    collection: (name) => {
      const filters = [];
      const query = {
        collection: name,
        filters,
        where(field, operator, value) {
          assert.equal(operator, '==');
          filters.push([field, value]);
          return query;
        },
        limit() {
          return query;
        },
      };
      return query;
    },
  };
  const tx = {
    async get(ref) {
      assert.equal(writes.size, 0, 'all transaction reads must finish before writes');
      if (ref.collection) {
        const key = `${ref.collection}/`;
        return {
          empty: ![...docs.entries()].some(
            ([path, doc]) => path.startsWith(key) && ref.filters.every(([field, value]) => doc[field] === value),
          ),
        };
      }
      return { ref, exists: docs.has(ref.path), data: () => docs.get(ref.path) };
    },
    create(ref, data) {
      assert.ok(!docs.has(ref.path) && !writes.has(ref.path), 'registration is created once');
      writes.set(ref.path, data);
    },
  };
  const prepare = async (input = entry, redeem = async () => false, now = NOW) => {
    let prepared;
    const result = await startTournamentEntry({
      request: { data: input },
      uid: UID,
      db,
      now,
      getSecret: () => {
        throw new Error('tests never open a provider session');
      },
      startPaidCheckout: async ({ resolve, matches, kind, key }) => {
        assert.equal(kind, 'tournament');
        assert.equal(key, entryRegistrationKey(UID, input.eventId, input.choice));
        prepared = await resolve(tx);
        if (prepared.covered) return prepared;
        assert.equal(matches({ details: prepared.details }), true);
        assert.equal(matches({ details: { registrationRequest: { ...input, division: "Women's" } } }), false);
        return { id: key, url: 'https://checkout.stripe.com/c/pay/test_fixture' };
      },
      redeemMembershipEntry: redeem,
    });
    return { result, prepared };
  };
  return { db, tx, docs, writes, prepare };
}

test('event fee and profile supply the checkout details, and settlement creates a compatible participant', async () => {
  const fixture = firestoreFixture();
  const { result, prepared } = await fixture.prepare({ ...entry, amount: 0.5, uid: 'ignored-other-member' });
  assert.equal(result.id, entryRegistrationKey(UID, EVENT, 'Singles'));
  assert.equal(prepared.amountCents, 2500);
  assert.equal(prepared.expiresAt, Date.parse('2026-12-10T04:59:59.999Z'));
  assert.equal(prepared.details.participant.skill, 3.5);
  assert.equal(prepared.details.participant.uid, UID);
  assert.equal(fixture.writes.size, 0, 'opening checkout does not create a registration');
  assert.deepEqual(
    await settleTournamentEntry(
      fixture.tx,
      fixture.db,
      { uid: UID, details: prepared.details },
      { uid: UID, paid_at: paidAt },
      NOW,
    ),
    {},
  );
  const record = fixture.writes.get(`event_participants/${result.id}`);
  assert.deepEqual(record, {
    ...prepared.details.participant,
    stripe_entry_source: 'payment',
    created_at: paidAt,
  });
});

test('a membership-covered doubles draw creates its roster record and a partner-pool record together', async () => {
  const fixture = firestoreFixture();
  const { result } = await fixture.prepare(
    { ...entry, choice: 'Doubles', division: 'Mixed Doubles', partnerName: '' },
    async (_tx, _db, context) => {
      assert.deepEqual(context, {
        uid: UID,
        eventId: EVENT,
        now: NOW,
        eventStartsAt: Date.parse('2026-12-05T05:00:00Z'),
      });
      return true;
    },
  );
  assert.deepEqual(result, { covered: true });
  assert.equal(
    fixture.writes.get(`event_participants/${entryRegistrationKey(UID, EVENT, 'Doubles')}`).stripe_entry_source,
    'membership',
  );
  assert.deepEqual(fixture.writes.get(`partner_pool/${EVENT}/members/${UID}`), {
    uid: UID,
    name: 'Synthetic Member',
    category: 'mixed',
    skill: 3.5,
    created_at: paidAt,
  });
});

test('ineligible draw selections, expired tournaments, and existing registrations cannot start checkout', async () => {
  const fixture = firestoreFixture();
  await assert.rejects(fixture.prepare({ ...entry, division: 'Mixed Doubles' }), { code: 'invalid-argument' });
  await assert.rejects(fixture.prepare({ ...entry, seniors: true }), { code: 'failed-precondition' });
  await assert.rejects(fixture.prepare(entry, undefined, new Date('2026-12-10T05:00:00Z')), {
    code: 'failed-precondition',
  });
  fixture.docs.set('event_participants/legacy-row', {
    uid: UID,
    event_id: EVENT,
    tournament_choice: 'Singles',
    status: 'withdrawn',
  });
  await assert.rejects(fixture.prepare(), { code: 'already-exists' });
  assert.equal(fixture.writes.size, 0);
});

test('a paid session needing staff review does not create a participant after the draw changes or the event ends', async () => {
  const fixture = firestoreFixture();
  const { prepared } = await fixture.prepare();
  const intent = { uid: UID, details: prepared.details };
  const payment = { uid: UID, paid_at: paidAt };
  assert.match(
    (await settleTournamentEntry(fixture.tx, fixture.db, intent, payment, new Date('2026-12-21T05:00:00Z')))
      .reviewReason,
    /closed/,
  );
  fixture.docs.set(`events/${EVENT}`, { ...event, tournament_choice: 'Doubles' });
  assert.match((await settleTournamentEntry(fixture.tx, fixture.db, intent, payment, NOW)).reviewReason, /changed/);
  assert.equal(fixture.writes.size, 0);
});
