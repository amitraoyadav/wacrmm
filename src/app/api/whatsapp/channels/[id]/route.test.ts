import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  requireRole: vi.fn(),
  verifyPhoneNumber: vi.fn(),
  listWabaPhoneNumbers: vi.fn(),
  encrypt: vi.fn((v: string) => `gcm-enc:${v}`),
  checkRateLimit: vi.fn(),
  state: {
    channels: [] as Record<string, unknown>[],
    updates: [] as { id: string; accountId: string; patch: Record<string, unknown> }[],
    inserts: 0,
    deletes: 0,
  },
}));

vi.mock('@/lib/auth/account', () => ({
  requireRole: h.requireRole,
  toErrorResponse: (err: unknown) => {
    const status = (err as { status?: number })?.status ?? 500;
    const message = err instanceof Error ? err.message : 'Error';
    return Response.json({ error: message }, { status });
  },
}));

vi.mock('@/lib/whatsapp/meta-api', () => ({
  verifyPhoneNumber: h.verifyPhoneNumber,
  listWabaPhoneNumbers: h.listWabaPhoneNumbers,
}));

vi.mock('@/lib/whatsapp/encryption', () => ({
  encrypt: h.encrypt,
  decrypt: (v: string) => v.replace(/^gcm-enc:/, ''),
}));

vi.mock('@/lib/rate-limit', () => ({
  RATE_LIMITS: { whatsappAdmin: { limit: 30, windowMs: 60_000 } },
  checkRateLimit: h.checkRateLimit,
  rateLimitResponse: () => Response.json({ error: 'Rate limited' }, { status: 429 }),
}));

function makeDb() {
  return {
    from(table: string) {
      if (table !== 'whatsapp_channels') {
        throw new Error(`Unexpected table access: ${table}`);
      }
      const filters: Record<string, unknown> = {};
      let pendingUpdate: Record<string, unknown> | null = null;
      const b: Record<string, unknown> = {
        select: () => b,
        eq: (col: string, val: unknown) => {
          filters[col] = val;
          return b;
        },
        neq: () => b,
        insert: () => {
          h.state.inserts += 1;
          return b;
        },
        delete: () => {
          h.state.deletes += 1;
          return b;
        },
        update: (patch: Record<string, unknown>) => {
          pendingUpdate = patch;
          return b;
        },
        maybeSingle: async () => {
          const match = h.state.channels.find((row) =>
            Object.entries(filters).every(([k, v]) => row[k] === v),
          );
          return { data: match ?? null, error: null };
        },
        single: async () => {
          if (!pendingUpdate) return { data: null, error: null };
          const idx = h.state.channels.findIndex(
            (row) => row.id === filters.id && row.account_id === filters.account_id,
          );
          if (idx === -1) return { data: null, error: { message: 'Not found' } };
          h.state.updates.push({
            id: String(filters.id),
            accountId: String(filters.account_id),
            patch: { ...pendingUpdate },
          });
          h.state.channels[idx] = {
            ...h.state.channels[idx],
            ...pendingUpdate,
          };
          return { data: h.state.channels[idx], error: null };
        },
      };
      return b;
    },
  };
}

import { PATCH } from './route';

const KANIKA_ID = '733ee302-1bc2-4d24-bb17-0c94a80a51d7';
const OTHER_ID = '11111111-1111-4111-8111-111111111111';

const BASE_KANIKA = {
  id: KANIKA_ID,
  account_id: 'acc-1',
  user_id: 'user-1',
  label: 'Kanika',
  phone_number_id: '1280528115153999',
  waba_id: '1597683902038097',
  display_phone_number: '+91 81422 34703',
  verified_name: 'kanika',
  access_token: 'gcm-enc:old-token-value',
  verify_token: 'gcm-enc:existing-verify-secret',
  status: 'connected',
  is_primary: true,
  mirror_inbound_media: true,
  onboarding_mode: 'manual',
  is_coexistence: false,
  coexistence_status: 'none',
  smb_state_sync_status: 'not_started',
  history_sync_status: 'not_started',
  connected_at: '2026-12-03T18:27:54.071303+00:00',
  created_at: '2026-12-06T17:36:28.666298+00:00',
  updated_at: '2026-12-06T17:36:28.666298+00:00',
};

beforeEach(() => {
  h.requireRole.mockReset();
  h.verifyPhoneNumber.mockReset();
  h.listWabaPhoneNumbers.mockReset();
  h.encrypt.mockClear();
  h.checkRateLimit.mockReset();
  h.checkRateLimit.mockReturnValue({
    success: true,
    remaining: 29,
    reset: Date.now() + 60_000,
    limit: 30,
  });
  h.state.channels = [{ ...BASE_KANIKA }];
  h.state.updates = [];
  h.state.inserts = 0;
  h.state.deletes = 0;
  h.requireRole.mockResolvedValue({
    supabase: makeDb(),
    accountId: 'acc-1',
    userId: 'user-1',
  });
});

