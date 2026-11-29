# Shopify Payments: Technical Design

Nov 29, 2026 · @Rahul

## 1. Document control

| Item | Value |
| --- | --- |
| Version | 0.1, draft |
| Audience | Tech lead and the board |
| Sign-off | Tech lead, QA, treasurer, privacy lead, board |

| Date | Version | Change |
| --- | --- | --- |
| 2026-11-29 | 0.1 | Restructured from the backbone summary |

## 2. Summary

Members pay entry fees, memberships and contributions online through Shopify's hosted checkout. Refunds follow a request and approval flow, and every payment is traced in an internal ledger.

**Prerequisites:** a Shopify store with Shopify Payments active in CAD, a Canadian bank account, a custom app with Admin API and webhook access, Firebase Blaze with Secret Manager, an HTTPS domain, Resend email set up, and HST/GST status confirmed by an accountant.

**Why it is needed.** Manual collection (e-transfer, cash) causes reconciliation errors, unpaid registrations, volunteer admin load and no recurring revenue. A gateway fixes all four and is a prerequisite for subscriptions and contributions.

**Success metrics:** over 90% of registrations paid online within 3 months; at least 95% attempt success excluding issuer declines; zero unreconciled transactions at month end; refunds paid within 2 to 4 business days of approval.

**Build vs buy.** The gateway is always bought. The choice is payment links (fastest), hosted checkout plus webhooks (recommended), or embedded fields.

## 3. Scope and decisions

Accept CAD card and wallet payments through Shopify's hosted checkout for tournament entry fees, memberships and contributions. Memberships and contributions share one flow and are labelled separately only where their rules differ.

| Area | In scope |
| --- | --- |
| Checkout | Hosted checkout or hosted fields |
| Contributions | One time, recurring, custom amount with quick picks of $10, $20, $40 and $100, tribute gifts |
| Subscriptions (memberships) | Event based tiers |
| Webhooks | Signed, idempotent, async processing, analytics |
| Refunds | Full and partial, member request then approval, paid in 2 to 4 business days, audit trail, automated refund rules |
| Failed payments | Decline messages, retry, dunning emails |
| Receipts | Contribution email on success (template to follow) plus Shopify receipt |
| Currency and tax | CAD only, integer cents, HST/GST added to each transaction by province (Ontario for now) |
| Ledger | Internal ledger, daily match against Shopify and bank |

**Product decisions (confirmed)**

| Topic | Decision |
| --- | --- |
| Custom amount | Any amount from $10 to $1,000, quick picks $10, $20, $40, $100 |
| Payments page | One page per member showing amount paid and every transaction. The refund action lives here |
| Refund flow | Member requests a refund from their payments page; the request goes to the approver; money returns in 2 to 4 business days |
| Refund approver | Entry fees: the organizers of that event, on the Organizer Dash. Contributions and memberships: the super admin |
| Refundable | Contributions up to 3 weeks after payment and before the season or tournament starts |
| Entry fee | Refunded when the player does not or cannot play their first-round match, triggered by the event's organizer |
| Refund reason | Required text box, default "Unavailable" |
| Tax | HST/GST added to each transaction by province, Ontario for now |
| Email | Contribution email on successful payment through Resend, template supplied later |
| Wording | Payment acknowledgement, never official donation receipt (not a registered charity) |

## 4. Architecture

Shopify hosts the checkout page, payment and receipt. The React and Firebase platform stays the front end and the system of record for registrations, memberships and the ledger. Shopify tells Cloud Functions what happened through webhooks.

**How it works**

1. The member enters an amount or picks $10, $20, $40 or $100, or selects an entry fee or membership.
2. A Cloud Function validates the amount, creates the draft order or cart, and passes the internal payment ID as an attribute.
3. The member pays on Shopify's hosted checkout.
4. Shopify sends `orders/paid`. The function verifies the signature, skips duplicates, writes the ledger, fulfils once and sends the contribution email.
5. The payment shows on the member's payments page. For a refund the member gives a reason, the approver approves, and Shopify returns the money in 2 to 4 business days.

**Architecture decisions**

- Use a hosted checkout. Redirect or provider iframes keep card data off our systems.
- The client sends intent only (item, tier, contribution amount). A Cloud Function computes the price and creates the session.
- Fulfil on the verified webhook, never on the success redirect.
- Use an idempotency key on every money-moving call, and dedupe inbound webhooks by event ID.
- Verify the webhook signature on the raw body, store the event, return 2xx fast, process async, and tolerate duplicate or out-of-order events.
- Keep secret keys and webhook secrets in Secret Manager, one set per environment. Only publishable keys reach the client.
- Run test mode in a separate Firebase project from live, and pin the Shopify API version.
- Store amounts as integer cents in an append-only ledger. Never store card numbers, CVV or expiry.

