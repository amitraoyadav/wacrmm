import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { toChannelSummary } from '@/lib/whatsapp/channels';
import { validateChannelTokenWithMeta } from '@/lib/whatsapp/channel-validation';
import { encrypt } from '@/lib/whatsapp/encryption';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { getT } from '@/lib/i18n/translate';
import type { WhatsAppChannel } from '@/types';

const t = getT('Api');

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * PATCH /api/whatsapp/channels/[id]  (admin+)
 *
 * Update safe operational properties or rotate the encrypted access token on
 * an account's existing WhatsApp channel:
 *   - `access_token` (validated with Meta before encrypting; preserves id,
 *     phone_number_id, waba_id, and verify_token)
 *   - `label` (friendly name)
 *   - `is_primary: true` (clears primary flag on sibling channels first)
 *   - `mirror_inbound_media`
 *   - `status: 'disconnected'` (safe local disconnect without touching Meta
 *     or deleting CRM history)
 */
export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { supabase, accountId, userId } = await requireRole('admin');
    const limit = checkRateLimit(`whatsapp-admin:${userId}`, RATE_LIMITS.whatsappAdmin);
    if (!limit.success) return rateLimitResponse(limit);

    const { id } = await params;
    if (!UUID_RE.test(id)) {
      return NextResponse.json({ error: 'Invalid channel id' }, { status: 400 });
    }

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: t('common.invalidRequestBody') }, { status: 400 });
    }

    const { data: existing, error: fetchErr } = await supabase
      .from('whatsapp_channels')
      .select('*')
      .eq('id', id)
      .eq('account_id', accountId)
      .maybeSingle();

    if (fetchErr || !existing) {
      return NextResponse.json({ error: 'Channel not found' }, { status: 404 });
    }

    const patch: Record<string, unknown> = {
      updated_at: new Date().toISOString(),
    };

    const hasAccessToken = 'access_token' in body;
    if (hasAccessToken) {
      if (body.status === 'disconnected') {
        return NextResponse.json(
          { error: 'Cannot disconnect a channel while refreshing its access token.' },
          { status: 400 },
        );
      }

      const incomingToken =
        typeof body.access_token === 'string' ? body.access_token.trim() : '';
      if (!incomingToken) {
        return NextResponse.json(
          { error: 'Permanent access token cannot be empty.' },
          { status: 400 },
        );
      }

      // Validate against Meta BEFORE encrypting or modifying any DB state.
      const validation = await validateChannelTokenWithMeta({
        phoneNumberId: existing.phone_number_id as string,
        wabaId: (existing.waba_id as string | null | undefined) ?? null,
        accessToken: incomingToken,
        logPrefix: '[whatsapp/channels/[id]]',
      });
      if (!validation.ok) {
        return validation.response;
      }

      let encryptedToken: string;
      try {
        encryptedToken = encrypt(incomingToken);
      } catch {
        return NextResponse.json(
          { error: t('whatsappConfig.encryptFailed') },
          { status: 500 },
        );
      }

      patch.access_token = encryptedToken;
      patch.status = 'connected';
      patch.connected_at =
        (existing.connected_at as string | null | undefined) ??
        new Date().toISOString();
      patch.last_registration_error = null;
      patch.display_phone_number =
        validation.phoneInfo.display_phone_number ??
        existing.display_phone_number ??
        null;
      patch.verified_name =
        validation.phoneInfo.verified_name ?? existing.verified_name ?? null;
    }

    if ('label' in body) {
      patch.label =
        typeof body.label === 'string' && body.label.trim()
          ? body.label.trim()
          : null;
    }

    if (typeof body.mirror_inbound_media === 'boolean') {
      patch.mirror_inbound_media = body.mirror_inbound_media;
    }

    if (body.status === 'disconnected') {
      patch.status = 'disconnected';
      patch.is_primary = false;
    } else if (body.status === 'connected') {
      patch.status = 'connected';
      patch.connected_at = new Date().toISOString();
    }

    if (body.is_primary === true) {
      if ((body.status ?? existing.status) !== 'connected') {
        return NextResponse.json(
          { error: 'Only a connected channel can be marked primary.' },
          { status: 400 },
        );
      }
      const { error: clearErr } = await supabase
        .from('whatsapp_channels')
        .update({ is_primary: false })
        .eq('account_id', accountId)
        .eq('is_primary', true)
        .neq('id', id);
      if (clearErr) {
        return NextResponse.json({ error: t('whatsappConfig.updateFailed') }, { status: 500 });
      }
      patch.is_primary = true;
    } else if (body.is_primary === false) {
      patch.is_primary = false;
    }

    const { data: updated, error: updateErr } = await supabase
      .from('whatsapp_channels')
      .update(patch)
      .eq('id', id)
      .eq('account_id', accountId)
      .select('*')
      .single();

    if (updateErr || !updated) {
      return NextResponse.json({ error: t('whatsappConfig.updateFailed') }, { status: 500 });
    }

    return NextResponse.json({
      channel: toChannelSummary(updated as WhatsAppChannel),
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

/**
 * DELETE /api/whatsapp/channels/[id]  (admin+)
 *
 * Safely removes a `whatsapp_channels` row belonging to the caller's
 * account. `ON DELETE SET NULL` preserves all historical conversations,
 * messages, and broadcasts.
 */
export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { supabase, accountId, userId } = await requireRole('admin');
    const limit = checkRateLimit(`whatsapp-admin:${userId}`, RATE_LIMITS.whatsappAdmin);
    if (!limit.success) return rateLimitResponse(limit);

    const { id } = await params;
    if (!UUID_RE.test(id)) {
      return NextResponse.json({ error: 'Invalid channel id' }, { status: 400 });
    }

    const { data, error } = await supabase
      .from('whatsapp_channels')
      .delete()
      .eq('id', id)
      .eq('account_id', accountId)
      .select('id');

    if (error) {
      return NextResponse.json({ error: t('whatsappConfig.deleteFailed') }, { status: 500 });
    }
    if (!data || data.length === 0) {
      return NextResponse.json({ error: 'Channel not found' }, { status: 404 });
    }

    return NextResponse.json({ success: true });
  } catch (err) {
    return toErrorResponse(err);
  }
}
