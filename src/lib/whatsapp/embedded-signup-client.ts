export type EmbeddedSignupEventName =
  | 'FINISH'
  | 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING'
  | 'FINISH_ONLY_WABA'
  | 'CANCEL'
  | 'ERROR';

export interface ParsedEmbeddedSignupMessage {
  type: 'WA_EMBEDDED_SIGNUP';
  event: EmbeddedSignupEventName;
  wabaId: string | null;
  phoneNumberId: string | null;
  businessId: string | null;
  currentStep: string | null;
  errorMessage: string | null;
}

/**
 * Validate and normalize `WA_EMBEDDED_SIGNUP` postMessage payloads received
 * from the Meta Embedded Signup popup (`*.facebook.com`).
 */
export function parseEmbeddedSignupMessage(
  raw: unknown,
): ParsedEmbeddedSignupMessage | null {
  let obj: unknown = raw;
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!obj || typeof obj !== 'object') return null;

  const record = obj as Record<string, unknown>;
  if (record.type !== 'WA_EMBEDDED_SIGNUP') return null;

  const event = record.event;
  if (
    event !== 'FINISH' &&
    event !== 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING' &&
    event !== 'FINISH_ONLY_WABA' &&
    event !== 'CANCEL' &&
    event !== 'ERROR'
  ) {
    return null;
  }

  const data =
    record.data && typeof record.data === 'object'
      ? (record.data as Record<string, unknown>)
      : {};

  return {
    type: 'WA_EMBEDDED_SIGNUP',
    event,
    wabaId: typeof data.waba_id === 'string' ? data.waba_id : null,
    phoneNumberId:
      typeof data.phone_number_id === 'string' ? data.phone_number_id : null,
    businessId: typeof data.business_id === 'string' ? data.business_id : null,
    currentStep:
      typeof data.current_step === 'string' ? data.current_step : null,
    errorMessage:
      typeof data.error_message === 'string' ? data.error_message : null,
  };
}

export function isTrustedMetaOrigin(origin: string): boolean {
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'https:') return false;
    return (
      parsed.hostname === 'facebook.com' ||
      parsed.hostname.endsWith('.facebook.com')
    );
  } catch {
    return false;
  }
}
