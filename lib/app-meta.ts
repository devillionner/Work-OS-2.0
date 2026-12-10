export const APP_VERSION = '3.24.34';
export const APP_RELEASE_DATE = '2026-12-10';

// User-facing copy only. Keep each note short and plain; technical details belong in docs and commits.
export const APP_CHANGES = [
  '«Нові чати»: після «+» чи архіву рядок зникає одразу, а наступні плавно під’їжджають, без паузи на відповідь сервера.',
  'Можна розбирати чати один за одним без очікування: дії виконуються у фоні по черзі.',
  '«Приєднано N із 5» рахує лише сьогоднішні приєднання й стоїть під заголовком «Черга приєднання».',
] as const;
