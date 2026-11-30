export const APP_VERSION = '3.24.8';
export const APP_RELEASE_DATE = '2026-11-30';

// User-facing copy only. Keep each note short and plain; technical details belong in docs and commits.
export const APP_CHANGES = [
  'Viber більше не треба запускати вручну: runner сам відкриває Viber Desktop у фоні, згорнутим і без перемикання вікна.',
  'Якщо Viber закрито в трей, runner сам повертає його вікно, а під час роботи тримає його під іншими вікнами, тож грі чи роботі він не заважає.',
  'Якщо Windows прибере мову розпізнавання тексту, runner сам її повертає; вікно дозволу Windows — лише коли без нього ніяк.',
  'Під час паузи картка автопосту пише «Пауза» і час наступної перевірки.',
] as const;