**How Shopify fits**

- The React app builds the cart with the Storefront API Cart and redirects the member to the cart's `checkoutUrl`.
- The internal payment ID and correlation ID go in cart attributes so the paid-order webhook can be matched back to the registration. Confirm this round trip in the first build.
- Shopify has no native custom-amount product. A Cloud Function validates the amount ($10 to $1,000), creates a draft order and sends the member to its invoice link. Confirm this in the first build.
- Memberships use Shopify selling plans and subscription contracts. Most subscription apps must request API access through the Partner Dashboard, so confirm access early.
- A custom app with Admin API scopes holds the webhook subscriptions, the client secret used for signature checks and the access token. Pin the API version used for payloads.
- Shopify Payments in Canada is processed by Stripe Payments Canada, but payouts, disputes and refunds are managed in the Shopify admin.

**Webhook topics**

| Topic | Action |
| --- | --- |
| `orders/paid` | Fulfil once, write the charge to the ledger |
| `orders/cancelled` | Cancel the registration and release any hold |
| `refunds/create` | Update status and ledger, including refunds made in the Shopify admin |
| `order_transactions/create` | Record each attempt, including failures and errors |
| `disputes/create`, `disputes/update` | Alert the treasurer, record the dispute and fee (needs the `read_shopify_payments_disputes` scope) |
| Subscription contract and billing attempt topics | Renewals, failed renewals, cancellations (confirm exact topics in the pinned API version) |

Unknown topics return 2xx. Shopify does not guarantee order within a topic or across topics for the same resource, so handlers re-fetch the order through the Admin API when order matters.

## 5. Data model

One new Firestore collection, `payments`, records every payment. Firestore rules block client writes to it, and a member reads only their own payments.

| Recorded | Notes |
| --- | --- |
| Internal payment ID, user ID | Firebase UID as a pseudonymous actor |
| Payment type | Entry fee, membership or contribution |
| Amount, currency | Integer cents, CAD |
| Status | Lifecycle states in section 6 |
| Idempotency key, correlation ID | Correlation ID passed client to cart attribute to webhook |
| Shopify order ID, transaction ID | Join to Shopify records |
| Refund reason, actor ID, actor role | Refund audit |
| Test flag | Test orders are never fulfilled |

**Decision for the tech lead:** webhook dedupe and ledger storage. Either a Firestore collection keyed by `X-Shopify-Webhook-Id` plus a separate append-only ledger collection, or a SQL store. Also set the reconciliation schedule and retry handling.

## 6. Payment lifecycle and refund rules

States: created, pending, succeeded, failed, expired, refund requested, refund processing, refunded, disputed.

| # | From | Event | To | Valid |
| --- | --- | --- | --- | --- |
| 1 | Created | Checkout started | Pending | Yes |
| 2 | Pending | `orders/paid` received | Succeeded | Yes |
| 3 | Pending | Card declined | Failed | Yes |
| 4 | Pending | Checkout abandoned or expired | Expired | Yes |
| 5 | Failed | Retry paid | Succeeded | Yes |
| 6 | Succeeded | Member submits refund request | Refund requested | Yes |
| 7 | Refund requested | Approver approves | Refund processing | Yes |
| 8 | Refund requested | Approver rejects | Succeeded | Yes |
| 9 | Refund processing | `refunds/create` received | Refunded | Yes |
| 10 | Refund processing | Refund fails at Shopify | Succeeded | Yes |
| 11 | Succeeded | `disputes/create` received | Disputed | Yes |
| 12 | Disputed | Dispute won | Succeeded | Yes |
| 13 | Disputed | Dispute lost | Refunded | Yes |
| 14 | Failed, Pending, Expired | Refund request | any | No |
| 15 | Refunded | Retry, new refund request or paid event | any | No |
| 16 | Succeeded | Second refund request while one is open | any | No |

**Refund eligibility**

