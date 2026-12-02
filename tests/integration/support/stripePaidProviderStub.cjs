/* global Headers, Response, URL, URLSearchParams, module, process */
const checkoutEndpoint = 'https://api.stripe.com/v1/checkout/sessions';

function installStripePaidProviderStub() {
  if (
    (process.env.GCLOUD_PROJECT || process.env.GCP_PROJECT) !== 'rands-functions-test' ||
    !/^127\.0\.0\.1:\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST || '')
  ) {
    throw new Error('Load the Stripe provider fixture only in the local integration emulator.');
  }

  const fetch = globalThis.fetch;
  globalThis.fetch = async (input, options) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    if (url.hostname !== 'stripe.com' && !url.hostname.endsWith('.stripe.com')) {
      return fetch(input, options);
    }

    const headers = new Headers(options?.headers);
    const form = new URLSearchParams(options?.body);
    const amount = form.get('line_items[0][price_data][unit_amount]');
    const intentId = form.get('metadata[rands_paid_checkout]');
    const valid =
      url.href === checkoutEndpoint &&
      options?.method === 'POST' &&
      headers.get('authorization') === 'Bearer sk_test_local_placeholder' &&
      headers.get('idempotency-key') === `rands-paid-${intentId}` &&
      /^[0-9a-f-]{36}$/.test(intentId || '') &&
      ['2000', '2500', '6000'].includes(amount) &&
      form.get('line_items[0][price_data][currency]') === 'cad' &&
      form.get('line_items[0][quantity]') === '1' &&
      form.get('mode') === 'payment' &&
      form.get('ui_mode') === 'hosted' &&
      form.get('client_reference_id')?.length > 0 &&
      form.get('payment_intent_data[metadata][rands_paid_checkout]') === intentId;

    if (!valid) {
      return Response.json({ error: { message: 'Unexpected local Stripe fixture request' } }, { status: 400 });
    }
    const id = `cs_test_rands_paid_${amount}_${intentId.replaceAll('-', '')}`;
    return Response.json({ id, object: 'checkout.session', url: `https://checkout.stripe.com/c/pay/${id}` });
  };
}

module.exports = { installStripePaidProviderStub };
