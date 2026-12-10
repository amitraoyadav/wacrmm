import type { SupabaseClient } from '@supabase/supabase-js';
import { decrypt } from '@/lib/whatsapp/encryption';
import { verifyTokenMatches } from '@/lib/whatsapp/webhook-signature';
import type {
  WhatsAppChannel,
  WhatsAppChannelSummary,
  WhatsAppCoexistenceStatus,
  WhatsAppOnboardingMode,
  WhatsAppSyncStatus,
} from '@/types';

export class ChannelResolutionError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status: number) {
    super(message);
    this.name = 'ChannelResolutionError';
    this.code = code;
    this.status = status;
  }
}

export interface ResolvedWhatsAppCredentials {
  source: 'channel' | 'legacy_config';
  /** Present for `whatsapp_channels` rows; null for legacy `whatsapp_config`. */
  channelId: string | null;
  accountId: string;
  userId: string | null;
  phoneNumberId: string;
  wabaId: string | null;
  accessToken: string;
  rawAccessToken: string;
  mirrorInboundMedia: boolean;
  status: 'connected' | 'disconnected';
  displayPhoneNumber: string | null;
  verifiedName: string | null;
  label: string | null;
}

export interface ResolveOutboundChannelOptions {
  /** Explicit channel UUID (e.g. inbound webhook reply context, user-selected broadcast channel). */
  channelId?: string | null;
  /** Channel UUID stamped on the conversation (`conversations.whatsapp_channel_id`). */
  conversationChannelId?: string | null;
  /** Require `status === 'connected'` when using a `whatsapp_channels` row. Defaults to true. */
  requireConnected?: boolean;
  /** Allow falling back to `whatsapp_channels` when no legacy `whatsapp_config` exists. Defaults to true. */
  allowFallbackToChannels?: boolean;
}

function decryptTokenSafe(encrypted: string): string {
  try {
    return decrypt(encrypted);
  } catch {
    throw new ChannelResolutionError(
      'token_corrupted',
      'Stored WhatsApp access token could not be decrypted. Please reconnect this channel.',
      400,
    );
  }
}

export function inferEnvironmentLabel(opts: {
  verifiedName?: string | null;
  displayPhoneNumber?: string | null;
  label?: string | null;
}): 'test' | 'production' {
  const verified = (opts.verifiedName ?? '').trim().toLowerCase();
  const display = (opts.displayPhoneNumber ?? '').replace(/\s+/g, '');
  const label = (opts.label ?? '').trim().toLowerCase();
  if (
    verified === 'test number' ||
    display.startsWith('+1555') ||
    display.startsWith('1555') ||
    /\btest\b/.test(label)
  ) {
    return 'test';
  }
  return 'production';
}