| Rule | Payment type | Within 3 weeks | Before season or tournament start | First round | Already refunded | Outcome |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | Contribution | Yes | Yes | n/a | No | Eligible: member requests, super admin approves |
| 2 | Contribution | No | any | n/a | No | Rejected: past 3 weeks |
| 3 | Contribution | any | No | n/a | No | Rejected: season or tournament started |
| 4 | Entry fee | any | any | Did not play or unavailable | No | Event organizer refunds the entry fee |
| 5 | Entry fee | any | any | Played | No | Not refundable |
| 6 | any | any | any | any | Yes | Rejected: already refunded |

**Success messages**

| Rule | Payment type | Result | Message and email |
| --- | --- | --- | --- |
| 1 | Contribution | Paid | Thank-you message and contribution email |
| 2 | Entry fee | Paid | Registration confirmed, transaction email |
| 3 | Membership | Paid | Membership active, transaction email |
| 4 | any | Return page before webhook | "Payment received, confirming" with no fulfilment yet |
| 5 | any | Declined | "Your card was declined. Please try another card or contact your bank." |
| 6 | any | Needs bank approval | "Your bank needs you to confirm this payment." |

## 7. Security, PCI and privacy

Target is SAQ A under PCI DSS v4.0.1: card data never touches our servers.

| Control | Requirement |
| --- | --- |
| Payment pages | Keep an inventory of scripts on payment pages with a CSP. Confirm with Shopify who owns the script requirements |
| Refunds | Approver only, checked on the server: event organizers for entry fees, super admin for contributions and memberships |
| Member access | A member sees only their own payments page |
| Secrets | Admin API token and client secret in Secret Manager, rotated before go-live, never logged |
| Shopify staff accounts | Two-step authentication |

**Compliance**

- PIPEDA: keep minimal data and mask personal details in logs. Name Shopify in the privacy policy.
- Not a registered charity: emails say payment acknowledgement, never official donation receipt.

**Retention**

| Record | Keep |
| --- | --- |
| Audit logs | At least 12 months (PCI 10.5.1, adopted as policy) |
| Financial records | 6 years (CRA) |
| Breach records | 24 months (PIPEDA) |
| Debug logs | About 30 days |

## 8. Environments, release and rollout

| Environment | Setup | Used for |
| --- | --- | --- |
| Local | Firebase emulators, Shopify CLI to trigger sample webhooks | Unit and handler tests |
| Staging | Separate Firebase project, Shopify development store with Shopify Payments test mode, synthetic data only | Automated, webhook and end-to-end testing |
| Production | Live store | Planned low-value smoke test, then members |

**Safe staging rules**

- Never leave test mode on in the live store; keep it off outside a short supervised window.
- A startup check fails closed if a test-flagged order reaches production.
- Separate webhook subscriptions and secrets per store.
- A payments feature flag in production.

**Kill switch.** One remote flag hides checkout and blocks new carts while webhooks and refunds keep working. Never delete webhook subscriptions while payments are in flight.

**Change management.** Every payment change goes through a pull request with a second reviewer. Freeze changes around registration openings. Review Shopify API version deprecations each quarter and plan the upgrade with full regression.

**Staged rollout**

1. Dark launch: flag off in production, webhook subscriptions live.
2. Internal beta: staff only, with real smoke payments and refunds.
3. Limited beta: one tournament or 5 to 10% of members for 1 to 2 weeks, daily reconciliation review.
4. General availability.

Each stage needs go or no-go criteria: success rate, zero reconciliation mismatches, no Sev 1 incidents.

## 9. Testing

Most payment defects live in our own state handling, webhooks, idempotency and reconciliation, so that is where test effort goes. Levels: unit (pricing, state machine, signature check, ledger maths), integration (Cloud Functions against a Shopify development store and the Firestore emulator), end to end (browser, test mode, webhook, email), UAT, then production smoke. Use only published test values. Never test with real cards in live mode except the planned smoke test. Do not load-test Shopify checkout.

