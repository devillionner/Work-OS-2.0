export const APP_VERSION = '3.24.17';
export const APP_RELEASE_DATE = '2026-12-01';

// User-facing copy only. Keep each note short and plain; technical details belong in docs and commits.
export const APP_CHANGES = [
  'Автопост Viber іде й під час гри, якщо гра у режимі «Вікно без рамки»: вікно Viber стоїть за екраном і гру не згортає.',
  'Лише в повноекранному (ексклюзивному) режимі гри Viber чекає, щоб не згорнути її; Telegram і WhatsApp працюють завжди.',
  'Пробна відправка Viber не зупиняється через кнопки Viber біля назви «My Notes» у вікні фото.',
] as const;
