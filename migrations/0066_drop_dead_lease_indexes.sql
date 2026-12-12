-- Мертві індекси лізових колонок (docs/proposals/lease-columns.md, варіант Б, 2026-12-12).
-- Колонки executor_lease_* кандидатів і executor_device_id задач ніхто не пише й не читає, а індекси оновлювались
-- з кожною задачею автопосту й кожним кандидатом. Жоден запит не має INDEXED BY на них; DROP INDEX рядків таблиці не читає.
-- whatsapp_autopost_jobs.lease_expires_at жива (момент справжньої відправки для «Перевірити») — не чіпаємо.
DROP INDEX IF EXISTS chat_discovery_candidates_executor_lease_idx;
DROP INDEX IF EXISTS whatsapp_autopost_jobs_executor_lease_idx;
