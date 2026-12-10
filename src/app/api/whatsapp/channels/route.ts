import { NextResponse } from 'next/server';
import { createClient as createAdminClient } from '@supabase/supabase-js';
import {
  getCurrentAccount,
  requireRole,
  toErrorResponse,
} from '@/lib/auth/account';
import { listAccountChannels, toChannelSummary } from '@/lib/whatsapp/channels';
import { encrypt } from '@/lib/whatsapp/encryption';
import { resolveVerifyTokenForSave } from '@/lib/whatsapp/verify-token';
import {
  registerPhoneNumber,
  subscribeWabaToApp,
} from '@/lib/whatsapp/meta-api';
import {
  metaErrorJsonResponse,
  validateChannelTokenWithMeta,
} from '@/lib/whatsapp/channel-validation';
import {
  explainMetaError,
  type MetaErrorContext,
} from '@/lib/whatsapp/meta-error-explain';
import { isNumericMetaId } from '@/lib/whatsapp/waba-pairing';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { getT } from '@/lib/i18n/translate';
import type { WhatsAppChannel } from '@/types';

const t = getT('Api');

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let _adminClient: any = null;
function supabaseAdmin() {
  if (!_adminClient) {
    _adminClient = createAdminClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!,
    );
  }
  return _adminClient;
}

// No local metaFailure wrapper needed — uses metaErrorJsonResponse directly.

/**
 * GET /api/whatsapp/channels
 *
 * Lists all multi-number `whatsapp_channels` rows for the caller's
 * account plus the legacy `whatsapp_config` summary (never returning
 * encrypted tokens).
 */
