export const APP_VERSION = '3.24.27';
export const APP_RELEASE_DATE = '2026-12-05';

// User-facing copy only. Keep each note short and plain; technical details belong in docs and commits.
export const APP_CHANGES = [
  'Кнопка «Запустити runner» з телефону знову піднімає runner: значок у треї запускається через Windows і не зникає.',
  'Ноутбук знову не засинає від батареї під час автопосту (помічник сну запускається як раніше).',
  'Runner оновлюється між чатами навіть посеред партії.',
] as const;
