import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  verifyPhoneNumber: vi.fn(),
  getPhoneNumberHealth: vi.fn(),
  decrypt: vi.fn((val: string) => {
    if (val === 'corrupt') throw new Error('bad ciphertext');
    return val.replace(/^enc:/, '');
  }),
}));

vi.mock('@/lib/whatsapp/meta-api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/whatsapp/meta-api')>(
    '@/lib/whatsapp/meta-api',
  );
  return {
    ...actual,
    verifyPhoneNumber: h.verifyPhoneNumber,
    getPhoneNumberHealth: h.getPhoneNumberHealth,
  };
});

vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: h.decrypt,
}));

import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { getConnectionMonitorSnapshot } from './connection-monitor';

interface MockDbOptions {
  channel?: Record<string, unknown> | null;
  legacyConfig?: Record<string, unknown> | null;
  lastInboundAt?: string | null;
  lastOutboundAt?: string | null;
}

function makeMockDb(opts: MockDbOptions = {}) {
  return {
    from: (table: string) => {
      const filters: {
        senderType?: string;
        senderTypes?: string[];
        statuses?: string[];
      } = {};
      const builder: Record<string, unknown> = {
        select: () => builder,
        eq: (col: string, val: unknown) => {
          if (col === 'sender_type' && typeof val === 'string') {
            filters.senderType = val;
          }
          return builder;
        },
        in: (col: string, vals: string[]) => {
          if (col === 'sender_type') filters.senderTypes = vals;
          if (col === 'status') filters.statuses = vals;
          return builder;
        },
        is: () => builder,
        order: () => builder,
        limit: () => builder,
        maybeSingle: async () => {
          if (table === 'whatsapp_channels') {
            return { data: opts.channel ?? null, error: null };
          }
          if (table === 'whatsapp_config') {
            return { data: opts.legacyConfig ?? null, error: null };
          }
          if (table === 'messages') {
            if (filters.senderType === 'customer') {
              return {
                data: opts.lastInboundAt ? { created_at: opts.lastInboundAt } : null,
                error: null,
              };
            }
            if (filters.senderTypes?.includes('agent')) {
              return {
                data: opts.lastOutboundAt ? { created_at: opts.lastOutboundAt } : null,
                error: null,
              };
            }
          }
          return { data: null, error: null };
        },
      };
      return builder;
    },
  } as unknown as Parameters<typeof getConnectionMonitorSnapshot>[0];
}

const KANIKA_CHANNEL = {
  id: 'ch-kanika',
  account_id: 'acc-1',
  label: 'Kanika',
  phone_number_id: '1280528115153999',
  waba_id: '1597683902038097',
  display_phone_number: '+91 81422 34703',
  verified_name: 'kanika',
  access_token: 'enc:secret-system-token',
  status: 'connected',
  is_primary: true,
  subscribed_apps_at: '2026-12-03T18:27:54.8+00:00',
};

beforeEach(() => {
  h.verifyPhoneNumber.mockReset();
  h.getPhoneNumberHealth.mockReset();
  h.decrypt.mockClear();
});

