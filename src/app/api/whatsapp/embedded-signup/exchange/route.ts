import { NextResponse } from 'next/server';
import { createClient as createAdminClient } from '@supabase/supabase-js';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import {
  completeEmbeddedSignup,
  EmbeddedSignupError,
  type EmbeddedSignupEventName,
} from '@/lib/whatsapp/embedded-signup';

function createServiceRoleClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) {
    throw new EmbeddedSignupError(
      'supabase_not_configured',
      'Supabase server configuration is missing.',
      500,
    );
  }
  return createAdminClient(url, key);
}

const VALID_EVENTS = new Set<EmbeddedSignupEventName>([
  'FINISH',
  'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING',
  'FINISH_ONLY_WABA',
  'CANCEL',
  'ERROR',
]);

/**
 * POST /api/whatsapp/embedded-signup/exchange
 *
 * Server-side OAuth code exchange + WABA/phone verification + encrypted storage
 * into `public.whatsapp_channels`. Admin-only, rate-limited, never returns
 * access or verify tokens to the browser.
 */
export async function POST(request: Request) {
  try {
    const { accountId, userId } = await requireRole('admin');

    const limit = checkRateLimit(
      `whatsapp-embedded-signup:${userId}`,
      RATE_LIMITS.whatsappAdmin,
    );
    if (!limit.success) return rateLimitResponse(limit);

    const body = (await request.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    if (!body || typeof body !== 'object') {
      return NextResponse.json(
        { error: 'Request body must be a JSON object.' },
        { status: 400 },
      );
    }

    const code = typeof body.code === 'string' ? body.code : '';
    const wabaId = typeof body.waba_id === 'string' ? body.waba_id : '';
    const phoneNumberId =
      typeof body.phone_number_id === 'string' ? body.phone_number_id : null;
    const label = typeof body.label === 'string' ? body.label : null;
    const redirectUri =
      typeof body.redirect_uri === 'string' ? body.redirect_uri : null;
    const rawEvent =
      typeof body.event === 'string'
        ? (body.event as EmbeddedSignupEventName)
        : null;
    const event = rawEvent && VALID_EVENTS.has(rawEvent) ? rawEvent : null;
    const triggerSync =
      typeof body.trigger_sync === 'boolean' ? body.trigger_sync : true;

    const adminDb = createServiceRoleClient();
    const result = await completeEmbeddedSignup(adminDb, {
      accountId,
      userId,
      code,
      wabaId,
      phoneNumberId,
      event,
      label,
      redirectUri,
      triggerSync,
    });

    return NextResponse.json({
      channel: result.channel,
      is_coexistence: result.isCoexistence,
      warnings: result.warnings,
    });
  } catch (err) {
    if (err instanceof EmbeddedSignupError) {
      return NextResponse.json(
        { error: err.message, code: err.code },
        { status: err.status },
      );
    }
    if (err instanceof MetaApiError) {
      return NextResponse.json(
        {
          error: err.message,
          meta: {
            code: err.code,
            subcode: err.subcode,
            type: err.type,
            fbtrace_id: err.fbtraceId,
          },
        },
        { status: err.httpStatus && err.httpStatus >= 400 ? 502 : 400 },
      );
    }
    return toErrorResponse(err);
  }
}
