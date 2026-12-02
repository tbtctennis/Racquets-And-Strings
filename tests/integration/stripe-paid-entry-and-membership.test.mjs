import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { deleteApp, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';

const projectId = process.env.GCLOUD_PROJECT;
const authHost = process.env.FIREBASE_AUTH_EMULATOR_HOST;
const functionsHost = process.env.FUNCTIONS_EMULATOR_HOST;
const firestoreHost = process.env.FIRESTORE_EMULATOR_HOST;
if (
  projectId !== 'rands-functions-test' ||
  [authHost, functionsHost, firestoreHost].some((host) => !/^127\.0\.0\.1:\d+$/.test(host || ''))
) {
  throw new Error('Run this test with the local Functions integration runner.');
}
const app = initializeApp({ projectId }, 'stripe-paid-access-integration');
const db = getFirestore(app);
const endpoint = `http://${functionsHost}/${projectId}/us-central1`;
const returnUrls = {
  success_url: 'https://racquets-and-strings-staging.web.app/payments?payment=success',
  cancel_url: 'https://racquets-and-strings-staging.web.app/payments?payment=cancel',
};

after(() => deleteApp(app));

async function member(label) {
  const response = await fetch(`http://${authHost}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=local`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      email: `${label.toLowerCase().replaceAll(' ', '-')}-${randomUUID()}@example.invalid`,
      password: 'local-emulator-only',
      returnSecureToken: true,
    }),
  });
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  await db.doc(`users/${body.localId}`).set({ name: label });
  return { uid: body.localId, token: body.idToken };
}

async function call(name, member, data = {}) {
  const response = await fetch(`${endpoint}/${name}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${member.token}` },
    body: JSON.stringify({ data }),
  });
  const body = await response.json();
  if (!response.ok) return { error: body.error, status: response.status };
  return body.result;
}

async function tournament() {
  const id = `paid-tournament-${randomUUID()}`;
  const utcDateIn = (days) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
  await db.doc(`events/${id}`).set({
    id,
    title: 'Paid integration tournament',
    type: 'Tournaments',
    tournament_choice: 'Singles',
    stripe_entry_fee_cents: 2500,
    start_date: utcDateIn(2),
    end_date: utcDateIn(3),
  });
  return id;
}

function tournamentCheckout(player, eventId) {
  return call('createStripeTournamentCheckout', player, {
    eventId,
    choice: 'Singles',
    division: "Men's",
    ...returnUrls,
  });
}

function membershipCheckout(player, tier) {
  return call('createStripeMembershipCheckout', player, { tier, ...returnUrls });
}

async function entries(player, eventId) {
  const found = await db
    .collection('event_participants')
    .where('uid', '==', player.uid)
    .where('event_id', '==', eventId)
    .get();
  return found.docs.map((doc) => doc.data());
}

async function payment(id) {
  return (await db.doc(`payments/${id}`).get()).data();
}

function assertCheckout(checkout, amountCents) {
  assert.match(
    checkout.id || '',
    new RegExp(`^cs_test_rands_paid_${amountCents}_[0-9a-f]{32}$`),
    JSON.stringify(checkout),
  );
  assert.equal(checkout.url, `https://checkout.stripe.com/c/pay/${checkout.id}`);
}

async function stripeEvent(player, checkout, amountCents, type, paymentStatus) {
  const intentQuery = await db.collection('stripePaidCheckoutIntents').where('sessionId', '==', checkout.id).get();
  assert.equal(intentQuery.size, 1);
  const [intent] = intentQuery.docs;
  const timestamp = Math.floor(Date.now() / 1000);
  const created = Math.floor(Date.parse(intent.get('createdAt')) / 1000);
  const body = JSON.stringify({
    id: `evt_test_${type.replaceAll('.', '_')}_${checkout.id}`,
    object: 'event',
    type,
    created,
    livemode: false,
    data: {
      object: {
        object: 'checkout.session',
        id: checkout.id,
        mode: 'payment',
        livemode: false,
        client_reference_id: player.uid,
        currency: 'cad',
        amount_total: amountCents,
        payment_status: paymentStatus,
        payment_intent: paymentStatus === 'paid' ? `pi_${checkout.id}` : null,
        metadata: { rands_paid_checkout: intent.id },
      },
    },
  });
  const signature = createHmac('sha256', 'whsec_local_stripe_paid_placeholder')
    .update(`${timestamp}.${body}`)
    .digest('hex');
  const response = await fetch(`${endpoint}/stripeWebhook`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'stripe-signature': `t=${timestamp},v1=${signature}` },
    body,
  });
  const text = await response.text();
  assert.equal(response.status, 200, text);
  return JSON.parse(text);
}

test('paid tournament uses the event price, waits for settlement and records webhook replay once', async () => {
  const player = await member('Tournament buyer');
  const eventId = await tournament();
  const initial = await tournamentCheckout(player, eventId);
  assertCheckout(initial, 2500);
  assert.deepEqual(await tournamentCheckout(player, eventId), initial);
  assert.equal(await payment(initial.id), undefined);
  assert.deepEqual(await entries(player, eventId), []);

  const unpaid = await stripeEvent(player, initial, 2500, 'checkout.session.completed', 'unpaid');
  assert.equal(unpaid.ignored, true);
  assert.equal(await payment(initial.id), undefined);
  assert.deepEqual(await entries(player, eventId), []);

  const first = await stripeEvent(player, initial, 2500, 'checkout.session.async_payment_succeeded', 'paid');
  const replay = await stripeEvent(player, initial, 2500, 'checkout.session.async_payment_succeeded', 'paid');
  assert.equal(first.replayed, false);
  assert.equal(replay.replayed, true);
  const row = await payment(initial.id);
  assert.equal(row.type, 'entry fee');
  assert.equal(row.amount, 25);
  assert.equal(row.currency, 'cad');
  assert.equal(row.uid, player.uid);
  assert.equal(row.state, 'succeeded');
  const enrolled = await entries(player, eventId);
  assert.equal(enrolled.length, 1);
  assert.equal(enrolled[0].stripe_entry_source, 'payment');
  assert.equal(enrolled[0].tournament_choice, 'Singles');
});

