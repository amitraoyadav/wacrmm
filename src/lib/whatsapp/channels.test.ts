import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: (val: string) => {
    if (val === 'corrupt') throw new Error('bad ciphertext');
    return val.replace(/^enc:/, '');
  },
}));

import {
  ChannelResolutionError,
  inferEnvironmentLabel,
  listAccountChannels,
  matchingChannelVerifyToken,
  resolveChannelByPhoneNumberId,
  resolveOutboundChannel,
  resolveWabaCredentials,
  toChannelSummary,
} from './channels';
import type { WhatsAppChannel } from '@/types';

function makeChannelRow(overrides: Partial<WhatsAppChannel> = {}): WhatsAppChannel {
  return {
    id: 'ch-1',
    account_id: 'acc-1',
    user_id: 'user-1',
    phone_number_id: 'pn-prod-1',
    waba_id: 'waba-prod-1',
    display_phone_number: '+91 88601 49325',
    verified_name: 'Scrap Nik',
    label: 'Scrap Nik Business',
    access_token: 'enc:prod-token',
    verify_token: 'enc:verify-prod',
    status: 'connected',
    is_primary: true,
    mirror_inbound_media: true,
    onboarding_mode: 'manual',
    is_coexistence: false,
    coexistence_status: 'none',
    history_sync_status: 'not_started',
    smb_state_sync_status: 'not_started',
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
    ...overrides,
  };
}

interface MockDbOptions {
  channels?: WhatsAppChannel[];
  legacyConfigs?: Record<string, unknown>[];
}

function makeMockDb(opts: MockDbOptions = {}): SupabaseClient {
  const channels = opts.channels ?? [];
  const legacyConfigs = opts.legacyConfigs ?? [];

  return {
    from(table: string) {
      const filters: { col: string; val: unknown }[] = [];
      const applyFilters = <T extends Record<string, unknown>>(rows: T[]): T[] =>
        rows.filter((row) =>
          filters.every((f) => row[f.col] === f.val),
        );

      if (table === 'whatsapp_channels') {
        const builder: Record<string, unknown> = {
          select: () => builder,
          eq: (col: string, val: unknown) => {
            filters.push({ col, val });
            return builder;
          },
          not: () => builder,
          order: () => builder,
          limit: () => builder,
          maybeSingle: async () => ({
            data: applyFilters(channels as unknown as Record<string, unknown>[])[0] ?? null,
            error: null,
          }),
          then: (resolve: (r: { data: unknown[]; error: null }) => unknown) =>
            resolve({
              data: applyFilters(channels as unknown as Record<string, unknown>[]),
              error: null,
            }),
        };
        return builder;
      }

      if (table === 'whatsapp_config') {
        const builder: Record<string, unknown> = {
          select: () => builder,
          eq: (col: string, val: unknown) => {
            filters.push({ col, val });
            return builder;
          },
          maybeSingle: async () => ({
            data: applyFilters(legacyConfigs)[0] ?? null,
            error: null,
          }),
          single: async () => {
            const matched = applyFilters(legacyConfigs);
            if (matched.length !== 1) {
              return { data: null, error: { message: 'not found' } };
            }
            return { data: matched[0], error: null };
          },
          then: (resolve: (r: { data: unknown[]; error: null }) => unknown) =>
            resolve({
              data: applyFilters(legacyConfigs),
              error: null,
            }),
        };
        return builder;
      }

      throw new Error(`unexpected table: ${table}`);
    },
  } as unknown as SupabaseClient;
}

