import { randomBytes } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { encrypt } from '@/lib/whatsapp/encryption';
import { toChannelSummary } from '@/lib/whatsapp/channels';
import { isNumericMetaId } from '@/lib/whatsapp/waba-pairing';
import {
  exchangeEmbeddedSignupCode,
  getWabaPhoneNumberDetails,
  listWabaPhoneNumbers,
  requestCoexistenceSync,
  subscribeWabaToApp,
  type EmbeddedPhoneNumberDetails,
} from '@/lib/whatsapp/meta-api';
import {
  isTrustedMetaOrigin,
  parseEmbeddedSignupMessage,
  type EmbeddedSignupEventName,
  type ParsedEmbeddedSignupMessage,
} from '@/lib/whatsapp/embedded-signup-client';
import type {
  WhatsAppChannel,
  WhatsAppChannelSummary,
  WhatsAppSyncStatus,
} from '@/types';

export {
  isTrustedMetaOrigin,
  parseEmbeddedSignupMessage,
  type EmbeddedSignupEventName,
  type ParsedEmbeddedSignupMessage,
};

export interface EmbeddedSignupConfigStatus {
  ready: boolean;
  appId: string | null;
  configId: string | null;
  hasAppSecret: boolean;
  missingEnvKeys: string[];
  graphApiVersion: string;
}

export class EmbeddedSignupError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = 'EmbeddedSignupError';
    this.code = code;
    this.status = status;
  }
}

export function getEmbeddedSignupConfigStatus(): EmbeddedSignupConfigStatus {
  const appId =
    process.env.META_APP_ID?.trim() ||
    process.env.NEXT_PUBLIC_META_APP_ID?.trim() ||
    null;
  const configId = process.env.NEXT_PUBLIC_META_CONFIG_ID?.trim() || null;
  const hasAppSecret = Boolean(process.env.META_APP_SECRET?.trim());

  const missingEnvKeys: string[] = [];
  if (!appId) missingEnvKeys.push('META_APP_ID / NEXT_PUBLIC_META_APP_ID');
  if (!process.env.META_APP_SECRET?.trim()) missingEnvKeys.push('META_APP_SECRET');
  if (!configId) missingEnvKeys.push('NEXT_PUBLIC_META_CONFIG_ID');

  return {
    ready: Boolean(appId && configId && hasAppSecret),
    appId,
    configId,
    hasAppSecret,
    missingEnvKeys,
    graphApiVersion: 'v21.0',
  };
}

