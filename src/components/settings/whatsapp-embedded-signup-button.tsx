'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import {
  CheckCircle2,
  ExternalLink,
  Loader2,
  ShieldCheck,
  Smartphone,
} from 'lucide-react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import {
  isTrustedMetaOrigin,
  parseEmbeddedSignupMessage,
  type ParsedEmbeddedSignupMessage,
} from '@/lib/whatsapp/embedded-signup-client';

interface FacebookSdkLoginResponse {
  authResponse?: {
    code?: string;
  };
  status?: string;
}

interface FacebookSdkGlobal {
  init: (config: {
    appId: string;
    autoLogAppEvents: boolean;
    xfbml: boolean;
    version: string;
  }) => void;
  login: (
    callback: (response: FacebookSdkLoginResponse) => void,
    options: Record<string, unknown>,
  ) => void;
}

declare global {
  interface Window {
    FB?: FacebookSdkGlobal;
    fbAsyncInit?: () => void;
  }
}

interface EmbeddedSignupConfigResponse {
  ready: boolean;
  app_id: string | null;
  config_id: string | null;
  has_app_secret: boolean;
  missing_env_keys: string[];
  graph_api_version: string;
}

interface WhatsAppEmbeddedSignupButtonProps {
  canEditSettings: boolean;
  onConnected?: () => void;
}

function loadFacebookSdk(appId: string, version: string): Promise<FacebookSdkGlobal> {
  if (typeof window === 'undefined') {
    return Promise.reject(new Error('Facebook SDK requires a browser context'));
  }
  if (window.FB) {
    window.FB.init({
      appId,
      autoLogAppEvents: true,
      xfbml: true,
      version,
    });
    return Promise.resolve(window.FB);
  }

  return new Promise((resolve, reject) => {
    const existingScript = document.getElementById('facebook-jssdk');
    window.fbAsyncInit = () => {
      if (!window.FB) {
        reject(new Error('Facebook SDK failed to initialize'));
        return;
      }
      window.FB.init({
        appId,
        autoLogAppEvents: true,
        xfbml: true,
        version,
      });
      resolve(window.FB);
    };

    if (existingScript) return;
    const script = document.createElement('script');
    script.id = 'facebook-jssdk';
    script.src = 'https://connect.facebook.net/en_US/sdk.js';
    script.async = true;
    script.defer = true;
    script.crossOrigin = 'anonymous';
    script.onerror = () => {
      reject(new Error('Failed to load Facebook JS SDK (connect.facebook.net)'));
    };
    document.body.appendChild(script);
  });
}

