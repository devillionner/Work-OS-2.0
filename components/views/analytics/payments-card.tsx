'use client';

import { useShell } from '@/components/shell/shell-context';
import { emitCommand } from '@/components/shell/command-bus';
import { Button } from '@/components/ui/button';
import { Ghost } from '@/components/ui/ghost';
import { SectionCard } from '@/components/views/shared/card';
import { formatPayDate, formatPayRange, money } from '@/components/views/shared/payments-format';
import { useRemote } from '@/components/views/shared/use-remote';
import type { PaymentRules, PaymentSummary } from '@/lib/payments';

type Payload = { rules: PaymentRules; summary: PaymentSummary };
const METRIC_LABELS = { leads: 'Ліди', bookings: 'Записи', lessons: 'Проведені уроки' } as const;

const hasRules = (rules: PaymentRules) => rules.baseSalaryCents + rules.leadBonusCents + rules.bookingBonusCents + rules.lessonBonusCents > 0;

/** «Виплати» в «Аналітиці»: план, факт і прогноз поточного зарплатного періоду; правила — у «Налаштування → Оплати». */
export function PaymentsCard({ active, refresh, className }: { active: boolean; refresh: number; className?: string }) {
  const { navigate } = useShell();
  // `refresh` — той самий лічильник, що й у решти карток: «Оновити» і зміни з інших пристроїв (live-канал) перечитують і виплати.
  const { data, error } = useRemote<Payload>('/api/payments', { refresh, enabled: active, keepPrevious: true, fallback: 'Не вдалося завантажити виплати.' });

  const openRules = () => {
    emitCommand('settings:section', 'payments');
    navigate('settings');
  };
  const rulesButton = <Button variant="ghost" size="sm" onClick={openRules}>Правила</Button>;
  const summary = data?.summary;

  return (
    <SectionCard className={className} title="Виплати" hint="Поточний зарплатний період, не залежить від вибраного періоду аналітики. Факт рахується з подій Work OS." aside={rulesButton}>
      {error && !data ? (
        <p role="alert" className="m-0 text-sm text-hot">{error}</p>
      ) : !data || !summary ? (
        <Ghost className="h-24 rounded-inner" />
      ) : !hasRules(data.rules) ? (
        <p className="m-0 text-sm text-ink-2">Ставки ще не задані, тож рахувати нічого. Задай зарплату й бонуси в «Налаштування → Оплати».</p>
      ) : (
        <>
          <div className="flex flex-wrap items-baseline justify-between gap-2 text-[13px] text-ink-2">
            <span className="font-mono text-ink">{formatPayRange(summary.salaryRange.from, summary.salaryRange.to)}</span>
            <span>Виплата: <span className="font-mono">{summary.salaryRange.payDate ? formatPayDate(summary.salaryRange.payDate) : '—'}</span></span>
          </div>
          <dl className="m-0 grid grid-cols-3 gap-3">
            <div><dt className="text-xs text-ink-2">План</dt><dd className="m-0 font-mono text-[20px] tracking-[-0.02em]">{money(summary.planCents)}</dd></div>
            <div><dt className="text-xs text-ink-2">Факт на сьогодні</dt><dd className="m-0 font-mono text-[20px] tracking-[-0.02em]">{money(summary.factCents)}</dd></div>
            <div><dt className="text-xs text-ink-2">Прогноз</dt><dd className="m-0 font-mono text-[20px] tracking-[-0.02em]">{money(summary.forecastCents)}</dd></div>
          </dl>
          <p className="m-0 text-xs text-ink-2">{summary.progress.elapsedDays} із {summary.progress.totalDays} днів поточного зарплатного періоду.</p>
          <ul className="m-0 grid list-none grid-cols-1 gap-3 p-0 @2xl:grid-cols-3">
            {summary.metrics.map((item) => (
              <li key={item.metric} className="rounded-inner border border-line p-3">
                <p className="m-0 text-xs text-ink-2">{METRIC_LABELS[item.metric]}</p>
                <p className="m-0 font-mono text-[17px]">{item.actual} / {item.target || '—'}</p>
                <p className="m-0 text-xs text-ink-2">прогноз {item.forecast} · бонус {money(item.actualBonusCents)}</p>
                <p className="m-0 font-mono text-xs text-ink-2">{formatPayRange(item.range.from, item.range.to)}</p>
              </li>
            ))}
          </ul>
        </>
      )}
    </SectionCard>
  );
}
