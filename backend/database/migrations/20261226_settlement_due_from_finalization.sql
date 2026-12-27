-- Align new settlement debt deadlines with Report 3 BR-73 and Report 4 settlements.
-- Existing finalized rows keep their stored due_at; review them separately before any backfill.
BEGIN;
CREATE OR REPLACE FUNCTION finalize_weekly_settlement() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    account technician_accounts%ROWTYPE;
    previous settlements%ROWTYPE;
    grace_days integer := 3;
    prior_remaining numeric := 0;
    credits_between numeric;
BEGIN
    IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'Settlement history cannot be deleted'; END IF;
    IF TG_OP = 'INSERT' THEN
        IF NEW.status <> 0 OR NEW.finalized_at IS NOT NULL OR NEW.debt_amount <> 0 THEN
            RAISE EXCEPTION 'Create an OPEN settlement before finalizing';
        END IF;
    ELSE
        IF OLD.finalized_at IS NOT NULL THEN
            IF NEW IS DISTINCT FROM OLD THEN RAISE EXCEPTION 'Finalized settlement is immutable; use live debt view'; END IF;
            RETURN OLD;
        END IF;
        IF ROW(NEW.id,NEW.technician_id,NEW.technician_account_id,NEW.period_start,NEW.period_end)
           IS DISTINCT FROM ROW(OLD.id,OLD.technician_id,OLD.technician_account_id,OLD.period_start,OLD.period_end) THEN
            RAISE EXCEPTION 'Settlement account and period are immutable';
        END IF;
    END IF;
    UPDATE technician_accounts SET updated_at = CURRENT_TIMESTAMP WHERE id = NEW.technician_account_id RETURNING * INTO account;
    IF NOT FOUND OR account.technician_id IS DISTINCT FROM NEW.technician_id THEN
        RAISE EXCEPTION 'Settlement account owner mismatch';
    END IF;
    IF NEW.status = 0 THEN
        IF NEW.finalized_at IS NOT NULL THEN RAISE EXCEPTION 'OPEN period cannot be finalized'; END IF;
        RETURN NEW;
    END IF;
    IF NEW.status <> 1 THEN RAISE EXCEPTION 'Finalize by changing OPEN to CALCULATED'; END IF;
    IF NEW.period_end > CURRENT_TIMESTAMP THEN RAISE EXCEPTION 'Weekly period has not ended'; END IF;
    SELECT * INTO previous FROM settlements WHERE technician_account_id = NEW.technician_account_id
        AND finalized_at IS NOT NULL ORDER BY period_end DESC LIMIT 1;
    IF FOUND THEN
        IF previous.period_end <> NEW.period_start THEN RAISE EXCEPTION 'Close consecutive weeks in chronological order'; END IF;
        SELECT COALESCE(SUM(amount),0) INTO credits_between FROM settlement_transactions
            WHERE technician_account_id = NEW.technician_account_id AND amount > 0
              AND created_at >= previous.period_end AND created_at < NEW.period_end;
        prior_remaining := GREATEST(0::numeric, -previous.closing_balance - credits_between);
    ELSIF EXISTS (SELECT 1 FROM settlement_transactions WHERE technician_account_id = NEW.technician_account_id AND created_at < NEW.period_start) THEN
        RAISE EXCEPTION 'First settlement must cover the earliest ledger week';
    END IF;
    SELECT COALESCE(SUM(amount),0) INTO NEW.opening_balance FROM settlement_transactions
        WHERE technician_account_id = NEW.technician_account_id AND created_at < NEW.period_start;
    SELECT COALESCE(SUM(amount) FILTER (WHERE transaction_type = 0),0),
           COALESCE(SUM(amount) FILTER (WHERE transaction_type = 1),0),
           COALESCE(SUM(amount) FILTER (WHERE transaction_type = 2),0),
           COALESCE(SUM(-amount) FILTER (WHERE transaction_type = 3),0),
           COALESCE(SUM(amount) FILTER (WHERE transaction_type = 4),0),
           NEW.opening_balance + COALESCE(SUM(amount),0)
    INTO NEW.total_cash_settlement,NEW.total_online_earning,NEW.total_topup,
         NEW.total_withdrawal,NEW.total_adjustment,NEW.closing_balance
    FROM settlement_transactions WHERE technician_account_id = NEW.technician_account_id
        AND created_at >= NEW.period_start AND created_at < NEW.period_end;
    NEW.debt_amount := GREATEST(0::numeric, -NEW.closing_balance - prior_remaining);
    NEW.finalized_at := CURRENT_TIMESTAMP;
    NEW.due_at := CASE WHEN NEW.debt_amount > 0 THEN
        ((NEW.finalized_at AT TIME ZONE 'Asia/Ho_Chi_Minh') + make_interval(days => grace_days)) AT TIME ZONE 'Asia/Ho_Chi_Minh'
        ELSE NULL END;
    NEW.updated_at := CURRENT_TIMESTAMP;
    NEW.status := 1;
    NEW.settled_at := NULL;
    RETURN NEW;
END;
$$;
COMMENT ON COLUMN settlements.due_at IS 'For a weekly period that creates new technician debt, due_at is fixed at 3 calendar days after finalized_at in the CoolCare prototype.';
COMMIT;
