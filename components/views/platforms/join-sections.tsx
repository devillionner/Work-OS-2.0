'use client';

import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { playTriage } from '@/components/views/platforms/triage-flip';
import { ChevronDown, Copy } from 'lucide-react';
import { gsap, matchMotion, useGSAP } from '@/components/motion/gsap';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { useToast } from '@/components/ui/toast';
import type { Chat, JoinSections as JoinCounts } from '@/components/views/platforms/use-platforms';
import { DuplicateRows } from '@/components/views/platforms/duplicate-frame';
import type { TelegramAccount } from '@/components/views/platforms/telegram-accounts';
import { JoinBlocksList, copyBlocks } from '@/components/views/platforms/join-blocks';

const PARTY = 5;
/** Скільки чатів черги видно повними картками: та сама п'ятірка, з якою працюють до перерви. Решта — компактними рядками під згорткою. */
const TOP = 5;
/** Скільки чатів черги акаунта віддає /api/chats (JOIN_QUEUE_MAX): довша черга завантажена не вся. */
const JOIN_QUEUE_LIMIT = 200;

type Props = {
  /** Поточна доба за Києвом: з новим днем партії знову повні (по 5). */
  day: string;
  /** Годинник сторінки (мс) для підписів блоків черги. */
  clock: number;
  /** Черга вибраного акаунта (відібрані кнопкою «+»). */
  candidates: Chat[];
  /** Уже завантажені «Нові чати». */
  pool: Chat[];
  counts: JoinCounts;
  /** Скільки «Нових чатів» усього (за пошуком, якщо він активний). */
  poolTotal: number;
  searching: boolean;
  renderRow: (chat: Chat, section: 'queue' | 'pool', extra?: { note?: string; compact?: number; triage?: boolean }) => ReactNode;
  onShowMore: () => void;
  /** Лічильник приєднань вибраного акаунта й перерва (ті самі дані, що в картці «Telegram-акаунти»). */
  account?: TelegramAccount;
  breakSeconds?: number;
  busy?: boolean;
  onStartBreak?: (accountId: string, minutes: number) => void;
};

type PartyState = { key: string; of: ReadonlyMap<string, number>; size: ReadonlyMap<number, number>; last: number };
const EMPTY_PARTIES: PartyState = { key: '', of: new Map(), size: new Map(), last: 0 };

/** Чистий крок: нові чати пулу дописуються в останню неповну партію чи в наступну; відомі лишаються на місці. */
function assignParties(state: PartyState, key: string, pool: Chat[]): PartyState {
  const base = state.key === key ? state : { ...EMPTY_PARTIES, key };
  const fresh = pool.filter((chat) => !base.of.has(chat.id));
  if (!fresh.length) return base;
  const of = new Map(base.of);
  const size = new Map(base.size);
  let last = base.last;
  for (const chat of fresh) {
    if (!last || (size.get(last) ?? 0) >= PARTY) last += 1;
    of.set(chat.id, last);
    size.set(last, (size.get(last) ?? 0) + 1);
  }
  return { key, of, size, last };
}

