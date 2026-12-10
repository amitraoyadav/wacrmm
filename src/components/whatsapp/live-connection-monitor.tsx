'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowDownLeft,
  ArrowUpRight,
  Building2,
  CheckCircle2,
  Clock,
  Info,
  Loader2,
  Phone,
  RefreshCw,
  ShieldCheck,
  WifiOff,
  XCircle,
} from 'lucide-react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button, buttonVariants } from '@/components/ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { cn } from '@/lib/utils';
import type {
  ConnectionMonitorState,
  WhatsAppConnectionMonitorSnapshot,
} from '@/lib/whatsapp/connection-monitor';

const AUTO_REFRESH_MS = 60_000;

const DEFAULT_SCOPE_NOTE =
  'Reflects live Meta Graph API connectivity and credential health. Cloud API runs on Meta servers and does not expose mobile phone online/offline status.';

function formatRelativeTime(iso: string | null, nowMs: number): string {
  if (!iso) return 'Never';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return 'Unknown';
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 15) return 'Just now';
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDays = Math.floor(diffHr / 24);
  return `${diffDays}d ago`;
}

function formatExactTime(iso: string | null): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function formatLimitLabel(
  limit: WhatsAppConnectionMonitorSnapshot['limit'],
): string | null {
  if (!limit) return null;
  if (limit.kind === 'unlimited') return 'Unlimited / day';
  return `${limit.perDay.toLocaleString()} / day`;
}

const STATUS_META: Record<
  ConnectionMonitorState,
  {
    label: 'LIVE' | 'OFFLINE' | 'DISCONNECTED';
    badgeClass: string;
    dotClass: string;
    cardAccent: string;
  }
> = {
  LIVE: {
    label: 'LIVE',
    badgeClass:
      'border-emerald-500/40 bg-emerald-500/10 text-emerald-400 font-semibold tracking-wide',
    dotClass: 'bg-emerald-400 animate-pulse',
    cardAccent: 'border-emerald-500/20',
  },
  OFFLINE: {
    label: 'OFFLINE',
    badgeClass:
      'border-amber-500/40 bg-amber-500/10 text-amber-400 font-semibold tracking-wide',
    dotClass: 'bg-amber-400',
    cardAccent: 'border-amber-500/30',
  },
  DISCONNECTED: {
    label: 'DISCONNECTED',
    badgeClass:
      'border-red-500/40 bg-red-500/10 text-red-400 font-semibold tracking-wide',
    dotClass: 'bg-red-400',
    cardAccent: 'border-red-500/30',
  },
};

export interface WhatsAppConnectionMonitorProps {
  /** Optional counter from Settings to trigger an immediate refresh after channel edits. */
  refreshSignal?: number;
  /** Hide the link to WhatsApp Settings when already rendered inside the Settings tab. */
  hideSettingsLink?: boolean;
}

