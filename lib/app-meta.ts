export const APP_VERSION = '3.24.19';
export const APP_RELEASE_DATE = '2026-12-01';

// User-facing copy only. Keep each note short and plain; technical details belong in docs and commits.
export const APP_CHANGES = [
  'Viber більше не шумить: runner вимикає йому звук у мікшері Windows після кожної відправки (лише Viber, решта звуків як були).',
  'Під час партії вікно Viber стоїть під усіма вікнами, відправка ≈ 25 с на чат.',
  'Автопост Viber іде й під час гри у вікні без рамки; у повноекранному режимі гри Viber чекає.',
] as const;
