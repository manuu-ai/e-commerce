# Paid but order not PAID

**Alert:** PaidButOrderNotPaid

## Triage
1. Run reconciliation (admin: Run reconciliation or POST /admin/reconcile).\n2. Find the payment: SELECT * FROM payments.payments WHERE status='succeeded'; compare to orders.status.\n3. Check payment.success in the DLQ / quarantine (amount mismatch?).

## Fix
- Lost event: replay it from the DLQ (admin DLQ tab).\n- Amount mismatch (quarantined): never auto-fix; refund via provider dashboard and cancel order, or approve manually.\n- Expired reservation: the system auto-refunds; confirm refund.succeeded exists.

## Verify
paid_but_order_not_paid returns to 0; customer gets confirmation or refund email.
