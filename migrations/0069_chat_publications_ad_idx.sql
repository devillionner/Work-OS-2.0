-- Лічильник «за 30 днів: N публікацій у M чатах» в «Історії» оголошення (варіант Б, docs/proposals/ad-variants.md; рішення власника 2026-12-12).
-- Покривний індекс: запит читає лише публікації цього оголошення за 30 днів, без обходу всіх публікацій власника.
CREATE INDEX IF NOT EXISTS chat_publications_user_ad_date_idx ON chat_publications(user_id, advertisement_id, published_on, chat_id);
