const { randomUUID } = require('node:crypto');
const { HttpsError } = require('firebase-functions/v2/https');
const { assertCheckoutReturnUrl, createStripeCheckoutSession, refuseCardData } = require('./checkoutSession');

const PAID_INTENTS = 'stripePaidCheckoutIntents';
const CHECKOUT_KEYS = 'stripePaidCheckoutKeys';
const INTENT_FIELD = 'rands_paid_checkout';
const INTEGRATION_IDENTIFIER = 'rands-checkout-tdnzmksw';

function requirePaidProject(env = process.env) {
  const projectId = env.GCLOUD_PROJECT || env.GCP_PROJECT;
  if (!projectId || projectId === 'toronto-tennis-league' || projectId !== env.STRIPE_PAID_PROJECT_ID) {
    throw new HttpsError('failed-precondition', 'Paid checkout is not enabled in this project.');
  }
  return projectId;
}

function checkoutParams(intent) {
  return {
    mode: 'payment',
    ui_mode: 'hosted',
    integration_identifier: INTEGRATION_IDENTIFIER,
    success_url: intent.successUrl,
    cancel_url: intent.cancelUrl,
    ...(intent.expiresAt ? { expires_at: Math.floor(intent.expiresAt / 1000) } : {}),
    client_reference_id: intent.uid,
    line_items: [
      {
        quantity: 1,
        price_data: {
          currency: 'cad',
          unit_amount: intent.amountCents,
          product_data: { name: intent.productName },
        },
      },
    ],
    metadata: { [INTENT_FIELD]: intent.id },
    payment_intent_data: { metadata: { [INTENT_FIELD]: intent.id } },
  };
}

async function startPaidCheckout({ db, uid, key, kind, request, secretKey, resolve, matches, fetch, env }) {
  requirePaidProject(env);
  refuseCardData(request.data);
  const successUrl = assertCheckoutReturnUrl(request.data?.success_url, 'success_url');
  const cancelUrl = assertCheckoutReturnUrl(request.data?.cancel_url, 'cancel_url');
  const keyRef = db.collection(CHECKOUT_KEYS).doc(key);
  const newId = randomUUID();
  const selected = await db.runTransaction(async (tx) => {
    const now = Date.now();
    const currentKey = await tx.get(keyRef);
    if (currentKey.exists) {
      const active = await tx.get(db.collection(PAID_INTENTS).doc(currentKey.get('intentId')));
      if (!active.exists || active.get('uid') !== uid || active.get('kind') !== kind) {
        throw new HttpsError('failed-precondition', 'Checkout state needs staff review.');
      }
      if (['settled', 'review'].includes(active.get('state'))) {
        throw new HttpsError('already-exists', 'This checkout was already paid.');
      }
      const saved = active.data();
      // An unreturned session is never shown to a member. After its provider expiry, a
      // new attempt can proceed even if the original response or expiry event was lost.
      const expiredCreation = saved.state === 'creating' && saved.expiresAt <= now;
      if (saved.state !== 'closed' && !expiredCreation) {
        if (matches && !matches(saved)) {
          throw new HttpsError('failed-precondition', 'An open Checkout already exists for another selection.');
        }
        return saved;
      }
    }

    const purchase = await resolve(tx);
    if (purchase.covered === true) return { covered: true };
    if (!Number.isSafeInteger(purchase.amountCents) || purchase.amountCents < 50 || purchase.amountCents > 99999999) {
      throw new HttpsError('failed-precondition', 'The configured CAD price is not supported.');
    }
    if (typeof purchase.userName !== 'string' || !purchase.userName.trim()) {
      throw new HttpsError('failed-precondition', 'Add a name to your member profile before starting checkout.');
    }
    if (
      purchase.expiresAt !== undefined &&
      (!Number.isFinite(purchase.expiresAt) || purchase.expiresAt < now + 31 * 60_000)
    ) {
      throw new HttpsError('failed-precondition', 'This offer closes too soon to start Stripe Checkout.');
    }
    const intent = {
      ...purchase,
      ...(purchase.expiresAt ? { expiresAt: Math.min(purchase.expiresAt, now + 24 * 60 * 60_000) } : {}),
      id: newId,
      uid,
      kind,
      key,
      successUrl,
      cancelUrl,
      state: 'creating',
      createdAt: new Date(now).toISOString(),
    };
    tx.create(db.collection(PAID_INTENTS).doc(newId), intent);
    tx.set(keyRef, { intentId: newId });
    return intent;
  });

  if (selected.covered) return selected;
  if (selected.sessionId && selected.url) return { id: selected.sessionId, url: selected.url };
  const session = await createStripeCheckoutSession(
    typeof secretKey === 'function' ? secretKey() : secretKey,
    checkoutParams(selected),
    fetch,
    {
      idempotencyKey: `rands-paid-${selected.id}`,
      apiVersion: '2026-11-18.endive',
    },
  );
  const host = new URL(session.url);
  if (host.origin !== 'https://checkout.stripe.com') {
    throw new HttpsError('internal', 'Stripe did not return a hosted Checkout URL.');
  }
  const ref = db.collection(PAID_INTENTS).doc(selected.id);
  await db.runTransaction(async (tx) => {
    const [intent, currentKey] = await Promise.all([tx.get(ref), tx.get(keyRef)]);
    if (currentKey.get('intentId') !== selected.id || selected.expiresAt <= Date.now()) {
      throw new HttpsError('failed-precondition', 'This checkout expired. Start a new checkout.');
    }
    if (intent.get('state') === 'creating') {
      tx.update(ref, { state: 'open', sessionId: session.id, url: session.url });
    } else if (intent.get('state') !== 'open' || intent.get('sessionId') !== session.id) {
      throw new HttpsError('failed-precondition', 'This checkout is no longer available.');
    }
  });
  return session;
}

module.exports = { PAID_INTENTS, CHECKOUT_KEYS, INTENT_FIELD, requirePaidProject, startPaidCheckout };
