export const APP_VERSION = '3.24.14';
export const APP_RELEASE_DATE = '2026-11-30';

// User-facing copy only. Keep each note short and plain; technical details belong in docs and commits.
export const APP_CHANGES = [
  'Viber відправляє швидше: кожен крок усередині Viber тепер займає десяті частки секунди, а не секунду.',
  'Під час партії вікно Viber завжди стоїть за межами екрана, навіть якщо було відкрите, а після неї повертається на місце згорнутим.',
  'Viber більше не зупиняється на кнопці «Show highlight» над стрічкою.',
  'Viber читає назви чатів українською (Tesseract) і запускається сам у фоні.',
] as const;
