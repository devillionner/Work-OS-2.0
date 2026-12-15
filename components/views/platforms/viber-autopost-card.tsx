'use client';

import { useEffect, useState } from 'react';
import { AutopostPanel, type AutopostMaterialProps, type AutopostPlan, type AutopostReadiness } from '@/components/views/platforms/autopost-panel';
import type { AutopostAttentionItem, AutopostDecision, DecideOptions } from '@/components/views/platforms/autopost-attention';
import type { WhatsAppAutopostProgress } from '@/components/views/platforms/autopost-card';
import { autopostReasonText } from '@/components/views/platforms/autopost-reasons';
import { useSharedSource } from '@/components/views/platforms/library-ads';
import { usePoolPreview } from '@/components/views/platforms/use-pool-preview';
import { PoolRow } from '@/components/views/platforms/pool-row';
import { PoolPanel } from '@/components/views/platforms/pool-panel';
import { LivePaceSegment, PaceLine, PaceSegment, secondsPerChat, usePerHour } from '@/components/views/platforms/pace-control';
import type { AutopostPace } from '@/lib/live-channel';

/** Стан Viber на ПК оператора, який runner передає через live-канал (процес, доступність, вікно). */
export type ViberRunnerStatus = { state: 'ready' | 'blocked' | 'busy'; reason: string | null; text: string };

/** Скільки чекаємо першого повідомлення runner про стан, перш ніж казати, що щось не так. */
const STATUS_GRACE_MS = 15_000;

