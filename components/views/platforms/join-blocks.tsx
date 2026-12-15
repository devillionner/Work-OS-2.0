'use client';

import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { ChevronDown, ClipboardList, Copy } from 'lucide-react';
import { gsap, matchMotion, useGSAP } from '@/components/motion/gsap';
import { Button } from '@/components/ui/button';
import { DashedOutline } from '@/components/ui/dashed-outline';
import { Ghost } from '@/components/ui/ghost';
import { Ring } from '@/components/ui/ring';
import { useToast } from '@/components/ui/toast';
import { KYIV } from '@/components/views/shared/kyiv-time';
import type { Chat } from '@/components/views/platforms/use-platforms';
import { DuplicateRows } from '@/components/views/platforms/duplicate-frame';
import { JOIN_BLOCK_SIZE, parseJoinBlocks, planJoinBlocks, sameJoinBlocks, type JoinBlocks } from '@/lib/join-blocks';

const PARTY = 5;
/** Скільки чатів першого блоку видно повними картками: та сама п'ятірка, з якою працюють до перерви. */
const FULL_ROWS = 5;
/** Запис складу блоків відкладається: «Скасувати» (8 с) встигає повернути чат у його блок, а серія дій — одним записом. */
const SAVE_DELAY_MS = 15_000;

/** Блоки по 5 рядків через порожній рядок: так посилання зручно вставляти партіями. */
export function copyBlocks(lines: readonly string[]): string {
  const blocks: string[] = [];
  for (let index = 0; index < lines.length; index += PARTY) blocks.push(lines.slice(index, index + PARTY).join('\n'));
  return blocks.join('\n\n');
}

const dayMonth = new Intl.DateTimeFormat('uk-UA', { timeZone: KYIV, day: 'numeric', month: 'long' });
const kyivDay = new Intl.DateTimeFormat('en-CA', { timeZone: KYIV, year: 'numeric', month: '2-digit', day: '2-digit' });
/** «сьогодні», «учора» чи «9 грудня» — за Києвом. */
function addedOn(seconds: number, nowMs: number): string {
  const day = kyivDay.format(new Date(seconds * 1000));
  if (day === kyivDay.format(new Date(nowMs))) return 'сьогодні';
  if (day === kyivDay.format(new Date(nowMs - 86_400_000))) return 'учора';
  return dayMonth.format(new Date(seconds * 1000));
}

// Склад блоків за чергою, прочитаний за цю сесію сторінки: повернення в розділ не читає його вдруге.
const storedByScope = new Map<string, JoinBlocks | null>();

/**
 * Склад блоків черги `scope`: читає збережений, дописує нові чати й прибирає розібрані (planJoinBlocks), а зміну
 * зберігає із затримкою. Поки збережений склад не прочитано, повертає `null`; не прочиталось — блоки показуються,
 * але не зберігаються (щоб не затерти склад, якого ми не бачили).
 */
