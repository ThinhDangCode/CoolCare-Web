-- Align stored due dates for periods finalized before the rule was corrected.
-- This deliberately stops if the change would alter a currently overdue period.
BEGIN;
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM settlements
    WHERE finalized_at IS NOT NULL AND debt_amount > 0
      AND due_at <= CURRENT_TIMESTAMP
      AND (((finalized_at AT TIME ZONE 'Asia/Ho_Chi_Minh') + INTERVAL '3 days')
            AT TIME ZONE 'Asia/Ho_Chi_Minh') > CURRENT_TIMESTAMP
  ) THEN
    RAISE EXCEPTION 'Backfill would change a current overdue deadline; review manually';
  END IF;
END;
$$;

ALTER TABLE settlements DISABLE TRIGGER trg_finalize_weekly_settlement;
UPDATE settlements
SET due_at = (((finalized_at AT TIME ZONE 'Asia/Ho_Chi_Minh') + INTERVAL '3 days')
                AT TIME ZONE 'Asia/Ho_Chi_Minh'),
    updated_at = CURRENT_TIMESTAMP
WHERE finalized_at IS NOT NULL AND debt_amount > 0
  AND due_at IS DISTINCT FROM
    (((finalized_at AT TIME ZONE 'Asia/Ho_Chi_Minh') + INTERVAL '3 days')
      AT TIME ZONE 'Asia/Ho_Chi_Minh');
ALTER TABLE settlements ENABLE TRIGGER trg_finalize_weekly_settlement;
COMMIT;