| Test type | What to verify |
| --- | --- |
| Functional | Happy path, declines (generic, insufficient funds, expired, wrong CVC), 3D Secure pass and fail, full and partial refunds, double click, timeout then retry, abandoned checkout, subscription renew and failed renewal, receipts sent once |
| Webhooks | Retries after 5xx, duplicates processed once, out-of-order events converge, unknown event types return 2xx |
| Negative and boundary | Amount 0, negative, below minimum, at and around caps, more than 2 decimals, French Canadian number formats, refund above amount paid |
| Security | Amount tampering, forged or replayed webhook, test event sent to production, refund by non-approver, IDOR on payment IDs, rate limiting and card testing, secret scan, CSP |
| PCI (v4.0.1) | Confirm SAQ A, no card data in HAR captures, only inventoried scripts on payment pages, signed SAQ before go-live |
| Privacy (PIPEDA) | Minimal data, Shopify named in the privacy policy, no payment pages in session replay, breach procedure |
| Performance | Session creation p95 under 800 ms at 10x peak, webhook acknowledged under 2 s, gateway mocked |
| Reliability | Webhook down 1 hour then replay, gateway 5xx, email outage, crash mid-handler |
| Reconciliation | Ledger vs Shopify vs bank payouts, zero unexplained mismatches, injected gaps flagged |
| Regression and UAT | Full suite each release and after SDK bumps; board or volunteers run scripted journeys |
| Production smoke | Real $1 payment then refund, one subscription then cancel, next-day reconciliation |

**Shopify-specific tests**

| Area | What to verify |
| --- | --- |
| Webhook timing | 1 s connection, 5 s for the whole request; anything outside 200, redirects included, is a failure. A slow handler must still fulfil once |
| Retries | 8 retries over 4 hours; after 8 consecutive failures a subscription created through the Admin API is deleted. Simulate a long outage, confirm reconciliation recovers missed orders and the subscription is re-registered |
| Signature | HMAC SHA256, base64, in `X-Shopify-Hmac-Sha256`, computed on the raw body with the app client secret. Header names are case-insensitive |
| Deduplication | Use `X-Shopify-Webhook-Id`. `X-Shopify-Event-Id` is shared across subscriptions to the same topic, so it does not identify a delivery |
| Test orders | Test-mode transactions do not appear in payouts or reports. Ledger and reconciliation ignore test orders; test orders are never fulfilled |
| Wallets | Apple Pay and Google Pay use real cards even in test mode: production smoke test only |
| Test mode switch | Test mode on a live store blocks real payments. Check it is off before every launch and after every test window |
| Memberships | Selling plan contract creation, billing attempt success and failure, cancel. Confirm which test method covers recurring billing |
| Custom amounts | Boundaries and rounding on the draft order invoice; each quick pick charges its exact amount |

**Boundary values: contribution amount (CAD)**

| Value | Expected |
| --- | --- |
| -1.00, 0.00, 0.01 | Rejected, below $10 minimum |
| 9.99 | Rejected |
| 10.00, 10.01 | Accepted |
| 10.005 | Rejected, more than 2 decimals |
| 999.99, 1,000.00 | Accepted |
| 1,000.01 | Rejected, above $1,000 cap |
| 1 000,00 (French Canadian) | Read as 1000.00 or rejected, never misread |
| 10, 20, 40, 100 quick picks | Charge the exact amount |

**Payment modes**

| Mode | How it is tested |
| --- | --- |
| Card | Shopify test cards on the development store (appendix) |
| Apple Pay, Google Pay | Real cards even in test mode, so production smoke test only |
| Other Shopify checkout methods | Turn off in checkout settings or add to the suite (tech lead) |

**Test cases**

