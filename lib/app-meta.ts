export const APP_VERSION = '3.24.20';
export const APP_RELEASE_DATE = '2026-12-01';

// User-facing copy only. Keep each note short and plain; technical details belong in docs and commits.
export const APP_CHANGES = [
  'Viber більше не зупиняється на вікні фото, що лишилось від попереднього чату: runner закриває його без відправки й іде далі.',
  'Viber не шумить: звук вимкнено в мікшері Windows.',
  'Під час партії вікно Viber стоїть під усіма вікнами, автопост іде й під час гри у вікні без рамки.',
] as const;
