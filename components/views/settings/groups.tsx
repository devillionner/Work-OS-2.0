'use client';

import { useState } from 'react';
import { useShell } from '@/components/shell/shell-context';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/toggle';
import { useToast } from '@/components/ui/toast';
import { CsvPanel } from '@/components/views/platforms/csv-panel';
import { NamesPanel } from '@/components/views/platforms/names-panel';
import { GoalsPanel } from '@/components/views/shared/goals-panel';
import { APP_VERSION } from '@/lib/app-meta';
import { BackupButton } from './backup-button';
import { ConnectedPcsPanel } from './connected-pcs';
import { DictionariesPanel } from './dictionaries-panel';
import { GoalHistoryPanel } from './goal-history-panel';
import { LeadToolsPanel } from './lead-tools-panel';
import { RestorePanel } from './restore-panel';
import { RunnerRow } from './runner-row';
import { Group, Row } from './ui';
import { humanError } from '@/components/ui/human-error';

const PLATFORMS: ReadonlyArray<[string, string]> = [['telegram', 'Telegram'], ['whatsapp', 'WhatsApp'], ['viber', 'Viber'], ['facebook', 'Facebook']];

export function GoalsGroup() {
  const { snapshot } = useShell();
  const [goalsOpen, setGoalsOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const value = (target: number) => (target ? String(target) : '—');
  const targets = [
    `Оголошення ${value(snapshot.publicationGoal.target)}`,
    `Нові чати ${value(snapshot.chatGoal.target)}`,
    `Відгуки ${value(snapshot.responseGoal.target)}`,
    `Записи ${snapshot.bookingGoal.target} на день, ${snapshot.monthlyBookingGoal} на місяць`,
  ].join(' · ');
  const focus = snapshot.focusDirections.length ? `Фокус: ${snapshot.focusDirections.join(', ')}` : 'Напрямки фокусу ще не обрані.';
  return (
    <Group id="goals" title="Цілі дня" hint="Нова ціль діє від своєї дати й не переписує план минулих днів. Попередні цілі — в «Історії».">
      <Row label="Цілі на день" description={<><span className="block tabular-nums">{targets}</span><span className="block">{focus}</span></>} stacked>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" onClick={() => setGoalsOpen(true)}>Змінити</Button>
          <Button variant="ghost" size="sm" onClick={() => setHistoryOpen(true)}>Історія</Button>
        </div>
      </Row>
      <GoalsPanel open={goalsOpen} onOpenChange={setGoalsOpen} />
      <GoalHistoryPanel open={historyOpen} onOpenChange={setHistoryOpen} />
    </Group>
  );
}

export function PlatformsGroup() {
  const { snapshot, refreshSnapshot } = useShell();
  const toast = useToast();
  const key = snapshot.enabledPlatforms.join('|');
  const [pending, setPending] = useState<{ base: string; value: string[] } | null>(null);
  const [saving, setSaving] = useState(false);
  const enabled = pending && pending.base === key ? pending.value : snapshot.enabledPlatforms;

  const toggle = async (platform: string, on: boolean) => {
    if (saving) return;
    const next = on ? [...enabled, platform] : enabled.filter((item) => item !== platform);
    setPending({ base: key, value: next });
    setSaving(true);
    try {
      const response = await fetch('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ settings: { enabled_platforms: next } }) });
      const body = await response.json().catch(() => ({})) as { error?: string };
      if (!response.ok) throw new Error(body.error || 'Не вдалося зберегти платформи.');
      refreshSnapshot();
    } catch (reason) {
      setPending(null);
      toast.push({ message: humanError(reason, 'Не вдалося зберегти платформи.'), tone: 'hot' });
    } finally {
      setSaving(false);
    }
  };

  return (
    <Group id="platforms" title="Платформи" hint="Вимкнення лише ховає платформу з робочих екранів. Дані та статистика не видаляються.">
      {PLATFORMS.map(([platform, label]) => (
        <Row key={platform} label={label}>
          <Switch aria-label={`Показувати ${label}`} checked={enabled.includes(platform)} disabled={saving} onCheckedChange={(checked) => void toggle(platform, checked)} />
        </Row>
      ))}
    </Group>
  );
}

type ServicePanel = 'names' | 'csv' | 'leads' | 'pcs' | 'dictionaries' | null;

export function ServiceGroup() {
  const { refreshSnapshot, openRelease } = useShell();
  const [panel, setPanel] = useState<ServicePanel>(null);
  const close = () => setPanel(null);
  const toggle = (name: Exclude<ServicePanel, null>) => (open: boolean) => setPanel(open ? name : null);
  return (
    <Group id="service" title="Сервіс">
      <RunnerRow />
      <Row label="Підключені ПК" description="ПК, яким інсталятор runner видав ключ доступу; тут їх можна відключити.">
        <Button variant="outline" size="sm" onClick={() => setPanel('pcs')}>Відкрити</Button>
      </Row>
      <Row label="Резервна копія" description="Переносна копія всіх даних одним файлом: чати, ліди, звіти, матеріали й історія."><BackupButton /></Row>
      <Row label="Перевірка назв чатів" description="Підтягує доступні назви Telegram, WhatsApp, Viber і Facebook; ручні назви без підтвердження не перезаписує.">
        <Button variant="outline" size="sm" onClick={() => setPanel('names')}>Перевірити</Button>
      </Row>
      <Row label="Перенесення чатів" description="CSV переносить поточний стан чатів; повна історія зберігається у резервній копії.">
        <Button variant="outline" size="sm" onClick={() => setPanel('csv')}>CSV</Button>
      </Row>
      <Row label="Ліди і чати" description="Підтягує чат-джерело наявним лідам і позначає ліди із заглушкою NoUserName* як «контакт невідомий»; кожну зміну підтверджуєте ви.">
        <Button variant="outline" size="sm" onClick={() => setPanel('leads')}>Відкрити</Button>
      </Row>
      <Row label="Довідники" description="Напрямки, теги й гілки скриптів Бібліотеки: перейменування, порядок, видалення.">
        <Button variant="outline" size="sm" onClick={() => setPanel('dictionaries')}>Відкрити</Button>
      </Row>
      <Row label="Версія" description={`Work OS ${APP_VERSION}`}>
        <Button variant="outline" size="sm" onClick={openRelease}>Що змінилося</Button>
      </Row>
      <NamesPanel open={panel === 'names'} onClose={close} onChanged={refreshSnapshot} />
      <CsvPanel open={panel === 'csv'} onClose={close} onImported={refreshSnapshot} />
      <LeadToolsPanel open={panel === 'leads'} onClose={close} />
      <ConnectedPcsPanel open={panel === 'pcs'} onOpenChange={toggle('pcs')} />
      <DictionariesPanel open={panel === 'dictionaries'} onOpenChange={toggle('dictionaries')} />
    </Group>
  );
}

export function DangerGroup() {
  const [open, setOpen] = useState(false);
  return (
    <Group id="danger" title="Небезпечні дії" tone="danger" note="Змінюють робочі дані. Кожна вимагає окремого підтвердження.">
      <Row label="Відновлення з резервної копії" description="Повертає лише відсутні записи з перевіреного файлу; наявні дані не змінюються. Потрібна свіжа контрольна копія й підтвердження.">
        <Button variant="outline" tone="danger" size="sm" onClick={() => setOpen(true)}>Відкрити</Button>
      </Row>
      <RestorePanel open={open} onOpenChange={setOpen} />
    </Group>
  );
}
