-- Remove any eligibility marker added by the initial local backfill to a
-- synthetic row whose exact contract is recorded in the mock event ledger.
-- Contracts, event history, and provider reconciliation audit are preserved.
UPDATE previcloud_saas.contracts c
SET first_paid_at=NULL,payment_grace_started_at=NULL,payment_grace_ends_at=NULL
WHERE c.provider='stripe'
  AND EXISTS (
    SELECT 1 FROM previcloud_saas.simulated_provider_events s
    WHERE s.provider=c.provider AND s.account_id=c.account_id AND s.snapshot->>0=c.external_id
  )
  AND NOT EXISTS (
    SELECT 1 FROM previcloud_saas.stripe_test_reconciliation_audit a
    WHERE a.subscription_id=c.external_id AND a.account_id=c.account_id
  );
