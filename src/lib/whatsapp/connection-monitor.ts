import type { SupabaseClient } from '@supabase/supabase-js';
import { decrypt } from '@/lib/whatsapp/encryption';
import {
  getPhoneNumberHealth,
  MetaApiError,
  verifyPhoneNumber,
} from '@/lib/whatsapp/meta-api';
import { explainMetaError } from '@/lib/whatsapp/meta-error-explain';
import {
  parseMessagingLimit,
  parseQualityRating,
  type MessagingLimit,
  type QualityRating,
} from '@/lib/whatsapp/phone-health';

export type ConnectionMonitorState = 'LIVE' | 'OFFLINE' | 'DISCONNECTED';

export type ConnectionMonitorIssueCode =
  | 'not_configured'
  | 'manually_disconnected'
  | 'token_corrupted'
  | 'token_expired'
  | 'meta_unreachable'
  | 'meta_api_error'
  | 'webhook_unsubscribed'
  | 'webhook_stale'
  | null;

export interface WhatsAppConnectionMonitorSnapshot {
  status: ConnectionMonitorState;
  channelId: string | null;
  source: 'channel' | 'legacy_config' | null;
  label: string | null;
  displayPhoneNumber: string | null;
  verifiedName: string | null;
  phoneNumberId: string | null;
  wabaId: string | null;
  isPrimary: boolean;
  quality: QualityRating;
  limit: MessagingLimit | null;
  checkedAt: string;
  lastSuccessfulHealthCheckAt: string | null;
  lastIncomingWebhookAt: string | null;
  lastOutgoingMessageAt: string | null;
  wabaSubscribed: boolean | null;
  issueCode: ConnectionMonitorIssueCode;
  errorMessage: string | null;
  webhookWarning: string | null;
  apiScopeNote: string;
}

const API_SCOPE_NOTE =
  'Reflects live Meta WhatsApp Cloud API connectivity and credential health. Cloud API runs on Meta servers and does not expose mobile phone online/offline status.';

const OUTGOING_WITHOUT_INBOUND_MS = 24 * 60 * 60 * 1000;
const STALE_WEBHOOK_MS = 7 * 24 * 60 * 60 * 1000;

interface ChannelCandidate {
  source: 'channel' | 'legacy_config';
  channelId: string | null;
  label: string | null;
  phoneNumberId: string;
  wabaId: string | null;
  displayPhoneNumber: string | null;
  verifiedName: string | null;
  accessToken: string;
  status: 'connected' | 'disconnected';
  isPrimary: boolean;
  subscribedAppsAt: string | null;
}

async function resolveMonitorTarget(
  db: SupabaseClient,
  accountId: string,
): Promise<ChannelCandidate | null> {
  const { data: channelRow } = await db
    .from('whatsapp_channels')
    .select(
      'id, label, phone_number_id, waba_id, display_phone_number, verified_name, access_token, status, is_primary, subscribed_apps_at',
    )
    .eq('account_id', accountId)
    .order('is_primary', { ascending: false })
    .order('created_at', { ascending: true })
    .limit(1)
    .maybeSingle();

  if (channelRow) {
    return {
      source: 'channel',
      channelId: channelRow.id as string,
      label: (channelRow.label as string | null | undefined) ?? null,
      phoneNumberId: channelRow.phone_number_id as string,
      wabaId: (channelRow.waba_id as string | null | undefined) ?? null,
      displayPhoneNumber:
        (channelRow.display_phone_number as string | null | undefined) ?? null,
      verifiedName:
        (channelRow.verified_name as string | null | undefined) ?? null,
      accessToken: channelRow.access_token as string,
      status: channelRow.status === 'disconnected' ? 'disconnected' : 'connected',
      isPrimary: Boolean(channelRow.is_primary),
      subscribedAppsAt:
        (channelRow.subscribed_apps_at as string | null | undefined) ?? null,
    };
  }

  const { data: legacyRow } = await db
    .from('whatsapp_config')
    .select('id, phone_number_id, waba_id, access_token, status, subscribed_apps_at')
    .eq('account_id', accountId)
    .maybeSingle();

  if (!legacyRow || !legacyRow.phone_number_id) {
    return null;
  }

  return {
    source: 'legacy_config',
    channelId: null,
    label: 'Primary WhatsApp Config',
    phoneNumberId: legacyRow.phone_number_id as string,
    wabaId: (legacyRow.waba_id as string | null | undefined) ?? null,
    displayPhoneNumber: null,
    verifiedName: null,
    accessToken: legacyRow.access_token as string,
    status: legacyRow.status === 'disconnected' ? 'disconnected' : 'connected',
    isPrimary: true,
    subscribedAppsAt:
      (legacyRow.subscribed_apps_at as string | null | undefined) ?? null,
  };
}