test('expired Checkout can be replaced without charging or enrolling its original attempt', async () => {
  const player = await member('Expired entry buyer');
  const eventId = await tournament();
  const original = await tournamentCheckout(player, eventId);
  assertCheckout(original, 2500);
  const expired = await stripeEvent(player, original, 2500, 'checkout.session.expired', 'unpaid');
  assert.equal(expired.replayed, false);
  assert.equal(await payment(original.id), undefined);
  assert.deepEqual(await entries(player, eventId), []);

  const replacement = await tournamentCheckout(player, eventId);
  assertCheckout(replacement, 2500);
  assert.notEqual(replacement.id, original.id);
  assert.equal(await payment(replacement.id), undefined);
});

test('paid membership tiers activate on settlement and cover only their eligible tournament entries', async () => {
  const [limited, full] = await Promise.all([member('Two Tournament buyer'), member('Full Season buyer')]);
  const free = await call('getStripeMembership', limited);
  assert.equal(free.tier, 'free');
  assert.deepEqual(Object.fromEntries(free.offers.map(({ tier, amountCents }) => [tier, amountCents])), {
    full_season: 6000,
    two_tournament: 2000,
  });

  const checkouts = await Promise.all([
    membershipCheckout(limited, 'two_tournament'),
    membershipCheckout(full, 'full_season'),
  ]);
  assertCheckout(checkouts[0], 2000);
  assertCheckout(checkouts[1], 6000);
  assert.equal((await call('getStripeMembership', limited)).tier, 'free');
  assert.equal(await payment(checkouts[0].id), undefined);
  assert.deepEqual(await membershipCheckout(limited, 'two_tournament'), checkouts[0]);
  assert.equal((await membershipCheckout(limited, 'full_season')).error?.status, 'FAILED_PRECONDITION');

  for (const [player, checkout, cents, tier] of [
    [limited, checkouts[0], 2000, 'two_tournament'],
    [full, checkouts[1], 6000, 'full_season'],
  ]) {
    const settled = await stripeEvent(player, checkout, cents, 'checkout.session.completed', 'paid');
    assert.equal(settled.replayed, false);
    const replay = await stripeEvent(player, checkout, cents, 'checkout.session.completed', 'paid');
    assert.equal(replay.replayed, true);
    const row = await payment(checkout.id);
    assert.equal(row.type, 'membership');
    assert.equal(row.state, 'succeeded');
    assert.equal(row.amount, cents / 100);
    const entitlement = await call('getStripeMembership', player);
    assert.equal(entitlement.tier, tier);
    assert.equal(entitlement.remainingEntries, tier === 'two_tournament' ? 2 : null);
    assert.equal(entitlement.validUntil, process.env.STRIPE_MEMBERSHIP_SEASON_END);
  }

  const events = await Promise.all([tournament(), tournament(), tournament()]);
  for (const eventId of events.slice(0, 2)) {
    assert.deepEqual(await tournamentCheckout(limited, eventId), { covered: true });
    const enrolled = await entries(limited, eventId);
    assert.equal(enrolled.length, 1);
    assert.equal(enrolled[0].stripe_entry_source, 'membership');
  }
  assert.equal((await call('getStripeMembership', limited)).remainingEntries, 0);
  assert.ok((await tournamentCheckout(limited, events[0])).error);
  assert.equal((await entries(limited, events[0])).length, 1);
  const third = await tournamentCheckout(limited, events[2]);
  assertCheckout(third, 2500);
  assert.deepEqual(await entries(limited, events[2]), []);

  for (const eventId of events) {
    assert.deepEqual(await tournamentCheckout(full, eventId), { covered: true });
    assert.equal((await entries(full, eventId))[0].stripe_entry_source, 'membership');
  }
  assert.equal((await db.collection('payments').where('uid', '==', full.uid).get()).size, 1);
  assert.equal((await db.collection('payments').where('uid', '==', limited.uid).get()).size, 1);
});

test('a paid entry is kept for review when the tournament draw changes during Checkout', async () => {
  const player = await member('Changed draw buyer');
  const eventId = await tournament();
  const checkout = await tournamentCheckout(player, eventId);
  assertCheckout(checkout, 2500);
  await db.doc(`events/${eventId}`).update({ tournament_choice: 'Doubles' });

  await stripeEvent(player, checkout, 2500, 'checkout.session.completed', 'paid');
  assert.equal((await payment(checkout.id)).state, 'succeeded');
  assert.deepEqual(await entries(player, eventId), []);
  const review = await db.doc(`stripePaidCheckoutReviews/${checkout.id}`).get();
  assert.equal(review.get('paymentId'), checkout.id);
  assert.match(review.get('reason'), /tournament or draw changed/i);
});
