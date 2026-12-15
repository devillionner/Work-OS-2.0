'use client';

import { Button } from '@/components/ui/button';
import { endingText } from '@/components/views/platforms/pool-types';
import { chatWord, type AutopostPlan } from '@/components/views/platforms/autopost-panel';

/** Рядок пулу оголошень (Telegram, WhatsApp, Viber; облік «вільних сьогодні» окремий для платформи): скільки їх, скільки вільних сьогодні, які напрями закінчуються; «Вставити список» відкриває розбір списку. */
export function PoolRow({ plan, onOpen }: { plan: AutopostPlan | null; onOpen: () => void }) {
  const pool = plan?.pool;
  const waiting = plan?.textWaiting ?? 0;
  const ending = pool ? endingText(pool) : '';
  return (
    <div className="flex flex-col gap-1.5 rounded-inner border border-line px-4 py-3">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <p className="m-0 min-w-0 flex-1 basis-52 text-sm">
          <span className="text-ink-2">Оголошення: </span>
          {pool ? (
            <>пул <span className="tabular-nums text-ink">{pool.total}</span> · вільних сьогодні <span className="tabular-nums text-ink">{pool.free}</span>{ending ? <span className="text-ink-2"> · {ending}</span> : null}</>
          ) : plan ? <span className="text-ink-2">пул порожній: встав список оголошень</span> : <span className="text-ink-2">рахую…</span>}
        </p>
        <Button variant="outline" size="sm" onClick={onOpen}>{pool ? 'Оновити список' : 'Вставити список'}</Button>
      </div>
      {pool && pool.free === 0 ? <p className="m-0 text-sm text-warn">Тексти на сьогодні закінчились{waiting ? ` · ${waiting} ${chatWord(waiting)} ${waiting % 10 === 1 && waiting % 100 !== 11 ? 'чекає' : 'чекають'}` : ''}</p> : waiting > 0 ? <p className="m-0 text-xs text-ink-2">Вільних текстів на сьогодні менше, ніж чатів: {waiting} {chatWord(waiting)} {waiting % 10 === 1 && waiting % 100 !== 11 ? 'чекає' : 'чекають'} на завтра.</p> : null}
    </div>
  );
}
