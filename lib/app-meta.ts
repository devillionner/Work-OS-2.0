export const APP_VERSION = '3.24.6';
export const APP_RELEASE_DATE = '2026-11-28';

// User-facing copy only. Keep each note short and plain; technical details belong in docs and commits.
export const APP_CHANGES = [
  'Viber більше не зупиняється назавжди, коли Windows сама прибирає мову розпізнавання тексту: у меню runner з’являється кнопка «Повернути розпізнавання тексту для Viber», один клік і все.',
  'Після цієї кнопки Windows більше не прибиратиме цю мову: російська додається в список мов з українською розкладкою, нічого в наборі тексту не змінюється.',
  'Інсталятор runner одразу ставить усе так, щоб ця проблема не повторилась після перевстановлення.',
] as const;
