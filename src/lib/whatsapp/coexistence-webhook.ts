import type { SupabaseClient } from '@supabase/supabase-js';
import { resolveChannelByPhoneNumberId } from '@/lib/whatsapp/channels';
import { findExistingContact, isUniqueViolation } from '@/lib/contacts/dedupe';
import { normalizePhone } from '@/lib/whatsapp/phone-utils';

export interface CoexistenceEchoMessage {
  from?: string;
  to?: string;
  id: string;
  timestamp: string;
  type: string;
  text?: { body?: string };
  caption?: string;
  image?: { caption?: string };
  video?: { caption?: string };
  document?: { caption?: string; filename?: string };
}

export interface CoexistenceChange {
  field: string;
  wabaId?: string;
  value: Record<string, unknown>;
}

const COEXISTENCE_WEBHOOK_FIELDS = new Set([
  'smb_message_echoes',
  'smb_app_state_sync',
  'history',
  'account_update',
]);

export function isCoexistenceWebhookField(field: string): boolean {
  return COEXISTENCE_WEBHOOK_FIELDS.has(field);
}

function summarizeEchoBody(msg: CoexistenceEchoMessage): {
  contentType: 'text' | 'image' | 'document' | 'audio' | 'video' | 'location' | 'template' | 'interactive';
  contentText: string;
} {
  const text =
    msg.text?.body ??
    msg.image?.caption ??
    msg.video?.caption ??
    msg.document?.caption ??
    msg.caption ??
    (msg.document?.filename ? `[Document: ${msg.document.filename}]` : null);

  switch (msg.type) {
    case 'image':
    case 'sticker':
      return { contentType: 'image', contentText: text || '[Image]' };
    case 'video':
      return { contentType: 'video', contentText: text || '[Video]' };
    case 'audio':
      return { contentType: 'audio', contentText: '[Audio]' };
    case 'document':
      return { contentType: 'document', contentText: text || '[Document]' };
    case 'location':
      return { contentType: 'location', contentText: '[Location]' };
    case 'interactive':
      return { contentType: 'interactive', contentText: text || '[Interactive]' };
    default:
      return { contentType: 'text', contentText: text || `[${msg.type || 'text'}]` };
  }
}

async function resolveOwnerUserId(
  db: SupabaseClient,
  accountId: string,
  channelUserId: string | null,
): Promise<string | null> {
  if (channelUserId) return channelUserId;
  const { data } = await db
    .from('accounts')
    .select('owner_user_id')
    .eq('id', accountId)
    .maybeSingle();
  return (data as { owner_user_id?: string | null } | null)?.owner_user_id ?? null;
}

async function ensureContactAndConversation(
  db: SupabaseClient,
  opts: {
    accountId: string;
    ownerUserId: string;
    channelId: string | null;
    recipientPhone: string;
    contactName?: string | null;
  },
): Promise<{ contactId: string; conversationId: string } | null> {
  const { accountId, ownerUserId, channelId, recipientPhone, contactName } = opts;
  const normalized = normalizePhone(recipientPhone);
  if (!normalized) return null;

  let contact = await findExistingContact(db, accountId, recipientPhone);
  if (!contact) {
    const { data: created, error } = await db
      .from('contacts')
      .insert({
        account_id: accountId,
        user_id: ownerUserId,
        phone: recipientPhone,
        name: contactName?.trim() || null,
      })
      .select('*')
      .single();

    if (error || !created) {
      if (isUniqueViolation(error)) {
        contact = await findExistingContact(db, accountId, recipientPhone);
      }
    } else {
      contact = created;
    }
  }
  if (!contact) return null;

  // Channel-scoped lookup first (063+); fallback to legacy (pre-063)
  if (channelId) {
    const { data: chConvs } = await db
      .from('conversations')
      .select('id')
      .eq('account_id', accountId)
      .eq('contact_id', contact.id)
      .eq('whatsapp_channel_id', channelId)
      .order('created_at', { ascending: true })
      .limit(1);
    if (chConvs && chConvs.length > 0) {
      return { contactId: contact.id, conversationId: chConvs[0].id };
    }
  } else {
    const { data: existingConvs } = await db
      .from('conversations')
      .select('id')
      .eq('account_id', accountId)
      .eq('contact_id', contact.id)
      .order('created_at', { ascending: true })
      .limit(1);
    if (existingConvs && existingConvs.length > 0) {
      return { contactId: contact.id, conversationId: existingConvs[0].id };
    }
  }

  const { data: newConv, error: convErr } = await db
    .from('conversations')
    .insert({
      account_id: accountId,
      user_id: ownerUserId,
      contact_id: contact.id,
      ...(channelId ? { whatsapp_channel_id: channelId } : {}),
    })
    .select('id')
    .single();

  if (convErr || !newConv) {
    if (isUniqueViolation(convErr)) {
      const { data: fallback } = await db
        .from('conversations')
        .select('id')
        .eq('account_id', accountId)
        .eq('contact_id', contact.id)
        .order('created_at', { ascending: true })
        .limit(1);
      if (fallback && fallback.length > 0) {
        return { contactId: contact.id, conversationId: fallback[0].id };
      }
    }
    return null;
  }

  return { contactId: contact.id, conversationId: newConv.id };
}

