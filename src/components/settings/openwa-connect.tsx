'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { AlertTriangle, CheckCircle2, Loader2, QrCode, Smartphone, Unplug } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import { Checkbox } from '@/components/ui/checkbox';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { cn } from '@/lib/utils';
import type { OpenwaStatus, WhatsAppChannel, WhatsAppConfig } from '@/types';

/** How often the QR screen asks for a fresh QR / status (brief: 3 s). */
const QR_POLL_MS = 3000;

/** Statuses where no QR will come without the user acting first. */
const STOPPED: ReadonlySet<OpenwaStatus> = new Set<OpenwaStatus>([
  'ready',
  'disconnected',
  'failed',
  'restricted',
  'action_required',
]);

const STATUS_TONE: Record<OpenwaStatus, string> = {
  created: 'border-border text-muted-foreground',
  initializing: 'border-border text-muted-foreground',
  qr_ready: 'border-primary/40 text-primary',
  authenticating: 'border-primary/40 text-primary',
  ready: 'border-emerald-600/40 text-emerald-400',
  action_required: 'border-amber-600/40 text-amber-400',
  disconnected: 'border-amber-600/40 text-amber-400',
  failed: 'border-red-600/40 text-red-400',
  restricted: 'border-red-600/40 text-red-400',
};

async function readJson(res: Response): Promise<Record<string, unknown>> {
  return (await res.json().catch(() => ({}))) as Record<string, unknown>;
}

// ------------------------------------------------------------ channel picker

