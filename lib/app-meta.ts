export const APP_VERSION = '3.24.18';
export const APP_RELEASE_DATE = '2026-12-01';

// User-facing copy only. Keep each note short and plain; technical details belong in docs and commits.
export const APP_CHANGES = [
  'Viber знову бачить свої відправки: на час партії його вікно стоїть на екрані під усіма вікнами, а не за межами екрана, де Viber не оновлював стрічку.',
  'Автопост Viber іде й під час гри у вікні без рамки: вікно під грою, фокус не забирає.',
  'У повноекранному (ексклюзивному) режимі гри Viber чекає; Telegram і WhatsApp працюють завжди.',
] as const;
