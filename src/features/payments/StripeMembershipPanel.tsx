import { useEffect, useState } from 'react';
import { AlertMessage } from '../../components/AlertMessage';
import { Button } from '../../components/Button';
import { ListGroup } from '../../components/ListGroup';
import { useAuth } from '../../context/AuthContext';
import {
  createStripeMembershipCheckout,
  getStripeMembership,
  type PaidMembershipTier,
  type StripeMembership,
} from './checkoutSession';
import { formatCadCents, paidCheckoutUrls, redirectToStripeCheckout } from './paidCheckout';
import { PAYMENT_TIME_ZONE } from './paymentDocument';

const membershipNames: Record<StripeMembership['tier'], string> = {
  free: 'Free',
  full_season: 'Full Season Pass',
  two_tournament: '2 Tournament Pass',
};

const membershipDescriptions: Record<PaidMembershipTier, string> = {
  full_season: 'Covers one eligible entry per tournament this season.',
  two_tournament: 'Covers an entry in each of two eligible tournaments this season.',
};

const membershipExpiry = new Intl.DateTimeFormat('en-CA', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: PAYMENT_TIME_ZONE,
});

export function StripeMembershipPanel({
  paymentId,
  checkoutReturn,
}: {
  paymentId: string | undefined;
  checkoutReturn: string | null;
}) {
  const { user } = useAuth();
  const uid = user?.uid;
  const [membership, setMembership] = useState<{ uid: string; value: StripeMembership }>();
  const [loadingError, setLoadingError] = useState(false);
  const [retry, setRetry] = useState(0);
  const [openingTier, setOpeningTier] = useState<PaidMembershipTier>();
  const [checkoutError, setCheckoutError] = useState('');
  const current = membership?.uid === uid ? membership?.value : undefined;

  useEffect(() => {
    if (!uid) return;
    let active = true;
    setLoadingError(false);
    // The settled membership payment and membership access are written in the same
    // transaction. The live Payments list refreshes this query when that commit arrives.
    getStripeMembership({})
      .then((value) => {
        if (active) setMembership({ uid, value });
      })
      .catch(() => {
        if (active) setLoadingError(true);
      });
    return () => {
      active = false;
    };
  }, [uid, paymentId, retry]);

  const purchase = async (tier: PaidMembershipTier) => {
    if (openingTier) return;
    setOpeningTier(tier);
    setCheckoutError('');
    try {
      const result = await createStripeMembershipCheckout({
        tier,
        ...paidCheckoutUrls(window.location.origin, 'membership'),
      });
      redirectToStripeCheckout(result.url, (url) => window.location.assign(url));
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? error.code : '';
      setCheckoutError(
        error instanceof Error && code !== 'functions/internal' && error.message
          ? error.message
          : 'Could not start pass checkout. Please try again.',
      );
    } finally {
      setOpeningTier(undefined);
    }
  };

  if (!uid) return null;

  return (
    <ListGroup title="Membership" className="mb-4 rounded-3xl" labelledBy="membership-title">
      <div className="space-y-3 px-4 pb-4">
        {loadingError && (
          <AlertMessage tone="error">
            <p>Membership status is temporarily unavailable.</p>
            <Button variant="outline" size="sm" onClick={() => setRetry((count) => count + 1)} className="mt-2">
              Retry
            </Button>
          </AlertMessage>
        )}
        {!current && !loadingError && (
          <p className="text-sm text-fg/70" role="status">
            Loading membership…
          </p>
        )}
        {current && (
          <>
            <div>
              <p className="text-base font-semibold text-fg">Current plan · {membershipNames[current.tier]}</p>
              {current.validUntil && (
                <p className="text-sm text-fg/70">
                  Expires {membershipExpiry.format(new Date(current.validUntil))} Toronto time.
                </p>
              )}
              {current.remainingEntries !== null && (
                <p className="text-sm text-fg/70">
                  {current.remainingEntries} tournament {current.remainingEntries === 1 ? 'entry' : 'entries'} remaining
                </p>
              )}
            </div>
            {checkoutReturn === 'success' && current.tier === 'free' && (
              <AlertMessage tone="warning">Your pass will appear here after Stripe confirms payment.</AlertMessage>
            )}
            {checkoutReturn === 'cancel' && current.tier === 'free' && (
              <AlertMessage tone="warning">
                Checkout was canceled. Choose the same pass to resume checkout.
              </AlertMessage>
            )}
            {checkoutError && <AlertMessage tone="error">{checkoutError}</AlertMessage>}
            {current.offers.length > 0 && (
              <>
                <p className="text-sm text-fg/70">One-time passes for this season. They don’t renew automatically.</p>
                <ul className="space-y-2">
                  {current.offers.map(({ tier, label, amountCents }) => (
                    <li key={tier} className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-fg/5 p-3">
                      <div>
                        <p className="font-semibold text-fg">{label}</p>
                        <p className="text-xs text-fg/70">{membershipDescriptions[tier]}</p>
                      </div>
                      <Button
                        variant="clay"
                        size="sm"
                        disabled={Boolean(openingTier)}
                        isLoading={openingTier === tier}
                        aria-label={`Buy ${label} for ${formatCadCents(amountCents)}`}
                        onClick={() => purchase(tier)}
                      >
                        {formatCadCents(amountCents)}
                      </Button>
                    </li>
                  ))}
                </ul>
              </>
            )}
          </>
        )}
      </div>
    </ListGroup>
  );
}
