const { buildPaymentRecord } = require('./payments');
const { INTENT_FIELD, PAID_INTENTS, requirePaidProject } = require('./stripePaidCheckout');

const paidEvents = new Set(['checkout.session.completed', 'checkout.session.async_payment_succeeded']);
const closingEvents = new Set(['checkout.session.expired', 'checkout.session.async_payment_failed']);
const ignore = { ignored: true, replayed: false, record: null };
const replay = { ignored: false, replayed: true, record: null };

async function recordPaidCheckout(event, { db, handlers, nowMs = Date.now(), env }) {
  requirePaidProject(env);
  if (event.livemode !== false || (!paidEvents.has(event.type) && !closingEvents.has(event.type))) return ignore;
  const session = event.data?.object;
  const intentId = session?.metadata?.[INTENT_FIELD];
  if (
    typeof intentId !== 'string' ||
    !/^[0-9a-f-]{36}$/.test(intentId) ||
    session.object !== 'checkout.session' ||
    session.mode !== 'payment' ||
    typeof session.id !== 'string' ||
    !session.id.startsWith('cs_test_')
  ) {
    throw new Error('Invalid paid Checkout session.');
  }
  if (paidEvents.has(event.type) && session.payment_status !== 'paid') return ignore;

  const ref = db.collection(PAID_INTENTS).doc(intentId);
  return db.runTransaction(async (tx) => {
    const snapshot = await tx.get(ref);
    const intent = snapshot.data();
    if (
      !intent ||
      intent.sessionId !== session.id ||
      intent.uid !== session.client_reference_id ||
      typeof handlers[intent.kind] !== 'function'
    ) {
      throw new Error('Paid Checkout does not match a stored session.');
    }
    if (['settled', 'review'].includes(intent.state)) return replay;
    if (closingEvents.has(event.type)) {
      if (intent.state === 'closed') return replay;
      tx.update(ref, { state: 'closed', closedAt: new Date(nowMs).toISOString() });
      return { ignored: false, replayed: false, record: null };
    }
    if (
      session.amount_total !== intent.amountCents ||
      session.currency !== 'cad' ||
      typeof session.payment_intent !== 'string' ||
      !session.payment_intent.startsWith('pi_')
    ) {
      throw new Error('Paid Checkout amount or payment reference does not match.');
    }

    const paidAt = new Date(Number.isFinite(event.created) && event.created > 0 ? event.created * 1000 : nowMs);
    const record = buildPaymentRecord({
      id: session.id,
      uid: intent.uid,
      user_name: intent.userName,
      type: intent.kind === 'membership' ? 'membership' : 'entry fee',
      amount: intent.amountCents / 100,
      currency: session.currency,
      created_at: paidAt.toISOString(),
      paid_at: paidAt.toISOString(),
      stripe_checkout_session_id: session.id,
      stripe_payment_intent_id: session.payment_intent,
    });

    const outcome = await handlers[intent.kind](tx, db, intent, record, new Date(nowMs));
    if (outcome?.reviewReason) {
      tx.create(db.collection('stripePaidCheckoutReviews').doc(record.id), {
        paymentId: record.id,
        intentId,
        reason: outcome.reviewReason,
        createdAt: new Date(nowMs).toISOString(),
      });
    }
    tx.create(db.collection('payments').doc(record.id), record);
    tx.update(ref, {
      state: outcome?.reviewReason ? 'review' : 'settled',
      settledAt: new Date(nowMs).toISOString(),
    });
    return { ignored: false, replayed: false, record };
  });
}

module.exports = { recordPaidCheckout };
