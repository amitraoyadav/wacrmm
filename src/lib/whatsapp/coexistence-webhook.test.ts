import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

const h = vi.hoisted(() => ({
  resolveChannelByPhoneNumberId: vi.fn(),
  findExistingContact: vi.fn(),
}));

vi.mock('@/lib/whatsapp/channels', () => ({
  resolveChannelByPhoneNumberId: h.resolveChannelByPhoneNumberId,
}));

vi.mock('@/lib/contacts/dedupe', () => ({
  findExistingContact: h.findExistingContact,
  isUniqueViolation: () => false,
}));

import {
  handleCoexistenceWebhookChange,
  isCoexistenceWebhookField,
} from './coexistence-webhook';

function makeCoexistenceDb() {
  const messageUpserts: Record<string, unknown>[] = [];
  const channelUpdates: Record<string, unknown>[] = [];
  const convUpdates: Record<string, unknown>[] = [];

  const db = {
    from(table: string) {
      if (table === 'conversations') {
        const b: Record<string, unknown> = {
          select: () => b,
          eq: () => b,
          order: () => b,
          limit: async () => ({ data: [{ id: 'conv-coex-1' }], error: null }),
          update: (patch: Record<string, unknown>) => {
            convUpdates.push(patch);
            return { eq: async () => ({ error: null }) };
          },
        };
        return b;
      }
      if (table === 'messages') {
        return {
          upsert: async (row: Record<string, unknown>) => {
            messageUpserts.push(row);
            return { error: null };
          },
        };
      }
      if (table === 'whatsapp_channels') {
        const b: Record<string, unknown> = {
          update: (patch: Record<string, unknown>) => {
            channelUpdates.push(patch);
            return b;
          },
          eq: () => b,
          then: (resolve: (r: { error: null }) => unknown) => resolve({ error: null }),
        };
        return b;
      }
      throw new Error(`unexpected table: ${table}`);
    },
  } as unknown as SupabaseClient;

  return { db, messageUpserts, channelUpdates, convUpdates };
}

describe('Coexistence webhook handler', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.resolveChannelByPhoneNumberId.mockResolvedValue({
      source: 'channel',
      channelId: 'ch-coex-1',
      accountId: 'acc-1',
      userId: 'user-1',
      phoneNumberId: 'pn-coex-1',
      wabaId: 'waba-1',
      accessToken: 'tok',
      rawAccessToken: 'enc:tok',
      mirrorInboundMedia: true,
      status: 'connected',
      displayPhoneNumber: '+91 88601 49325',
      verifiedName: 'Scrap Nik',
      label: 'Scrap Nik',
    });
    h.findExistingContact.mockResolvedValue({
      id: 'ct-1',
      phone: '+919999000011',
    });
  });

  it('recognizes official coexistence webhook fields', () => {
    expect(isCoexistenceWebhookField('smb_message_echoes')).toBe(true);
    expect(isCoexistenceWebhookField('smb_app_state_sync')).toBe(true);
    expect(isCoexistenceWebhookField('history')).toBe(true);
    expect(isCoexistenceWebhookField('account_update')).toBe(true);
    expect(isCoexistenceWebhookField('messages')).toBe(false);
  });

  it('mirrors mobile app smb_message_echoes as agent messages pinned to the channel', async () => {
    const { db, messageUpserts, convUpdates } = makeCoexistenceDb();

    await handleCoexistenceWebhookChange(
      {
        field: 'smb_message_echoes',
        wabaId: 'waba-1',
        value: {
          metadata: { phone_number_id: 'pn-coex-1' },
          message_echoes: [
            {
              from: '918860149325',
              to: '919999000011',
              id: 'wamid.ECHO_1',
              timestamp: '1700000000',
              type: 'text',
              text: { body: 'Sir we have noted your RC details.' },
            },
          ],
        },
      },
      db,
    );

    expect(messageUpserts).toHaveLength(1);
    expect(messageUpserts[0]).toMatchObject({
      conversation_id: 'conv-coex-1',
      sender_type: 'agent',
      content_type: 'text',
      content_text: 'Sir we have noted your RC details.',
      message_id: 'wamid.ECHO_1',
      whatsapp_channel_id: 'ch-coex-1',
    });
    expect(convUpdates[0].last_message_text).toBe(
      'Sir we have noted your RC details.',
    );
  });

  it('updates smb_state_sync_status on smb_app_state_sync', async () => {
    const { db, channelUpdates } = makeCoexistenceDb();

    await handleCoexistenceWebhookChange(
      {
        field: 'smb_app_state_sync',
        value: { metadata: { phone_number_id: 'pn-coex-1' } },
      },
      db,
    );

    expect(channelUpdates).toHaveLength(1);
    expect(channelUpdates[0]).toMatchObject({
      smb_state_sync_status: 'completed',
      smb_state_sync_error: null,
    });
  });

  it('imports historical chat chunks idempotently and marks history sync completed at 100%', async () => {
    const { db, messageUpserts, channelUpdates } = makeCoexistenceDb();

    await handleCoexistenceWebhookChange(
      {
        field: 'history',
        value: {
          metadata: { phone_number_id: 'pn-coex-1' },
          history: [
            {
              metadata: { phase: 'initial', chunk_order: 1, progress: 100 },
              threads: [
                {
                  to_user_id: '919999000011',
                  messages: [
                    {
                      id: 'wamid.HIST_IN',
                      timestamp: '1700000000',
                      type: 'text',
                      text: { body: 'Old inquiry' },
                    },
                  ],
                  message_echoes: [
                    {
                      id: 'wamid.HIST_OUT',
                      timestamp: '1700000100',
                      type: 'text',
                      text: { body: 'Old reply from mobile app' },
                    },
                  ],
                },
              ],
            },
          ],
        },
      },
      db,
    );

    expect(messageUpserts).toHaveLength(2);
    expect(messageUpserts[0]).toMatchObject({
      sender_type: 'customer',
      message_id: 'wamid.HIST_IN',
      whatsapp_channel_id: 'ch-coex-1',
    });
    expect(messageUpserts[1]).toMatchObject({
      sender_type: 'agent',
      message_id: 'wamid.HIST_OUT',
      whatsapp_channel_id: 'ch-coex-1',
    });
    expect(channelUpdates[0]).toMatchObject({
      history_sync_status: 'completed',
    });
  });

  it('marks coexistence channel disconnected/offboarded on account_update offboarding event', async () => {
    const { db, channelUpdates } = makeCoexistenceDb();

    await handleCoexistenceWebhookChange(
      {
        field: 'account_update',
        wabaId: 'waba-1',
        value: {
          event: 'PARTNER_REMOVED',
        },
      },
      db,
    );

    expect(channelUpdates).toHaveLength(1);
    expect(channelUpdates[0]).toMatchObject({
      coexistence_status: 'disconnected',
      coexistence_disconnect_initiator: 'meta_webhook',
    });
  });
});
