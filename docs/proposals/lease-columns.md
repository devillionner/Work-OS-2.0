# Лізові колонки — пропозиція (P2 роадмапу)

Статус: **рішення власника.** Нічого не змінено: ні коду, ні міграцій. Підготовлено агентом 2026-12-12.

## Що насправді з колонками

Перевірено пошуком по `lib/`, `workers/`, `app/`, `scripts/` і EXPLAIN QUERY PLAN на схемі з усіх міграцій (`node:sqlite`, 84 запити до цих таблиць).

| Колонка / індекс | Хто пише | Хто читає | Висновок |
|---|---|---|---|
| `chat_discovery_candidates.executor_lease_device_id`, `executor_lease_expires_at` | ніхто (лише обнулення в `lib/chat-discovery/executor-auth.ts` при відключенні ПК) | ніхто | мертві |
| індекс `chat_discovery_candidates_executor_lease_idx (user_id, executor_lease_expires_at, updated_at)` | оновлюється з кожним записом кандидата | планувальник бере його для двох запитів лише як «індекс за `user_id`» | мертвий; без нього ці запити йдуть тим самим шляхом через `owner_platform_idx` |
| `whatsapp_autopost_jobs.executor_device_id` | ніхто | ніхто | мертва |
| `whatsapp_autopost_jobs.lease_expires_at` | **пише** `createAutopostVerifyJob` (дія «Перевірити» в «Потребують рішення»): там зберігається момент справжньої відправки | **читає** runner-гілка перевірки (`messenger-automation.ts`, `sinceEpoch`) | **жива**, видаляти не можна |
| індекс `whatsapp_autopost_jobs_executor_lease_idx (user_id, executor_device_id, lease_expires_at)` | оновлюється з кожним записом задачі | жоден запит його не використовує | мертвий |
| `messenger_automation_jobs.executor_device_id`, `lease_expires_at` | задачі «My Notes» Viber | там же | живі, поза цією задачею |

Запис у роадмапі «`lease_expires_at` не пишеться новим кодом» неточний: для автопосту колонку перевикористано під час справжньої відправки.

Окремо: обнулення в `executor-auth.ts` (`UPDATE … SET executor_lease_*=NULL WHERE user_id=? AND executor_lease_device_id=?`) щоразу перебирає всіх кандидатів власника, хоч нічого не змінює. Це рідкісна дія («Підключені ПК → Відключити»), тож шкода мала.

Резервна копія (схема 17) цих таблиць не містить: задачі й кандидати тимчасові, тож видалення не зачіпає ні копію, ні відновлення.

## Варіанти

**А. Лишити як є.** Лише виправити запис у роадмапі. Ціна 0, ризик 0. Мертві індекси й далі пишуться з кожною задачею автопосту й кожним кандидатом автопошуку.

**Б. Прибрати лише мертві індекси й обнулення (рекомендую).**
- Міграція з двох рядків: `DROP INDEX IF EXISTS chat_discovery_candidates_executor_lease_idx;` і `DROP INDEX IF EXISTS whatsapp_autopost_jobs_executor_lease_idx;`.
- У `executor-auth.ts` прибрати `UPDATE chat_discovery_candidates …` з відключення ПК.
- Колонки лишаються в схемі (порожні), жодного переписування таблиць.
- Видалення індексу не читає рядків таблиці, тож `rows_read` міграції близький до нуля. Після неї кожен запис задачі автопосту й кандидата пише на один індекс менше (у `whatsapp_autopost_jobs` їх зараз 18, разом з унікальними).
- EXPLAIN до й після: запити до кандидатів переходять з `executor_lease_idx (user_id=?)` на `owner_platform_idx (user_id=?)`, вартість та сама; жоден запит до `whatsapp_autopost_jobs` план не міняє.

**В. Б плюс видалення мертвих колонок.** `ALTER TABLE … DROP COLUMN` для `chat_discovery_candidates.executor_lease_device_id`, `executor_lease_expires_at` і `whatsapp_autopost_jobs.executor_device_id`. SQLite при цьому переписує всю таблицю: `rows_read` і `rows_written` дорівнюють кількості рядків обох таблиць, а за правилами CLAUDE.md потрібна оцінка на копії розміру staging. Користі понад Б майже немає: порожня колонка місця не займає. `lease_expires_at` автопосту лишається в будь-якому разі.

## Рекомендація

Б: мертві індекси коштують записів щодня, а прибрати їх майже безкоштовно й без ризику для даних. В не варте переписування таблиць. Якщо обереш Б, агент зробить PR із міграцією й зміною в `executor-auth.ts`; застосує міграцію, як завжди, `scripts/deploy-staging.mjs` після твого злиття.

## Не перевірено

- Розміри таблиць на staging (віддалені команди агенту заборонені).
- Чи має D1 на staging статистику `ANALYZE`, через яку план міг би відрізнятись від `node:sqlite`.
