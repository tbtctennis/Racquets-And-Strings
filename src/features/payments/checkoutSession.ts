import { httpsCallable } from 'firebase/functions';
import { functions } from '../../lib/firebase';
import type { StripeReturnUrls } from './paidCheckout';

export type CheckoutSessionRequest = {
  amount: number;
  success_url: string;
  cancel_url: string;
  type?: 'donation';
};

export type CheckoutSessionResult = {
  id: string;
  url: string;
};

const call = <T, R>(name: string) => {
  const fn = httpsCallable<T, R>(functions, name);
  return async (payload: T): Promise<R> => (await fn(payload)).data;
};

/** Server-created Stripe Checkout session. The client receives only the hosted URL — never a key. */
export const createCheckoutSession = call<CheckoutSessionRequest, CheckoutSessionResult>('createCheckoutSession');

type TournamentCheckoutRequest = StripeReturnUrls & {
  eventId: string;
  choice: 'Singles' | 'Doubles';
  division: "Men's" | "Women's" | 'Mixed Doubles';
  seniors?: boolean;
  partnerName?: string;
  partnerUid?: string;
  combinedSkill?: number;
};

export const createStripeTournamentCheckout = call<
  TournamentCheckoutRequest,
  CheckoutSessionResult | { covered: true }
>('createStripeTournamentCheckout');

export type PaidMembershipTier = 'full_season' | 'two_tournament';

export type MembershipOffer = {
  tier: PaidMembershipTier;
  amountCents: number;
  label: string;
};

export type StripeMembership = {
  tier: 'free' | PaidMembershipTier;
  validUntil: string | null;
  remainingEntries: number | null;
  offers: MembershipOffer[];
};

export const getStripeMembership = call<Record<string, never>, StripeMembership>('getStripeMembership');

export const createStripeMembershipCheckout = call<
  StripeReturnUrls & { tier: PaidMembershipTier },
  CheckoutSessionResult
>('createStripeMembershipCheckout');