export function WhatsAppConnectionMonitor({
  refreshSignal = 0,
  hideSettingsLink = false,
}: WhatsAppConnectionMonitorProps) {
  const [snapshot, setSnapshot] =
    useState<WhatsAppConnectionMonitorSnapshot | null>(null);
  const [lastSuccessCheckAt, setLastSuccessCheckAt] = useState<string | null>(
    null,
  );
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [clientFetchError, setClientFetchError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const lastCheckedMsRef = useRef<number>(0);
  const inFlightRef = useRef(false);

  const fetchStatus = useCallback(async (manual = false) => {
    if (inFlightRef.current && !manual) return;
    inFlightRef.current = true;
    setRefreshing(true);

    try {
      const res = await fetch('/api/whatsapp/monitor', { cache: 'no-store' });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as {
          error?: string;
        } | null;
        throw new Error(
          body?.error || `Monitor check failed (HTTP ${res.status})`,
        );
      }
      const data = (await res.json()) as WhatsAppConnectionMonitorSnapshot;
      setSnapshot(data);
      setClientFetchError(null);
      if (data.lastSuccessfulHealthCheckAt) {
        setLastSuccessCheckAt(data.lastSuccessfulHealthCheckAt);
      }
      const now = Date.now();
      lastCheckedMsRef.current = now;
      setNowMs(now);
    } catch (err) {
      const message =
        err instanceof Error
          ? err.message
          : 'Unable to reach WACRM WhatsApp monitor endpoint.';
      setClientFetchError(message);
      setNowMs(Date.now());
    } finally {
      inFlightRef.current = false;
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void fetchStatus(false);
  }, [fetchStatus, refreshSignal]);

  useEffect(() => {
    const interval = window.setInterval(() => {
      setNowMs(Date.now());
      if (document.visibilityState === 'visible') {
        void fetchStatus(false);
      }
    }, AUTO_REFRESH_MS);

    const onVisibilityChange = () => {
      if (
        document.visibilityState === 'visible' &&
        Date.now() - lastCheckedMsRef.current >= AUTO_REFRESH_MS
      ) {
        void fetchStatus(false);
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [fetchStatus]);

  const effectiveStatus: ConnectionMonitorState = clientFetchError
    ? 'OFFLINE'
    : (snapshot?.status ?? 'DISCONNECTED');
  const style = STATUS_META[effectiveStatus];

  const displaySuccessCheckAt =
    snapshot?.lastSuccessfulHealthCheckAt ?? lastSuccessCheckAt;
  const effectiveError = clientFetchError ?? snapshot?.errorMessage ?? null;
  const limitLabel = formatLimitLabel(snapshot?.limit ?? null);

  const headingNumber =
    snapshot?.displayPhoneNumber ||
    snapshot?.label ||
    'Primary WhatsApp Channel';

  return (
    <Card className={cn('transition-colors', snapshot && style.cardAccent)}>
      <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <Activity className="size-4 text-primary shrink-0" />
            <CardTitle className="text-base text-foreground">
              WhatsApp Live Connection Monitor
            </CardTitle>
            {!loading && (
              <Badge variant="outline" className={style.badgeClass}>
                <span
                  className={cn('mr-1.5 size-2 rounded-full', style.dotClass)}
                  aria-hidden
                />
                {style.label}
              </Badge>
            )}
            {snapshot?.isPrimary && (
              <Badge
                variant="outline"
                className="border-primary/40 text-primary text-[11px]"
              >
                Primary Production
              </Badge>
            )}
          </div>
          <CardDescription className="text-xs text-muted-foreground">
            Live Meta Cloud API health and webhook activity telemetry ·
            Auto-refreshes every 60s while dashboard is open
          </CardDescription>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {!hideSettingsLink && (
            <Link
              href="/settings?tab=whatsapp"
              className={buttonVariants({ variant: 'ghost', size: 'sm' })}
            >
              Manage Channels
            </Link>
          )}
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void fetchStatus(true)}
            disabled={refreshing}
          >
            {refreshing ? (
              <Loader2 className="size-3.5 animate-spin" />
            ) : (
              <RefreshCw className="size-3.5" />
            )}
            Refresh Status
          </Button>
        </div>
      </CardHeader>

      <CardContent className="space-y-4">
        {loading && !snapshot ? (
          <div className="flex items-center gap-2 py-2 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin" />
            Checking Meta Cloud API connectivity...
          </div>
        ) : (
          <>
            {/* Primary Channel Identity Strip */}
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-muted/25 px-3.5 py-2.5">
              <div className="flex min-w-0 flex-wrap items-center gap-x-5 gap-y-1.5 text-sm">
                <div className="flex items-center gap-2 font-medium text-foreground">
                  <Phone className="size-3.5 text-muted-foreground shrink-0" />
                  <span>{headingNumber}</span>
                  {snapshot?.label &&
                    snapshot.displayPhoneNumber &&
                    snapshot.label !== snapshot.displayPhoneNumber && (
                      <span className="text-xs font-normal text-muted-foreground">
                        ({snapshot.label})
                      </span>
                    )}
                </div>

                <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  <Building2 className="size-3.5 shrink-0" />
                  <span>Verified Business:</span>
                  <span className="font-medium text-foreground">
                    {snapshot?.verifiedName || 'Not available'}
                  </span>
                </div>

                <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  <ShieldCheck className="size-3.5 shrink-0" />
                  <span>Phone Number ID:</span>
                  <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground">
                    {snapshot?.phoneNumberId || 'Not configured'}
                  </code>
                </div>
              </div>

              {snapshot && effectiveStatus === 'LIVE' && (
                <div className="flex items-center gap-2 text-xs">
                  <Badge
                    variant="outline"
                    className={
                      snapshot.quality === 'GREEN'
                        ? 'border-emerald-500/40 text-emerald-400'
                        : snapshot.quality === 'YELLOW'
                          ? 'border-amber-500/40 text-amber-400'
                          : snapshot.quality === 'RED'
                            ? 'border-red-500/40 text-red-400'
                            : 'text-muted-foreground'
                    }
                  >
                    Quality: {snapshot.quality}
                  </Badge>
                  {limitLabel && (
                    <Badge variant="outline" className="text-muted-foreground">
                      Limit: {limitLabel}
                    </Badge>
                  )}
                </div>
              )}
            </div>

            {/* Connection / Token / Unreachable Error Banner */}
            {effectiveError && (
              <Alert
                variant="destructive"
                className={
                  effectiveStatus === 'OFFLINE'
                    ? 'border-amber-500/40 bg-amber-950/30 text-amber-100'
                    : 'border-red-500/40 bg-red-950/30 text-red-100'
                }
              >
                {effectiveStatus === 'OFFLINE' ? (
                  <WifiOff className="size-4 text-amber-400" />
                ) : (
                  <XCircle className="size-4 text-red-400" />
                )}
                <AlertTitle className="text-sm font-semibold">
                  {effectiveStatus === 'OFFLINE'
                    ? 'Meta Cloud API Unreachable or Token Issue'
                    : 'WhatsApp Channel Disconnected'}
                </AlertTitle>
                <AlertDescription className="text-xs opacity-90">
                  {effectiveError}
                </AlertDescription>
              </Alert>
            )}

            {/* Webhook Delivery / Subscription Warning Banner */}
            {!effectiveError && snapshot?.webhookWarning && (
              <Alert className="border-amber-500/40 bg-amber-950/30 text-amber-100">
                <AlertTriangle className="size-4 text-amber-400" />
                <AlertTitle className="text-sm font-semibold text-amber-200">
                  Webhook Attention Recommended
                </AlertTitle>
                <AlertDescription className="text-xs text-amber-100/90">
                  {snapshot.webhookWarning}
                </AlertDescription>
              </Alert>
            )}

            {/* 3 Activity & Health Telemetry Tiles */}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div className="rounded-lg border border-border bg-card/50 p-3">
                <div className="flex items-center justify-between text-xs text-muted-foreground">
                  <span>Last Successful API Health Check</span>
                  {effectiveStatus === 'LIVE' ? (
                    <CheckCircle2 className="size-3.5 text-emerald-400" />
                  ) : (
                    <Clock className="size-3.5 text-muted-foreground" />
                  )}
                </div>
                <p className="mt-1 text-sm font-semibold text-foreground tabular-nums">
                  {displaySuccessCheckAt
                    ? formatRelativeTime(displaySuccessCheckAt, nowMs)
                    : 'No successful check yet'}
                </p>
                <p className="mt-0.5 text-[11px] text-muted-foreground tabular-nums">
                  {formatExactTime(displaySuccessCheckAt) ??
                    (snapshot?.checkedAt
                      ? `Last attempt: ${formatExactTime(snapshot.checkedAt)}`
                      : 'Waiting for check')}
                </p>
              </div>

              <div className="rounded-lg border border-border bg-card/50 p-3">
                <div className="flex items-center justify-between text-xs text-muted-foreground">
                  <span>Last Incoming Webhook</span>
                  <ArrowDownLeft className="size-3.5 text-muted-foreground" />
                </div>
                <p className="mt-1 text-sm font-semibold text-foreground tabular-nums">
                  {snapshot?.lastIncomingWebhookAt
                    ? formatRelativeTime(snapshot.lastIncomingWebhookAt, nowMs)
                    : 'No events yet'}
                </p>
                <p className="mt-0.5 text-[11px] text-muted-foreground tabular-nums">
                  {formatExactTime(snapshot?.lastIncomingWebhookAt ?? null) ??
                    'Awaiting first inbound message on this channel'}
                </p>
              </div>

              <div className="rounded-lg border border-border bg-card/50 p-3">
                <div className="flex items-center justify-between text-xs text-muted-foreground">
                  <span>Last Successful Outgoing Message</span>
                  <ArrowUpRight className="size-3.5 text-muted-foreground" />
                </div>
                <p className="mt-1 text-sm font-semibold text-foreground tabular-nums">
                  {snapshot?.lastOutgoingMessageAt
                    ? formatRelativeTime(snapshot.lastOutgoingMessageAt, nowMs)
                    : 'No sent messages yet'}
                </p>
                <p className="mt-0.5 text-[11px] text-muted-foreground tabular-nums">
                  {formatExactTime(snapshot?.lastOutgoingMessageAt ?? null) ??
                    'Awaiting first outbound send on this channel'}
                </p>
              </div>
            </div>

            {/* Clear Cloud API vs Mobile Device Online Distinction */}
            <div className="flex items-start gap-2 rounded-md bg-muted/30 px-3 py-2 text-[11px] leading-relaxed text-muted-foreground">
              <Info className="mt-0.5 size-3.5 shrink-0 text-muted-foreground/80" />
              <span>{snapshot?.apiScopeNote || DEFAULT_SCOPE_NOTE}</span>
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}
