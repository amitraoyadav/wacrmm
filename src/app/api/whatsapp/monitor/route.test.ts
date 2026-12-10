import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getCurrentAccount: vi.fn(),
  getConnectionMonitorSnapshot: vi.fn(),
  checkRateLimit: vi.fn(),
}));

vi.mock('@/lib/auth/account', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth/account')>(
    '@/lib/auth/account',
  );
  return {
    ...actual,
    getCurrentAccount: h.getCurrentAccount,
  };
});

vi.mock('@/lib/rate-limit', async () => {
  const actual = await vi.importActual<typeof import('@/lib/rate-limit')>(
    '@/lib/rate-limit',
  );
  return {
    ...actual,
    checkRateLimit: h.checkRateLimit,
  };
});

vi.mock('@/lib/whatsapp/connection-monitor', () => ({
  getConnectionMonitorSnapshot: h.getConnectionMonitorSnapshot,
}));

import { UnauthorizedError } from '@/lib/auth/account';
import { GET } from './route';

beforeEach(() => {
  h.getCurrentAccount.mockReset();
  h.getConnectionMonitorSnapshot.mockReset();
  h.checkRateLimit.mockReset();
  h.checkRateLimit.mockReturnValue({
    success: true,
    remaining: 29,
    reset: Date.now() + 60_000,
    limit: 30,
  });
});

describe('GET /api/whatsapp/monitor', () => {
  it('returns 401 when unauthenticated', async () => {
    h.getCurrentAccount.mockRejectedValue(new UnauthorizedError());
    const res = await GET();
    expect(res.status).toBe(401);
  });

  it('returns the live snapshot with Cache-Control: no-store', async () => {
    const fakeDb = { mock: true };
    h.getCurrentAccount.mockResolvedValue({
      supabase: fakeDb,
      accountId: 'acc-1',
      userId: 'user-1',
    });
    h.getConnectionMonitorSnapshot.mockResolvedValue({
      status: 'LIVE',
      phoneNumberId: '1280528115153999',
      verifiedName: 'kanika',
      displayPhoneNumber: '+91 81422 34703',
    });

    const res = await GET();
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(h.getConnectionMonitorSnapshot).toHaveBeenCalledWith(fakeDb, 'acc-1');
    expect(await res.json()).toMatchObject({
      status: 'LIVE',
      phoneNumberId: '1280528115153999',
      verifiedName: 'kanika',
    });
  });
});