describe('getConnectionMonitorSnapshot', () => {
  it('returns DISCONNECTED when neither whatsapp_channels nor whatsapp_config exists', async () => {
    const db = makeMockDb();
    const now = new Date('2026-12-06T18:00:00.000Z');
    const snap = await getConnectionMonitorSnapshot(db, 'acc-1', now);

    expect(snap.status).toBe('DISCONNECTED');
    expect(snap.issueCode).toBe('not_configured');
    expect(snap.lastSuccessfulHealthCheckAt).toBeNull();
    expect(h.verifyPhoneNumber).not.toHaveBeenCalled();
  });

  it('returns LIVE with verified business metadata, timestamps, and zero exposed secrets', async () => {
    h.verifyPhoneNumber.mockResolvedValue({
      id: '1280528115153999',
      display_phone_number: '+91 81422 34703',
      verified_name: 'kanika',
      quality_rating: 'GREEN',
    });
    h.getPhoneNumberHealth.mockResolvedValue({
      id: '1280528115153999',
      display_phone_number: '+91 81422 34703',
      quality_rating: 'GREEN',
      whatsapp_business_manager_messaging_limit: 'TIER_250',
    });

    const now = new Date('2026-12-06T18:00:00.000Z');
    const db = makeMockDb({
      channel: KANIKA_CHANNEL,
      lastInboundAt: '2026-12-06T17:45:00.000Z',
      lastOutboundAt: '2026-12-06T17:46:00.000Z',
    });

    const snap = await getConnectionMonitorSnapshot(db, 'acc-1', now);

    expect(snap.status).toBe('LIVE');
    expect(snap.phoneNumberId).toBe('1280528115153999');
    expect(snap.verifiedName).toBe('kanika');
    expect(snap.displayPhoneNumber).toBe('+91 81422 34703');
    expect(snap.quality).toBe('GREEN');
    expect(snap.limit).toEqual({ kind: 'tier', perDay: 250 });
    expect(snap.lastSuccessfulHealthCheckAt).toBe('2026-12-06T18:00:00.000Z');
    expect(snap.lastIncomingWebhookAt).toBe('2026-12-06T17:45:00.000Z');
    expect(snap.lastOutgoingMessageAt).toBe('2026-12-06T17:46:00.000Z');
    expect(snap.webhookWarning).toBeNull();
    expect(snap.apiScopeNote.toLowerCase()).toContain('mobile phone');

    const serialized = JSON.stringify(snap);
    expect(serialized).not.toContain('secret-system-token');
    expect(serialized).not.toContain('enc:');
  });

  it('returns OFFLINE with token_expired when Meta returns OAuth error 190', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    h.verifyPhoneNumber.mockRejectedValue(
      new MetaApiError('Error validating access token: Session has expired', {
        httpStatus: 401,
        code: 190,
        subcode: 463,
      }),
    );

    const db = makeMockDb({ channel: KANIKA_CHANNEL });
    const snap = await getConnectionMonitorSnapshot(db, 'acc-1');

    expect(snap.status).toBe('OFFLINE');
    expect(snap.issueCode).toBe('token_expired');
    expect(snap.lastSuccessfulHealthCheckAt).toBeNull();
    expect(snap.errorMessage).toContain('token');
    expect(JSON.stringify(snap)).not.toContain('secret-system-token');
  });

  it('returns OFFLINE with meta_unreachable on network timeout', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    h.verifyPhoneNumber.mockRejectedValue(new TypeError('fetch failed'));

    const db = makeMockDb({ channel: KANIKA_CHANNEL });
    const snap = await getConnectionMonitorSnapshot(db, 'acc-1');

    expect(snap.status).toBe('OFFLINE');
    expect(snap.issueCode).toBe('meta_unreachable');
    expect(snap.errorMessage).toContain('unreachable');
  });

  it('returns DISCONNECTED when channel status is disconnected or token is corrupted', async () => {
    const dbDisc = makeMockDb({
      channel: { ...KANIKA_CHANNEL, status: 'disconnected' },
    });
    const discSnap = await getConnectionMonitorSnapshot(dbDisc, 'acc-1');
    expect(discSnap.status).toBe('DISCONNECTED');
    expect(discSnap.issueCode).toBe('manually_disconnected');
    expect(h.verifyPhoneNumber).not.toHaveBeenCalled();

    const dbCorrupt = makeMockDb({
      channel: { ...KANIKA_CHANNEL, access_token: 'corrupt' },
    });
    const corruptSnap = await getConnectionMonitorSnapshot(dbCorrupt, 'acc-1');
    expect(corruptSnap.status).toBe('DISCONNECTED');
    expect(corruptSnap.issueCode).toBe('token_corrupted');
  });

  it('flags webhook_stale when outgoing messages went out >24h ago with no inbound webhooks', async () => {
    h.verifyPhoneNumber.mockResolvedValue({
      id: '1280528115153999',
      display_phone_number: '+91 81422 34703',
      verified_name: 'kanika',
      quality_rating: 'GREEN',
    });
    h.getPhoneNumberHealth.mockResolvedValue(null);

    const now = new Date('2026-12-06T18:00:00.000Z');
    const db = makeMockDb({
      channel: KANIKA_CHANNEL,
      lastInboundAt: null,
      lastOutboundAt: '2026-12-04T12:00:00.000Z',
    });

    const snap = await getConnectionMonitorSnapshot(db, 'acc-1', now);
    expect(snap.status).toBe('LIVE');
    expect(snap.issueCode).toBe('webhook_stale');
    expect(snap.webhookWarning).toContain('no incoming webhook events');
  });
});
