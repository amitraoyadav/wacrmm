export interface AiAccountStatus {
  autoReplyOn: boolean
}

export interface AiThreadAccountStatus {
  autoReplyOn: boolean
  maxRepliesPerConversation: number | null
  suppressedByAutomation: boolean
}

export const AI_ACCOUNT_STATUS_TTL_MS = 30_000

const statusCache = new Map<string, { status: AiThreadAccountStatus; expiresAt: number }>()

export function invalidateAiAccountStatus(accountId?: string): void {
  if (accountId) statusCache.delete(accountId)
  else statusCache.clear()
}

export async function fetchAiThreadStatus(
  accountId: string,
  fetchImpl: typeof fetch = fetch,
  now: () => number = Date.now,
): Promise<AiThreadAccountStatus> {
  const cached = statusCache.get(accountId)
  if (cached && cached.expiresAt > now()) return cached.status
  try {
    const res = await fetchImpl('/api/ai/config', { cache: 'no-store' })
    if (!res.ok) {
      return {
        autoReplyOn: false,
        maxRepliesPerConversation: null,
        suppressedByAutomation: false,
      }
    }
    const j = await res.json()
    const maxRaw = Number(j?.auto_reply_max_per_conversation)
    const status: AiThreadAccountStatus = {
      autoReplyOn: !!(j?.configured && j?.is_active && j?.auto_reply_enabled),
      maxRepliesPerConversation:
        Number.isFinite(maxRaw) && maxRaw > 0 ? Math.floor(maxRaw) : null,
      suppressedByAutomation: j?.auto_reply_suppressed_by_automation === true,
    }
    statusCache.set(accountId, { status, expiresAt: now() + AI_ACCOUNT_STATUS_TTL_MS })
    return status
  } catch {
    return {
      autoReplyOn: false,
      maxRepliesPerConversation: null,
      suppressedByAutomation: false,
    }
  }
}

export async function fetchAiAccountStatus(
  accountId: string,
  fetchImpl: typeof fetch = fetch,
  now: () => number = Date.now,
): Promise<AiAccountStatus> {
  const status = await fetchAiThreadStatus(accountId, fetchImpl, now)
  return { autoReplyOn: status.autoReplyOn }
}
