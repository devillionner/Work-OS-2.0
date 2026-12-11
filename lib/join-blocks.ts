/**
 * Блоки черги приєднання по 30 (рішення власника 2026-12-11).
 * Чати черги діляться на блоки в порядку додавання. Склад блоку закріплений: розібраний чат (приєднано, очікування,
 * архів) зникає з блоку, і блок меншає, а чати наступного блоку туди не переходять. Нові чати дописуються в останній
 * блок, поки той не набере 30 (рахуються й уже розібрані), потім відкривається новий. Чат, що повернувся в чергу,
 * іде в кінець, як новий. Склад живе в `user_settings` (`join-blocks-v1:<черга>`), спільний для телефона й ПК.
 */
export const JOIN_BLOCK_SIZE = 30;
export const JOIN_BLOCKS_MAX_BYTES = 128 * 1024;
const MAX_BLOCKS = 30;
// id чатів і акаунтів: UUID чи складені ключі старого імпорту (`<user>:tg1`).
const ID = /^[A-Za-z0-9_:.@-]{1,128}$/;

export type JoinBlock = { n: number; at: number; size: number; ids: string[] };
export type JoinBlocks = { seq: number; blocks: JoinBlock[] };

/** Черга: WhatsApp, Viber чи черга одного Telegram-акаунта. */
export function parseJoinBlocksScope(value: unknown): string | null {
  return typeof value === 'string' && /^(whatsapp|viber|telegram:[A-Za-z0-9_:.@-]{1,128})$/.test(value) ? value : null;
}

export const joinBlocksKey = (scope: string) => `join-blocks-v1:${scope}`;

const wholeNumber = (value: unknown, max: number) => typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= max;

export function parseJoinBlocks(value: unknown): JoinBlocks | null {
  if (!value || typeof value !== 'object') return null;
  const input = value as { seq?: unknown; blocks?: unknown };
  if (!wholeNumber(input.seq, 1e9) || !Array.isArray(input.blocks) || input.blocks.length > MAX_BLOCKS) return null;
  const seen = new Set<string>();
  const blocks: JoinBlock[] = [];
  for (const raw of input.blocks) {
    const block = raw as Partial<JoinBlock> | null;
    if (!block || !wholeNumber(block.n, 1e9) || !wholeNumber(block.at, 1e11) || !wholeNumber(block.size, JOIN_BLOCK_SIZE) || !Array.isArray(block.ids)) return null;
    if (block.ids.length > (block.size as number)) return null;
    for (const id of block.ids) {
      if (typeof id !== 'string' || !ID.test(id) || seen.has(id)) return null;
      seen.add(id);
    }
    blocks.push({ n: block.n as number, at: block.at as number, size: block.size as number, ids: [...block.ids] });
  }
  return { seq: input.seq as number, blocks };
}

/**
 * Новий склад блоків для черги `queueIds` (у порядку додавання).
 * `complete` — завантажено всю чергу: лише тоді чати, яких у черзі вже немає, вибувають із блоків (інакше не
 * завантажений чат вважався б розібраним). Блок, з якого вибули всі чати, зникає.
 */
export function planJoinBlocks(stored: JoinBlocks | null, queueIds: readonly string[], options: { complete: boolean; now: number }): JoinBlocks {
  const present = new Set(queueIds);
  let blocks = (stored?.blocks ?? []).map((block) => ({ ...block, ids: options.complete ? block.ids.filter((id) => present.has(id)) : [...block.ids] }));
  if (options.complete) blocks = blocks.filter((block) => block.ids.length > 0);
  const assigned = new Set(blocks.flatMap((block) => block.ids));
  let seq = stored?.seq ?? 0;
  for (const id of queueIds) {
    if (assigned.has(id) || !ID.test(id)) continue;
    let last = blocks[blocks.length - 1];
    if (!last || last.size >= JOIN_BLOCK_SIZE) {
      if (blocks.length >= MAX_BLOCKS) break;
      seq += 1;
      last = { n: seq, at: options.now, size: 0, ids: [] };
      blocks.push(last);
    }
    last.ids.push(id);
    last.size += 1;
    assigned.add(id);
  }
  return { seq, blocks };
}

export const sameJoinBlocks = (a: JoinBlocks | null, b: JoinBlocks | null) => JSON.stringify(a) === JSON.stringify(b);
