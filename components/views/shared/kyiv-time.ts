/**
 * Увесь час у Work OS — за Києвом, на будь-якому пристрої й у будь-якій країні: звіти, нагадування, автопост.
 * Тут спільні форматери, щоб жоден підпис не брав пояс телефона чи ноутбука.
 */
export const KYIV = 'Europe/Kyiv';

const hm = new Intl.DateTimeFormat('uk-UA', { timeZone: KYIV, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const dmhm = new Intl.DateTimeFormat('uk-UA', { timeZone: KYIV, day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

/** «14:05» за Києвом; `ms` — мілісекунди. */
export const kyivClock = (ms: number): string => hm.format(new Date(ms));

/** «12.11 о 14:05» за Києвом; `seconds` — секунди. */
export function kyivWhen(seconds: number): string {
  const parts = Object.fromEntries(dmhm.formatToParts(new Date(seconds * 1000)).map((part) => [part.type, part.value]));
  return `${parts.day}.${parts.month} о ${parts.hour}:${parts.minute}`;
}

/** Зсув поясу (хв від UTC) у момент `ms` для поясу `zone`. */
function offsetMinutes(ms: number, zone?: string): number {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
    .formatToParts(new Date(ms)).map((part) => [part.type, part.value]));
  const asUtc = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour) % 24, Number(parts.minute));
  return Math.round((asUtc - Math.floor(ms / 60000) * 60000) / 60000);
}

/** Пристрій живе не за київським часом (інша країна чи пояс у налаштуваннях): тоді поруч показуємо місцевий час. */
export const deviceDiffersFromKyiv = (ms: number): boolean => offsetMinutes(ms) !== offsetMinutes(ms, KYIV);

/** Місцевий час пристрою «11:05». */
export const localClock = (ms: number): string => new Intl.DateTimeFormat('uk-UA', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(ms));
