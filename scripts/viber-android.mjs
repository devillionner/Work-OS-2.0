// Автопост у Viber: диспетчер адаптера для runner. Viber працює лише через Viber Desktop на Windows (`platform/viber-desktop.mjs`).
// Гілку Viber в Android (Waydroid) прибрано в 3.24.77 (рішення власника 2026-12-12, варіант Б): на Linux runner публікує лише
// у WhatsApp і Telegram, а Viber там повертає «пропущено» з поясненням. Назва файла й експорти лишились, щоб runner, пробна
// відправка й протокол задач (`viber_android`) не змінювались. Контракт відповіді:
// { status: 'ready'|'sent'|'skipped'|'failed'|'blocked', reason, severity: 'env'|'before'|'after', detail }.

import { runViberDesktop, viberDesktopFingerprint, viberDesktopStatus } from './platform/viber-desktop.mjs';

const desktopEnabled = () => process.platform === 'win32' && process.env.WORK_OS_VIBER_DESKTOP !== '0';

/** «Зупинити» від оператора: Viber Desktop перевіряє `shouldAbort` сам, тут нічого обривати. */
export function cancelViberTask() {}

/** Що робить адаптер зараз (для рядка стану runner): Viber Desktop стан кроку передає через `onStep`. */
export const viberActiveTask = () => null;

/** Короткі пояснення для журналу й значка в треї; повні тексти для оператора живуть на сайті. */
export const VIBER_ENV_REASON_TEXT = {
  viber_unsupported_platform: 'Автопост Viber працює лише на Windows з Viber Desktop',
  viber_desktop_pending: 'Viber Desktop: автопост вимкнений у runner.env (WORK_OS_VIBER_DESKTOP=0)',
  viber_ocr_unavailable: 'Немає розпізнавання тексту з кирилицею для Viber',
  viber_desktop_user_fullscreen: 'Viber чекає: гра в повноекранному режимі (режим «Вікно без рамки» дозволить автопост)',
  viber_desktop_focus_stolen: 'Дії у Viber Desktop забирали активне вікно: автопост на паузі',
  viber_desktop_minimized: 'Вікно Viber Desktop згорнуте',
  viber_desktop_window_missing: 'Не знайдено головне вікно Viber Desktop',
  viber_desktop_helper_error: 'Помічник Viber Desktop не відповів',
  viber_desktop_not_running: 'Viber Desktop не запущений',
  viber_desktop_dialog: 'У Viber Desktop відкрито діалог: закрий його',
  viber_not_responding: 'Viber не відповідає',
  viber_invite_not_opened: 'Viber не відкриває чати за запрошенням',
};

/** Відбиток середовища Viber для пробної відправки (див. `autopost-health.mjs`): лише Viber Desktop, інакше null. */
export async function viberFingerprint() {
  return desktopEnabled() ? viberDesktopFingerprint() : null;
}

/**
 * Дія адаптера Viber: `status`, `post` чи `verify`.
 * @returns {Promise<{ok:boolean,status:string,reason?:string|null,severity?:string,detail?:string,[key:string]:unknown}>}
 */
export async function runViberAndroid(action, payload = {}, { shouldAbort = () => false, onStep = () => {} } = {}) {
  if (process.platform !== 'win32') return { ok: true, status: 'skipped', reason: 'viber_unsupported_platform', severity: 'env' };
  // Viber Desktop (з 3.22.2 увімкнено за замовчуванням; WORK_OS_VIBER_DESKTOP=0 у runner.env вимикає): UIA, Win32-діалог файла й OCR шапки.
  if (desktopEnabled()) return runViberDesktop(action, payload, { shouldAbort, onStep });
  // Вимкнено в runner.env: стан Viber Desktop читаємо лише для підказки в картці, задач платформа не бере.
  const desktop = action === 'status' ? await viberDesktopStatus().catch(() => null) : null;
  const reason = desktop?.reason === 'viber_desktop_not_running' ? 'viber_desktop_not_running' : desktop?.popups?.length ? 'viber_desktop_dialog' : 'viber_desktop_pending';
  return { ok: true, status: 'skipped', reason, severity: 'env' };
}

/** Дані завдання черги → вхід адаптера. */
export function viberPayloadFromTask(task, overrides = {}) {
  return {
    id: task.jobId,
    url: task.target?.expectedLink || '',
    expectedName: task.target?.expectedName || '',
    message: task.material?.text || '',
    media: task.material?.media || null,
    // Правило чату «без фото»: лише текстове повідомлення.
    textOnly: task.material?.textOnly === true,
    ...overrides,
  };
}