| ID | Scenario | Steps | Expected result | Priority |
| --- | --- | --- | --- | --- |
| PAY-001 | Successful entry fee | Register, pay with 4242 4242 4242 4242 | Succeeded, webhook processed once, registration paid, ledger entry, one receipt | Critical |
| PAY-002 | Generic decline | Pay with 4000 0000 0000 0002 | Decline message, no registration, retry allowed, decline code logged | Critical |
| PAY-003 | 3D Secure success | Pay with 4000 0027 6000 3184, complete challenge | Requires action then succeeded, fulfilled once | Critical |
| PAY-004 | 3D Secure abandoned | Same card, close the challenge | Not succeeded, no fulfilment, retry possible | Critical |
| PAY-005 | Double click | Click Pay 5 times or use two tabs | One charge, one registration | Critical |
| PAY-006 | Timeout then retry | Drop the gateway response, client retries | Same idempotency key, one gateway object | Critical |
| PAY-007 | Amount tampering | Change amount or price ID in a proxy | Catalogue price charged or request rejected, security event logged | Critical |
| PAY-008 | Invalid webhook signature | Send forged event or modified body | 400, no state change, alert counter up | Critical |
| PAY-009 | Duplicate webhook | Resend the same event ID twice | Processed once, second returns 2xx as duplicate | Critical |
| PAY-010 | Out-of-order webhooks | Refund event arrives before success event | Final state refunded, one email, ledger correct | High |
| PAY-011 | Full refund | Approver refunds a succeeded payment | Status refunded, negative ledger entry, audit entry with actor and reason | Critical |
| PAY-012 | Over-refund | Refund $15 then $26 on a $40 payment | First succeeds, second rejected | High |
| PAY-013 | Refund by non-approver | Call refund function as a member | 403, failure logged | Critical |
| PAY-014 | Failed renewal | Subscription on 4000 0000 0000 0341, advance test clock | Invoice fails, dunning email, grace period then downgrade | High |
| PAY-015 | Amount boundaries | Values from the boundary table | Invalid rejected on client and server, valid exact | High |
| PAY-016 | Reconciliation | 20 mixed test transactions, run job | Zero unexplained mismatches | Critical |
| PAY-017 | Log hygiene | Search logs and error tracker for card numbers, CVV and secrets | No matches | Critical |
| PAY-018 | Receipt wording | Contribute as a non-registered non-profit | Payment acknowledgement, no tax receipt language | High |
| PAY-019 | Live smoke | Real $1 payment on a staff card, then refund | Both succeed, next-day reconciliation matches | Critical |
| PAY-020 | Slow webhook handler | Delay the response past 5 s | Shopify retries, registration fulfilled once | Critical |
| PAY-021 | Webhook subscription lost | Fail 8 deliveries in a row, then restore the endpoint | Alert raised, subscription re-registered, reconciliation recovers missed orders | High |
| PAY-022 | Disputed transaction | Pay with 4000 0000 0000 0259 | `disputes/create` received, treasurer alerted, dispute and fee in ledger | High |
| PAY-023 | Test orders kept out | Place a test-mode order on the dev store | Flagged as test, ignored by ledger and reconciliation, never fulfilled | High |
| PAY-024 | Cart attribute round trip | Check out with an internal payment ID in cart attributes | `orders/paid` carries the ID and matches the right registration | Critical |
| PAY-025 | Refund made in Shopify admin | Refund an order directly in Shopify admin | `refunds/create` updates status and ledger, audit marks it as made outside the platform | High |
| PAY-026 | Test mode left on | On the dev store with test mode on, attempt a real card | Declined as a non-test card; pre-launch checklist catches the setting | Critical |
| PAY-027 | Refund request | Open payments page, click Refund on an eligible contribution | Reason box shows "Unavailable", request goes to the super admin, status Refund requested | Critical |
| PAY-028 | Reason required | Clear the reason box and submit | Blocked until text is entered | High |
| PAY-029 | Approval | Approver approves the request | Refund processing, then Refunded within 2 to 4 business days, ledger and audit entry | Critical |
| PAY-030 | Refund window | Request on day 21 and day 22, before and after season start | Day 21 before start allowed; day 22 and after start blocked | High |
| PAY-031 | Entry fee no-show | Event organizer marks a first-round no-show | Entry fee refund created, one email, ledger correct | High |
| PAY-032 | HST | Pay in Ontario | Tax added to the transaction and shown on the payments page | Critical |
| PAY-033 | Contribution email | Pay a contribution successfully | One email sent, none on failure or duplicate webhook | High |
| PAY-034 | Payments page | Open another member's payments page | Only own transactions shown, other IDs rejected | Critical |

## 10. Logging, monitoring and reconciliation

Log every payment event with enough IDs to trace it end to end, and never log anything that can move money or identify a card.

**Never log:** full card number, CVV, expiry, Shopify access tokens, the app client secret, webhook secrets, tokens, raw payment request bodies, or full email, phone and address (mask them or use the user ID). Keep payment pages and request bodies out of session replay and error trackers. Shopify order payloads carry customer details, so store only the fields needed.

| Field | Example | Purpose |
| --- | --- | --- |
| timestamp | 2026-11-29T15:04:05Z (UTC) | Ordering |
| level, service, function | ERROR, payments-api, shopifyWebhook | Filtering and source |
| env, test flag | prod, false | Catch test and live mix-ups (order test flag, `X-Shopify-Test` header) |
| event\_type | payment.succeeded, refund.created, webhook.signature\_failed | Searchable vocabulary |
| correlation\_id | UUID passed client to cart attribute to webhook | End-to-end trace |
| idempotency\_key | order\_8842\_create | Prove dedupe |
| shopify\_webhook\_id | `X-Shopify-Webhook-Id` value | Delivery dedupe and replay |
| shopify\_event\_id, shopify\_topic | `X-Shopify-Event-Id`, orders/paid | Correlate deliveries from one action |
| shop\_domain, api\_version | `X-Shopify-Shop-Domain`, `X-Shopify-API-Version` | Which store and payload version |
| shopify\_order\_id, shopify\_transaction\_id | Order and transaction IDs | Join to Shopify records |
| internal\_payment\_id, user\_id | pay\_01H..., Firebase UID | Join to ledger, pseudonymous actor |
| actor\_id, actor\_role | Approver UID, role | Refund and adjustment audit |
| amount\_minor, currency | 4000, CAD | Financial trace |
| status\_from, status\_to | pending, succeeded | Transition audit |
| error\_type, decline\_code | card\_error, insufficient\_funds | Diagnosis |
| card\_brand, last4 | visa, 4242 | Support only, never full number |
| latency\_ms, outcome | 412, success or duplicate\_ignored | Performance and alerting |

