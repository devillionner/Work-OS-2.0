export const APP_VERSION = '3.24.11';
export const APP_RELEASE_DATE = '2026-11-30';

// User-facing copy only. Keep each note short and plain; technical details belong in docs and commits.
export const APP_CHANGES = [
  'Viber читає назви чатів українською: runner сам ставить розпізнавання тексту Tesseract, без російської мови й без прав адміністратора.',
  'Українські назви з «і», «ї», «є» більше не дають хибного «Не той чат», а справді чужий чат і далі відсіюється.',
  'Runner оновлюється сам, навіть коли партія стоїть на паузі.',
  'Viber запускається сам у фоні й не заважає грі чи роботі.',
] as const;
