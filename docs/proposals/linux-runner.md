# Linux-гілка runner — пропозиція (P2 роадмапу)

Статус: **ухвалено варіант Б** (власник, 2026-12-12), зроблено агентом у 3.24.77. Підготовлено агентом 2026-12-12.

## Що це зараз

ПК власника з 2026-11-24 — Windows 11. Linux-гілка лишилась у коді й у пакеті runner, але не використовується (`docs/RUNNER-SETUP.md`). З неї:

| Частина | Файли | Рядків | Чим зачеплена Windows |
|---|---|---|---|
| Viber в Android (Waydroid, adb, Hyprland) | Android-частина `scripts/viber-android.mjs`, `scripts/hyprland-android-windows.mjs`, `work-os-waydroid-show.sh`, `work-os-hide-waydroid-icons.sh` | ≈ 1 500 | `viber-android.mjs` — також диспетчер Viber: на Windows він передає задачу в `platform/viber-desktop.mjs` і тримає спільний стан задачі, скасування й тексти причин. Тож файл не видаляється, а з нього вирізається Android-гілка |
| Трей і діалог на GTK | `work-os-runner-tray.py`, `work-os-runner-dialog.py` | ≈ 730 | ні |
| Запуск, автозапуск, інсталятор Linux | `install-runner.sh`, `install-whatsapp-runner-autostart.sh`, `whatsapp-runner.sh`, `work-os-runner-launch.sh` | ≈ 890 | ні; усі в списку `EXTRA` пакета (`scripts/build-runner-package.mjs`) |
| «Зберегти для перенесення» (входи через хмару) | `scripts/runner-transfer.mjs`, кнопки в `settings/runner-row.tsx`, маршрути `/api/runner/backup`, `/api/runner/transfer` | ≈ 520 + UI | на Windows не працює (входи — свіжим QR); розділ у «Runner на цьому ПК» на Windows уже прихований |
| Тексти причин Waydroid | `components/views/platforms/autopost-reasons.ts` (adb, Waydroid, ADBKeyBoard), `WaydroidWindowLink` у `shell/runner-offline.tsx` | ≈ 20 | показуються лише для причин, які на Windows не виникають |
| Дрібне | `--token-from-clipboard` (`wl-paste`) у runner | ≈ 15 | ні |

Чинне рішення в CLAUDE.md: «Viber — лише Viber Desktop на Windows, без емуляторів Android».

## Варіанти

**А. Лишити як є.** Ціна 0. Пакет runner і далі везе ≈ 3 600 рядків, які на Windows не виконуються, а кожна зміна Viber-диспетчера тягне Android-гілку за собою.

**Б. Прибрати лише Viber в Android (рекомендую).**
- З `viber-android.mjs` вирізати Android-гілку (adb, розбір дерева Android, Waydroid), лишити диспетчер на Viber Desktop; згодом перейменувати файл на `viber.mjs`.
- Видалити `hyprland-android-windows.mjs`, два скрипти Waydroid, тексти причин adb/Waydroid/ADBKeyBoard і `WaydroidWindowLink`.
- Runner на Linux і далі працює для WhatsApp і Telegram, а Viber там чесно відповідає «потрібна Windows із Viber Desktop» (причина `viber_unsupported_platform` уже є).
- Відповідає вже ухваленому рішенню про Viber і прибирає найбільший шматок.

**В. Прибрати всю Linux-гілку.** Б плюс GTK-трей, усі `.sh`, інсталятор Linux, `runner-transfer.mjs` і `--token-from-clipboard`.
- Runner стає лише Windows.
- Збережені копії входів у R2 не видаляються (видалення даних заборонене): маршрути `/api/runner/backup` лишаються, а розділ «Зберегти для перенесення» на Windows і так прихований. Якщо копії треба буде прибрати, це окреме рішення власника.
- Повернути Linux потім — лише з git.

## Рекомендація

Б: прибирає ≈ 1 500 рядків мертвого коду в самому шляху Viber на Windows і спирається на рішення, яке ти вже ухвалив. В варто, лише якщо ти впевнений, що Linux-ПК для runner не буде ніколи. Обидва варіанти — зміна runner: він оновиться сам після розгортання, нічого вручну робити не треба.

## Не перевірено

- Наскрізна робота Viber Desktop після вирізання Android-гілки: перевіряється лише живою партією на твоєму ПК, у сесії з тобою.
