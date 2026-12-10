import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  requireRole: vi.fn(),
  getCurrentAccount: vi.fn(),
  verifyPhoneNumber: vi.fn(),
  listWabaPhoneNumbers: vi.fn(),
  registerPhoneNumber: vi.fn(),
  subscribeWabaToApp: vi.fn(),
  checkRateLimit: vi.fn(),
  state: {
    legacyConfigs: [] as Record<string, unknown>[],
    channels: [] as Record<string, unknown>[],
    insertedChannel: null as Record<string, unknown> | null,
  },
}));

vi.mock('@/lib/auth/account', () => ({
  requireRole: h.requireRole,
  getCurrentAccount: h.getCurrentAccount,
  toErrorResponse: (err: unknown) => {
    const status = (err as { status?: number })?.status ?? 500;
    const message = err instanceof Error ? err.message : 'Error';
    return Response.json({ error: message }, { status });
  },
}));

vi.mock('@/lib/whatsapp/meta-api', () => ({
  verifyPhoneNumber: h.verifyPhoneNumber,
  listWabaPhoneNumbers: h.listWabaPhoneNumbers,
  registerPhoneNumber: h.registerPhoneNumber,
  subscribeWabaToApp: h.subscribeWabaToApp,
}));

vi.mock('@/lib/whatsapp/encryption', () => ({
  encrypt: (v: string) => `enc:${v}`,
  decrypt: (v: string) => v.replace(/^enc:/, ''),
}));

vi.mock('@/lib/rate-limit', () => ({
  RATE_LIMITS: { whatsappAdmin: { limit: 20, windowMs: 60_000 } },
  checkRateLimit: h.checkRateLimit,
  rateLimitResponse: () => Response.json({ error: 'Rate limited' }, { status: 429 }),
}));

function makeDb() {
  return {
    from(table: string) {
      const filters: Record<string, unknown> = {};
      if (table === 'whatsapp_config') {
        const b: Record<string, unknown> = {
          select: () => b,
          eq: (c: string, v: unknown) => {
            filters[c] = v;
            return b;
          },
          maybeSingle: async () => {
            const match = h.state.legacyConfigs.find((row) =>
              Object.entries(filters).every(([k, v]) => row[k] === v),
            );
            return { data: match ?? null, error: null };
          },
        };
        return b;
      }

      if (table === 'whatsapp_channels') {
        const b: Record<string, unknown> = {
          select: () => b,
          eq: (c: string, v: unknown) => {
            filters[c] = v;
            return b;
          },
          order: () => b,
          maybeSingle: async () => {
            const match = h.state.channels.find((row) =>
              Object.entries(filters).every(([k, v]) => row[k] === v),
            );
            return { data: match ?? null, error: null };
          },
          update: () => ({
            eq: () => ({
              eq: async () => ({ error: null }),
            }),
          }),
          insert: (payload: Record<string, unknown>) => {
            const row = {
              id: 'ch-new-1',
              mirror_inbound_media: true,
              is_coexistence: false,
              coexistence_status: 'none',
              smb_state_sync_status: 'not_started',
              history_sync_status: 'not_started',
              created_at: '2026-12-04T00:00:00Z',
              updated_at: '2026-12-04T00:00:00Z',
              ...payload,
            };
            h.state.insertedChannel = row;
            h.state.channels.push(row);
            return {
              select: () => ({
                single: async () => ({ data: row, error: null }),
              }),
            };
          },
          then: (resolve: (r: { data: Record<string, unknown>[]; error: null }) => unknown) =>
            resolve({
              data: h.state.channels.filter((row) =>
                Object.entries(filters).every(([k, v]) => row[k] === v),
              ),
              error: null,
            }),
        };
        return b;
      }

      throw new Error(`unexpected table: ${table}`);
    },
  };
}

vi.mock('@supabase/supabase-js', () => ({
  createClient: () => makeDb(),
}));

import { GET, POST } from './route';

