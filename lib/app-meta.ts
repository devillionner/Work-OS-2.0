export const APP_VERSION = '3.24.28';
export const APP_RELEASE_DATE = '2026-12-07';

// User-facing copy only. Keep each note short and plain; technical details belong in docs and commits.
export const APP_CHANGES = [
  'Поки йде автопост, екран ноутбука сам не гасне, тож Windows більше не присипляє ноутбук посеред партії.',
  'Інсталятор runner перевіряє Smart App Control і підказує його вимкнути: він блокує керування Viber.',
  'Кнопка «Запустити runner» з телефону знову піднімає runner.',
] as const;
