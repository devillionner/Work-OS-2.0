export const APP_VERSION = '3.24.35';
export const APP_RELEASE_DATE = '2026-12-10';

// User-facing copy only. Keep each note short and plain; technical details belong in docs and commits.
export const APP_CHANGES = [
  '«Нові чати»: партія зменшується в міру розбору — «лишилось 3 з 5», порожня партія зникає, чати з наступної не підтягуються.',
  'Після «+» чи архіву рядок зникає одразу, а наступні плавно під’їжджають, без паузи на відповідь сервера.',
  '«Приєднано N із 5» рахує лише сьогоднішні приєднання й стоїть під заголовком «Черга приєднання».',
] as const;
