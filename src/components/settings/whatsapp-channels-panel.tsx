'use client';

import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import {
  CheckCircle2,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  Phone,
  Power,
  RefreshCw,
  ShieldCheck,
  Star,
  XCircle,
} from 'lucide-react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import type { WhatsAppChannelSummary } from '@/types';
import { WhatsAppAddChannelForm } from './whatsapp-add-channel-form';
import { WhatsAppEmbeddedSignupButton } from './whatsapp-embedded-signup-button';

interface WhatsAppChannelsPanelProps {
  canEditSettings: boolean;
  onChanged?: () => void;
}

export function WhatsAppChannelsPanel({
  canEditSettings,
  onChanged,
}: WhatsAppChannelsPanelProps) {
  const [loading, setLoading] = useState(true);
  const [channels, setChannels] = useState<WhatsAppChannelSummary[]>([]);
  const [legacyConfig, setLegacyConfig] =
    useState<WhatsAppChannelSummary | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [tokenPanelChannelId, setTokenPanelChannelId] = useState<string | null>(
    null,
  );
  const [refreshTokenInput, setRefreshTokenInput] = useState('');
  const [showRefreshToken, setShowRefreshToken] = useState(false);
  const [refreshingToken, setRefreshingToken] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [refreshMeta, setRefreshMeta] = useState<{
    code?: number | null;
    subcode?: number | null;
    fbtrace_id?: string | null;
  } | null>(null);

  useEffect(() => {
    return () => {
      setRefreshTokenInput('');
    };
  }, []);

  const loadChannels = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/whatsapp/channels', { cache: 'no-store' });
      if (!res.ok) return;
      const data = (await res.json()) as {
        channels?: WhatsAppChannelSummary[];
        legacy_config?: WhatsAppChannelSummary | null;
      };
      setChannels(Array.isArray(data.channels) ? data.channels : []);
      setLegacyConfig(data.legacy_config ?? null);
    } catch (err) {
      console.error('Failed to load WhatsApp channels:', err);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadChannels();
  }, [loadChannels]);

  async function handlePatchChannel(
    channelId: string,
    payload: { is_primary?: boolean; status?: 'connected' | 'disconnected' },
    successMessage: string,
  ) {
    setBusyId(channelId);
    try {
      const res = await fetch(`/api/whatsapp/channels/${channelId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(data?.error || 'Failed to update channel');
        return;
      }
      toast.success(successMessage);
      await loadChannels();
      onChanged?.();
    } catch {
      toast.error('Network error updating channel');
    } finally {
      setBusyId(null);
    }
  }

  function openRefreshTokenPanel(channelId: string) {
    if (tokenPanelChannelId === channelId) {
      closeRefreshTokenPanel();
      return;
    }
    setTokenPanelChannelId(channelId);
    setRefreshTokenInput('');
    setShowRefreshToken(false);
    setRefreshError(null);
    setRefreshMeta(null);
  }

  function closeRefreshTokenPanel() {
    setTokenPanelChannelId(null);
    setRefreshTokenInput('');
    setShowRefreshToken(false);
    setRefreshError(null);
    setRefreshMeta(null);
  }

  async function handleRefreshTokenSubmit(
    e: React.FormEvent,
    channelId: string,
  ) {
    e.preventDefault();
    const trimmed = refreshTokenInput.trim();
    if (!trimmed) {
      setRefreshError('Please paste a valid Meta System User Access Token.');
      setRefreshMeta(null);
      return;
    }

    setRefreshingToken(true);
    setRefreshError(null);
    setRefreshMeta(null);
    try {
      const res = await fetch(`/api/whatsapp/channels/${channelId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ access_token: trimmed }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        error?: string;
        meta?: {
          code?: number | null;
          subcode?: number | null;
          fbtrace_id?: string | null;
        } | null;
      };
      if (!res.ok) {
        setRefreshError(
          data.error ||
            'Meta rejected this token. Existing channel token was preserved.',
        );
        setRefreshMeta(data.meta ?? null);
        return;
      }

      closeRefreshTokenPanel();
      toast.success('Access token validated with Meta and updated');
      await loadChannels();
      onChanged?.();
    } catch {
      setRefreshError(
        'Network error while validating token. Existing channel token was preserved.',
      );
    } finally {
      setRefreshingToken(false);
    }
  }

  const allEntries: WhatsAppChannelSummary[] = [
    ...(legacyConfig ? [legacyConfig] : []),
    ...channels,
  ];

  return (
    <Card>
      <CardHeader className="flex flex-row items-start justify-between gap-3">
        <div>
          <CardTitle className="text-foreground">
            Connected WhatsApp Channels
          </CardTitle>
          <CardDescription className="text-muted-foreground">
            Multi-number WhatsApp routing status. Legacy test configuration and
            dedicated channels operate independently inside this workspace.
          </CardDescription>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => void loadChannels()}
          disabled={loading}
          className="shrink-0"
        >
          <RefreshCw className={loading ? 'size-3.5 animate-spin' : 'size-3.5'} />
          Refresh
        </Button>
      </CardHeader>
      <CardContent className="space-y-4">
        {loading && allEntries.length === 0 ? (
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin" />
            Loading channels...
          </div>
        ) : allEntries.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No WhatsApp numbers connected yet. Configure credentials below to get
            started.
          </p>
        ) : (
          <div className="space-y-3">
            {allEntries.map((entry) => {
              const isLegacy = entry.source === 'legacy_config';
              const isConnected = entry.status === 'connected';
              const displayTitle =
                entry.label ||
                entry.verified_name ||
                entry.display_phone_number ||
                `Phone ID ${entry.phone_number_id}`;

              const isTokenPanelOpen = tokenPanelChannelId === entry.id;

              return (
                <div
                  key={entry.id}
                  className="rounded-lg border border-border bg-muted/20 p-3 space-y-3"
                >
                  <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-center">
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <Phone className="size-3.5 text-muted-foreground shrink-0" />
                        <span className="text-sm font-medium text-foreground">
                          {displayTitle}
                        </span>
                        {entry.display_phone_number &&
                          entry.display_phone_number !== displayTitle && (
                            <span className="text-xs text-muted-foreground">
                              {entry.display_phone_number}
                            </span>
                          )}
                        <Badge
                          variant="outline"
                          className={
                            isConnected
                              ? 'border-emerald-500/40 text-emerald-400'
                              : 'border-red-500/40 text-red-400'
                          }
                        >
                          {isConnected ? (
                            <CheckCircle2 className="size-3 mr-1" />
                          ) : (
                            <XCircle className="size-3 mr-1" />
                          )}
                          {entry.status}
                        </Badge>
                        <Badge variant="outline" className="text-[11px]">
                          {entry.environment_label === 'test'
                            ? 'Test Number'
                            : 'Production'}
                        </Badge>
                        {entry.is_primary && (
                          <Badge
                            variant="outline"
                            className="border-primary/40 text-primary text-[11px]"
                          >
                            Primary
                          </Badge>
                        )}
                        <Badge variant="outline" className="text-[11px]">
                          {entry.onboarding_mode === 'coexistence'
                            ? `Coexistence (${entry.coexistence_status})`
                            : entry.onboarding_mode === 'embedded_signup'
                              ? 'Embedded Signup'
                              : isLegacy
                                ? 'Legacy Config'
                                : 'Manual Cloud API'}
                        </Badge>
                      </div>

                      <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
                        {entry.verified_name && (
                          <span>Business: {entry.verified_name}</span>
                        )}
                        {entry.display_phone_number && (
                          <span>Number: {entry.display_phone_number}</span>
                        )}
                        <span>Phone ID: {entry.phone_number_id}</span>
                        <span>WABA ID: {entry.waba_id || 'Not set'}</span>
                        {entry.is_coexistence && (
                          <span>
                            Sync: state {entry.smb_state_sync_status} · history{' '}
                            {entry.history_sync_status}
                          </span>
                        )}
                      </div>

                      {entry.last_registration_error && (
                        <p className="text-xs text-red-400">
                          Last error: {entry.last_registration_error}
                        </p>
                      )}
                    </div>

                    {!isLegacy && canEditSettings && (
                      <div className="flex shrink-0 flex-wrap items-center gap-2">
                        {!entry.is_primary && (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={busyId === entry.id || refreshingToken}
                            onClick={() =>
                              void handlePatchChannel(
                                entry.id,
                                { is_primary: true },
                                'Primary WhatsApp channel updated',
                              )
                            }
                          >
                            <Star className="size-3.5" />
                            Set Primary
                          </Button>
                        )}
                        <Button
                          type="button"
                          variant={isTokenPanelOpen ? 'secondary' : 'outline'}
                          size="sm"
                          disabled={busyId === entry.id || refreshingToken}
                          onClick={() => openRefreshTokenPanel(entry.id)}
                        >
                          <KeyRound className="size-3.5" />
                          Refresh Token
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={busyId === entry.id || refreshingToken}
                          onClick={() =>
                            void handlePatchChannel(
                              entry.id,
                              {
                                status: isConnected
                                  ? 'disconnected'
                                  : 'connected',
                              },
                              isConnected
                                ? 'Channel disconnected'
                                : 'Channel reconnected',
                            )
                          }
                        >
                          <Power className="size-3.5" />
                          {isConnected ? 'Disconnect' : 'Reconnect'}
                        </Button>
                      </div>
                    )}
                  </div>

                  {!isLegacy && canEditSettings && isTokenPanelOpen && (
                    <form
                      onSubmit={(e) => void handleRefreshTokenSubmit(e, entry.id)}
                      className="space-y-3 rounded-md border border-border bg-card p-3"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2 text-xs font-medium text-foreground">
                          <ShieldCheck className="size-4 text-primary shrink-0" />
                          <span>
                            Rotate Permanent Access Token — {displayTitle}
                          </span>
                        </div>
                        <span className="text-[11px] text-muted-foreground">
                          Phone ID {entry.phone_number_id} · WABA{' '}
                          {entry.waba_id || 'N/A'} · Verify token unchanged
                        </span>
                      </div>

                      <div className="space-y-1.5">
                        <Label
                          htmlFor={`refresh-token-${entry.id}`}
                          className="text-xs text-muted-foreground"
                        >
                          New Meta System User Access Token
                        </Label>
                        <div className="relative">
                          <Input
                            id={`refresh-token-${entry.id}`}
                            type={showRefreshToken ? 'text' : 'password'}
                            autoComplete="off"
                            spellCheck={false}
                            value={refreshTokenInput}
                            onChange={(e) =>
                              setRefreshTokenInput(e.target.value)
                            }
                            placeholder="Paste new permanent Meta System User access token"
                            disabled={refreshingToken}
                            className="pr-10 font-mono text-xs"
                          />
                          <button
                            type="button"
                            onClick={() => setShowRefreshToken((s) => !s)}
                            aria-label={
                              showRefreshToken ? 'Hide token' : 'Show token'
                            }
                            className="absolute inset-y-0 right-2 flex items-center text-muted-foreground hover:text-foreground"
                          >
                            {showRefreshToken ? (
                              <EyeOff className="size-4" />
                            ) : (
                              <Eye className="size-4" />
                            )}
                          </button>
                        </div>
                        <p className="text-[11px] text-muted-foreground">
                          Validated against Meta Graph API before encrypting
                          with AES-256-GCM. Conversations, messages, and
                          verify_token remain untouched.
                        </p>
                      </div>

                      {refreshError && (
                        <Alert variant="destructive" className="py-2">
                          <XCircle className="size-4" />
                          <AlertTitle className="text-xs font-semibold">
                            Token Validation Failed
                          </AlertTitle>
                          <AlertDescription className="text-xs space-y-1">
                            <p>{refreshError}</p>
                            {refreshMeta?.code != null && (
                              <p className="font-mono text-[11px]">
                                Meta code: {refreshMeta.code}
                                {refreshMeta.subcode != null
                                  ? `/${refreshMeta.subcode}`
                                  : ''}
                                {refreshMeta.fbtrace_id
                                  ? ` · trace: ${refreshMeta.fbtrace_id}`
                                  : ''}
                              </p>
                            )}
                          </AlertDescription>
                        </Alert>
                      )}

                      <div className="flex flex-wrap items-center gap-2">
                        <Button
                          type="submit"
                          size="sm"
                          disabled={refreshingToken}
                        >
                          {refreshingToken && (
                            <Loader2 className="size-3.5 animate-spin" />
                          )}
                          Validate &amp; Save Token
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          disabled={refreshingToken}
                          onClick={closeRefreshTokenPanel}
                        >
                          Cancel
                        </Button>
                      </div>
                    </form>
                  )}
                </div>
              );
            })}
          </div>
        )}

        <WhatsAppAddChannelForm
          canEditSettings={canEditSettings}
          onAdded={() => {
            void loadChannels();
            onChanged?.();
          }}
        />

        <WhatsAppEmbeddedSignupButton
          canEditSettings={canEditSettings}
          onConnected={() => {
            void loadChannels();
            onChanged?.();
          }}
        />
      </CardContent>
    </Card>
  );
}