export function detectCoexistenceOnboarding(
  event: EmbeddedSignupEventName | null | undefined,
  phoneDetails: EmbeddedPhoneNumberDetails | null | undefined,
): boolean {
  if (event === 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING') return true;
  if (phoneDetails?.is_on_biz_app === true) return true;
  if ((phoneDetails?.platform_type ?? '').toUpperCase() === 'SMB') return true;
  return false;
}

export interface CompleteEmbeddedSignupInput {
  accountId: string;
  userId: string;
  code: string;
  wabaId: string;
  phoneNumberId?: string | null;
  event?: EmbeddedSignupEventName | null;
  label?: string | null;
  redirectUri?: string | null;
  triggerSync?: boolean;
}

export interface CompleteEmbeddedSignupResult {
  channel: WhatsAppChannelSummary;
  isCoexistence: boolean;
  warnings: string[];
}

/**
 * Exchange an Embedded Signup OAuth `code` on the server, inspect phone/WABA
 * Coexistence state, subscribe our Meta App to the WABA, encrypt credentials,
 * and persist/update the row in `public.whatsapp_channels`.
 *
 * Important Coexistence rule: we do NOT call `/register` or deregister on a
 * Coexistence number so the WhatsApp Business mobile app keeps operating.
 */
export async function completeEmbeddedSignup(
  adminDb: SupabaseClient,
  input: CompleteEmbeddedSignupInput,
): Promise<CompleteEmbeddedSignupResult> {
  const code = input.code?.trim();
  const wabaId = input.wabaId?.trim();
  if (!code) {
    throw new EmbeddedSignupError(
      'missing_code',
      'Embedded Signup authorization code is required.',
      400,
    );
  }
  if (!wabaId || !isNumericMetaId(wabaId)) {
    throw new EmbeddedSignupError(
      'invalid_waba_id',
      'A valid numeric WABA ID from Meta Embedded Signup is required.',
      400,
    );
  }

  const appId =
    process.env.META_APP_ID?.trim() ||
    process.env.NEXT_PUBLIC_META_APP_ID?.trim();
  const appSecret = process.env.META_APP_SECRET?.trim();
  if (!appId || !appSecret) {
    throw new EmbeddedSignupError(
      'meta_app_not_configured',
      'Server Meta App credentials (META_APP_ID and META_APP_SECRET) are not configured.',
      500,
    );
  }

  const { accessToken } = await exchangeEmbeddedSignupCode({
    code,
    appId,
    appSecret,
    redirectUri: input.redirectUri ?? undefined,
  });

  // Resolve phoneNumberId if Meta only returned WABA ID (FINISH_ONLY_WABA)
  let phoneNumberId = input.phoneNumberId?.trim() || null;
  if (!phoneNumberId) {
    const numbers = await listWabaPhoneNumbers({ wabaId, accessToken });
    if (numbers.length === 1) {
      phoneNumberId = numbers[0].id;
    } else if (numbers.length === 0) {
      throw new EmbeddedSignupError(
        'no_phone_number',
        'No phone number is associated with the selected WhatsApp Business Account yet.',
        400,
      );
    } else {
      throw new EmbeddedSignupError(
        'ambiguous_phone_number',
        'Multiple phone numbers belong to this WABA; re-run signup and select a single number.',
        400,
      );
    }
  }

  if (!isNumericMetaId(phoneNumberId)) {
    throw new EmbeddedSignupError(
      'invalid_phone_number_id',
      'Meta returned an invalid phone_number_id.',
      400,
    );
  }

  // Guard against colliding with existing legacy whatsapp_config or another tenant's channel
  const [{ data: legacyDup }, { data: existingChannel }] = await Promise.all([
    adminDb
      .from('whatsapp_config')
      .select('account_id')
      .eq('phone_number_id', phoneNumberId)
      .maybeSingle(),
    adminDb
      .from('whatsapp_channels')
      .select('*')
      .eq('phone_number_id', phoneNumberId)
      .maybeSingle(),
  ]);

  if (legacyDup) {
    throw new EmbeddedSignupError(
      'phone_already_in_legacy_config',
      'This phone_number_id is already active in legacy whatsapp_config. Legacy configuration is preserved separately.',
      409,
    );
  }
  if (existingChannel && existingChannel.account_id !== input.accountId) {
    throw new EmbeddedSignupError(
      'phone_owned_by_other_account',
      'This WhatsApp phone number is already connected to another CRM account.',
      409,
    );
  }

  const phoneDetails = await getWabaPhoneNumberDetails({
    phoneNumberId,
    accessToken,
  });
  const isCoexistence = detectCoexistenceOnboarding(input.event, phoneDetails);

  const warnings: string[] = [];
  let subscribedAppsAt: string | null = null;
  try {
    await subscribeWabaToApp({ wabaId, accessToken });
    subscribedAppsAt = new Date().toISOString();
  } catch (err) {
    warnings.push(
      `Webhook app subscription needs manual check: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  let smbStateSyncStatus: WhatsAppSyncStatus = 'not_started';
  let smbStateSyncRequestId: string | null = null;
  let smbStateSyncAt: string | null = null;
  let smbStateSyncError: string | null = null;

  let historySyncStatus: WhatsAppSyncStatus = 'not_started';
  let historySyncRequestId: string | null = null;
  let historySyncAt: string | null = null;
  let historySyncError: string | null = null;

  if (isCoexistence && input.triggerSync !== false) {
    try {
      const stateRes = await requestCoexistenceSync({
        phoneNumberId,
        accessToken,
        syncType: 'smb_app_state_sync',
      });
      smbStateSyncStatus = stateRes.success ? 'accepted' : 'failed';
      smbStateSyncRequestId = stateRes.requestId;
      smbStateSyncAt = new Date().toISOString();
    } catch (err) {
      smbStateSyncStatus = 'failed';
      smbStateSyncError = err instanceof Error ? err.message : String(err);
      warnings.push(`Contacts sync trigger deferred: ${smbStateSyncError}`);
    }

    try {
      const historyRes = await requestCoexistenceSync({
        phoneNumberId,
        accessToken,
        syncType: 'history',
      });
      historySyncStatus = historyRes.success ? 'accepted' : 'failed';
      historySyncRequestId = historyRes.requestId;
      historySyncAt = new Date().toISOString();
    } catch (err) {
      historySyncStatus = 'failed';
      historySyncError = err instanceof Error ? err.message : String(err);
      warnings.push(`Chat history sync trigger deferred: ${historySyncError}`);
    }
  }

  const nowIso = new Date().toISOString();
  const encryptedAccessToken = encrypt(accessToken);
  const encryptedVerifyToken =
    (existingChannel as WhatsAppChannel | null)?.verify_token ??
    encrypt(randomBytes(24).toString('hex'));

  const { count: existingCount } = await adminDb
    .from('whatsapp_channels')
    .select('id', { count: 'exact', head: true })
    .eq('account_id', input.accountId);

  const shouldBePrimary = existingChannel
    ? Boolean((existingChannel as WhatsAppChannel).is_primary)
    : (existingCount ?? 0) === 0;

  const rowPayload = {
    account_id: input.accountId,
    user_id: input.userId,
    label:
      input.label?.trim() ||
      (existingChannel as WhatsAppChannel | null)?.label ||
      phoneDetails.verified_name ||
      phoneDetails.display_phone_number ||
      `WhatsApp ${phoneNumberId.slice(-4)}`,
    phone_number_id: phoneNumberId,
    waba_id: wabaId,
    display_phone_number: phoneDetails.display_phone_number ?? null,
    verified_name: phoneDetails.verified_name ?? null,
    access_token: encryptedAccessToken,
    verify_token: encryptedVerifyToken,
    status: 'connected' as const,
    is_primary: shouldBePrimary,
    connected_at: nowIso,
    subscribed_apps_at: subscribedAppsAt,
    last_registration_error: null,
    onboarding_mode: isCoexistence
      ? ('coexistence' as const)
      : ('embedded_signup' as const),
    is_coexistence: isCoexistence,
    platform_type: phoneDetails.platform_type ?? (isCoexistence ? 'SMB' : 'CLOUD_API'),
    is_on_biz_app: phoneDetails.is_on_biz_app ?? isCoexistence,
    coexistence_status: isCoexistence ? ('active' as const) : ('none' as const),
    onboarded_at: (existingChannel as WhatsAppChannel | null)?.onboarded_at ?? nowIso,
    coexistence_disconnected_at: null,
    coexistence_disconnect_reason: null,
    coexistence_disconnect_initiator: null,
    smb_state_sync_status: smbStateSyncStatus,
    smb_state_sync_request_id: smbStateSyncRequestId,
    smb_state_sync_at: smbStateSyncAt,
    smb_state_sync_error: smbStateSyncError,
    history_sync_status: historySyncStatus,
    history_sync_request_id: historySyncRequestId,
    history_sync_at: historySyncAt,
    history_sync_error: historySyncError,
  };

  let savedRow: WhatsAppChannel | null = null;
  if (existingChannel) {
    const { data, error } = await adminDb
      .from('whatsapp_channels')
      .update(rowPayload)
      .eq('id', (existingChannel as WhatsAppChannel).id)
      .eq('account_id', input.accountId)
      .select('*')
      .single();
    if (error || !data) {
      throw new EmbeddedSignupError(
        'save_channel_failed',
        `Failed to update WhatsApp channel: ${error?.message ?? 'unknown error'}`,
        500,
      );
    }
    savedRow = data as WhatsAppChannel;
  } else {
    const { data, error } = await adminDb
      .from('whatsapp_channels')
      .insert(rowPayload)
      .select('*')
      .single();
    if (error || !data) {
      throw new EmbeddedSignupError(
        'save_channel_failed',
        `Failed to save WhatsApp channel: ${error?.message ?? 'unknown error'}`,
        500,
      );
    }
    savedRow = data as WhatsAppChannel;
  }

  return {
    channel: toChannelSummary(savedRow),
    isCoexistence,
    warnings,
  };
}
