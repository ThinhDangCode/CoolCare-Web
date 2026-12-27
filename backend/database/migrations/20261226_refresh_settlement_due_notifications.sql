-- Correct the stored due-date text in settlement notifications after the due_at backfill.
BEGIN;
UPDATE notifications n
SET message = overlay(
  n.message
  placing to_char(s.due_at AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD HH24:MI')
  from strpos(n.message, 'Hạn trả: ') + length('Hạn trả: ')
  for 16
)
FROM settlements s
WHERE n.reference_type = 'SETTLEMENT'
  AND n.reference_id = s.id::text
  AND s.debt_amount > 0
  AND n.message ~ 'Hạn trả: [0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}'
  AND n.message NOT LIKE '%' ||
    to_char(s.due_at AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD HH24:MI') || '%';
COMMIT;
