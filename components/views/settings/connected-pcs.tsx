'use client';

import { useCallback, useEffect, useState } from 'react';
import { Trash2 } from 'lucide-react';
import { Panel } from '@/components/shell/panel';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/dialog';
import { humanError } from '@/components/ui/human-error';
import { useToast } from '@/components/ui/toast';
import { kyivWhen } from '@/components/views/shared/kyiv-time';
import { EXECUTOR_DEVICE_STORAGE_KEY, EXECUTOR_TOKEN_STORAGE_KEY } from '@/lib/chat-discovery/executor-storage';

type Device = { id: string; name: string; createdAt: number; lastSeenAt: number | null };

/**
 * «Підключені ПК»: пристрої з ключем доступу runner (інсталятор видає ключ сам) і «Відключити».
 * Ручне підключення з цієї сторінки прибрано: на Windows ключ отримує інсталятор runner.
 */
export function ConnectedPcsPanel({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const toast = useToast();
  const [devices, setDevices] = useState<Device[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [revoking, setRevoking] = useState<Device | null>(null);

  const load = useCallback(async () => {
    try {
      const response = await fetch('/api/chat-discovery?executorDevices=1', { cache: 'no-store' });
      const body = await response.json() as { devices?: Device[]; error?: string };
      if (!response.ok) throw new Error(body.error || 'Не вдалося завантажити підключені ПК.');
      setDevices(body.devices || []);
      setError('');
    } catch (reason) { setError(humanError(reason, 'Не вдалося завантажити підключені ПК.')); }
  }, []);

  // Список читається лише при відкритті панелі.
  useEffect(() => {
    if (!open) return;
    const timer = setTimeout(() => void load(), 0);
    return () => clearTimeout(timer);
  }, [open, load]);

  async function revoke(device: Device) {
    if (busy) return;
    setBusy(true); setError('');
    try {
      const response = await fetch('/api/chat-discovery', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'revoke-executor', deviceId: device.id }) });
      const payload = await response.json().catch(() => ({})) as { error?: string };
      if (!response.ok) throw new Error(payload.error || 'Не вдалося відключити ПК.');
      if (window.localStorage.getItem(EXECUTOR_DEVICE_STORAGE_KEY) === device.id) {
        window.localStorage.removeItem(EXECUTOR_TOKEN_STORAGE_KEY);
        window.localStorage.removeItem(EXECUTOR_DEVICE_STORAGE_KEY);
      }
      toast.push({ message: `${device.name} відключено.` });
      setRevoking(null);
      await load();
    } catch (reason) { setError(humanError(reason, 'Не вдалося відключити ПК.')); }
    finally { setBusy(false); }
  }

  return (
    <Panel open={open} onOpenChange={onOpenChange} title="Підключені ПК" subtitle="Пристрої, яким runner видав ключ доступу">
      <div className="flex flex-col gap-3">
        <p className="m-0 text-[13px] text-ink-2">Ключ runner отримує сам під час встановлення. Відключений ПК більше не бере задачі; щоб повернути його, запусти інсталятор ще раз.</p>
        {error ? <p role="alert" className="m-0 text-sm text-hot">{error}</p> : null}
        {devices === null && !error ? <p className="m-0 text-sm text-ink-2">Завантажуємо…</p> : null}
        {devices !== null && devices.length === 0 ? <p className="m-0 text-sm text-ink-2">Підключених ПК немає.</p> : null}
        {devices && devices.length > 0 ? (
          <ul className="m-0 flex list-none flex-col gap-2 p-0">
            {devices.map((device) => (
              <li key={device.id} className="flex items-center gap-3 rounded-inner border border-line px-4 py-2.5">
                <div className="min-w-0 flex-1">
                  <p className="m-0 truncate text-sm font-medium">{device.name}</p>
                  <p className="m-0 text-xs text-ink-2">{device.lastSeenAt ? `Був на зв'язку ${kyivWhen(device.lastSeenAt)}` : 'Ще не підключався'}</p>
                </div>
                <Button variant="icon" size="sm" tone="danger" disabled={busy} aria-label={`Відключити ${device.name}`} onClick={() => setRevoking(device)}><Trash2 aria-hidden="true" strokeWidth={1.5} /></Button>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
      <ConfirmDialog
        open={revoking !== null}
        title={`Відключити «${revoking?.name ?? ''}»?`}
        description="Runner на цьому ПК перестане брати задачі, доки його не встановити ще раз."
        confirmLabel="Відключити"
        destructive
        busy={busy}
        onCancel={() => setRevoking(null)}
        onConfirm={() => { if (revoking) void revoke(revoking); }}
      />
    </Panel>
  );
}
