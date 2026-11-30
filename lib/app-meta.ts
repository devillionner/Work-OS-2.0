export const APP_VERSION = '3.24.12';
export const APP_RELEASE_DATE = '2026-11-30';

// User-facing copy only. Keep each note short and plain; technical details belong in docs and commits.
export const APP_CHANGES = [
  'Під час відправки вікно Viber стоїть за межами екрана: його не видно ні поверх гри, ні під нею, ні на робочому столі.',
  'Вікно лишається за екраном усю партію, а коли відправки закінчились (15 хв без нових), Viber повертається на своє місце згорнутим.',
  'Viber більше не зупиняється на кнопці «Show highlight» над стрічкою: це підказка, а не вікно.',
  'Viber читає назви чатів українською (Tesseract) і запускається сам у фоні.',
] as const;