function channelRowToCredentials(row: WhatsAppChannel): ResolvedWhatsAppCredentials {
  return {
    source: 'channel',
    channelId: row.id,
    accountId: row.account_id,
    userId: row.user_id ?? null,
    phoneNumberId: row.phone_number_id,
    wabaId: row.waba_id ?? null,
    accessToken: decryptTokenSafe(row.access_token),
    rawAccessToken: row.access_token,
    mirrorInboundMedia: row.mirror_inbound_media !== false,
    status: row.status === 'disconnected' ? 'disconnected' : 'connected',
    displayPhoneNumber: row.display_phone_number ?? null,
    verifiedName: row.verified_name ?? null,
    label: row.label ?? null,
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function legacyRowToCredentials(row: any, fallbackAccountId?: string): ResolvedWhatsAppCredentials {
  return {
    source: 'legacy_config',
    channelId: null,
    accountId: (row.account_id as string | undefined) ?? fallbackAccountId ?? '',
    userId: (row.user_id as string | undefined) ?? null,
    phoneNumberId: row.phone_number_id as string,
    wabaId: (row.waba_id as string | null | undefined) ?? null,
    accessToken: decryptTokenSafe(row.access_token as string),
    rawAccessToken: row.access_token as string,
    mirrorInboundMedia: row.mirror_inbound_media !== false,
    status: row.status === 'disconnected' ? 'disconnected' : 'connected',
    displayPhoneNumber: null,
    verifiedName: null,
    label: null,
  };
}

/**
 * Strip encrypted secrets and produce a safe client-facing summary for
 * a `whatsapp_channels` row.
 */
export function toChannelSummary(row: WhatsAppChannel): WhatsAppChannelSummary {
  return {
    id: row.id,
    account_id: row.account_id,
    source: 'channel',
    label: row.label ?? null,
    phone_number_id: row.phone_number_id,
    waba_id: row.waba_id ?? null,
    display_phone_number: row.display_phone_number ?? null,
    verified_name: row.verified_name ?? null,
    status: row.status === 'disconnected' ? 'disconnected' : 'connected',
    is_primary: Boolean(row.is_primary),
    mirror_inbound_media: row.mirror_inbound_media !== false,
    environment_label: inferEnvironmentLabel({
      verifiedName: row.verified_name,
      displayPhoneNumber: row.display_phone_number,
      label: row.label,
    }),
    onboarding_mode: (row.onboarding_mode ?? 'manual') as WhatsAppOnboardingMode,
    is_coexistence: Boolean(row.is_coexistence),
    coexistence_status: (row.coexistence_status ?? 'none') as WhatsAppCoexistenceStatus,
    platform_type: row.platform_type ?? null,
    is_on_biz_app: row.is_on_biz_app ?? null,
    smb_state_sync_status: (row.smb_state_sync_status ?? 'not_started') as WhatsAppSyncStatus,
    history_sync_status: (row.history_sync_status ?? 'not_started') as WhatsAppSyncStatus,
    has_access_token: Boolean(row.access_token),
    has_verify_token: Boolean(row.verify_token),
    connected_at: row.connected_at ?? null,
    registered_at: row.registered_at ?? null,
    subscribed_apps_at: row.subscribed_apps_at ?? null,
    last_registration_error: row.last_registration_error ?? null,
    onboarded_at: row.onboarded_at ?? null,
    updated_at: row.updated_at ?? null,
  };
}

/**
 * Safe client-facing summary for a legacy `whatsapp_config` row.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function legacyConfigToChannelSummary(row: any): WhatsAppChannelSummary {
  return {
    id: row.id as string,
    account_id: (row.account_id as string) ?? '',
    source: 'legacy_config',
    label: 'Primary WhatsApp Config',
    phone_number_id: row.phone_number_id as string,
    waba_id: (row.waba_id as string | null | undefined) ?? null,
    display_phone_number: null,
    verified_name: null,
    status: row.status === 'disconnected' ? 'disconnected' : 'connected',
    is_primary: true,
    mirror_inbound_media: row.mirror_inbound_media !== false,
    environment_label: 'test',
    onboarding_mode: 'manual',
    is_coexistence: false,
    coexistence_status: 'none',
    platform_type: 'CLOUD_API',
    is_on_biz_app: null,
    smb_state_sync_status: 'not_started',
    history_sync_status: 'not_started',
    has_access_token: Boolean(row.access_token),
    has_verify_token: Boolean(row.verify_token),
    connected_at: (row.connected_at as string | null | undefined) ?? null,
    registered_at: (row.registered_at as string | null | undefined) ?? null,
    subscribed_apps_at: (row.subscribed_apps_at as string | null | undefined) ?? null,
    last_registration_error: (row.last_registration_error as string | null | undefined) ?? null,
    onboarded_at: null,
    updated_at: (row.updated_at as string | null | undefined) ?? null,
  };
}

/**
 * Resolve outbound Meta credentials for an account with strict channel
 * affinity and cross-account isolation:
 *
 *   1. Explicit `channelId` → must exist in `whatsapp_channels` for
 *      `accountId` (never silently falls back to another number).
 *   2. `conversationChannelId` → must exist in `whatsapp_channels` for
 *      `accountId` (never silently falls back to another number).
 *   3. Legacy `whatsapp_config` → preserves existing single-number
 *      behavior when the conversation has no `whatsapp_channel_id`.
 *   4. Primary/connected `whatsapp_channels` fallback → used only when
 *      no legacy `whatsapp_config` exists on the account.
 */
export async function resolveOutboundChannel(
  db: SupabaseClient,
  accountId: string,
  options: ResolveOutboundChannelOptions = {},
): Promise<ResolvedWhatsAppCredentials> {
  const {
    channelId,
    conversationChannelId,
    requireConnected = true,
    allowFallbackToChannels = true,
  } = options;

  const targetChannelId = channelId ?? conversationChannelId ?? null;

  if (targetChannelId) {
    const { data: channel, error } = await db
      .from('whatsapp_channels')
      .select('*')
      .eq('id', targetChannelId)
      .eq('account_id', accountId)
      .maybeSingle();

    if (error || !channel) {
      throw new ChannelResolutionError(
        'channel_not_found',
        'Selected WhatsApp channel was not found for this account.',
        400,
      );
    }

    const row = channel as WhatsAppChannel;
    if (requireConnected && row.status !== 'connected') {
      throw new ChannelResolutionError(
        'channel_disconnected',
        'This WhatsApp channel is disconnected. Reconnect it in Settings before sending.',
        400,
      );
    }

    return channelRowToCredentials(row);
  }

  // Legacy single-number path (`whatsapp_config`)
  const { data: legacyConfig, error: legacyError } = await db
    .from('whatsapp_config')
    .select('*')
    .eq('account_id', accountId)
    .single();

  if (!legacyError && legacyConfig) {
    return legacyRowToCredentials(legacyConfig, accountId);
  }

  if (allowFallbackToChannels) {
    const { data: channels } = await db
      .from('whatsapp_channels')
      .select('*')
      .eq('account_id', accountId)
      .order('is_primary', { ascending: false })
      .order('created_at', { ascending: true });

    const list = (channels ?? []) as WhatsAppChannel[];
    const chosen = requireConnected
      ? list.find((c) => c.status === 'connected')
      : list[0];
    if (chosen) {
      return channelRowToCredentials(chosen);
    }
  }

  throw new ChannelResolutionError(
    'whatsapp_not_configured',
    'WhatsApp not configured. Please set up your WhatsApp integration first.',
    400,
  );
}

/**
 * Resolve an incoming webhook's `phone_number_id` to either a
 * `whatsapp_channels` row or a legacy `whatsapp_config` row.
 *
 * Unknown or ambiguous phone number IDs return null so callers drop
 * safely without cross-account leakage.
 */
export async function resolveChannelByPhoneNumberId(
  db: SupabaseClient,
  phoneNumberId: string,
): Promise<ResolvedWhatsAppCredentials | null> {
  if (!phoneNumberId) return null;

  // 1. Check multi-number `whatsapp_channels` first (unless test mock throws on table)
  const { data: channelRows, error: channelError } = await db
    .from('whatsapp_channels')
    .select('*')
    .eq('phone_number_id', phoneNumberId);

  if (channelError) {
    console.error(
      'Error fetching whatsapp_channels for phone_number_id:',
      phoneNumberId,
      channelError,
    );
    return null;
  }

  if (channelRows && channelRows.length > 1) {
    console.error(
      `Multiple whatsapp_channels (${channelRows.length}) found for phone_number_id:`,
      phoneNumberId,
    );
    return null;
  }

  if (channelRows && channelRows.length === 1) {
    const row = channelRows[0] as WhatsAppChannel;
    if (row.status === 'disconnected') {
      console.warn(
        `[webhook] ignoring event for disconnected whatsapp_channels row ${row.id} (${phoneNumberId})`,
      );
      return null;
    }
    return channelRowToCredentials(row);
  }

  // 2. Fallback to legacy `whatsapp_config`
  const { data: configRows, error: configError } = await db
    .from('whatsapp_config')
    .select('*')
    .eq('phone_number_id', phoneNumberId);

  if (configError) {
    console.error(
      'Error fetching whatsapp_config for phone_number_id:',
      phoneNumberId,
      configError,
    );
    return null;
  }

  if (!configRows || configRows.length === 0) {
    console.error('No config found for phone_number_id:', phoneNumberId);
    return null;
  }

  if (configRows.length > 1) {
    console.error(
      `Multiple configs (${configRows.length}) found for phone_number_id:`,
      phoneNumberId,
      '— inbound message dropped. Resolve duplicates so each number maps to a single account.',
    );
    return null;
  }

  return legacyRowToCredentials(configRows[0]);
}

/**
 * Resolve account's credentials for WABA-level operations (templates,
 * media download fallback). Prefers an explicit `channelId`, then matching
 * `wabaId`, then legacy `whatsapp_config`, then primary `whatsapp_channels`.
 */
export async function resolveWabaCredentials(
  db: SupabaseClient,
  accountId: string,
  options: { channelId?: string | null; wabaId?: string | null } = {},
): Promise<ResolvedWhatsAppCredentials> {
  if (options.channelId) {
    return resolveOutboundChannel(db, accountId, {
      channelId: options.channelId,
      requireConnected: false,
      allowFallbackToChannels: false,
    });
  }

  if (options.wabaId) {
    const { data: channel } = await db
      .from('whatsapp_channels')
      .select('*')
      .eq('account_id', accountId)
      .eq('waba_id', options.wabaId)
      .order('is_primary', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (channel) {
      return channelRowToCredentials(channel as WhatsAppChannel);
    }
  }

  return resolveOutboundChannel(db, accountId, {
    requireConnected: false,
    allowFallbackToChannels: true,
  });
}

/**
 * List all WhatsApp channel summaries for an account (never returning
 * encrypted tokens), including the legacy `whatsapp_config` entry if present.
 */
export async function listAccountChannels(
  db: SupabaseClient,
  accountId: string,
): Promise<{
  channels: WhatsAppChannelSummary[];
  legacyConfig: WhatsAppChannelSummary | null;
}> {
  const [channelsRes, legacyRes] = await Promise.all([
    db
      .from('whatsapp_channels')
      .select('*')
      .eq('account_id', accountId)
      .order('is_primary', { ascending: false })
      .order('created_at', { ascending: true }),
    db
      .from('whatsapp_config')
      .select('*')
      .eq('account_id', accountId)
      .maybeSingle(),
  ]);

  const channels = ((channelsRes.data ?? []) as WhatsAppChannel[]).map(toChannelSummary);
  const legacyConfig = legacyRes.data ? legacyConfigToChannelSummary(legacyRes.data) : null;

  return { channels, legacyConfig };
}

/**
 * Returns true if the account has either a legacy `whatsapp_config` row
 * or at least one `whatsapp_channels` row.
 */
export async function hasAnyWhatsAppConfigured(
  db: SupabaseClient,
  accountId: string,
): Promise<boolean> {
  const { data: legacy } = await db
    .from('whatsapp_config')
    .select('id')
    .eq('account_id', accountId)
    .maybeSingle();
  if (legacy) return true;

  const channelQuery = db.from('whatsapp_channels');
  if (!channelQuery || typeof channelQuery.select !== 'function') {
    return false;
  }
  const { data: channels } = await channelQuery
    .select('id')
    .eq('account_id', accountId)
    .eq('status', 'connected')
    .limit(1);
  return Array.isArray(channels) && channels.length > 0;
}

/**
 * Check encrypted `verify_token` across `whatsapp_channels` rows for
 * Meta webhook GET verification.
 */
export async function matchingChannelVerifyToken(
  db: SupabaseClient,
  token: string,
): Promise<boolean> {
  const { data: channels } = await db
    .from('whatsapp_channels')
    .select('verify_token')
    .not('verify_token', 'is', null);

  if (!channels) return false;
  for (const row of channels as { verify_token: string | null }[]) {
    if (!row.verify_token) continue;
    try {
      const decrypted = decrypt(row.verify_token);
      if (verifyTokenMatches(token, decrypted)) return true;
    } catch {
      // Skip rows encrypted with a stale key
    }
  }
  return false;
}
