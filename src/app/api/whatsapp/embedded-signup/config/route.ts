import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { getEmbeddedSignupConfigStatus } from '@/lib/whatsapp/embedded-signup';

/**
 * GET /api/whatsapp/embedded-signup/config
 *
 * Returns non-secret readiness status for Meta Embedded Signup + Coexistence
 * (App ID, Configuration ID, missing env vars, Graph API version). Never
 * returns META_APP_SECRET or any stored access token.
 */
export async function GET() {
  try {
    await requireRole('admin');
    const status = getEmbeddedSignupConfigStatus();
    return NextResponse.json({
      ready: status.ready,
      app_id: status.appId,
      config_id: status.configId,
      has_app_secret: status.hasAppSecret,
      missing_env_keys: status.missingEnvKeys,
      graph_api_version: status.graphApiVersion,
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