const formatDuration = (seconds: number) => `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;

/** Один рядок під заголовком черги: «Приєднано 3 із 5», коли пора — «Почати 10 хв»; під час перерви — її таймер. */
function JoinPace({ account, breakSeconds, busy, onStartBreak }: { account: TelegramAccount; breakSeconds: number; busy: boolean; onStartBreak?: (accountId: string, minutes: number) => void }) {
  const due = account.joinStreak >= account.joinBatchSize;
  return (
    <div className="flex min-h-8 flex-wrap items-center gap-x-3 gap-y-1 text-sm text-ink-2" aria-live="polite">
      {breakSeconds ? (
        <span>Перерва <span className="font-mono tabular-nums text-ink">{formatDuration(breakSeconds)}</span></span>
      ) : (
        <span className={due ? 'text-warn' : undefined}>Приєднано <span className={due ? 'font-mono tabular-nums' : 'font-mono tabular-nums text-ink'}>{account.joinStreak}</span> із <span className={due ? 'font-mono tabular-nums' : 'font-mono tabular-nums text-ink'}>{account.joinBatchSize}</span>{due ? ' · час перерви' : ''}</span>
      )}
      {!breakSeconds && due && onStartBreak ? <Button variant="action" size="sm" disabled={busy} onClick={() => onStartBreak(account.id, account.breakMinutes)}>Почати {account.breakMinutes} хв</Button> : null}
    </div>
  );
}

/**
 * Telegram «Для приєднання» за Prototype Checker: угорі черга потенційного додавання вибраного акаунта (з неї приєднуються),
 * нижче всі нові чати партіями по 5 з кнопкою «+ У чергу». Копіювання черги: лише посилання або назви + посилання.
 */
export function JoinSections({ day, clock, candidates, pool, counts, poolTotal, searching, renderRow, onShowMore, account, breakSeconds = 0, busy = false, onStartBreak }: Props) {
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const restId = useId();
  const restRef = useRef<HTMLDivElement>(null);
  // Черга акаунта блоками по 30 (поза пошуком): склад блоку закріплений, копіювання — лише свого блоку.
  const blocked = !searching && Boolean(account) && candidates.length > 0;
  const top = candidates.slice(0, TOP);
  const rest = candidates.slice(TOP);
  // Під час пошуку решта черги розгорнута сама: знайдений чат не має ховатися під згорткою.
  const restShown = open || searching;
  const newRef = useRef<HTMLElement>(null);
  const [partyState, setPartyState] = useState<PartyState>(EMPTY_PARTIES);
  const poolKey = pool.map((chat) => chat.id).join('|');
  // Після розбору чату решта рядків під'їжджає на місце прибраного.
  useLayoutEffect(() => { playTriage(newRef.current); }, [poolKey]);
  const position = new Map(rest.map((chat, index) => [chat.id, TOP + index + 1]));

  // Розгортання за кнопкою: короткий fade зі зсувом (transform/opacity), без руху для prefers-reduced-motion.
  useGSAP(() => {
    const node = restRef.current;
    if (!open || !node) return;
    const mm = matchMotion((reduced) => {
      if (reduced) gsap.fromTo(node, { opacity: 0 }, { opacity: 1, duration: 0.12, ease: 'none', clearProps: 'opacity' });
      else gsap.fromTo(node, { opacity: 0, y: -6 }, { opacity: 1, y: 0, duration: 0.24, ease: 'expo.out', clearProps: 'transform,opacity' });
    });
    return () => mm.revert();
  }, { dependencies: [open] });

  const copyQueue = async (named: boolean) => {
    const lines = candidates.map((chat) => (named ? `${chat.name.trim()} — ${chat.link.trim()}` : chat.link.trim()));
    try {
      await navigator.clipboard.writeText(copyBlocks(lines));
      toast.push({ message: `Скопійовано ${lines.length}.` });
    } catch {
      toast.push({ message: 'Не вдалося скопіювати.', tone: 'hot' });
    }
  };

  // Партії сталі: чат лишається в партії, куди потрапив при першому показі. Розібраний чат (у чергу чи в архів)
  // зменшує партію 5 → 4 → … → 0, а не підтягує чат із наступної; порожня партія зникає. Нові чати, що прийшли
  // з перечитуванням чи «Показати ще», дозаповнюють лише останню неповну партію. Скидається з новим днем (Київ), при зміні акаунта чи пошуку.
  const partyKey = `${day}|${account?.id ?? ''}|${searching ? 'q' : ''}`;
  // Збережене з попередніх рендерів розподілення доповнюється під час рендеру (дозволений у React патерн «стан із попереднього рендеру»).
  const nextParties = assignParties(partyState, partyKey, pool);
  if (nextParties !== partyState) setPartyState(nextParties);
  const grouped = new Map<number, Chat[]>();
  for (const chat of pool) {
    const number = nextParties.of.get(chat.id) ?? 1;
    grouped.set(number, [...(grouped.get(number) ?? []), chat]);
  }
  const parties = [...grouped.entries()].sort(([a], [b]) => a - b).map(([number, chats]) => ({
    number, chats, size: nextParties.size.get(number) ?? chats.length,
    from: (number - 1) * PARTY + 1, to: (number - 1) * PARTY + (nextParties.size.get(number) ?? chats.length),
  }));
  const remaining = Math.max(0, poolTotal - pool.length);

  return (
    <div className="flex flex-col gap-5">
      <section aria-labelledby="join-queue-title" className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
          <div className="flex items-baseline gap-2">
            <h3 id="join-queue-title" className="m-0 text-[15px] font-medium">Черга приєднання</h3>
            <span className="font-mono text-xs text-ink-2">{candidates.length} з {counts.queue}</span>
          </div>
          {candidates.length && !blocked ? (
            <div className="flex items-center gap-1.5">
              <Button variant="outline" size="sm" title="Скопіювати посилання черги блоками по 5" onClick={() => void copyQueue(false)}><Copy aria-hidden="true" strokeWidth={1.5} />Посилання</Button>
              <Button variant="ghost" size="sm" title="Скопіювати назви й посилання черги блоками по 5" onClick={() => void copyQueue(true)}>Назви + посилання</Button>
            </div>
          ) : null}
        </div>
        {account ? <JoinPace account={account} breakSeconds={breakSeconds} busy={busy} onStartBreak={onStartBreak} /> : null}
        {blocked && account ? (
          <JoinBlocksList scope={`telegram:${account.id}`} chats={candidates} complete={candidates.length >= counts.queue && candidates.length < JOIN_QUEUE_LIMIT} renderRow={(chat, extra) => renderRow(chat, 'queue', extra)} clock={clock} />
        ) : candidates.length ? (
          <>
            {rest.length && !searching ? <h4 className="m-0 px-1 pt-1 text-xs font-normal text-ink-2">Наступні <span className="font-mono tabular-nums text-ink">{top.length}</span></h4> : null}
            <ul className="m-0 flex list-none flex-col gap-2 p-0"><DuplicateRows items={top.map((chat) => ({ value: chat, id: chat.id, dup: chat.dup }))} renderItem={(chat, note) => renderRow(chat, 'queue', note ? { note } : undefined)} /></ul>
            {rest.length ? (
              <>
                {!searching ? (
                  <button type="button" aria-expanded={open} aria-controls={restId} onClick={() => setOpen((value) => !value)} className="group flex min-h-11 w-full items-center gap-2 rounded-inner border border-dashed border-line-strong px-4 text-left text-sm text-ink-2 transition-colors hover:text-ink">
                    <span>Ще в черзі</span>
                    <span className="font-mono tabular-nums text-ink">{rest.length}</span>
                    <span className="ml-auto text-xs text-ink-3">{open ? 'згорнути' : 'розгорнути'}</span>
                    <ChevronDown aria-hidden="true" strokeWidth={1.5} className={open ? 'size-4 shrink-0 rotate-180 transition-transform' : 'size-4 shrink-0 transition-transform'} />
                  </button>
                ) : null}
                {restShown ? (
                  <div ref={restRef} id={restId}>
                    <ul className="m-0 flex list-none flex-col divide-y divide-line rounded-inner border border-line bg-sunken px-3 py-0.5"><DuplicateRows items={rest.map((chat) => ({ value: chat, id: chat.id, dup: chat.dup }))} renderItem={(chat, note) => renderRow(chat, 'queue', { note, compact: position.get(chat.id) })} /></ul>
                  </div>
                ) : null}
              </>
            ) : null}
          </>
        ) : (
          <p className="m-0 rounded-inner border border-dashed border-line-strong px-4 py-4 text-sm text-ink-2">{searching ? 'У черзі нічого не знайдено.' : 'Черга порожня. Відберіть чати кнопкою + у списку нижче.'}</p>
        )}
      </section>

      <section ref={newRef} aria-labelledby="join-new-title" className="flex flex-col gap-2">
        <div className="flex items-baseline gap-2">
          <h3 id="join-new-title" className="m-0 text-[15px] font-medium">Нові чати</h3>
          <span className="font-mono text-xs text-ink-2">{searching ? `${poolTotal} з ${counts.pool}` : counts.pool}</span>
        </div>
        {parties.length ? parties.map((party) => (
          <div key={party.number} className="flex flex-col gap-2">
            <h4 className="m-0 flex items-baseline gap-2 px-1 pt-1 text-xs font-normal text-ink-2"><span className="text-ink">Партія {party.number}</span>{party.chats.length < party.size ? <span>лишилось <span className="font-mono tabular-nums text-ink">{party.chats.length}</span> з <span className="font-mono tabular-nums">{party.size}</span></span> : <span className="font-mono">№ {party.from}–{party.to}</span>}</h4>
            <ul className="m-0 flex list-none flex-col divide-y divide-line rounded-inner border border-line bg-sunken px-3 py-0.5"><DuplicateRows items={party.chats.map((chat) => ({ value: chat, id: chat.id, dup: chat.dup }))} renderItem={(chat, note) => renderRow(chat, 'pool', { note, triage: true })} /></ul>
          </div>
        )) : <EmptyState text={searching ? 'Серед нових чатів нічого не знайдено.' : 'Нових чатів немає. Додай їх кнопкою «Додати чати».'} />}
        {remaining > 0 ? <Button variant="outline" onClick={onShowMore}>Показати ще ({remaining})</Button> : null}
      </section>
    </div>
  );
}
