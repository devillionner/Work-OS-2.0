'use client';

import { useCallback, useEffect, useState } from 'react';
import { Pause, Play } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { humanError } from '@/components/ui/human-error';
import { useToast } from '@/components/ui/toast';
import { kyivClock } from '@/components/views/shared/kyiv-time';
import { getRunnerPause, subscribeLiveMessages, type RunnerPause } from '@/lib/live-channel';

/**
 * Пауза runner (автопост усіх платформ і автопошук): єдиний стан живе в Durable Object і приходить live-каналом
 * (hello і подія `runner_pause`), тож ні таймерів, ні запитів до бази тут немає.
 */
export function useRunnerPause() {
  const toast = useToast();
  const [pause, setPause] = useState<RunnerPause | null>(() => getRunnerPause());
  const [busy, setBusy] = useState(false);
  useEffect(() => subscribeLiveMessages((message) => {
    if (message.type === 'hello' || message.type === 'runner_pause') setPause(getRunnerPause());
  }), []);
  const send = useCallback(async (paused: boolean) => {
    setBusy(true);
    try {
      const response = await fetch('/api/messenger-automation', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: paused ? 'runner-pause' : 'runner-resume' }) });
      const body = await response.json().catch(() => ({})) as { runnerPaused?: RunnerPause | null; error?: string };
      if (!response.ok) throw new Error(typeof body.error === 'string' ? body.error : 'Не вдалося змінити стан runner.');
      setPause(body.runnerPaused ?? null);
    } catch (error) { toast.push({ message: humanError(error, 'Не вдалося змінити стан runner.') }); }
    finally { setBusy(false); }
  }, [toast]);
  return { pause, busy, toggle: () => void send(!pause) };
}

/** Тиха pill-кнопка «Пауза» / «Відновити роботу» для runner (одна на всі платформи). */
export function RunnerPauseButton({ className }: { className?: string }) {
  const { pause, busy, toggle } = useRunnerPause();
  const Icon = pause ? Play : Pause;
  return (
    <Button variant="outline" size="sm" busy={busy} onClick={toggle} className={className}>
      <Icon aria-hidden="true" strokeWidth={1.5} />
      {pause ? 'Відновити роботу' : 'Пауза'}
    </Button>
  );
}

/** Рядок «Runner на паузі з HH:MM · Відновити» у картках автопосту й автопошуку; поза паузою нічого не показує. */
export function RunnerPauseNotice({ className }: { className?: string }) {
  const { pause, busy, toggle } = useRunnerPause();
  if (!pause) return null;
  return (
    <output className={`m-0 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-warn ${className ?? ''}`}>
      <i aria-hidden="true" className="size-2 shrink-0 rounded-full bg-warn" />
      <span>Runner на паузі з <span className="tabular-nums">{kyivClock(pause.at)}</span></span>
      <button type="button" disabled={busy} onClick={toggle} className="text-ink underline decoration-line-strong underline-offset-4 transition-colors hover:text-ink-2 disabled:opacity-45">Відновити</button>
    </output>
  );
}
