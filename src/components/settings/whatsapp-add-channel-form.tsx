'use client';

import { useState, type FormEvent } from 'react';
import { toast } from 'sonner';
import {
  CheckCircle2,
  Eye,
  EyeOff,
  Loader2,
  Plus,
  XCircle,
} from 'lucide-react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import type { WhatsAppChannelSummary } from '@/types';

const META_ID_RE = /^\d+$/;

interface WhatsAppAddChannelFormProps {
  canEditSettings: boolean;
  onAdded?: (channel: WhatsAppChannelSummary) => void;
}

export function WhatsAppAddChannelForm({
  canEditSettings,
  onAdded,
}: WhatsAppAddChannelFormProps) {
  const [open, setOpen] = useState(false);
  const [label, setLabel] = useState('');
  const [displayPhoneNumber, setDisplayPhoneNumber] = useState('');
  const [phoneNumberId, setPhoneNumberId] = useState('');
  const [wabaId, setWabaId] = useState('');
  const [accessToken, setAccessToken] = useState('');
  const [verifyToken, setVerifyToken] = useState('');
  const [isPrimary, setIsPrimary] = useState(false);
  const [showToken, setShowToken] = useState(false);

  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [errorMeta, setErrorMeta] = useState<{
    code?: number | null;
    subcode?: number | null;
    fbtrace_id?: string | null;
  } | null>(null);
  const [connectedChannel, setConnectedChannel] =
    useState<WhatsAppChannelSummary | null>(null);

  if (!canEditSettings) {
    return null;
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setErrorMsg(null);
    setErrorMeta(null);
    setConnectedChannel(null);

    const trimmedPhoneId = phoneNumberId.trim();
    const trimmedWabaId = wabaId.trim();
    const trimmedToken = accessToken.trim();
    const trimmedVerify = verifyToken.trim();
    const trimmedLabel = label.trim();
    const trimmedDisplay = displayPhoneNumber.trim();

    if (!trimmedPhoneId || !trimmedToken) {
      setErrorMsg('Phone Number ID and System User Access Token are required.');
      return;
    }
    if (!META_ID_RE.test(trimmedPhoneId)) {
      setErrorMsg('Phone Number ID must contain digits only.');
      return;
    }
    if (trimmedWabaId && !META_ID_RE.test(trimmedWabaId)) {
      setErrorMsg('WhatsApp Business Account (WABA) ID must contain digits only.');
      return;
    }

    setSubmitting(true);
    try {
      const res = await fetch('/api/whatsapp/channels', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          label: trimmedLabel || undefined,
          display_phone_number: trimmedDisplay || undefined,
          phone_number_id: trimmedPhoneId,
          waba_id: trimmedWabaId || undefined,
          access_token: trimmedToken,
          verify_token: trimmedVerify || undefined,
          is_primary: isPrimary,
          onboarding_mode: 'manual',
        }),
      });

      const payload = (await res.json().catch(() => ({}))) as {
        channel?: WhatsAppChannelSummary;
        error?: string;
        meta?: {
          code?: number | null;
          subcode?: number | null;
          fbtrace_id?: string | null;
        };
      };

      if (!res.ok || !payload.channel) {
        setErrorMsg(payload.error || `Failed to connect channel (HTTP ${res.status})`);
        setErrorMeta(payload.meta ?? null);
        toast.error(payload.error || 'Failed to connect WhatsApp Cloud API number');
        return;
      }

      setConnectedChannel(payload.channel);
      setLabel('');
      setDisplayPhoneNumber('');
      setPhoneNumberId('');
      setWabaId('');
      setAccessToken('');
      setVerifyToken('');
      setIsPrimary(false);
      setOpen(false);

      toast.success(
        `Connected ${payload.channel.display_phone_number || payload.channel.verified_name || payload.channel.phone_number_id}`,
      );
      onAdded?.(payload.channel);
    } catch {
      setErrorMsg('Network error saving WhatsApp Cloud API channel.');
      toast.error('Network error saving WhatsApp Cloud API channel.');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h4 className="text-sm font-medium text-foreground">
            Direct WhatsApp Cloud API Connection
          </h4>
          <p className="text-xs text-muted-foreground">
            Connect an already-registered Cloud API number using its Phone Number ID,
            WABA ID, and permanent System User access token without altering your
            existing test number.
          </p>
        </div>
        <Button
          type="button"
          size="sm"
          variant={open ? 'outline' : 'default'}
          onClick={() => {
            setOpen((prev) => !prev);
            setErrorMsg(null);
            setErrorMeta(null);
          }}
        >
          <Plus className="size-3.5" />
          {open ? 'Cancel' : 'Add Cloud API Number'}
        </Button>
      </div>

      {connectedChannel && (
        <Alert className="border-emerald-700/50 bg-emerald-950/30 py-2.5">
          <div className="flex items-start gap-2">
            <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-emerald-400" />
            <div className="text-xs text-emerald-100/90 space-y-0.5">
              <AlertTitle className="text-xs text-emerald-200 mb-0">
                Channel saved &amp; verified with Meta
              </AlertTitle>
              <AlertDescription className="text-xs text-emerald-100/80">
                {connectedChannel.verified_name || connectedChannel.label || 'WhatsApp Channel'}
                {connectedChannel.display_phone_number
                  ? ` · ${connectedChannel.display_phone_number}`
                  : ''}{' '}
                · Phone ID: {connectedChannel.phone_number_id}
                {connectedChannel.waba_id ? ` · WABA ID: ${connectedChannel.waba_id}` : ''}
              </AlertDescription>
            </div>
          </div>
        </Alert>
      )}

      {open && (
        <form
          onSubmit={handleSubmit}
          className="space-y-4 rounded-lg border border-border bg-muted/20 p-4"
        >
          {errorMsg && (
            <Alert className="border-red-700/50 bg-red-950/30 py-2.5">
              <div className="flex items-start gap-2">
                <XCircle className="mt-0.5 size-4 shrink-0 text-red-400" />
                <div className="space-y-1 text-xs">
                  <AlertTitle className="text-xs text-red-200 mb-0">
                    Connection failed
                  </AlertTitle>
                  <AlertDescription className="text-xs text-red-100/80">
                    {errorMsg}
                  </AlertDescription>
                  {errorMeta && (errorMeta.code || errorMeta.fbtrace_id) && (
                    <p className="text-[11px] text-red-200/70">
                      {errorMeta.code ? `Meta code ${errorMeta.code}` : ''}
                      {errorMeta.subcode ? ` (subcode ${errorMeta.subcode})` : ''}
                      {errorMeta.fbtrace_id ? ` · fbtrace_id: ${errorMeta.fbtrace_id}` : ''}
                    </p>
                  )}
                </div>
              </div>
            </Alert>
          )}

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="wa-channel-label" className="text-xs text-muted-foreground">
                Business / Channel Label
              </Label>
              <Input
                id="wa-channel-label"
                placeholder="e.g. Main Business Line"
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                disabled={submitting}
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="wa-channel-display" className="text-xs text-muted-foreground">
                Display Phone Number
              </Label>
              <Input
                id="wa-channel-display"
                placeholder="e.g. +91 98XXXXXXXX"
                value={displayPhoneNumber}
                onChange={(e) => setDisplayPhoneNumber(e.target.value)}
                disabled={submitting}
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="wa-channel-phone-id" className="text-xs text-muted-foreground">
                Phone Number ID *
              </Label>
              <Input
                id="wa-channel-phone-id"
                placeholder="Numeric Meta Phone Number ID"
                value={phoneNumberId}
                onChange={(e) => setPhoneNumberId(e.target.value)}
                disabled={submitting}
                required
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="wa-channel-waba-id" className="text-xs text-muted-foreground">
                WhatsApp Business Account (WABA) ID
              </Label>
              <Input
                id="wa-channel-waba-id"
                placeholder="Numeric Meta WABA ID"
                value={wabaId}
                onChange={(e) => setWabaId(e.target.value)}
                disabled={submitting}
              />
            </div>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="wa-channel-token" className="text-xs text-muted-foreground">
              Permanent System User Access Token *
            </Label>
            <div className="relative">
              <Input
                id="wa-channel-token"
                type={showToken ? 'text' : 'password'}
                placeholder="Paste permanent System User token (stored encrypted server-side)"
                value={accessToken}
                onChange={(e) => setAccessToken(e.target.value)}
                disabled={submitting}
                className="pr-10"
                autoComplete="off"
                required
              />
              <button
                type="button"
                onClick={() => setShowToken((prev) => !prev)}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                aria-label={showToken ? 'Hide access token' : 'Show access token'}
              >
                {showToken ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
              </button>
            </div>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="wa-channel-verify" className="text-xs text-muted-foreground">
              Webhook Verify Token <span className="opacity-70">(optional)</span>
            </Label>
            <Input
              id="wa-channel-verify"
              type="text"
              placeholder="Leave blank if reusing your existing app webhook token"
              value={verifyToken}
              onChange={(e) => setVerifyToken(e.target.value)}
              disabled={submitting}
              autoComplete="off"
            />
          </div>

          <div className="flex items-center justify-between rounded-md border border-border/70 bg-card/40 px-3 py-2">
            <div>
              <p className="text-xs font-medium text-foreground">
                Set as Primary Channel
              </p>
              <p className="text-[11px] text-muted-foreground">
                Keeps existing test configuration intact; selects this channel as primary
                among multi-number channels.
              </p>
            </div>
            <Switch
              checked={isPrimary}
              onCheckedChange={setIsPrimary}
              disabled={submitting}
            />
          </div>

          <div className="flex items-center justify-end gap-2 pt-1">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setOpen(false)}
              disabled={submitting}
            >
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={submitting}>
              {submitting ? (
                <>
                  <Loader2 className="size-3.5 animate-spin" />
                  Verifying &amp; Connecting...
                </>
              ) : (
                'Verify & Connect Number'
              )}
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}
