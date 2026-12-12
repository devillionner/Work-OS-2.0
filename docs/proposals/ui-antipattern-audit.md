# Аудит фронтенду на анти-патерни (2026-12-12)

Охоплення: `components/`, `app/` (без `app/api/`). Версію, `APP_CHANGES`, `package.json`, `DECISIONS.md` не чіпано.

## Виправлено

| Файл:рядок | Що змінено |
|---|---|
| `components/views/settings/runner-row.tsx:87,93,100` | `error.message` → `humanError(error, '…')` |
| `components/views/library/pool-section.tsx:20` | `reason.message` → `humanError` |
| `components/views/platforms/pool-panel.tsx:117` | `reason.message` → `humanError` |
| `components/views/leads/custom-reminders.tsx:83` | `reason.message` → `humanError` |
| `components/views/platforms/library-ads.tsx:34,61` | `error.message` → `humanError` |
| `components/views/platforms/telegram-autopost-card.tsx:196` | `error.message` → `humanError` |

Чому: сирий `message` винятку (наприклад «Failed to fetch» від `TypeError`) потрапляв у Toast чи рядок помилки. `humanError` (`components/ui/human-error.ts`) пропускає лише українські тексти, решту замінює на запасний підпис. Поведінка інакша лише у випадку англійського винятку.

## Перевірено й чисто

- Знаки оклику в текстах UI, емодзі, `console.log`, TODO/FIXME, lorem ipsum, «Скоро буде»: не знайдено.
- `font-bold/extrabold/black` і вага > 600: не знайдено.
- Tailwind-палітрові кольори (`text-white`, `slate-*` тощо): не знайдено.
- `uppercase/capitalize`, КАПС кирилицею: не знайдено.
- Захардкоджені hex/rgb: лише дозволені винятки (`layout.tsx`, `manifest.ts`, `atmosphere-light.tsx`).
- `tabular-nums`: задано глобально на `body` в `app/globals.css:61`.

## На рішення власника (не виправлено)

1. `app/audit-access/route.ts:77` — тимчасова сторінка входу з вбудованим CSS: hex-кольори, `rgba`, радіуси, `font-weight:700/750`, англійські «Audit access». Це окремий HTML поза системою токенів. Пропозиція: або видалити, коли аудит staging завершиться, або перевести на токени.
2. `components/ui/kbd.tsx:5`, `components/ui/toggle.tsx:24` — `rounded-md` (не з шкали радіусів). Пропозиція: `rounded-field` чи pill, залежно від бажаного вигляду; потрібне візуальне рішення.
3. `components/views/today/event-parts.tsx:47,61,62` — `rounded-sm`, `rounded-[3px]`; `centered-timeline.tsx:181` — `rounded-[16px]`; `goals-card.tsx:21` — `rounded-[14px]`; `status-card.tsx:19`, `autopost-day-card.tsx:106`, `event-parts.tsx:103` — `rounded-xl`. Пропозиція: звести до `--radius-inner`/`--radius-field`; зачіпає шкалу «Сьогодні», тому без погодження не чіпано.
4. `components/views/library/script-editor.tsx:10`, `convert-fields-panel.tsx:72`, `leads/tab-scripts.tsx:33,42` — `rounded-[5px]` для чіпів-підстановок. Пропозиція: токен для дрібного радіуса.
5. `components/views/library/image-compress.ts:21` — `fillStyle = '#fff'` для JPEG-канви (функціонально, не стиль UI). Лишити.
6. `components/views/platforms/schedule-tab.tsx:81` — символи `✓`/`○` у тексті, що копіюється. Це не UI, а вміст копії; сумнівно, лишено.
7. `components/ui/human-error.ts:12` — `console.warn` технічної деталі; свідома поведінка, лишено.

## Не перевірено

- Візуально в браузері (390×844, 1440×900) нічого не перевірялося.
- Тести не писалися й не запускалися.
- Пошук — grep-ом; стильові порушення, складені динамічно (рядки, що збираються в коді), могли лишитися непоміченими.

Перевірки перед PR: `npm run lint`, `npm run typecheck`, `npm run build` — пройшли.