function useJoinBlocks(scope: string, idsKey: string, complete: boolean, nowMs: number) {
  const [stored, setStored] = useState<{ scope: string; value: JoinBlocks | null; readable: boolean } | null>(() => (storedByScope.has(scope) ? { scope, value: storedByScope.get(scope) ?? null, readable: true } : null));
  // Уже прочитаний за цю сесію склад іншої черги береться з пам'яті одразу, без запиту.
  const current = useMemo(() => (stored?.scope === scope ? stored : storedByScope.has(scope) ? { scope, value: storedByScope.get(scope) ?? null, readable: true } : null), [stored, scope]);

  useEffect(() => {
    if (storedByScope.has(scope)) return;
    const controller = new AbortController();
    fetch(`/api/settings?${new URLSearchParams({ joinBlocks: scope })}`, { cache: 'no-store', signal: controller.signal })
      .then(async (response) => {
        const body = await response.json() as { joinBlocks?: unknown };
        if (!response.ok) throw new Error('read');
        const value = body.joinBlocks ? parseJoinBlocks(body.joinBlocks) : null;
        storedByScope.set(scope, value);
        setStored({ scope, value, readable: true });
      })
      .catch(() => { if (!controller.signal.aborted) setStored({ scope, value: null, readable: false }); });
    return () => controller.abort();
  }, [scope]);

  // Новий блок отримує час, коли черга змінилась (clock сторінки), а не кожного рендеру: склад порівнюється за idsKey.
  const nowSeconds = Math.floor(nowMs / 60_000) * 60;
  const plan = useMemo(
    () => (current ? planJoinBlocks(current.value, idsKey ? idsKey.split('|') : [], { complete, now: nowSeconds }) : null),
    [current, idsKey, complete, nowSeconds],
  );

  const pending = useRef<{ scope: string; value: JoinBlocks } | null>(null);
  const timer = useRef(0);
  const flush = useCallback((keepalive = false) => {
    window.clearTimeout(timer.current);
    const next = pending.current;
    pending.current = null;
    if (!next) return;
    storedByScope.set(next.scope, next.value);
    setStored({ scope: next.scope, value: next.value, readable: true });
    void fetch('/api/settings', { method: 'POST', keepalive, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ joinBlocks: { scope: next.scope, value: next.value } }) }).catch(() => {
      // Не збереглось — наступний показ черги порахує склад знову з тим самим результатом для вже відомих чатів.
      storedByScope.delete(next.scope);
    });
  }, []);

  useEffect(() => {
    if (!current?.readable || !plan || sameJoinBlocks(plan, current.value)) return;
    if (pending.current && pending.current.scope !== scope) flush();
    pending.current = { scope, value: plan };
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => flush(), SAVE_DELAY_MS);
  }, [plan, current, scope, flush]);

  useEffect(() => {
    const onHide = () => { if (document.visibilityState === 'hidden') flush(true); };
    const onPageHide = () => flush(true);
    document.addEventListener('visibilitychange', onHide);
    window.addEventListener('pagehide', onPageHide);
    return () => { document.removeEventListener('visibilitychange', onHide); window.removeEventListener('pagehide', onPageHide); flush(true); };
  }, [flush]);

  return plan;
}

type RowExtra = { compact?: number };

type Props = {
  /** `whatsapp`, `viber` чи `telegram:<акаунт>`. */
  scope: string;
  /** Уся черга в порядку додавання (найстаріші першими). */
  chats: Chat[];
  /** Завантажено всю чергу (тоді чати, яких немає, вибувають із блоків). */
  complete: boolean;
  renderRow: (chat: Chat, extra?: RowExtra & { note?: string }) => ReactNode;
  /** Годинник сторінки (мс): «додано сьогодні / учора» і час створення нового блоку. */
  clock: number;
};

