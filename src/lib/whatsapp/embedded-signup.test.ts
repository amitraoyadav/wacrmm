import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

const h = vi.hoisted(() => ({
  exchangeEmbeddedSignupCode: vi.fn(),
  getWabaPhoneNumberDetails: vi.fn(),
  listWabaPhoneNumbers: vi.fn(),
  subscribeWabaToApp: vi.fn(),
  requestCoexistenceSync: vi.fn(),
  registerPhoneNumber: vi.fn(),
}));

vi.mock('@/lib/whatsapp/meta-api', () => ({
  exchangeEmbeddedSignupCode: h.exchangeEmbeddedSignupCode,
  getWabaPhoneNumberDetails: h.getWabaPhoneNumberDetails,
  listWabaPhoneNumbers: h.listWabaPhoneNumbers,
  subscribeWabaToApp: h.subscribeWabaToApp,
  requestCoexistenceSync: h.requestCoexistenceSync,
  registerPhoneNumber: h.registerPhoneNumber,
}));

vi.mock('@/lib/whatsapp/encryption', () => ({
  encrypt: (val: string) => `enc:${val}`,
  decrypt: (val: string) => val.replace(/^enc:/, ''),
}));

import {
  completeEmbeddedSignup,
  detectCoexistenceOnboarding,
  EmbeddedSignupError,
  isTrustedMetaOrigin,
  parseEmbeddedSignupMessage,
} from './embedded-signup';

function makeSignupDb(opts: {
  legacyMatch?: { account_id: string } | null;
  existingChannel?: Record<string, unknown> | null;
  existingCount?: number;
}) {
  const writes: { table: string; op: 'insert' | 'update'; payload: Record<string, unknown> }[] = [];

  const db = {
    from(table: string) {
      if (table === 'whatsapp_config') {
        const b: Record<string, unknown> = {
          select: () => b,
          eq: () => b,
          maybeSingle: async () => ({ data: opts.legacyMatch ?? null, error: null }),
        };
        return b;
      }

      if (table === 'whatsapp_channels') {
        let isHeadCount = false;
        const b: Record<string, unknown> = {
          select: (_cols?: string, cfg?: { count?: string; head?: boolean }) => {
            if (cfg?.head) isHeadCount = true;
            return b;
          },
          eq: () => b,
          maybeSingle: async () => ({
            data: opts.existingChannel ?? null,
            error: null,
          }),
          insert: (payload: Record<string, unknown>) => {
            writes.push({ table, op: 'insert', payload });
            return {
              select: () => ({
                single: async () => ({
                  data: {
                    id: 'ch-coex-1',
                    created_at: '2026-12-01T00:00:00Z',
                    updated_at: '2026-12-01T00:00:00Z',
                    ...payload,
                  },
                  error: null,
                }),
              }),
            };
          },
          update: (payload: Record<string, unknown>) => {
            writes.push({ table, op: 'update', payload });
            return {
              eq: () => ({
                eq: () => ({
                  select: () => ({
                    single: async () => ({
                      data: {
                        id: opts.existingChannel?.id ?? 'ch-coex-1',
                        created_at: '2026-12-01T00:00:00Z',
                        updated_at: '2026-12-01T00:00:00Z',
                        ...payload,
                      },
                      error: null,
                    }),
                  }),
                }),
              }),
            };
          },
          then: (resolve: (r: { count: number; error: null }) => unknown) => {
            if (isHeadCount) {
              return resolve({ count: opts.existingCount ?? 0, error: null });
            }
            return resolve({ count: 0, error: null });
          },
        };
        return b;
      }

      throw new Error(`unexpected table: ${table}`);
    },
  } as unknown as SupabaseClient;

  return { db, writes };
}

