import assert from 'node:assert/strict';
import { test } from 'node:test';
import { paidCheckoutUrls, redirectToStripeCheckout } from '../../src/features/payments/paidCheckout.ts';
import { normalizeEvent } from '../../src/lib/firestoreNormalization.ts';
import { parseTournamentEntryFee } from '../../src/utils/tournamentEntryFee.ts';

test('organizer fee input stores exact cents and leaves blank or zero as free', () => {
  assert.equal(parseTournamentEntryFee(''), 0);
  assert.equal(parseTournamentEntryFee('0.00'), 0);
  assert.equal(parseTournamentEntryFee('.50'), 50);
  assert.equal(parseTournamentEntryFee('39.99'), 3999);
  assert.equal(parseTournamentEntryFee('999999.99'), 99999999);
  for (const value of ['-10', '0.49', '1.005', '1e2', '1000000', 'CAD 25']) {
    assert.equal(parseTournamentEntryFee(value), null, value);
  }
});

test('event normalization retains a configured tournament fee and tolerates existing free events', () => {
  const event = { title: 'Winter Open', type: 'Tournaments' };
  assert.equal(normalizeEvent('paid', { ...event, stripe_entry_fee_cents: 1999 }).stripe_entry_fee_cents, 1999);
  assert.equal(normalizeEvent('free', event).stripe_entry_fee_cents, undefined);
  assert.equal(normalizeEvent('free', { ...event, stripe_entry_fee_cents: 0 }).stripe_entry_fee_cents, undefined);
});

test('paid checkout returns to the correct member screen and opens Stripe hosted checkout', () => {
  const origin = 'https://racquets-and-strings-staging.web.app';
  assert.deepEqual(paidCheckoutUrls(origin, 'tournament'), {
    success_url: `${origin}/events?tournamentCheckout=success`,
    cancel_url: `${origin}/events?tournamentCheckout=cancel`,
  });
  assert.deepEqual(paidCheckoutUrls(origin, 'membership'), {
    success_url: `${origin}/payments?membershipCheckout=success`,
    cancel_url: `${origin}/payments?membershipCheckout=cancel`,
  });

  let assigned = '';
  redirectToStripeCheckout('https://checkout.stripe.com/c/pay/cs_test_checkout', (url) => (assigned = url));
  assert.equal(assigned, 'https://checkout.stripe.com/c/pay/cs_test_checkout');
  assert.throws(() => redirectToStripeCheckout(origin, () => assert.fail('Expected the Stripe host')));
});