describe('whatsapp channels abstraction', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('infers test vs production environment labels', () => {
    expect(
      inferEnvironmentLabel({
        verifiedName: 'Test Number',
        displayPhoneNumber: '+1 555-160-9701',
      }),
    ).toBe('test');
    expect(
      inferEnvironmentLabel({
        verifiedName: 'Scrap Nik',
        displayPhoneNumber: '+91 88601 49325',
      }),
    ).toBe('production');
  });

  it('strips secrets in toChannelSummary', () => {
    const summary = toChannelSummary(makeChannelRow());
    expect('access_token' in summary).toBe(false);
    expect('verify_token' in summary).toBe(false);
    expect(summary.has_access_token).toBe(true);
    expect(summary.has_verify_token).toBe(true);
    expect(summary.environment_label).toBe('production');
  });

  it('uses legacy whatsapp_config when no explicit or conversation channel is set', async () => {
    const db = makeMockDb({
      legacyConfigs: [
        {
          id: 'cfg-1',
          account_id: 'acc-1',
          user_id: 'user-1',
          phone_number_id: '1453734591157328',
          waba_id: '1972659610379474',
          access_token: 'enc:test-token',
          mirror_inbound_media: true,
        },
      ],
      channels: [makeChannelRow()],
    });

    const resolved = await resolveOutboundChannel(db, 'acc-1');
    expect(resolved.source).toBe('legacy_config');
    expect(resolved.channelId).toBeNull();
    expect(resolved.phoneNumberId).toBe('1453734591157328');
    expect(resolved.accessToken).toBe('test-token');
  });

  it('honors conversationChannelId affinity without falling back to legacy config', async () => {
    const db = makeMockDb({
      legacyConfigs: [
        {
          id: 'cfg-1',
          account_id: 'acc-1',
          user_id: 'user-1',
          phone_number_id: '1453734591157328',
          access_token: 'enc:test-token',
        },
      ],
      channels: [makeChannelRow({ id: 'ch-prod', phone_number_id: 'pn-prod-99' })],
    });

    const resolved = await resolveOutboundChannel(db, 'acc-1', {
      conversationChannelId: 'ch-prod',
    });
    expect(resolved.source).toBe('channel');
    expect(resolved.channelId).toBe('ch-prod');
    expect(resolved.phoneNumberId).toBe('pn-prod-99');
    expect(resolved.accessToken).toBe('prod-token');
  });

  it('enforces strict account isolation on explicit or conversation channelId', async () => {
    const db = makeMockDb({
      legacyConfigs: [
        {
          id: 'cfg-1',
          account_id: 'acc-1',
          user_id: 'user-1',
          phone_number_id: '1453734591157328',
          access_token: 'enc:test-token',
        },
      ],
      channels: [makeChannelRow({ id: 'ch-other', account_id: 'acc-2' })],
    });

    await expect(
      resolveOutboundChannel(db, 'acc-1', { channelId: 'ch-other' }),
    ).rejects.toMatchObject({
      code: 'channel_not_found',
      status: 400,
    });
  });

  it('rejects disconnected channels instead of falling back', async () => {
    const db = makeMockDb({
      legacyConfigs: [
        {
          id: 'cfg-1',
          account_id: 'acc-1',
          phone_number_id: '1453734591157328',
          access_token: 'enc:test-token',
        },
      ],
      channels: [makeChannelRow({ id: 'ch-disc', status: 'disconnected' })],
    });

    await expect(
      resolveOutboundChannel(db, 'acc-1', { channelId: 'ch-disc' }),
    ).rejects.toBeInstanceOf(ChannelResolutionError);
  });

  it('routes inbound phone_number_id across whatsapp_channels and legacy config and rejects unknown/disconnected', async () => {
    const db = makeMockDb({
      legacyConfigs: [
        {
          id: 'cfg-1',
          account_id: 'acc-1',
          user_id: 'user-1',
          phone_number_id: '1453734591157328',
          access_token: 'enc:test-token',
        },
      ],
      channels: [
        makeChannelRow({ id: 'ch-prod', phone_number_id: 'pn-prod-1' }),
        makeChannelRow({
          id: 'ch-disc',
          phone_number_id: 'pn-disc',
          status: 'disconnected',
        }),
      ],
    });

    const prod = await resolveChannelByPhoneNumberId(db, 'pn-prod-1');
    expect(prod?.channelId).toBe('ch-prod');
    expect(prod?.accountId).toBe('acc-1');

    const legacy = await resolveChannelByPhoneNumberId(db, '1453734591157328');
    expect(legacy?.channelId).toBeNull();
    expect(legacy?.source).toBe('legacy_config');

    expect(await resolveChannelByPhoneNumberId(db, 'pn-disc')).toBeNull();
    expect(await resolveChannelByPhoneNumberId(db, 'pn-unknown')).toBeNull();
  });

  it('matches verify tokens on whatsapp_channels while ignoring corrupt rows', async () => {
    const db = makeMockDb({
      channels: [
        makeChannelRow({ id: 'ch-bad', verify_token: 'corrupt' }),
        makeChannelRow({ id: 'ch-ok', verify_token: 'enc:secret-123' }),
      ],
    });

    expect(await matchingChannelVerifyToken(db, 'secret-123')).toBe(true);
    expect(await matchingChannelVerifyToken(db, 'wrong')).toBe(false);
  });

  it('resolves WABA credentials and lists safe channel summaries', async () => {
    const db = makeMockDb({
      legacyConfigs: [
        {
          id: 'cfg-1',
          account_id: 'acc-1',
          phone_number_id: '1453734591157328',
          waba_id: '1972659610379474',
          access_token: 'enc:test-token',
        },
      ],
      channels: [makeChannelRow({ id: 'ch-1', waba_id: 'waba-2' })],
    });

    const byWaba = await resolveWabaCredentials(db, 'acc-1', { wabaId: 'waba-2' });
    expect(byWaba.channelId).toBe('ch-1');

    const listing = await listAccountChannels(db, 'acc-1');
    expect(listing.legacyConfig?.environment_label).toBe('test');
    expect(listing.channels).toHaveLength(1);
    expect(listing.channels[0].environment_label).toBe('production');
  });
});