/** Черга приєднання блоками по 30: перший блок розгорнутий, решта згорнуті; копіювання — лише свого блоку. */
export function JoinBlocksList({ scope, chats, complete, renderRow, clock }: Props) {
  const toast = useToast();
  const plan = useJoinBlocks(scope, chats.map((chat) => chat.id).join('|'), complete, clock);
  const [toggled, setToggled] = useState<{ scope: string; open: ReadonlyMap<number, boolean> }>({ scope, open: new Map() });
  const openState = toggled.scope === scope ? toggled.open : new Map<number, boolean>();
  const byId = new Map(chats.map((chat) => [chat.id, chat]));
  const blocks = (plan?.blocks ?? []).map((block) => ({ ...block, chats: block.ids.map((id) => byId.get(id)).filter((chat): chat is Chat => Boolean(chat)) })).filter((block) => block.chats.length > 0);
  const inBlocks = new Set(blocks.flatMap((block) => block.chats.map((chat) => chat.id)));
  const outside = plan ? chats.filter((chat) => !inBlocks.has(chat.id)) : [];

  // Блок, з якого щойно вибув останній чат, зникає з коротким підсумком.
  const seen = useRef<{ scope: string; sizes: Map<number, number> }>({ scope, sizes: new Map() });
  useEffect(() => {
    if (!plan) return;
    const sizes = new Map(blocks.map((block) => [block.n, block.chats.length]));
    if (seen.current.scope === scope) {
      const finished = [...seen.current.sizes.keys()].filter((n) => !sizes.has(n));
      if (finished.length === 1 && seen.current.sizes.get(finished[0]) === 1) toast.push({ message: 'Блок розібрано. Далі — наступний.', tone: 'ok' });
    }
    seen.current = { scope, sizes };
  });

  if (!plan) return <div aria-busy="true" className="flex flex-col gap-3">{[0, 1].map((item) => <Ghost key={item} className="h-36 rounded-card" />)}</div>;

  const copy = async (list: Chat[], label: string, named: boolean) => {
    const lines = list.map((chat) => (named ? `${chat.name.trim()} — ${chat.link.trim()}` : chat.link.trim()));
    try {
      await navigator.clipboard.writeText(copyBlocks(lines));
      toast.push({ message: `Скопійовано ${lines.length} з блоку ${label}.` });
    } catch {
      toast.push({ message: 'Не вдалося скопіювати.', tone: 'hot' });
    }
  };

  return (
    <div className="flex flex-col gap-3">
      {blocks.map((block, index) => (
        <BlockCard
          key={block.n}
          id={`join-block:${scope}:${block.n}`}
          number={index + 1}
          added={addedOn(block.at, clock)}
          size={block.size}
          chats={block.chats}
          current={index === 0}
          filling={index === blocks.length - 1 && block.size < JOIN_BLOCK_SIZE}
          open={openState.get(block.n) ?? index === 0}
          onToggle={() => setToggled({ scope, open: new Map(openState).set(block.n, !(openState.get(block.n) ?? index === 0)) })}
          onCopy={(named) => void copy(block.chats, String(index + 1), named)}
          renderRow={renderRow}
        />
      ))}
      {outside.length ? (
        <section aria-label="Поза блоками" className="flex flex-col gap-2">
          <h4 className="m-0 px-1 text-xs font-normal text-ink-2">Поза блоками <span className="font-mono tabular-nums text-ink">{outside.length}</span></h4>
          <ul className="m-0 flex list-none flex-col divide-y divide-line rounded-inner border border-line bg-sunken px-3 py-0.5">
            <DuplicateRows items={outside.map((chat) => ({ value: chat, id: chat.id, dup: chat.dup }))} renderItem={(chat, note) => renderRow(chat, { compact: outside.indexOf(chat) + 1, note })} />
          </ul>
        </section>
      ) : null}
    </div>
  );
}

/** «чат», «чати», «чатів» за числом. */
function chatsWord(n: number): string {
  const tail = n % 100;
  if (tail >= 11 && tail <= 14) return 'чатів';
  const last = n % 10;
  return last === 1 ? 'чат' : last >= 2 && last <= 4 ? 'чати' : 'чатів';
}