async function queryLatestMessageTimestamp(
  db: SupabaseClient,
  accountId: string,
  channelId: string | null,
  direction: 'inbound' | 'outbound',
): Promise<string | null> {
  let query = db
    .from('messages')
    .select('created_at, conversations!inner(account_id)')
    .eq('conversations.account_id', accountId);

  if (direction === 'inbound') {
    query = query.eq('sender_type', 'customer');
  } else {
    query = query
      .in('sender_type', ['agent', 'bot'])
      .in('status', ['sent', 'delivered', 'read']);
  }

  query = channelId
    ? query.eq('whatsapp_channel_id', channelId)
    : query.is('whatsapp_channel_id', null);

  const { data, error } = await query
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error || !data) return null;
  return (data.created_at as string | null | undefined) ?? null;
}

function classifyMetaFailure(
  err: unknown,
  target: ChannelCandidate,
): { issueCode: ConnectionMonitorIssueCode; errorMessage: string } {
  const isMetaErr =
    err instanceof MetaApiError ||
    (typeof err === 'object' &&
      err !== null &&
      ('code' in err || 'httpStatus' in err || 'fbtraceId' in err));

  if (!isMetaErr) {
    return {
      issueCode: 'meta_unreachable',
      errorMessage:
        'Meta Graph API is unreachable right now (network timeout or connection failure). Check server connectivity to graph.facebook.com.',
    };
  }

  const metaLike = err as { code?: number | null; httpStatus?: number | null };
  const isTokenError =
    metaLike.code === 190 ||
    metaLike.code === 10 ||
    metaLike.code === 200 ||
    metaLike.httpStatus === 401;

  const explained = explainMetaError(err, 'verify_number', {
    phoneNumberId: target.phoneNumberId,
    wabaId: target.wabaId,
  });

  return {
    issueCode: isTokenError ? 'token_expired' : 'meta_api_error',
    errorMessage: explained.summary,
  };
}

function buildWebhookWarning(opts: {
  status: ConnectionMonitorState;
  wabaId: string | null;
  subscribedAppsAt: string | null;
  lastIncomingWebhookAt: string | null;
  lastOutgoingMessageAt: string | null;
  nowMs: number;
}): { code: ConnectionMonitorIssueCode; message: string | null } {
  if (opts.status !== 'LIVE') {
    return { code: null, message: null };
  }

  if (opts.wabaId && !opts.subscribedAppsAt) {
    return {
      code: 'webhook_unsubscribed',
      message:
        'WABA webhook subscription timestamp is missing. Confirm your Meta App is subscribed to this WABA.',
    };
  }

  if (opts.lastOutgoingMessageAt && !opts.lastIncomingWebhookAt) {
    const outAge = opts.nowMs - Date.parse(opts.lastOutgoingMessageAt);
    if (Number.isFinite(outAge) && outAge > OUTGOING_WITHOUT_INBOUND_MS) {
      return {
        code: 'webhook_stale',
        message:
          'Outgoing messages were sent over 24 hours ago with no incoming webhook events recorded on this channel. Verify your Meta Webhook URL and Verify Token.',
      };
    }
  }

  if (opts.lastIncomingWebhookAt) {
    const inAge = opts.nowMs - Date.parse(opts.lastIncomingWebhookAt);
    if (Number.isFinite(inAge) && inAge > STALE_WEBHOOK_MS) {
      return {
        code: 'webhook_stale',
        message:
          'No incoming webhook events received in the last 7 days. Check Meta Webhook delivery if you expect customer replies.',
      };
    }
  }

  return { code: null, message: null };
}

/**
 * Build a read-only live connection snapshot for the account's primary
 * WhatsApp channel (or legacy config fallback). Never sends test messages,
 * never mutates credentials, and never returns secrets.
 */
