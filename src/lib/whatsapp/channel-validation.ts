import { NextResponse } from 'next/server';
import {
  listWabaPhoneNumbers,
  verifyPhoneNumber,
  type MetaPhoneInfo,
} from '@/lib/whatsapp/meta-api';
import {
  explainMetaError,
  metaErrorPayload,
  type MetaConnectStep,
  type MetaErrorContext,
} from '@/lib/whatsapp/meta-error-explain';
import {
  describeWabaPhoneMismatch,
  phoneNumberBelongsToWaba,
} from '@/lib/whatsapp/waba-pairing';

/**
 * Format a Meta Graph API failure into `{ error, meta }` JSON without logging secrets.
 */
export function metaErrorJsonResponse(
  err: unknown,
  step: MetaConnectStep,
  ctx: MetaErrorContext,
  logPrefix = '[whatsapp/channels]',
) {
  const explained = explainMetaError(err, step, ctx);
  console.error(`${logPrefix} Meta ${step} failed:`, explained.metaMessage, {
    code: explained.code,
    subcode: explained.subcode,
    fbtrace_id: explained.fbtraceId,
  });
  return NextResponse.json(
    { error: explained.summary, meta: metaErrorPayload(explained) },
    { status: explained.httpStatus },
  );
}

/**
 * Validate a WhatsApp access token against Meta Graph API for a specific
 * Phone Number ID (and optional WABA ID) before encrypting or saving.
 */
export async function validateChannelTokenWithMeta(opts: {
  phoneNumberId: string;
  wabaId?: string | null;
  accessToken: string;
  logPrefix?: string;
}): Promise<
  | { ok: true; phoneInfo: MetaPhoneInfo }
  | { ok: false; response: NextResponse }
> {
  const metaCtx: MetaErrorContext = {
    phoneNumberId: opts.phoneNumberId,
    wabaId: opts.wabaId ?? null,
  };

  let phoneInfo: MetaPhoneInfo;
  try {
    phoneInfo = await verifyPhoneNumber({
      phoneNumberId: opts.phoneNumberId,
      accessToken: opts.accessToken,
    });
  } catch (err) {
    return {
      ok: false,
      response: metaErrorJsonResponse(
        err,
        'verify_number',
        metaCtx,
        opts.logPrefix,
      ),
    };
  }

  if (opts.wabaId) {
    let wabaNumbers;
    try {
      wabaNumbers = await listWabaPhoneNumbers({
        wabaId: opts.wabaId,
        accessToken: opts.accessToken,
      });
    } catch (err) {
      return {
        ok: false,
        response: metaErrorJsonResponse(
          err,
          'waba_phone_numbers',
          metaCtx,
          opts.logPrefix,
        ),
      };
    }

    if (!phoneNumberBelongsToWaba(wabaNumbers, opts.phoneNumberId)) {
      return {
        ok: false,
        response: NextResponse.json(
          {
            error: describeWabaPhoneMismatch(
              wabaNumbers,
              opts.phoneNumberId,
              opts.wabaId,
            ),
            field: 'waba_id',
          },
          { status: 400 },
        ),
      };
    }
  }

  return { ok: true, phoneInfo };
}
