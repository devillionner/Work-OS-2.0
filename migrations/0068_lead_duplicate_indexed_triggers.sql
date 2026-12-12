-- Перевірка дубля контакту ліда по індексах (задача 8, docs/proposals/lead-duplicate-trigger.md, варіант Б; рішення власника 2026-12-12).
-- Стара умова ((телефон) OR (Telegram)) одним виразом не бере індекси телефону й Telegram, і тригер обходив усіх лідів власника
-- на кожну зміну контакту. Тепер два окремі EXISTS: leads_user_phone_idx і leads_user_telegram_idx. Повідомлення й поведінка ті самі.
-- Форма для серверного імпорту D1: без CASE … END; у тілі (через нього падала й відкочувалась 0043) — умова в WHEN,
-- тіло — один рядок SELECT RAISE(...). DROP/CREATE TRIGGER рядків таблиці не читає.
DROP TRIGGER IF EXISTS lead_duplicate_insert;
DROP TRIGGER IF EXISTS lead_duplicate_update;
CREATE TRIGGER lead_duplicate_insert BEFORE INSERT ON leads WHEN NEW.managed_at IS NOT NULL AND NEW.duplicate_state='none' AND ((NEW.normalized_phone<>'' AND EXISTS(SELECT 1 FROM leads WHERE user_id=NEW.user_id AND normalized_phone=NEW.normalized_phone)) OR (NEW.normalized_telegram<>'' AND EXISTS(SELECT 1 FROM leads WHERE user_id=NEW.user_id AND normalized_telegram=NEW.normalized_telegram)))
BEGIN
 SELECT RAISE(ABORT,'lead_duplicate_contact');
END;
CREATE TRIGGER lead_duplicate_update BEFORE UPDATE OF normalized_phone,normalized_telegram ON leads WHEN NEW.managed_at IS NOT NULL AND NEW.duplicate_state='none' AND (OLD.normalized_phone<>NEW.normalized_phone OR OLD.normalized_telegram<>NEW.normalized_telegram) AND ((NEW.normalized_phone<>'' AND EXISTS(SELECT 1 FROM leads WHERE user_id=NEW.user_id AND id<>NEW.id AND normalized_phone=NEW.normalized_phone)) OR (NEW.normalized_telegram<>'' AND EXISTS(SELECT 1 FROM leads WHERE user_id=NEW.user_id AND id<>NEW.id AND normalized_telegram=NEW.normalized_telegram)))
BEGIN
 SELECT RAISE(ABORT,'lead_duplicate_contact');
END;