export async function getConnectionMonitorSnapshot(
  db: SupabaseClient,
  accountId: string,
  now: Date = new Date(),
): Promise<WhatsAppConnectionMonitorSnapshot> {
  const checkedAt = now.toISOString();
  const target = await resolveMonitorTarget(db, accountId);

  if (!target) {
    return {
      status: 'DISCONNECTED',
      channelId: null,
      source: null,
      label: null,
      displayPhoneNumber: null,
      verifiedName: null,
      phoneNumberId: null,
      wabaId: null,
      isPrimary: false,
      quality: 'UNKNOWN',
      limit: null,
      checkedAt,
      lastSuccessfulHealthCheckAt: null,
      lastIncomingWebhookAt: null,
      lastOutgoingMessageAt: null,
      wabaSubscribed: null,
      issueCode: 'not_configured',
      errorMessage:
        'No WhatsApp Cloud API channel is configured. Add a channel in Settings → WhatsApp.',
      webhookWarning: null,
      apiScopeNote: API_SCOPE_NOTE,
    };
  }

  const [lastIncomingWebhookAt, lastOutgoingMessageAt] = await Promise.all([
    queryLatestMessageTimestamp(db, accountId, target.channelId, 'inbound'),
    queryLatestMessageTimestamp(db, accountId, target.channelId, 'outbound'),
  ]);

  const base: Omit<
    WhatsAppConnectionMonitorSnapshot,
    | 'status'
    | 'quality'
    | 'limit'
    | 'lastSuccessfulHealthCheckAt'
    | 'issueCode'
    | 'errorMessage'
    | 'webhookWarning'
  > = {
    channelId: target.channelId,
    source: target.source,
    label: target.label,
    displayPhoneNumber: target.displayPhoneNumber,
    verifiedName: target.verifiedName,
    phoneNumberId: target.phoneNumberId,
    wabaId: target.wabaId,
    isPrimary: target.isPrimary,
    checkedAt,
    lastIncomingWebhookAt,
    lastOutgoingMessageAt,
    wabaSubscribed: target.wabaId ? Boolean(target.subscribedAppsAt) : null,
    apiScopeNote: API_SCOPE_NOTE,
  };

  if (target.status === 'disconnected') {
    return {
      ...base,
      status: 'DISCONNECTED',
      quality: 'UNKNOWN',
      limit: null,
      lastSuccessfulHealthCheckAt: null,
      issueCode: 'manually_disconnected',
      errorMessage:
        'Channel is currently marked disconnected in Settings → WhatsApp. Reconnect it to resume messaging.',
      webhookWarning: null,
    };
  }

  let plainToken: string;
  try {
    plainToken = decrypt(target.accessToken);
  } catch {
    return {
      ...base,
      status: 'DISCONNECTED',
      quality: 'UNKNOWN',
      limit: null,
      lastSuccessfulHealthCheckAt: null,
      issueCode: 'token_corrupted',
      errorMessage:
        'Stored WhatsApp access token could not be decrypted. Re-save your permanent System User token in Settings.',
      webhookWarning: null,
    };
  }

  try {
    const [phoneInfo, phoneHealth] = await Promise.all([
      verifyPhoneNumber({
        phoneNumberId: target.phoneNumberId,
        accessToken: plainToken,
      }),
      Promise.resolve(
        getPhoneNumberHealth({
          phoneNumberId: target.phoneNumberId,
          accessToken: plainToken,
        }),
      ).catch(() => null),
    ]);

    const warning = buildWebhookWarning({
      status: 'LIVE',
      wabaId: target.wabaId,
      subscribedAppsAt: target.subscribedAppsAt,
      lastIncomingWebhookAt,
      lastOutgoingMessageAt,
      nowMs: now.getTime(),
    });

    return {
      ...base,
      displayPhoneNumber:
        phoneInfo.display_phone_number ??
        phoneHealth?.display_phone_number ??
        target.displayPhoneNumber,
      verifiedName: phoneInfo.verified_name ?? target.verifiedName,
      status: 'LIVE',
      quality: parseQualityRating(
        phoneHealth?.quality_rating ?? phoneInfo.quality_rating,
      ),
      limit: parseMessagingLimit(
        phoneHealth?.whatsapp_business_manager_messaging_limit,
      ),
      lastSuccessfulHealthCheckAt: checkedAt,
      issueCode: warning.code,
      errorMessage: null,
      webhookWarning: warning.message,
    };
  } catch (err) {
    const failure = classifyMetaFailure(err, target);
    console.error(
      '[whatsapp/monitor] Meta health check failed:',
      failure.issueCode,
      err instanceof MetaApiError ? `meta_code=${err.code ?? 'none'}` : 'network_error',
    );
    return {
      ...base,
      status: 'OFFLINE',
      quality: 'UNKNOWN',
      limit: null,
      lastSuccessfulHealthCheckAt: null,
      issueCode: failure.issueCode,
      errorMessage: failure.errorMessage,
      webhookWarning: null,
    };
  }
}