export function WhatsAppEmbeddedSignupButton({
  canEditSettings,
  onConnected,
}: WhatsAppEmbeddedSignupButtonProps) {
  const [configLoading, setConfigLoading] = useState(true);
  const [config, setConfig] = useState<EmbeddedSignupConfigResponse | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [coexistenceMode, setCoexistenceMode] = useState(false);
  const [readyAck, setReadyAck] = useState(false);
  const [launching, setLaunching] = useState(false);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [lastSuccess, setLastSuccess] = useState<string | null>(null);

  const sessionEventRef = useRef<ParsedEmbeddedSignupMessage | null>(null);
  const pendingCodeRef = useRef<string | null>(null);
  const exchangingRef = useRef(false);

  const loadConfig = useCallback(async () => {
    if (!canEditSettings) {
      setConfigLoading(false);
      return;
    }
    setConfigLoading(true);
    try {
      const res = await fetch('/api/whatsapp/embedded-signup/config', {
        cache: 'no-store',
      });
      if (!res.ok) return;
      const data = (await res.json()) as EmbeddedSignupConfigResponse;
      setConfig(data);
    } catch {
      // Leave config null on transient network error
    } finally {
      setConfigLoading(false);
    }
  }, [canEditSettings]);

  useEffect(() => {
    void loadConfig();
  }, [loadConfig]);

  const tryFinalizeExchange = useCallback(async () => {
    if (exchangingRef.current) return;
    const code = pendingCodeRef.current;
    const session = sessionEventRef.current;
    if (!code || !session?.wabaId) return;

    exchangingRef.current = true;
    try {
      const res = await fetch('/api/whatsapp/embedded-signup/exchange', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          code,
          waba_id: session.wabaId,
          phone_number_id: session.phoneNumberId,
          event: session.event,
        }),
      });
      const payload = (await res.json().catch(() => ({}))) as {
        error?: string;
        is_coexistence?: boolean;
        warnings?: string[];
      };

      if (!res.ok) {
        const msg = payload.error || `Exchange failed (HTTP ${res.status})`;
        setStatusError(msg);
        toast.error(msg);
        return;
      }

      const modeText = payload.is_coexistence
        ? 'WhatsApp Business App Coexistence connected'
        : 'WhatsApp Cloud API number connected';
      setLastSuccess(modeText);
      setStatusError(null);
      toast.success(modeText);
      if (Array.isArray(payload.warnings) && payload.warnings.length > 0) {
        toast.warning(payload.warnings.join(' '));
      }
      pendingCodeRef.current = null;
      sessionEventRef.current = null;
      onConnected?.();
    } catch {
      setStatusError('Network error completing Meta Embedded Signup');
      toast.error('Network error completing Meta Embedded Signup');
    } finally {
      exchangingRef.current = false;
      setLaunching(false);
    }
  }, [onConnected]);

  useEffect(() => {
    function handleWindowMessage(event: MessageEvent) {
      if (!isTrustedMetaOrigin(event.origin)) return;
      const parsed = parseEmbeddedSignupMessage(event.data);
      if (!parsed) return;

      if (parsed.event === 'CANCEL') {
        pendingCodeRef.current = null;
        sessionEventRef.current = null;
        setLaunching(false);
        setStatusError(
          `Onboarding cancelled${parsed.currentStep ? ` at step: ${parsed.currentStep}` : ''}.`,
        );
        return;
      }

      if (parsed.event === 'ERROR') {
        pendingCodeRef.current = null;
        sessionEventRef.current = null;
        setLaunching(false);
        setStatusError(
          parsed.errorMessage || 'Meta Embedded Signup reported an error.',
        );
        return;
      }

      sessionEventRef.current = parsed;
      void tryFinalizeExchange();
    }

    window.addEventListener('message', handleWindowMessage);
    return () => {
      window.removeEventListener('message', handleWindowMessage);
    };
  }, [tryFinalizeExchange]);

  async function handleConnectWithFacebook() {
    if (!config?.ready || !config.app_id || !config.config_id) return;
    setLaunching(true);
    setStatusError(null);
    setLastSuccess(null);
    pendingCodeRef.current = null;
    sessionEventRef.current = null;

    try {
      const fb = await loadFacebookSdk(
        config.app_id,
        config.graph_api_version || 'v21.0',
      );

      fb.login(
        (response) => {
          const code = response?.authResponse?.code;
          if (!code) {
            if (!sessionEventRef.current) {
              setLaunching(false);
              setStatusError('Facebook login closed without returning an authorization code.');
            }
            return;
          }
          pendingCodeRef.current = code;
          void tryFinalizeExchange();
        },
        {
          config_id: config.config_id,
          response_type: 'code',
          override_default_response_type: true,
          extras: {
            setup: {},
            ...(coexistenceMode
              ? { featureType: 'whatsapp_business_app_onboarding' }
              : {}),
            sessionInfoVersion: '3',
          },
        },
      );
    } catch (err) {
      setLaunching(false);
      const message =
        err instanceof Error ? err.message : 'Unable to launch Facebook Embedded Signup';
      setStatusError(message);
      toast.error(message);
    }
  }

  if (!canEditSettings) {
    return null;
  }

  return (
    <div className="space-y-3 rounded-lg border border-border bg-card/60 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Smartphone className="size-4 text-primary" />
          <h4 className="text-sm font-medium text-foreground">
            Optional: Meta Embedded Signup (OAuth Onboarding)
          </h4>
        </div>
        <div className="flex items-center gap-2">
          {configLoading ? (
            <Badge variant="outline" className="text-[11px]">
              Checking setup...
            </Badge>
          ) : config?.ready ? (
            <Badge
              variant="outline"
              className="border-emerald-500/40 text-emerald-400 text-[11px]"
            >
              <CheckCircle2 className="mr-1 size-3" />
              App Config Ready
            </Badge>
          ) : (
            <Badge
              variant="outline"
              className="border-border text-muted-foreground text-[11px]"
            >
              Not Configured (Optional)
            </Badge>
          )}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 px-2 text-xs"
            onClick={() => setExpanded((prev) => !prev)}
          >
            {expanded ? 'Hide' : 'Configure'}
          </Button>
        </div>
      </div>

      {!expanded ? (
        <p className="text-xs text-muted-foreground">
          Only required if you want OAuth popup onboarding via Facebook Login for
          Business. Already-registered Cloud API numbers can connect directly above
          without these variables.
        </p>
      ) : (
        <>
          <p className="text-xs text-muted-foreground leading-relaxed">
            Onboard a WhatsApp Business number via official Meta Embedded Signup,
            either as a standard Cloud API number or (if supported by your Meta app)
            with WhatsApp Business App Coexistence.
          </p>

      {!configLoading && config && !config.ready && (
        <Alert className="border-amber-600/40 bg-amber-950/30 py-2.5">
          <AlertTitle className="text-xs text-amber-200">
            Missing Meta Embedded Signup environment variables
          </AlertTitle>
          <AlertDescription className="text-xs text-amber-100/80">
            Set {config.missing_env_keys.join(', ')} after configuring Facebook
            Login for Business in the Meta App Dashboard.
          </AlertDescription>
        </Alert>
      )}

      {statusError && (
        <Alert className="border-red-700/50 bg-red-950/30 py-2.5">
          <AlertTitle className="text-xs text-red-200">
            Embedded Signup error
          </AlertTitle>
          <AlertDescription className="text-xs text-red-100/80">
            {statusError}
          </AlertDescription>
        </Alert>
      )}

      {lastSuccess && (
        <Alert className="border-emerald-700/50 bg-emerald-950/30 py-2.5">
          <AlertTitle className="text-xs text-emerald-200">{lastSuccess}</AlertTitle>
        </Alert>
      )}

      <div className="space-y-2 text-xs">
        <label className="flex items-center gap-2 text-foreground cursor-pointer">
          <input
            type="checkbox"
            checked={coexistenceMode}
            onChange={(e) => setCoexistenceMode(e.target.checked)}
            disabled={launching}
            className="rounded border-border"
          />
          <span>
            Enable WhatsApp Business App Coexistence (keep existing WhatsApp
            Business mobile app active alongside Cloud API)
          </span>
        </label>

        <Label className="flex items-start gap-2 font-normal text-muted-foreground cursor-pointer">
          <input
            type="checkbox"
            checked={readyAck}
            onChange={(e) => setReadyAck(e.target.checked)}
            disabled={launching}
            className="mt-0.5 rounded border-border"
          />
          <span>
            I confirm Meta Business Verification, Tech Provider / App Review
            access, and Coexistence prerequisites are complete before launching.
          </span>
        </Label>
      </div>

      <div className="flex flex-wrap items-center gap-2 pt-1">
        <Button
          type="button"
          size="sm"
          onClick={() => void handleConnectWithFacebook()}
          disabled={!config?.ready || !readyAck || launching}
          className="bg-[#1877F2] hover:bg-[#166FE5] text-white"
        >
          {launching ? (
            <>
              <Loader2 className="size-3.5 animate-spin" />
              Connecting with Meta...
            </>
          ) : (
            <>
              <ShieldCheck className="size-3.5" />
              Connect with Facebook
            </>
          )}
        </Button>
        <a
          href="https://developers.facebook.com/docs/whatsapp/embedded-signup"
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 text-xs text-primary hover:underline"
        >
          Meta Coexistence Docs
          <ExternalLink className="size-3" />
        </a>
      </div>
        </>
      )}
    </div>
  );
}