function BlockCard({ id, number, added, size, chats, current, filling, open, onToggle, onCopy, renderRow }: {
  id: string; number: number; added: string; size: number; chats: Chat[]; current: boolean; filling: boolean; open: boolean;
  onToggle: () => void; onCopy: (named: boolean) => void; renderRow: Props['renderRow'];
}) {
  const bodyId = useId();
  const titleId = useId();
  const body = useRef<HTMLDivElement>(null);
  const done = Math.max(0, size - chats.length);
  const full = current ? chats.slice(0, FULL_ROWS) : [];
  const compact = chats.slice(full.length);
  const restId = useId();
  // Решта блоку (рядки після карток) за замовчуванням згорнута; стан на блок, лише в пам'яті сесії вкладки.
  const restKey = `join-rest:${id}`;
  const [restOpen, setRestOpen] = useState(() => {
    try { return sessionStorage.getItem(restKey) === '1'; } catch { return false; }
  });
  const toggleRest = () => {
    const next = !restOpen;
    setRestOpen(next);
    try { sessionStorage.setItem(restKey, next ? '1' : '0'); } catch { /* сховище недоступне: стан лише в компоненті */ }
  };

  // Розгортання: короткий fade зі зсувом (transform/opacity), без руху для prefers-reduced-motion.
  useGSAP(() => {
    const node = body.current;
    if (!open || !node) return;
    const mm = matchMotion((reduced) => {
      if (reduced) gsap.fromTo(node, { opacity: 0 }, { opacity: 1, duration: 0.12, ease: 'none', clearProps: 'opacity' });
      else gsap.fromTo(node, { opacity: 0, y: -6 }, { opacity: 1, y: 0, duration: 0.24, ease: 'expo.out', clearProps: 'transform,opacity' });
    });
    return () => mm.revert();
  }, { dependencies: [open] });

  return (
    <section aria-labelledby={titleId} className="glass flex flex-col gap-3 rounded-card p-3 sm:p-4">
      <div className="flex items-center gap-3">
        <Ring id={id} value={done / size} size={44} stroke={4} label={`Розібрано ${done} із ${size}`}>
          <span className="font-mono text-[13px] tabular-nums">{chats.length}</span>
        </Ring>
        <button type="button" aria-expanded={open} aria-controls={bodyId} onClick={onToggle} className="flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-inner text-left outline-none focus-visible:ring-2 focus-visible:ring-line-strong">
          <span className="min-w-0 flex-1">
            <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span id={titleId} className="text-[15px] font-medium">Блок {number}</span>
              {current ? <span className="rounded-full bg-ink/10 px-2 py-0.5 text-[11px] text-ink">зараз</span> : null}
              {filling ? <span className="rounded-full border border-dashed border-line-strong px-2 py-0.5 text-[11px] text-ink-2">набирається</span> : null}
            </span>
            <span className="mt-0.5 block text-xs text-ink-2">
              {added === 'сьогодні' || added === 'учора' ? `додано ${added}` : `з ${added}`} · лишилось <span className="font-mono tabular-nums text-ink">{chats.length}</span>{filling ? <> · вільно <span className="font-mono tabular-nums">{JOIN_BLOCK_SIZE - size}</span></> : <> із <span className="font-mono tabular-nums">{size}</span></>}
            </span>
          </span>
          <ChevronDown aria-hidden="true" strokeWidth={1.5} className={open ? 'size-4 shrink-0 rotate-180 text-ink-2 transition-transform' : 'size-4 shrink-0 text-ink-2 transition-transform'} />
        </button>
      </div>

      <div className="grid grid-cols-2 gap-2 sm:flex">
        <Button variant="outline" size="sm" title={`Скопіювати посилання блоку ${number} партіями по 5`} onClick={() => onCopy(false)}><Copy aria-hidden="true" strokeWidth={1.5} />Посилання</Button>
        <Button variant="ghost" size="sm" title={`Скопіювати назви й посилання блоку ${number} партіями по 5`} onClick={() => onCopy(true)}><DashedOutline /><ClipboardList aria-hidden="true" strokeWidth={1.5} />Назви + посилання</Button>
      </div>

      {open ? (
        <div ref={body} id={bodyId} className="flex flex-col gap-2">
          {full.length ? (
            <ul className="m-0 flex list-none flex-col gap-2 p-0">
              <DuplicateRows items={full.map((chat) => ({ value: chat, id: chat.id, dup: chat.dup }))} renderItem={(chat, note) => renderRow(chat, note ? { note } : undefined)} />
            </ul>
          ) : null}
          {compact.length ? (
            <>
              <button type="button" aria-expanded={restOpen} aria-controls={restId} onClick={toggleRest} className="flex min-h-11 items-center justify-center gap-2 rounded-full px-4 text-sm text-ink-2 outline-none transition-colors hover:bg-ink/5 hover:text-ink focus-visible:ring-2 focus-visible:ring-line-strong">
                {restOpen ? <>Сховати <span className="font-mono tabular-nums">{compact.length}</span> {chatsWord(compact.length)}</> : <>Ще <span className="font-mono tabular-nums">{compact.length}</span> {chatsWord(compact.length)} у блоці</>}
                <ChevronDown aria-hidden="true" strokeWidth={1.5} className={restOpen ? 'size-4 shrink-0 rotate-180 transition-transform' : 'size-4 shrink-0 transition-transform'} />
              </button>
              {restOpen ? (
                <ul id={restId} className="m-0 flex list-none flex-col divide-y divide-line rounded-inner border border-line bg-sunken px-3 py-0.5">
                  <DuplicateRows items={compact.map((chat) => ({ value: chat, id: chat.id, dup: chat.dup }))} renderItem={(chat, note) => renderRow(chat, { compact: full.length + compact.indexOf(chat) + 1, note })} />
                </ul>
              ) : null}
            </>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
