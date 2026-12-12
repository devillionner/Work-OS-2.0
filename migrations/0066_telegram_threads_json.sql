-- Автопост Telegram: кілька вибраних гілок форуму в одному чаті.
-- telegram_threads_json: масив [{"id","title"}] вибраних гілок; перша — «гілка за замовчуванням» і дублюється в telegram_thread_id/telegram_thread_title
-- (їх читають гейти плану, злиття дублікатів і runner, тож вони лишаються). NULL — масиву немає: єдина гілка з telegram_thread_id читається
-- як перший елемент у коді, без UPDATE по таблиці. Зміна колонки не чіпає updated_at, як і інші telegram_*.
ALTER TABLE chats ADD COLUMN telegram_threads_json TEXT;
