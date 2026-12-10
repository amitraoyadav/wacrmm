import { NextResponse } from 'next/server';
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { getConnectionMonitorSnapshot } from '@/lib/whatsapp/connection-monitor';

const NO_STORE_HEADERS = { 'Cache-Control': 'no-store' };

/**
 * GET /api/whatsapp/monitor
 *
 * Read-only live connection monitor for the account's primary WhatsApp
 * channel. Checks live Meta Graph API reachability using encrypted DB
 * credentials and reads the latest inbound webhook / outgoing message
 * timestamps without modifying credentials or sending any test messages.
 */
export async function GET() {
  try {
    const { supabase, accountId, userId } = await getCurrentAccount();

    const limit = checkRateLimit(
      `whatsapp-monitor:${userId}`,
      RATE_LIMITS.whatsappHealth,
    );
    if (!limit.success) return rateLimitResponse(limit);

    const snapshot = await getConnectionMonitorSnapshot(supabase, accountId);
    return NextResponse.json(snapshot, { headers: NO_STORE_HEADERS });
  } catch (err) {
    return toErrorResponse(err);
  }
}
