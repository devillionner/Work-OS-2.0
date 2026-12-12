'use client';

import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { getRunnerReadiness, requestRunnerCheck, subscribeLiveMessages, type ReadinessItem, type RunnerReadiness } from '@/lib/live-channel';
import { kyivClock } from '@/components/views/shared/kyiv-time';
import { cn } from '@/lib/utils';

/** Скільки чекати на відповідь runner після «Перевірити ще раз», перш ніж прибрати «Перевіряю». */
const CHECK_WAIT_MS = 20_000;

const DOT: Record<ReadinessItem['state'], string> = { ok: 'bg-ok', problem: 'bg-hot', later: 'bg-warn', unknown: 'bg-ink-3' };

function ItemLine({ item }: { item: ReadinessItem }) {
  return (
    <li className="flex min-w-0 gap-2.5">
      <span aria-hidden="true" className={cn('mt-[7px] size-1.5 shrink-0 rounded-full', DOT[item.state])} />
      <div className="min-w-0">
        <p className="m-0 text-sm"><span className="font-medium">{item.title}</span><span className="text-ink-2">: {item.text}</span></p>
        {item.fix ? <p className="m-0 mt-0.5 text-xs text-ink-2">{item.fix}</p> : null}
      </div>
    </li>
  );
}

/**
 * «Готовність до автопосту» в картці «Runner на цьому ПК» (Windows): ті самі пункти, що друкує install.ps1 -Check, з live-каналу без запитів
 * до бази. Відкриття картки один раз просить runner перевірити ПК (у простої він інакше мовчить); кнопка — ще одна перевірка на вимогу.
 */
export function RunnerReadinessSection({ runnerConnected }: { runnerConnected: boolean | null }) {
  const [readiness, setReadiness] = useState<RunnerReadiness | null>(() => getRunnerReadiness());
  const [checkingSince, setCheckingSince] = useState(0);

  useEffect(() => subscribeLiveMessages((message) => {
    if (message.type === 'hello' || (message.type === 'progress' && message.process === 'runner_readiness')) setReadiness(getRunnerReadiness());
  }), []);
  useEffect(() => { if (runnerConnected) requestRunnerCheck(); }, [runnerConnected]);
  // «Перевіряю» триває, доки не прийшла свіжіша перевірка, але не довше за CHECK_WAIT_MS.
  const checking = checkingSince > 0 && !(readiness && readiness.at >= checkingSince);
  useEffect(() => {
    if (!checking) return;
    const timer = setTimeout(() => setCheckingSince(0), CHECK_WAIT_MS);
    return () => clearTimeout(timer);
  }, [checking]);

  const recheck = () => { if (requestRunnerCheck(true)) setCheckingSince(Date.now()); };
  const problems = readiness?.items.filter((item) => item.state === 'problem') ?? [];
  const later = readiness?.items.filter((item) => item.state === 'later' || item.state === 'unknown') ?? [];
  const fine = readiness?.items.filter((item) => item.state === 'ok') ?? [];
  const summary = !readiness
    ? runnerConnected ? 'Чекаю на перевірку від runner.' : 'Перевірка прийде, щойно runner підключиться.'
    : `${problems.length ? `Потребує уваги: ${problems.length}` : 'Усе потрібне для автопосту на місці'} · перевірено о ${kyivClock(readiness.at)}${runnerConnected ? '' : ', runner зараз не підключений'}.`;

  return (
    <section className="flex min-w-0 flex-col gap-2" aria-label="Готовність до автопосту">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="m-0 text-sm font-medium">Готовність до автопосту</h3>
        <Button variant="outline" size="sm" busy={checking} disabled={runnerConnected !== true || checking} title={runnerConnected === true ? undefined : 'Перевіряє сам runner, тож він має бути підключений'} onClick={recheck}>Перевірити ще раз</Button>
      </div>
      <p className="m-0 text-xs text-ink-2">{summary}</p>
      {problems.length ? <ul className="m-0 flex list-none flex-col gap-2.5 p-0">{problems.map((item) => <ItemLine key={item.key} item={item} />)}</ul> : null}
      {later.length ? <ul className="m-0 flex list-none flex-col gap-2.5 p-0">{later.map((item) => <ItemLine key={item.key} item={item} />)}</ul> : null}
      {fine.length ? <p className="m-0 text-xs text-ink-2">У порядку: {fine.map((item) => item.title).join(', ')}.</p> : null}
    </section>
  );
}