export function WhatsAppChannelPicker({
  value,
  onChange,
}: {
  value: WhatsAppChannel;
  onChange: (next: WhatsAppChannel) => void;
}) {
  const t = useTranslations('Settings.whatsapp.openwa');
  const options: { id: WhatsAppChannel; title: string; desc: string; icon: typeof QrCode }[] = [
    { id: 'openwa', title: t('channelOpenwa'), desc: t('channelOpenwaDesc'), icon: QrCode },
    { id: 'meta', title: t('channelMeta'), desc: t('channelMetaDesc'), icon: Smartphone },
  ];
  return (
    <div className="mb-6 space-y-2">
      <p className="text-sm font-medium text-foreground">{t('channelLabel')}</p>
      <div className="grid gap-3 sm:grid-cols-2" role="radiogroup" aria-label={t('channelLabel')}>
        {options.map((opt) => {
          const selected = value === opt.id;
          const Icon = opt.icon;
          return (
            <button
              key={opt.id}
              type="button"
              role="radio"
              aria-checked={selected}
              onClick={() => onChange(opt.id)}
              className={cn(
                'flex items-start gap-3 rounded-lg border p-3 text-left transition-colors',
                selected ? 'border-primary bg-primary/5' : 'border-border hover:bg-muted/50',
              )}
            >
              <Icon className={cn('mt-0.5 size-5 shrink-0', selected ? 'text-primary' : 'text-muted-foreground')} />
              <span className="min-w-0">
                <span className="block text-sm font-medium text-foreground">{opt.title}</span>
                <span className="block text-xs text-muted-foreground">{opt.desc}</span>
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

// ------------------------------------------------------------ connect panel

export function OpenwaConnect({
  config,
  canEdit,
  onChanged,
}: {
  /** The account's config row (any channel), or null when there is none. */
  config: WhatsAppConfig | null;
  /** Admin-only actions (connect, pairing code, disconnect). */
  canEdit: boolean;
  /** Reload the config row after a connect / pair / disconnect. */
  onChanged: () => void;
}) {
  const t = useTranslations('Settings.whatsapp.openwa');

  const hasSession = config?.channel === 'openwa' && !!config.openwa_session_id;
  const hasMetaCredentials = config?.channel !== 'openwa' && !!config?.phone_number_id;
  const [status, setStatus] = useState<OpenwaStatus | null>(
    hasSession ? (config?.openwa_status ?? 'created') : null,
  );
  const [qr, setQr] = useState<string | null>(null);
  const [phone, setPhone] = useState<string | null>(config?.openwa_phone ?? null);
  const [accepted, setAccepted] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [mode, setMode] = useState<'qr' | 'code'>('qr');
  const [pairPhone, setPairPhone] = useState('');
  const [pairCode, setPairCode] = useState<string | null>(null);
  const [requestingCode, setRequestingCode] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const announcedReady = useRef(status === 'ready');
  // The parent passes a fresh callback each render; keep the polling
  // effect independent of it so a re-render never restarts the timer.
  const onChangedRef = useRef(onChanged);
  useEffect(() => {
    onChangedRef.current = onChanged;
  }, [onChanged]);
  const reload = useCallback(() => onChangedRef.current(), []);

  const poll = useCallback(async () => {
    try {
      const res = await fetch('/api/openwa/qr', { cache: 'no-store' });
      const data = await readJson(res);
      if (!res.ok) {
        // 409: the session is gone (disconnected elsewhere) — reload the row.
        if (res.status === 409) reload();
        return;
      }
      setStatus(data.status as OpenwaStatus);
      setQr(typeof data.qr === 'string' ? data.qr : null);
      setPhone(typeof data.phone === 'string' ? data.phone : null);
    } catch {
      // Transient network error: the next tick retries.
    }
  }, [reload]);

  // Poll while a session exists and is still on its way to `ready`.
  const polling = hasSession && canEdit && (status === null || !STOPPED.has(status));
  useEffect(() => {
    if (!polling) return;
    void poll();
    const id = window.setInterval(() => void poll(), QR_POLL_MS);
    return () => window.clearInterval(id);
  }, [polling, poll]);

  useEffect(() => {
    if (status === 'ready' && !announcedReady.current) {
      announcedReady.current = true;
      toast.success(t('connectedToast'));
      // Pick up the number stored by the session.authenticated webhook.
      reload();
    }
  }, [status, t, reload]);

  async function handleConnect() {
    setConnecting(true);
    try {
      const res = await fetch('/api/openwa/connect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ acceptRisk: true }),
      });
      const data = await readJson(res);
      if (!res.ok) throw new Error(typeof data.error === 'string' ? data.error : t('connectFailed'));
      onChanged();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('connectFailed'));
    } finally {
      setConnecting(false);
    }
  }

  async function handlePairingCode() {
    setRequestingCode(true);
    setPairCode(null);
    try {
      const res = await fetch('/api/openwa/pairing-code', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone: pairPhone }),
      });
      const data = await readJson(res);
      if (!res.ok || typeof data.code !== 'string') {
        throw new Error(typeof data.error === 'string' ? data.error : t('pairingFailed'));
      }
      setPairCode(data.code);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('pairingFailed'));
    } finally {
      setRequestingCode(false);
    }
  }

  async function handleDisconnect() {
    setDisconnecting(true);
    try {
      const res = await fetch('/api/openwa/disconnect', { method: 'POST' });
      const data = await readJson(res);
      if (!res.ok) throw new Error(typeof data.error === 'string' ? data.error : t('disconnectFailed'));
      toast.success(t('disconnectedToast'));
      setConfirmOpen(false);
      onChanged();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('disconnectFailed'));
    } finally {
      setDisconnecting(false);
    }
  }

  // ---- No session yet: ban-risk notice + required tick.
  if (!hasSession) {
    return (
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-foreground">
            <AlertTriangle className="size-5 text-amber-400" />
            {t('riskTitle')}
          </CardTitle>
          <CardDescription className="text-muted-foreground">{t('riskIntro')}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <ul className="list-disc space-y-1.5 pl-5 text-sm text-muted-foreground">
            <li>{t('riskDedicated')}</li>
            <li>{t('riskAppeal')}</li>
            <li>{t('riskRegulated')}</li>
            <li>{t('riskWarmup')}</li>
            <li>{t('riskNoColdBlasts')}</li>
          </ul>
          {/* Before the tick: connecting wipes a saved Meta config (spec 5.2). */}
          <div className="space-y-1.5 rounded border border-amber-900/40 bg-amber-950/20 px-3 py-2 text-xs text-amber-300">
            {hasMetaCredentials && <p>{t('metaCredsWarning')}</p>}
            <p>{t('switchBackHint')}</p>
          </div>
          <label className="flex cursor-pointer items-start gap-2.5">
            <Checkbox
              checked={accepted}
              onCheckedChange={(checked) => setAccepted(checked === true)}
              disabled={!canEdit}
              className="mt-0.5"
            />
            <span className="text-sm text-foreground">{t('riskAccept')}</span>
          </label>
          <Button onClick={handleConnect} disabled={!accepted || connecting || !canEdit}>
            {connecting ? <Loader2 className="size-4 animate-spin" /> : <QrCode className="size-4" />}
            {connecting ? t('connecting') : t('connect')}
          </Button>
          {!canEdit && <p className="text-xs text-muted-foreground">{t('adminOnly')}</p>}
        </CardContent>
      </Card>
    );
  }

  const current: OpenwaStatus = status ?? 'created';
  const isReady = current === 'ready';
  const needsRestart = current === 'disconnected' || current === 'failed' || current === 'action_required';
  const qrImage = qr && qr.startsWith('data:image/') ? qr : null;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2 text-foreground">
          {isReady ? <CheckCircle2 className="size-5 text-emerald-400" /> : <QrCode className="size-5 text-primary" />}
          {t('title')}
          <Badge variant="outline" className={cn('ml-1 text-xs', STATUS_TONE[current])}>
            {t(`status.${current}`)}
          </Badge>
        </CardTitle>
        <CardDescription className="text-muted-foreground">{t('description')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-5">
        <div className="text-sm">
          <span className="text-muted-foreground">{t('connectedNumber')}: </span>
          <span className="font-medium text-foreground">
            {phone ? `+${phone}` : isReady ? t('numberPending') : t('notPairedYet')}
          </span>
        </div>

        {current === 'restricted' && (
          <p className="rounded border border-red-900/40 bg-red-950/20 px-3 py-2 text-xs text-red-300">
            {t('restrictedHelp')}
          </p>
        )}

        {needsRestart && canEdit && (
          <div className="space-y-2">
            <p className="text-xs text-muted-foreground">{t('restartHelp')}</p>
            <Button variant="outline" onClick={handleConnect} disabled={connecting}>
              {connecting && <Loader2 className="size-4 animate-spin" />}
              {t('restart')}
            </Button>
          </div>
        )}

        {!isReady && !needsRestart && current !== 'restricted' && canEdit && (
          <div className="space-y-3">
            {mode === 'qr' ? (
              <>
                <p className="text-sm text-muted-foreground">{t('scanHelp')}</p>
                <div className="flex size-64 items-center justify-center rounded-lg border border-border bg-white p-2">
                  {qrImage ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={qrImage} alt={t('qrAlt')} className="size-full object-contain" />
                  ) : (
                    <span className="flex flex-col items-center gap-2 text-xs text-neutral-500">
                      <Loader2 className="size-5 animate-spin" />
                      {t('waitingQr')}
                    </span>
                  )}
                </div>
                <Button variant="link" className="h-auto px-0" onClick={() => setMode('code')}>
                  {t('usePairingCode')}
                </Button>
              </>
            ) : (
              <>
                <div className="max-w-sm space-y-2">
                  <Label htmlFor="openwa-pair-phone" className="text-muted-foreground">
                    {t('pairingPhoneLabel')}
                  </Label>
                  <div className="flex gap-2">
                    <Input
                      id="openwa-pair-phone"
                      inputMode="tel"
                      placeholder={t('pairingPhonePlaceholder')}
                      value={pairPhone}
                      onChange={(e) => setPairPhone(e.target.value)}
                      className="bg-muted border-border text-foreground"
                    />
                    <Button onClick={handlePairingCode} disabled={requestingCode || !pairPhone.trim()}>
                      {requestingCode && <Loader2 className="size-4 animate-spin" />}
                      {t('getCode')}
                    </Button>
                  </div>
                </div>
                {pairCode && (
                  <div className="space-y-1">
                    <p className="font-mono text-2xl tracking-widest text-foreground">{pairCode}</p>
                    <p className="text-xs text-muted-foreground">{t('pairingHelp')}</p>
                  </div>
                )}
                <Button variant="link" className="h-auto px-0" onClick={() => setMode('qr')}>
                  {t('useQr')}
                </Button>
              </>
            )}
          </div>
        )}

        {canEdit && (
          <div className="space-y-2 border-t border-border pt-4">
            <p className="text-xs text-muted-foreground">{t('switchBackLocked')}</p>
            <Button
              variant="outline"
              onClick={() => setConfirmOpen(true)}
              className="text-red-400 hover:bg-red-950/30 hover:text-red-300"
            >
              <Unplug className="size-4" />
              {t('disconnect')}
            </Button>
          </div>
        )}
      </CardContent>

      <Dialog open={confirmOpen} onOpenChange={(open) => !disconnecting && setConfirmOpen(open)}>
        <DialogContent className="bg-popover border-border sm:max-w-sm">
          <DialogHeader>
            <DialogTitle className="text-popover-foreground">{t('disconnectConfirmTitle')}</DialogTitle>
            <DialogDescription className="text-muted-foreground">{t('disconnectConfirmDesc')}</DialogDescription>
          </DialogHeader>
          <DialogFooter className="bg-popover border-border">
            <Button variant="outline" onClick={() => setConfirmOpen(false)} disabled={disconnecting}>
              {t('cancel')}
            </Button>
            <Button variant="destructive" onClick={handleDisconnect} disabled={disconnecting}>
              {disconnecting && <Loader2 className="size-4 animate-spin" />}
              {t('disconnect')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  );
}
