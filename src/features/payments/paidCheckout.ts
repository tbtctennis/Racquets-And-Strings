export type PaidCheckoutKind = 'tournament' | 'membership';

export type StripeReturnUrls = {
  success_url: string;
  cancel_url: string;
};

export function paidCheckoutUrls(origin: string, kind: PaidCheckoutKind): StripeReturnUrls {
  const url = new URL(kind === 'tournament' ? '/events' : '/payments', origin);
  const parameter = kind === 'tournament' ? 'tournamentCheckout' : 'membershipCheckout';
  url.searchParams.set(parameter, 'success');
  const success_url = url.href;
  url.searchParams.set(parameter, 'cancel');
  return { success_url, cancel_url: url.href };
}

export function redirectToStripeCheckout(url: string, assign: (url: string) => void): void {
  const checkout = new URL(url);
  if (
    checkout.protocol !== 'https:' ||
    checkout.host !== 'checkout.stripe.com' ||
    checkout.username ||
    checkout.password
  ) {
    throw new Error('Stripe checkout is unavailable. Please try again.');
  }
  assign(checkout.href);
}

export function formatCadCents(amountCents: number): string {
  const amount = new Intl.NumberFormat('en-CA', { style: 'currency', currency: 'CAD' }).format(amountCents / 100);
  return `${amount} CAD`;
}