function metaSecondsToIso(ts: string | undefined): string {
  const seconds = Number.parseInt(ts ?? '', 10);
  return Number.isFinite(seconds) && seconds > 0
    ? new Date(seconds * 1000).toISOString()
    : new Date().toISOString();
}

/**
 * Handle WhatsApp Business App Coexistence webhook fields cleanly and
 * idempotently without triggering AI auto-replies, flows, or automations.
 */
export async function handleCoexistenceWebhookChange(
  change: CoexistenceChange,
  db: SupabaseClient,
): Promise<void> {
  const { field, value, wabaId } = change;
  const metadata =
    value.metadata && typeof value.metadata === 'object'
      ? (value.metadata as Record<string, unknown>)
      : {};
  const phoneNumberId =
    typeof metadata.phone_number_id === 'string'
      ? metadata.phone_number_id
      : undefined;

  if (field === 'smb_message_echoes') {
    if (!phoneNumberId) return;
    const channel = await resolveChannelByPhoneNumberId(db, phoneNumberId);
    if (!channel) return;
    const ownerUserId = await resolveOwnerUserId(
      db,
      channel.accountId,
      channel.userId,
    );
    if (!ownerUserId) return;

    const echoes = Array.isArray(value.message_echoes)
      ? (value.message_echoes as CoexistenceEchoMessage[])
      : [];

    for (const echo of echoes) {
      if (!echo?.id || !echo?.to) continue;
      const thread = await ensureContactAndConversation(db, {
        accountId: channel.accountId,
        ownerUserId,
        channelId: channel.channelId,
        recipientPhone: echo.to,
      });
      if (!thread) continue;

      const { contentType, contentText } = summarizeEchoBody(echo);
      const createdAt = metaSecondsToIso(echo.timestamp);

      await db
        .from('messages')
        .upsert(
          {
            conversation_id: thread.conversationId,
            sender_type: 'agent',
            content_type: contentType,
            content_text: contentText,
            message_id: echo.id,
            status: 'sent',
            created_at: createdAt,
            ...(channel.channelId
              ? { whatsapp_channel_id: channel.channelId }
              : {}),
          },
          { onConflict: 'conversation_id,message_id', ignoreDuplicates: true },
        );

      await db
        .from('conversations')
        .update({
          last_message_text: contentText,
          last_message_at: createdAt,
          updated_at: new Date().toISOString(),
        })
        .eq('id', thread.conversationId);
    }
    return;
  }

  if (field === 'smb_app_state_sync') {
    if (!phoneNumberId) return;
    const channel = await resolveChannelByPhoneNumberId(db, phoneNumberId);
    if (!channel?.channelId) return;

    await db
      .from('whatsapp_channels')
      .update({
        smb_state_sync_status: 'completed',
        smb_state_sync_at: new Date().toISOString(),
        smb_state_sync_error: null,
      })
      .eq('id', channel.channelId)
      .eq('account_id', channel.accountId);
    return;
  }

  if (field === 'history') {
    if (!phoneNumberId) return;
    const channel = await resolveChannelByPhoneNumberId(db, phoneNumberId);
    if (!channel) return;
    const ownerUserId = await resolveOwnerUserId(
      db,
      channel.accountId,
      channel.userId,
    );
    if (!ownerUserId) return;

    const historyChunks = Array.isArray(value.history)
      ? (value.history as Record<string, unknown>[])
      : [];
    let highestProgress = 0;

    for (const chunk of historyChunks) {
      const chunkMeta =
        chunk.metadata && typeof chunk.metadata === 'object'
          ? (chunk.metadata as Record<string, unknown>)
          : {};
      if (typeof chunkMeta.progress === 'number') {
        highestProgress = Math.max(highestProgress, chunkMeta.progress);
      }

      const threads = Array.isArray(chunk.threads)
        ? (chunk.threads as Record<string, unknown>[])
        : [];
      for (const thread of threads) {
        const peerPhone =
          typeof thread.to_user_id === 'string'
            ? thread.to_user_id
            : typeof thread.id === 'string'
              ? thread.id
              : null;
        if (!peerPhone) continue;

        const ensured = await ensureContactAndConversation(db, {
          accountId: channel.accountId,
          ownerUserId,
          channelId: channel.channelId,
          recipientPhone: peerPhone,
        });
        if (!ensured) continue;

        const customerMessages = Array.isArray(thread.messages)
          ? (thread.messages as CoexistenceEchoMessage[])
          : [];
        const appEchoes = Array.isArray(thread.message_echoes)
          ? (thread.message_echoes as CoexistenceEchoMessage[])
          : [];

        const combined: { msg: CoexistenceEchoMessage; senderType: 'customer' | 'agent' }[] = [
          ...customerMessages.map((msg) => ({ msg, senderType: 'customer' as const })),
          ...appEchoes.map((msg) => ({ msg, senderType: 'agent' as const })),
        ];

        for (const item of combined) {
          if (!item.msg?.id) continue;
          const { contentType, contentText } = summarizeEchoBody(item.msg);
          await db
            .from('messages')
            .upsert(
              {
                conversation_id: ensured.conversationId,
                sender_type: item.senderType,
                content_type: contentType,
                content_text: contentText,
                message_id: item.msg.id,
                status: item.senderType === 'customer' ? 'delivered' : 'sent',
                created_at: metaSecondsToIso(item.msg.timestamp),
                ...(channel.channelId
                  ? { whatsapp_channel_id: channel.channelId }
                  : {}),
              },
              { onConflict: 'conversation_id,message_id', ignoreDuplicates: true },
            );
        }
      }
    }

    if (channel.channelId) {
      await db
        .from('whatsapp_channels')
        .update({
          history_sync_status: highestProgress >= 100 ? 'completed' : 'pending',
          history_sync_at: new Date().toISOString(),
          history_sync_error: null,
        })
        .eq('id', channel.channelId)
        .eq('account_id', channel.accountId);
    }
    return;
  }

  if (field === 'account_update') {
    const eventName =
      typeof value.event === 'string' ? value.event.toUpperCase() : '';
    const isDisconnect =
      eventName.includes('PARTNER_REMOVED') ||
      eventName.includes('DISABLE') ||
      eventName.includes('OFFBOARD');
    if (!isDisconnect) return;

    const targetId = phoneNumberId || wabaId;
    if (!targetId) return;

    const matchColumn = phoneNumberId ? 'phone_number_id' : 'waba_id';
    await db
      .from('whatsapp_channels')
      .update({
        coexistence_status: eventName.includes('OFFBOARD')
          ? 'offboarded'
          : 'disconnected',
        coexistence_disconnected_at: new Date().toISOString(),
        coexistence_disconnect_reason:
          typeof value.ban_info === 'string' ? value.ban_info : eventName,
        coexistence_disconnect_initiator: 'meta_webhook',
      })
      .eq(matchColumn, targetId)
      .eq('is_coexistence', true);
  }
}