**Stores to keep**

- Webhook events: one record per `X-Shopify-Webhook-Id` with topic, received time, test flag, signature valid, processing status, attempts and error. Doubles as the dedupe store and replay source.
- Audit log: append-only, server-written, for refunds, adjustments and dispute decisions. Holds actor, role, action, target, amount, mandatory reason, before and after state, correlation ID, and whether the action happened in Shopify admin or on the platform.

**Alerts** (starting thresholds, re-baseline after 30 days)

| Alert | Threshold |
| --- | --- |
| Payment success rate | Below 85% over 30 min with at least 20 attempts (warn), below 70% (page) |
| Webhook signature failures | More than 5 in 10 min |
| Webhook 5xx, slow responses or backlog | 5xx above 1% over 15 min, responses over 4 s (Shopify cuts off at 5), unprocessed events older than 15 min |
| Webhook subscription health | Any Shopify delivery-failure warning email, or a subscription missing from the nightly check |
| Shopify API latency | p95 above 2 s for 10 min |
| Reconciliation drift | Any unexplained mismatch opens a treasurer ticket within 1 business day |
| Disputes | Every `disputes/create` alerts the treasurer immediately |
| Card testing | Spike in decline codes or cart creation rate |
| Receipt email failures | Above 2% |

**Reconciliation.** A daily job matches the ledger to Shopify orders and payouts (3-day pay period), ignoring test orders. Any mismatch opens a treasurer ticket within 1 business day, and the treasurer signs off each month end.

**User messages.** Card problem: "Your card was declined. Please try another card or contact your bank." Authentication: "Your bank needs you to confirm this payment." System problem: "We couldn't process your payment. You have not been charged." Say that last line only after confirming no charge occurred, and always show the correlation ID as a support reference. Shopify shows its own checkout errors, so these apply to the return page and anything the platform sends.

**Decision for the tech lead:** log retention and monitoring tools: Cloud Logging with Error Reporting and alert policies, or a third-party tool.

## 11. Operations and risks

Severity: Sev 1 is no payments or money moving incorrectly, Sev 2 is degraded, Sev 3 is cosmetic. Name a primary and backup contact.

| Runbook | Steps |
| --- | --- |
| Webhook failure | Fix, check the subscription still exists, re-register if Shopify deleted it, run the reconciliation job against the Admin API, reconcile |
| Shopify outage | Check Shopify status, flip the kill switch, show a banner |
| Duplicate charge | Find by idempotency key and correlation ID, refund, root cause |
| Refund request | Decision table, refund from the platform admin tool, notify |
| Dispute | Alert on `disputes/create`, gather registration and attendance evidence, submit the chargeback response on the order in Shopify admin before the deadline, record the fee in the ledger |
| Key leak | Rotate the Admin API token and client secret in Shopify, update Secret Manager, redeploy, review misuse, PIPEDA assessment |
| Card testing | Tighten rate limits, add CAPTCHA, use the kill switch |

**Other processes.** Publish a refund policy per revenue stream and encode it in the refund decision table. Run a daily automated reconciliation and a month-end treasurer sign-off.

**Risk register**