describe('/api/whatsapp/channels (Path A direct Cloud API)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://example.supabase.co');
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'service-role-stub');

    const db = makeDb();
    h.requireRole.mockResolvedValue({
      supabase: db,
      accountId: 'acc-1',
      userId: 'admin-1',
    });
    h.getCurrentAccount.mockResolvedValue({
      supabase: db,
      accountId: 'acc-1',
      userId: 'admin-1',
    });
    h.checkRateLimit.mockReturnValue({ success: true });
    h.verifyPhoneNumber.mockResolvedValue({
      id: '1280528115153999',
      display_phone_number: '+91 81422 34703',
      verified_name: 'Kanika',
    });
    h.listWabaPhoneNumbers.mockResolvedValue([
      {
        id: '1280528115153999',
        display_phone_number: '+91 81422 34703',
        verified_name: 'Kanika',
      },
    ]);
    h.subscribeWabaToApp.mockResolvedValue(undefined);

    h.state.legacyConfigs = [
      {
        id: 'cfg-test',
        account_id: 'acc-1',
        phone_number_id: '1453734591157328',
        waba_id: '1972659610379474',
        access_token: 'enc:test-token',
        verify_token: 'enc:test-verify',
        status: 'connected',
      },
    ];
    h.state.channels = [];
    h.state.insertedChannel = null;
  });

  it('connects an already-registered Cloud API number into whatsapp_channels while preserving legacy test config and never exposing tokens', async () => {
    const req = new Request('http://localhost/api/whatsapp/channels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        label: 'Kanika',
        display_phone_number: '+91 81422 34703',
        phone_number_id: '1280528115153999',
        waba_id: '1597683902038097',
        access_token: 'sys-user-perm-token',
        onboarding_mode: 'manual',
      }),
    });

    const res = await POST(req);
    expect(res.status).toBe(201);
    const body = await res.json();

    expect(h.registerPhoneNumber).not.toHaveBeenCalled();
    expect(h.subscribeWabaToApp).toHaveBeenCalledWith({
      wabaId: '1597683902038097',
      accessToken: 'sys-user-perm-token',
    });
    expect(h.state.insertedChannel?.access_token).toBe('enc:sys-user-perm-token');
    expect(body.channel).toMatchObject({
      phone_number_id: '1280528115153999',
      waba_id: '1597683902038097',
      display_phone_number: '+91 81422 34703',
      verified_name: 'Kanika',
      status: 'connected',
      onboarding_mode: 'manual',
      is_coexistence: false,
      environment_label: 'production',
      has_access_token: true,
    });
    expect('access_token' in body.channel).toBe(false);
    expect('verify_token' in body.channel).toBe(false);

    // Listing keeps both legacy test config and newly added production channel
    const listRes = await GET();
    const listBody = await listRes.json();
    expect(listBody.legacy_config.phone_number_id).toBe('1453734591157328');
    expect(listBody.channels).toHaveLength(1);
    expect(listBody.all_channels).toHaveLength(2);
  });

  it('rejects duplicating legacy test whatsapp_config phone_number_id with 409', async () => {
    const req = new Request('http://localhost/api/whatsapp/channels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        phone_number_id: '1453734591157328',
        access_token: 'some-token',
      }),
    });

    const res = await POST(req);
    expect(res.status).toBe(409);
    expect(h.state.insertedChannel).toBeNull();
  });

  it('rejects claiming a phone_number_id belonging to another account with 409', async () => {
    h.state.channels = [
      {
        id: 'ch-other',
        account_id: 'acc-other',
        phone_number_id: '1280528115153999',
      },
    ];

    const req = new Request('http://localhost/api/whatsapp/channels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        phone_number_id: '1280528115153999',
        waba_id: '1597683902038097',
        access_token: 'some-token',
      }),
    });

    const res = await POST(req);
    expect(res.status).toBe(409);
    expect(h.state.insertedChannel).toBeNull();
  });
});
