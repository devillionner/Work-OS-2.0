export const APP_VERSION = '3.24.9';
export const APP_RELEASE_DATE = '2026-11-30';

// User-facing copy only. Keep each note short and plain; technical details belong in docs and commits.
export const APP_CHANGES = [
  'Runner більше не додає російську мову в Windows і не просить її поставити: ні трей, ні інсталятор.',
  'Viber запускається сам у фоні, повертається з трею й стоїть під іншими вікнами, тож грі не заважає.',
  'Під час паузи картка автопосту пише «Пауза» і час наступної перевірки.',
] as const;
