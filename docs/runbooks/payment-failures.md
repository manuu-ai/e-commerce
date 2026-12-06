# Payment failures

**Alert:** PaymentFailureRateHigh

## Triage
Check provider status page, recent deploys, webhook signature failures (wrong secret after rotation?).

## Fix
Rotate/restore STRIPE_WEBHOOK_SECRET, roll back deploy, enable the Razorpay adapter via PAYMENT_PROVIDER if Stripe is down.

## Verify
Failure ratio under 10% for 15 min.