describe('Embedded Signup helpers & Coexistence flow', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('META_APP_ID', '1234567890');
    vi.stubEnv('META_APP_SECRET', 'test-app-secret');

    h.exchangeEmbeddedSignupCode.mockResolvedValue({ accessToken: 'meta-biz-tok' });
    h.subscribeWabaToApp.mockResolvedValue(undefined);
    h.getWabaPhoneNumberDetails.mockResolvedValue({
      id: '998877665544',
      display_phone_number: '+91 88601 49325',
      verified_name: 'Scrap Nik',
      platform_type: 'SMB',
      is_on_biz_app: true,
    });
    h.requestCoexistenceSync.mockResolvedValue({ requestId: 'req-sync-1', success: true });
  });

  it('validates trusted Facebook origins and parses WA_EMBEDDED_SIGNUP messages safely', () => {
    expect(isTrustedMetaOrigin('https://www.facebook.com')).toBe(true);
    expect(isTrustedMetaOrigin('https://web.facebook.com')).toBe(true);
    expect(isTrustedMetaOrigin('https://evil-facebook.com')).toBe(false);
    expect(isTrustedMetaOrigin('http://www.facebook.com')).toBe(false);

    const parsed = parseEmbeddedSignupMessage(
      JSON.stringify({
        type: 'WA_EMBEDDED_SIGNUP',
        event: 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING',
        data: {
          waba_id: '111222333444',
          phone_number_id: '998877665544',
          business_id: '555666',
        },
      }),
    );
    expect(parsed).toEqual({
      type: 'WA_EMBEDDED_SIGNUP',
      event: 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING',
      wabaId: '111222333444',
      phoneNumberId: '998877665544',
      businessId: '555666',
      currentStep: null,
      errorMessage: null,
    });

    expect(parseEmbeddedSignupMessage('{"type":"OTHER"}')).toBeNull();
  });

  it('detects coexistence onboarding accurately', () => {
    expect(
      detectCoexistenceOnboarding('FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING', null),
    ).toBe(true);
    expect(
      detectCoexistenceOnboarding('FINISH', {
        id: '1',
        platform_type: 'SMB',
        is_on_biz_app: true,
      }),
    ).toBe(true);
    expect(
      detectCoexistenceOnboarding('FINISH', {
        id: '1',
        platform_type: 'CLOUD_API',
        is_on_biz_app: false,
      }),
    ).toBe(false);
  });

  it('exchanges code, encrypts credentials, saves coexistence metadata without calling registerPhoneNumber, and never leaks tokens', async () => {
    const { db, writes } = makeSignupDb({ existingCount: 0 });

    const result = await completeEmbeddedSignup(db, {
      accountId: 'acc-1',
      userId: 'admin-1',
      code: 'oauth-short-code',
      wabaId: '111222333444',
      phoneNumberId: '998877665544',
      event: 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING',
      label: 'Scrap Nik',
    });

    expect(h.exchangeEmbeddedSignupCode).toHaveBeenCalledWith({
      code: 'oauth-short-code',
      appId: '1234567890',
      appSecret: 'test-app-secret',
      redirectUri: undefined,
    });
    expect(h.subscribeWabaToApp).toHaveBeenCalledWith({
      wabaId: '111222333444',
      accessToken: 'meta-biz-tok',
    });
    // Coexistence must never trigger /register on the phone number
    expect(h.registerPhoneNumber).not.toHaveBeenCalled();
    expect(h.requestCoexistenceSync).toHaveBeenCalledTimes(2);

    expect(writes).toHaveLength(1);
    expect(writes[0].op).toBe('insert');
    expect(writes[0].payload.access_token).toBe('enc:meta-biz-tok');
    expect(writes[0].payload.onboarding_mode).toBe('coexistence');
    expect(writes[0].payload.is_coexistence).toBe(true);
    expect(writes[0].payload.coexistence_status).toBe('active');
    expect(writes[0].payload.platform_type).toBe('SMB');
    expect(writes[0].payload.smb_state_sync_status).toBe('accepted');
    expect(writes[0].payload.history_sync_status).toBe('accepted');

    expect(result.isCoexistence).toBe(true);
    expect('access_token' in result.channel).toBe(false);
    expect('verify_token' in result.channel).toBe(false);
    expect(result.channel.display_phone_number).toBe('+91 88601 49325');
  });

  it('refuses colliding with legacy whatsapp_config phone_number_id', async () => {
    const { db, writes } = makeSignupDb({
      legacyMatch: { account_id: 'acc-1' },
    });

    await expect(
      completeEmbeddedSignup(db, {
        accountId: 'acc-1',
        userId: 'admin-1',
        code: 'oauth-code',
        wabaId: '111222333444',
        phoneNumberId: '1453734591157328',
      }),
    ).rejects.toMatchObject({
      code: 'phone_already_in_legacy_config',
      status: 409,
    });
    expect(writes).toHaveLength(0);
  });

  it('enforces cross-account isolation when phone_number_id belongs to another account', async () => {
    const { db, writes } = makeSignupDb({
      existingChannel: { id: 'ch-other', account_id: 'acc-other' },
    });

    await expect(
      completeEmbeddedSignup(db, {
        accountId: 'acc-1',
        userId: 'admin-1',
        code: 'oauth-code',
        wabaId: '111222333444',
        phoneNumberId: '998877665544',
      }),
    ).rejects.toBeInstanceOf(EmbeddedSignupError);
    expect(writes).toHaveLength(0);
  });
});