/** Автопублікація у Viber (лише Viber Desktop на Windows): спільна картка автопосту зі станом runner і Viber. */
export function ViberAutopostCard({ material, plan, onLoadPlan, progress, attention, batchNote, status, runnerConnected, pace, busy, onDecide, onDecideMany, onStart, onStop, onReset }: {
  material: AutopostMaterialProps;
  plan: AutopostPlan | null;
  onLoadPlan: () => void;
  progress: WhatsAppAutopostProgress | null;
  attention: AutopostAttentionItem[];
  batchNote: string | null;
  status: ViberRunnerStatus | null;
  runnerConnected: boolean | null;
  pace: AutopostPace | null;
  busy: boolean;
  onDecide: (item: AutopostAttentionItem, decision: AutopostDecision, options?: DecideOptions) => void;
  onDecideMany: (items: AutopostAttentionItem[], decision: AutopostDecision, options?: DecideOptions) => void;
  /** Скільки чатів поставити в партію (null — усі придатні) і які чати прибрано з цього запуску. */
  onStart: (limit: number | null, exclude: string[], perHour: number, texts: Record<string, string>) => void;
  onStop: () => void;
  onReset: () => void;
}) {
  // «Стан з’явиться» лише перші секунди: далі це вже привід перевірити Viber на ПК, а не чекати.
  const [waitedLong, setWaitedLong] = useState(false);
  useEffect(() => {
    if (status || runnerConnected !== true) return;
    const timer = window.setTimeout(() => setWaitedLong(true), STATUS_GRACE_MS);
    return () => window.clearTimeout(timer);
  }, [status, runnerConnected]);

  const [perHour, setPerHour] = usePerHour('viber');
  const sharedSource = useSharedSource(onLoadPlan);
  const poolMode = plan?.source?.mode === 'pool';
  const preview = usePoolPreview(null, plan?.library ? 'viber' : null, poolMode ? 'viber' : null);
  const [poolOpen, setPoolOpen] = useState(false);
  const runnerOffline = runnerConnected === false;
  const blocked = status?.state === 'blocked';
  // Іде партія: runner зайнятий відправкою і про стан Viber окремо не звітує, тож «Viber не відповів» тут було б хибним.
  const running = progress?.running === true;
  const readiness: AutopostReadiness = runnerOffline
    ? { tone: 'hot', text: 'Runner вимкнений. Автопост не працює, поки його не запущено.' }
    : blocked
      ? { tone: 'warn', text: autopostReasonText(status?.reason) }
      : status?.state === 'busy' || (running && status?.state !== 'ready')
        ? { tone: 'ok', text: status?.state === 'busy' && status.text ? status.text : 'Партія виконується: runner надсилає в чати.' }
        : status?.state === 'ready'
          ? { tone: 'ok', text: 'Runner і Viber готові.' }
          : runnerConnected === true && waitedLong
            ? { tone: 'warn', text: 'Runner підключений, але Viber не відповів. Перевір, що Viber на ПК запущений і ти в нього увійшов, або обери «Перезапустити runner» у меню значка біля годинника.' }
            : { tone: 'idle', text: 'Перевіряю Viber на ПК…' };

  return (
    <>
    <AutopostPanel
      platform="viber"
      title="Автопублікація у Viber"
      description={<p className="m-0">Чати з черги «Для публікації» по одному: Work OS відкриває чат за його посиланням-запрошенням у Viber на ПК, перевіряє назву чату, додає фото й текст, надсилає й перевіряє, що повідомлення з’явилось у цьому чаті.</p>}
      plan={plan}
      onLoadPlan={onLoadPlan}
      secondsPerChat={secondsPerChat('viber', perHour)}
      startNote={perHour > 0 ? `${perHour} на годину, з підтвердженням` : undefined}
      paceSlot={<><PaceLine pace={pace} progress={progress} running={progress?.running === true} status={null} noun="відправка" /><LivePaceSegment platform="viber" value={perHour} onChange={setPerHour} running={progress?.running === true} /></>}
      startSlot={<PaceSegment platform="viber" value={perHour} onChange={setPerHour} />}
      readiness={readiness}
      settingsTitle="Налаштування Viber на ПК"
      // Підказка розгортається сама лише тоді, коли runner повідомив про конкретну проблему з Viber; поки стан ще не прийшов
      // чи все готово, вона згорнута.
      settingsOpen={!runnerOffline && blocked}
      settingsHelp={(
        <ol className="m-0 flex flex-col gap-1.5 pl-5">
          <li>На ПК встановлено Viber Desktop, і ти в нього увійшов (QR-код з телефону). Запускати Viber не треба: runner відкриває його сам у фоні, під усіма іншими вікнами, і не забирає фокус, тож грі чи роботі він не заважає.</li>
          <li>Назву чату Work OS перевіряє сам: читає шапку Viber українською й англійською. Усе потрібне для цього runner завантажує сам, у Windows нічого ставити не треба.</li>
          <li>Чати відкриваються лише за посиланням-запрошенням: заблокований чат іде в архів «Забанено», недійсне посилання — «Чат не існує».</li>
          <li>Що піде в чати, обираєш у блоці «Що піде в чати»: оголошення з Бібліотеки (з їхніми фото; вибір спільний з WhatsApp і Telegram) або власний текст і фото, які спільні з WhatsApp. Оголошення без фото йде лише текстом.</li>
        </ol>
      )}
      material={{ ...material, source: { mode: plan?.library ? 'library' : poolMode ? 'pool' : 'own', poolAvailable: plan?.source ? plan.source.poolAvailable : undefined, ownAvailable: true, busy: sharedSource.busy, onChange: sharedSource.change, onOpenPool: () => setPoolOpen(true), library: plan?.library ?? null, onSelectionSaved: onLoadPlan } }}
      topSlot={poolMode ? <PoolRow plan={plan} onOpen={() => setPoolOpen(true)} /> : undefined}
      poolPreview={plan?.library || plan?.pool ? preview : undefined}
      progress={progress}
      attention={attention}
      batchNote={batchNote}
      busy={busy}
      runnerBlocked={runnerOffline}
      onDecide={onDecide}
      onDecideMany={onDecideMany}
      onStart={(limit, exclude) => { onStart(limit, exclude, perHour, preview.overrides); preview.clear(); }}
      onStop={onStop}
      onReset={onReset}
    />
    <PoolPanel open={poolOpen} onOpenChange={setPoolOpen} total={plan?.source?.poolTotal ?? 0} onSaved={onLoadPlan} />
    </>
  );
}
