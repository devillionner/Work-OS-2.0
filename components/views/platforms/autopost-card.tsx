'use client';

import { useState } from 'react';
import { AutopostPanel, type AutopostMaterialProps, type AutopostPlan, type AutopostReadiness } from '@/components/views/platforms/autopost-panel';
import type { AutopostAttentionItem, AutopostDecision, DecideOptions } from '@/components/views/platforms/autopost-attention';
import type { AutopostBatch } from '@/components/views/platforms/autopost-batch';
import { useSharedSource } from '@/components/views/platforms/library-ads';
import { usePoolPreview } from '@/components/views/platforms/use-pool-preview';
import { PoolRow } from '@/components/views/platforms/pool-row';
import { PoolPanel } from '@/components/views/platforms/pool-panel';
import { LivePaceSegment, PaceLine, PaceSegment, secondsPerChat, usePerHour } from '@/components/views/platforms/pace-control';
import type { AutopostPace, AutopostPlatformStatus } from '@/lib/live-channel';

export type WhatsAppAutopostImage = { fileName: string; contentType: string; sizeBytes: number; sha256: string; updatedAt: number };
export type WhatsAppAutopostSettled = { archived: number; waiting: number; snoozed: number; skipped: number; decision: number; thread?: number };
export type WhatsAppAutopostProgress = { total: number; done: number; pending: number; claimed: number; sent: number; failed: number; cancelled: number; running: boolean; settled?: WhatsAppAutopostSettled; batch?: AutopostBatch | null };

/** Автопублікація у WhatsApp: спільна картка автопосту (`AutopostPanel`) зі станом runner і підказкою про вкладку WhatsApp Web. */
export function AutopostCard({ material, status, pace, busy, plan, onLoadPlan, runnerConnected, progress, attention, batchNote, onDecide, onDecideMany, onStart, onStop, onReset }: {
  material: AutopostMaterialProps;
  /** Пауза автопосту від runner з причиною (WhatsApp Web не готовий); null — паузи немає. */
  status: AutopostPlatformStatus | null;
  pace: AutopostPace | null;
  busy: boolean;
  plan: AutopostPlan | null;
  onLoadPlan: () => void;
  /** null — зв'язок із live-каналом ще не встановлено. */
  runnerConnected: boolean | null;
  progress: WhatsAppAutopostProgress | null;
  attention: AutopostAttentionItem[];
  /** Підсумок останнього запуску партії: скільки чатів поставлено й чому решту пропущено. */
  batchNote: string | null;
  onDecide: (item: AutopostAttentionItem, decision: AutopostDecision, options?: DecideOptions) => void;
  onDecideMany: (items: AutopostAttentionItem[], decision: AutopostDecision, options?: DecideOptions) => void;
  onStart: (limit: number | null, exclude: string[], perHour: number, texts: Record<string, string>) => void;
  onStop: () => void;
  onReset: () => void;
}) {
  const [perHour, setPerHour] = usePerHour('whatsapp');
  const sharedSource = useSharedSource(onLoadPlan);
  const poolMode = plan?.source?.mode === 'pool';
  const preview = usePoolPreview(null, plan?.library ? 'whatsapp' : null, poolMode ? 'whatsapp' : null);
  const [poolOpen, setPoolOpen] = useState(false);
  const readiness: AutopostReadiness = runnerConnected === false
    ? { tone: 'hot', text: 'Runner вимкнений. Автопост не працює, поки його не запущено.' }
    : runnerConnected && status?.state === 'blocked'
      ? { tone: 'warn', text: status.text || 'Автопост WhatsApp на паузі.' }
      : runnerConnected
      ? { tone: 'ok', text: 'Runner підключений.' }
      : { tone: 'idle', text: 'Чекаю на зв’язок із runner на ПК…' };
  return (
    <>
    <AutopostPanel
      platform="whatsapp"
      title="Автопублікація у WhatsApp"
      description={<><p className="m-0">Чати з черги «Для публікації» по одному: Work OS відкриває чат у WhatsApp Web, додає фото з підписом, надсилає й перевіряє, що повідомлення з’явилось. Кожен чат потрапляє в партію один раз на день.</p><p className="m-0">Вкладка WhatsApp Web у браузері runner має бути відкрита й залогінена.</p></>}
      plan={plan}
      onLoadPlan={onLoadPlan}
      secondsPerChat={secondsPerChat('whatsapp', perHour)}
      startNote={perHour > 0 ? `${perHour} на годину, з підтвердженням` : undefined}
      paceSlot={<><PaceLine pace={pace} progress={progress} running={progress?.running === true} status={status} noun="відправка" /><LivePaceSegment platform="whatsapp" value={perHour} onChange={setPerHour} running={progress?.running === true} /></>}
      startSlot={<PaceSegment platform="whatsapp" value={perHour} onChange={setPerHour} />}
      readiness={readiness}
      settingsTitle="Як підготувати автопост WhatsApp"
      settingsHelp={<p className="m-0">Автопост керує вкладкою WhatsApp Web у браузері, до якого підключений runner. Вона має бути відкрита й залогінена в акаунт, з якого публікуєш. Що піде в чати, обираєш у блоці «Що піде в чати»: оголошення з Бібліотеки (вибір спільний з Viber і Telegram) або власні фото й текст (спільні з Viber).</p>}
      material={{ ...material, source: { mode: plan?.library ? 'library' : poolMode ? 'pool' : 'own', poolAvailable: plan?.source ? plan.source.poolAvailable : undefined, ownAvailable: true, busy: sharedSource.busy, onChange: sharedSource.change, onOpenPool: () => setPoolOpen(true), library: plan?.library ?? null, onSelectionSaved: onLoadPlan } }}
      topSlot={poolMode ? <PoolRow plan={plan} onOpen={() => setPoolOpen(true)} /> : undefined}
      poolPreview={plan?.library || plan?.pool ? preview : undefined}
      progress={progress}
      attention={attention}
      batchNote={batchNote}
      busy={busy}
      runnerBlocked={runnerConnected === false}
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