export async function GET() {
  try {
    const { supabase, accountId } = await getCurrentAccount();
    const { channels, legacyConfig } = await listAccountChannels(supabase, accountId);

    const all_channels = legacyConfig
      ? [legacyConfig, ...channels]
      : channels;

    return NextResponse.json({
      channels,
      legacy_config: legacyConfig,
      all_channels,
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

/**
 * POST /api/whatsapp/channels  (admin+)
 *
 * Add a WhatsApp channel to `whatsapp_channels` for future multi-number
 * onboarding flows. Preserves existing `whatsapp_config` untouched and
 * refuses duplicating a phone_number_id already in `whatsapp_config` or
 * claimed by another account.
 */
export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('admin');

    const limit = checkRateLimit(`whatsapp-admin:${userId}`, RATE_LIMITS.whatsappAdmin);
    if (!limit.success) return rateLimitResponse(limit);

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: t('common.invalidRequestBody') }, { status: 400 });
    }

    const phone_number_id =
      typeof body.phone_number_id === 'string' ? body.phone_number_id.trim() : '';
    const waba_id =
      typeof body.waba_id === 'string' ? body.waba_id.trim() : '';
    const access_token =
      typeof body.access_token === 'string' ? body.access_token.trim() : '';
    const verify_token =
      typeof body.verify_token === 'string' ? body.verify_token.trim() : undefined;
    const pin = typeof body.pin === 'string' ? body.pin.trim() : undefined;
    const label =
      typeof body.label === 'string' && body.label.trim() ? body.label.trim() : null;
    const displayPhoneNumber =
      typeof body.display_phone_number === 'string' && body.display_phone_number.trim()
        ? body.display_phone_number.trim()
        : null;
    const isPrimary = body.is_primary === true;
    const onboardingMode =
      body.onboarding_mode === 'embedded_signup' || body.onboarding_mode === 'coexistence'
        ? body.onboarding_mode
        : 'manual';

    if (!access_token || !phone_number_id) {
      return NextResponse.json(
        { error: t('whatsappConfig.credentialsRequired') },
        { status: 400 },
      );
    }

    if (!isNumericMetaId(phone_number_id)) {
      return NextResponse.json(
        { error: t('whatsappConfig.phoneIdDigits'), field: 'phone_number_id' },
        { status: 400 },
      );
    }
    if (waba_id && !isNumericMetaId(waba_id)) {
      return NextResponse.json(
        { error: t('whatsappConfig.wabaIdDigits'), field: 'waba_id' },
        { status: 400 },
      );
    }
    if (pin && !/^\d{6}$/.test(pin)) {
      return NextResponse.json(
        { error: t('whatsappConfig.pinDigits') },
        { status: 400 },
      );
    }

    const admin = supabaseAdmin();

    // Prevent duplicating any phone_number_id already configured in
    // `whatsapp_config` (including the account's own legacy test number)
    // or claimed in `whatsapp_channels` by another account.
    const [legacyConflict, channelConflict] = await Promise.all([
      admin
        .from('whatsapp_config')
        .select('account_id')
        .eq('phone_number_id', phone_number_id)
        .maybeSingle(),
      admin
        .from('whatsapp_channels')
        .select('id, account_id')
        .eq('phone_number_id', phone_number_id)
        .maybeSingle(),
    ]);

    if (legacyConflict.error || channelConflict.error) {
      console.error(
        '[whatsapp/channels] conflict check failed:',
        legacyConflict.error ?? channelConflict.error,
      );
      return NextResponse.json(
        { error: t('whatsappConfig.validateFailed') },
        { status: 500 },
      );
    }

    if (legacyConflict.data) {
      return NextResponse.json(
        {
          error:
            legacyConflict.data.account_id === accountId
              ? 'This Phone Number ID is already configured in your primary WhatsApp Config.'
              : t('whatsappConfig.numberLinkedElsewhere'),
        },
        { status: 409 },
      );
    }

    if (channelConflict.data) {
      return NextResponse.json(
        {
          error:
            channelConflict.data.account_id === accountId
              ? 'This Phone Number ID is already registered as a channel in this account.'
              : t('whatsappConfig.numberLinkedElsewhere'),
        },
        { status: 409 },
      );
    }

    const metaCtx: MetaErrorContext = {
      phoneNumberId: phone_number_id,
      wabaId: waba_id || null,
    };

    const validation = await validateChannelTokenWithMeta({
      phoneNumberId: phone_number_id,
      wabaId: waba_id || null,
      accessToken: access_token,
      logPrefix: '[whatsapp/channels]',
    });
    if (!validation.ok) {
      return validation.response;
    }
    const phoneInfo = validation.phoneInfo;

    let encryptedAccessToken: string;
    let encryptedVerifyToken: string | null;
    try {
      encryptedAccessToken = encrypt(access_token);
      encryptedVerifyToken = resolveVerifyTokenForSave(verify_token, null);
    } catch {
      return NextResponse.json(
        { error: t('whatsappConfig.encryptFailed') },
        { status: 500 },
      );
    }

    let registeredAt: string | null = null;
    let registrationError: string | null = null;
    if (pin && onboardingMode !== 'coexistence') {
      try {
        await registerPhoneNumber({
          phoneNumberId: phone_number_id,
          accessToken: access_token,
          pin,
        });
        registeredAt = new Date().toISOString();
      } catch (err) {
        registrationError = explainMetaError(err, 'register', metaCtx).summary;
      }
    }

    let subscribedAppsAt: string | null = null;
    if (waba_id) {
      try {
        await subscribeWabaToApp({
          wabaId: waba_id,
          accessToken: access_token,
        });
        subscribedAppsAt = new Date().toISOString();
      } catch (err) {
        return metaErrorJsonResponse(err, 'subscribe_waba', metaCtx, '[whatsapp/channels]');
      }
    }

    if (isPrimary) {
      await supabase
        .from('whatsapp_channels')
        .update({ is_primary: false })
        .eq('account_id', accountId)
        .eq('is_primary', true);
    }

    const now = new Date().toISOString();
    const { data: inserted, error: insertError } = await supabase
      .from('whatsapp_channels')
      .insert({
        account_id: accountId,
        user_id: userId,
        label: label ?? phoneInfo.verified_name ?? null,
        phone_number_id,
        waba_id: waba_id || null,
        display_phone_number: phoneInfo.display_phone_number ?? displayPhoneNumber ?? null,
        verified_name: phoneInfo.verified_name ?? label ?? null,
        access_token: encryptedAccessToken,
        verify_token: encryptedVerifyToken,
        status: registrationError ? 'disconnected' : 'connected',
        is_primary: isPrimary,
        connected_at: registrationError ? null : now,
        registered_at: registeredAt,
        subscribed_apps_at: subscribedAppsAt,
        last_registration_error: registrationError,
        onboarding_mode: onboardingMode,
        is_coexistence: onboardingMode === 'coexistence',
        coexistence_status: onboardingMode === 'coexistence' ? 'pending' : 'none',
        onboarded_at: onboardingMode === 'coexistence' ? now : null,
      })
      .select('*')
      .single();

    if (insertError || !inserted) {
      console.error('[whatsapp/channels] insert failed:', insertError);
      return NextResponse.json(
        { error: t('whatsappConfig.saveFailed') },
        { status: 500 },
      );
    }

    return NextResponse.json(
      {
        channel: toChannelSummary(inserted as WhatsAppChannel),
        registration_error: registrationError,
      },
      { status: 201 },
    );
  } catch (err) {
    return toErrorResponse(err);
  }
}