| ID | Risk | Mitigation | Owner |
| --- | --- | --- | --- |
| R1 | Duplicate charges | Idempotency keys, disabled button, event dedupe | Tech lead |
| R2 | Fulfilment without payment | Webhook-only fulfilment | Tech lead |
| R3 | Amount tampering | Server-side pricing | Tech lead |
| R4 | Secret key leak | Secret Manager, scanning, rotation, restricted keys | Tech lead |
| R5 | Test and live mix-up | Separate stores and projects, test flag check, test-mode-off checklist | Tech lead |
| R6 | PCI scope creep | Hosted checkout, script inventory and CSP, yearly SAQ review | Compliance lead |
| R7 | Missed fulfilment from webhook outage | Retries, replay runbook, daily reconciliation, lag alert | Tech lead |
| R8 | Chargebacks | Clear descriptor, receipts, refund policy, dispute runbook | Treasurer |
| R9 | Card testing on contribution form | Rate limits, CAPTCHA, decline spike alert | Tech lead |
| R10 | Tax receipt wording before charity registration | Wording review, PAY-018 | Board |
| R11 | Single volunteer dependency | Runbooks, shared 2FA admin access | Board |
| R12 | Payment-related privacy breach | Data minimization, masking, PIPEDA process | Privacy officer |
| R13 | Gateway account hold or reserve | Early verification, accurate description, cash buffer | Treasurer |
| R14 | Shopify Payments eligibility or acceptable use for contributions | Eligibility checked in Shopify Payments setup, backup provider identified | Board |
| R15 | Shopify deletes a failing webhook subscription | Failure alerts, nightly subscription check, reconciliation job | Tech lead |
| R16 | Custom contribution amounts not supported natively | Draft order per custom amount, server-side limits, test boundaries | Tech lead |
| R17 | Subscription API access not granted or limits found late | Request access early, prototype one membership on a dev store | Tech lead |
| R18 | Monthly plan fee and fixed card fee weigh on small amounts | Model plan cost against expected volume, review plan yearly | Treasurer |
| R19 | Platform dependency on Shopify catalogue and checkout | Keep registrations, ledger and members in Firebase, export orders regularly | Tech lead |

## 12. Exit criteria and go-live checklist

Go live only when every box is ticked with evidence attached. Pair pass counts with coverage, since open defect counts alone are a weak exit measure.

**Testing**

- [ ] 100% of Critical and High cases executed and passed, at least 95% of the rest executed and triaged
- [ ] Zero open Critical or High defects; remaining ones owned and accepted
- [ ] All valid state transitions covered and listed invalid ones tested
- [ ] End-to-end suite green on the development store for 3 consecutive runs
- [ ] Shopify Admin API and webhook version pinned and the suite re-run on it

**Financial integrity**

- [ ] Reconciliation shows zero unexplained mismatches, test orders excluded (PAY-016, PAY-023)
- [ ] Idempotency proven (PAY-005, 006, 009, 020)
- [ ] Amounts come from the Shopify catalogue or a server-created draft order, never the client (PAY-007)
- [ ] Cart attribute round trip proven (PAY-024)

**Security and compliance**

- [ ] Webhook signature checks proven (PAY-008)
- [ ] SAQ A signed, with script control evidence or provider confirmation
- [ ] Secret scan of full git history clean; Admin API token and client secret in Secret Manager and rotated
- [ ] Logs free of card data and secrets (PAY-017)
- [ ] Firestore rules block client writes to payment collections; refunds approver-only (PAY-013)
- [ ] Privacy policy updated and breach procedure documented

**Operational readiness**

- [ ] Dashboards and alerts live, with a test alert received
- [ ] Runbooks published
- [ ] Rollback and kill switch rehearsed in staging
- [ ] Production webhook subscriptions registered for every topic used in testing, with a delivery-failure alert
- [ ] Live products, variants, selling plans and tax settings mapped
- [ ] Shopify Payments account verified, Canadian bank account connected, test mode confirmed off
- [ ] Two-step authentication on all Shopify staff accounts, least-privilege roles
- [ ] Live smoke test passed and refunded (PAY-019)
- [ ] Sign-off from tech lead, QA, treasurer, privacy lead and board

## 13. Open questions, assumptions and dependencies

**To confirm**

