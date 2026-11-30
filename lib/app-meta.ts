export const APP_VERSION = '3.24.7';
export const APP_RELEASE_DATE = '2026-11-30';

// User-facing copy only. Keep each note short and plain; technical details belong in docs and commits.
export const APP_CHANGES = [
  'Якщо Windows прибере мову розпізнавання тексту, runner сам її повертає: додає російську в список мов і просить Windows доставити її без вікна адміністратора.',
  'Вікно дозволу Windows з’являється лише тоді, коли Windows сама не впоралась, і лише після твого кліку в меню runner.',
  'Під час паузи картка автопосту пише «Пауза» і час наступної перевірки, а не «Беру наступний чат».',
] as const;