function patchRequest(body: Record<string, unknown>, id = KANIKA_ID) {
  return PATCH(
    new Request(`http://localhost/api/whatsapp/channels/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id }) },
  );
}

describe('PATCH /api/whatsapp/channels/[id] — secure token refresh', () => {
  it('validates against Meta, encrypts via AES-256-GCM, updates in-place without duplicating, preserves IDs & verify_token, and never leaks secrets', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.verifyPhoneNumber.mockResolvedValue({
      id: '1280528115153999',
      display_phone_number: '+91 81422 34703',
      verified_name: 'kanika',
    });
    h.listWabaPhoneNumbers.mockResolvedValue([
      { id: '1280528115153999', display_phone_number: '+91 81422 34703', verified_name: 'kanika' },
    ]);

    const res = await patchRequest({ access_token: '  new-permanent-token-xyz  ' });
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(h.verifyPhoneNumber).toHaveBeenCalledWith({
      phoneNumberId: '1280528115153999',
      accessToken: 'new-permanent-token-xyz',
    });
    expect(h.listWabaPhoneNumbers).toHaveBeenCalledWith({
      wabaId: '1597683902038097',
      accessToken: 'new-permanent-token-xyz',
    });
    expect(h.encrypt).toHaveBeenCalledWith('new-permanent-token-xyz');

    expect(h.state.inserts).toBe(0);
    expect(h.state.deletes).toBe(0);
    expect(h.state.updates).toHaveLength(1);
    expect(h.state.updates[0].id).toBe(KANIKA_ID);
    expect(h.state.updates[0].accountId).toBe('acc-1');
    expect(h.state.updates[0].patch.access_token).toBe('gcm-enc:new-permanent-token-xyz');
    expect(h.state.updates[0].patch).not.toHaveProperty('phone_number_id');
    expect(h.state.updates[0].patch).not.toHaveProperty('waba_id');
    expect(h.state.updates[0].patch).not.toHaveProperty('verify_token');
    expect(h.state.channels[0].verify_token).toBe('gcm-enc:existing-verify-secret');
    expect(h.state.channels[0].phone_number_id).toBe('1280528115153999');
    expect(h.state.channels[0].waba_id).toBe('1597683902038097');

    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain('new-permanent-token-xyz');
    expect(serialized).not.toContain('gcm-enc:');
    expect(serialized).not.toContain('existing-verify-secret');
    expect(body.channel.id).toBe(KANIKA_ID);
    expect(body.channel.has_access_token).toBe(true);
    expect(errorSpy).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it('aborts without encrypting or updating DB when Meta rejects the token', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.verifyPhoneNumber.mockRejectedValue({
      message: 'Error validating access token: Session has expired',
      code: 190,
      subcode: 463,
      httpStatus: 401,
      fbtraceId: 'trace-123',
    });

    const res = await patchRequest({ access_token: 'bad-token-secret' });
    expect(res.status).toBe(400);
    const body = await res.json();

    expect(h.encrypt).not.toHaveBeenCalled();
    expect(h.state.updates).toHaveLength(0);
    expect(h.state.channels[0].access_token).toBe('gcm-enc:old-token-value');
    expect(JSON.stringify(body)).not.toContain('bad-token-secret');
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain('bad-token-secret');
    errorSpy.mockRestore();
  });

  it('rejects empty/whitespace tokens before calling Meta or touching DB', async () => {
    const res = await patchRequest({ access_token: '   ' });
    expect(res.status).toBe(400);
    expect(h.verifyPhoneNumber).not.toHaveBeenCalled();
    expect(h.state.updates).toHaveLength(0);
  });

  it('enforces strict account isolation (returns 404 for another account channel)', async () => {
    h.state.channels = [{ ...BASE_KANIKA, id: OTHER_ID, account_id: 'acc-other' }];

    const res = await patchRequest({ access_token: 'token-123' }, OTHER_ID);
    expect(res.status).toBe(404);
    expect(h.verifyPhoneNumber).not.toHaveBeenCalled();
    expect(h.encrypt).not.toHaveBeenCalled();
    expect(h.state.updates).toHaveLength(0);
  });

  it('enforces admin role requirement', async () => {
    h.requireRole.mockRejectedValue(
      Object.assign(new Error('Forbidden'), { status: 403 }),
    );
    const res = await patchRequest({ access_token: 'token-123' });
    expect(res.status).toBe(403);
    expect(h.verifyPhoneNumber).not.toHaveBeenCalled();
  });

  it('aborts if WABA does not contain the existing Phone Number ID', async () => {
    h.verifyPhoneNumber.mockResolvedValue({
      id: '1280528115153999',
      display_phone_number: '+91 81422 34703',
      verified_name: 'kanika',
    });
    h.listWabaPhoneNumbers.mockResolvedValue([
      { id: '9999999999999999', display_phone_number: '+1 555-000-0000' },
    ]);

    const res = await patchRequest({ access_token: 'wrong-waba-token' });
    expect(res.status).toBe(400);
    expect(h.encrypt).not.toHaveBeenCalled();
    expect(h.state.updates).toHaveLength(0);
  });
});