- [ ] Cart attribute round trip and draft-order custom amounts work as described (first build)
- [ ] Subscription API access through the Partner Dashboard (early)
- [ ] Exact subscription contract and billing attempt webhook topics in the pinned API version
- [ ] Which test method covers recurring billing; how 3D Secure is covered (Shopify's test card page lists no 3D Secure cards)
- [ ] Whether SAQ A applies, and who owns the 2025 script requirements on our pages (Shopify and acquirer)
- [ ] A federal non-profit collecting contributions and memberships qualifies for Shopify Payments (checked during setup)
- [ ] Nonprofit rate: Shopify publishes none, so ask
- [ ] Plan prices, card rates and the chargeback fee in the Shopify admin
- [ ] Tax and receipting with an accountant
- [ ] Retention values (section 7) are defaults to confirm

**Assumptions:** CAD only; federal non-profit, not yet a registered charity; hosted checkout is acceptable UX; low volume; headless setup with the React app redirecting to Shopify checkout.

**Dependencies:** Shopify store and Shopify Payments account verification (business number, directors, bank); HTTPS domain; Resend SPF and DKIM; Firebase Blaze plan; board approval of refund and privacy policies.

**Caveats:** webhook retry numbers differ between third-party articles, so this document uses Shopify's developer page (8 retries over 4 hours). Alert thresholds and durations are suggestions, not standards.

## 14. Appendices

### A. Gateway evaluation and costs

Selection criteria: fees for our mix (the fixed fee dominates a $10 contribution), Canadian CAD settlement, recurring billing and dunning, developer experience (sandbox, CLI, webhook replay), PCI scope reduction, payout timing, dispute tooling, future marketplace support. A newly incorporated non-profit that is not a registered charity should model standard rates and treat charity pricing as upside.

| Item | Figure | Note |
| --- | --- | --- |
| Card rate (Canada, online) | 2.8% + C$0.30 Basic, 2.6% Grow, 2.4% Advanced | No nonprofit rate published |
| Plan fee | Basic C$37 a month paid yearly or C$49 monthly; Grow C$99 or C$132; Advanced C$389 or C$517 | Fixed cost regardless of volume |
| $10 contribution (Basic) | C$0.58, about 5.8% | 2.8% + 30 cents |
| $40 entry fee (Basic) | C$1.42, about 3.6% |  |
| $15 monthly tier (Basic) | C$0.72, about 4.8% |  |
| Third-party gateway fee | 2% Basic, 1% Grow, 0.6% Advanced | Only with a provider other than Shopify Payments |
| Chargeback fee | About C$15 per dispute | Secondary sources; returned if won |
| Payout timing | 3-day pay period in Canada; daily, weekly or monthly schedule; no weekend or holiday payouts | Some businesses get a 30-day period |

Eligibility: Shopify Payments excludes some business types, and Shopify's acceptable use policy asks fundraisers to give accurate information on how funds are used.

### B. Shopify Payments test values

Use a name with at least 2 words, a future expiry and any 3-digit security code (4 for American Express). Test mode needs a paid plan, two-step authentication and completed Shopify Payments setup; test purchases must be above the equivalent of US$1.

| Outcome | Card |
| --- | --- |
| Success: Visa | 4242 4242 4242 4242 |
| Success: Mastercard | 5555 5555 5555 4444 |
| Success: American Express | 3782 822463 10005 |
| Generic decline | 4000 0000 0000 0002 |
| Insufficient funds | 4000 0000 0000 9995 |
| Lost card | 4000 0000 0000 9987 |
| Stolen card | 4000 0000 0000 9979 |
| Expired card | 4000 0000 0000 0069 |
| Incorrect CVC | 4000 0000 0000 0127 |
| Processing error | 4000 0000 0000 0119 |
| Incorrect number | 4242 4242 4242 4241 |
| Dispute | 4000 0000 0000 0259 |

A store without Shopify Payments can use the Bogus Gateway: card number 1 approves, 2 declines, 3 simulates a gateway failure. Keep a gateway-agnostic suite behind an internal payment provider interface, so a gateway switch only means rewriting card values, signature scheme and event names.

### C. Glossary

| Term | Meaning |
| --- | --- |
| Webhook | Message Shopify sends to our Cloud Function when something happens, such as `orders/paid` |
| Idempotency key | Unique key on a money-moving call so a retry cannot charge twice |
| Ledger | Append-only record of every payment and refund, in integer cents |
| Reconciliation | Daily match of ledger against Shopify orders and payouts |
| SAQ A | Lightest PCI DSS questionnaire, used when card data stays on the hosted checkout |
| Draft order | Shopify order created by our server to carry a custom amount |

### D. Sources

Shopify webhook delivery; Verify webhook deliveries; About webhooks; Testing Shopify Payments; Processing a test order; Shopify Canada pricing; Shopify Payments in Canada: pay periods; Shopify Payments requirements for Canada; Responding to chargebacks; Fundraising on Shopify; Payment processors for Shopify Payments; Shopify subscriptions; Selling plans; Shopify checkout and PCI DSS v4; OWASP Logging Cheat Sheet; ISTQB CTFL v4.0 syllabus; Charity Law Group on donation receipts.
