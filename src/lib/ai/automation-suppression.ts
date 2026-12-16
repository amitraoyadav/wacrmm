import type { SupabaseClient } from '@supabase/supabase-js'
import type { Automation } from '@/types'
import { triggerMatches } from '@/lib/automations/engine'

const IMMEDIATE_CUSTOMER_SEND_STEPS = new Set([
  'send_message',
  'send_buttons',
  'send_list',
  'send_template',
])

export interface AutomationStepSummary {
  id: string
  parent_step_id?: string | null
  branch?: 'yes' | 'no' | null
  position: number
  step_type: string
}

export interface AutoResponderCandidate {
  id: string
  trigger_type?: string
  trigger_config?: Record<string, unknown> | null
  automation_steps?: AutomationStepSummary[] | null
}

export interface SuppressingAutomation {
  id: string
  triggerType: string
}

interface ScopeScanResult {
  immediateSend: boolean
  suspended: boolean
}

function scopeKey(parentStepId: string | null | undefined, branch: 'yes' | 'no' | null | undefined): string {
  return parentStepId ? `${parentStepId}:${branch ?? 'yes'}` : '__root__'
}

/**
 * Determine whether an automation can send a customer-facing WhatsApp message
 * immediately when triggered (before hitting any `wait` step).
 *
 * Delayed follow-up automations (whose top-level or reachable branch begins with
 * a `wait` step before any `send_*` step) return `false` so they do NOT silence
 * AI auto-replies when an inbound message arrives.
 *
 * If `steps` is omitted (non-array — e.g. a minimal test fixture mock that only
 * supplies `{ id }`), fails safe to `true` to avoid double-texting.
 */
export function automationSendsImmediateReply(
  steps: AutomationStepSummary[] | null | undefined,
): boolean {
  if (!Array.isArray(steps)) return true
  if (steps.length === 0) return false

  const byScope = new Map<string, AutomationStepSummary[]>()
  for (const step of steps) {
    const key = scopeKey(step.parent_step_id, step.branch)
    const bucket = byScope.get(key)
    if (bucket) bucket.push(step)
    else byScope.set(key, [step])
  }
  for (const bucket of byScope.values()) {
    bucket.sort((a, b) => a.position - b.position)
  }

  const scanScope = (key: string, visited: Set<string>): ScopeScanResult => {
    const scopeSteps = byScope.get(key) ?? []
    for (const step of scopeSteps) {
      if (visited.has(step.id)) continue
      visited.add(step.id)

      if (step.step_type === 'wait') {
        return { immediateSend: false, suspended: true }
      }

      if (IMMEDIATE_CUSTOMER_SEND_STEPS.has(step.step_type)) {
        return { immediateSend: true, suspended: false }
      }

      if (step.step_type === 'condition') {
        const yesRes = scanScope(scopeKey(step.id, 'yes'), visited)
        if (yesRes.immediateSend) return { immediateSend: true, suspended: false }
        const noRes = scanScope(scopeKey(step.id, 'no'), visited)
        if (noRes.immediateSend) return { immediateSend: true, suspended: false }
        if (yesRes.suspended && noRes.suspended) {
          return { immediateSend: false, suspended: true }
        }
      }
    }
    return { immediateSend: false, suspended: false }
  }

  return scanScope('__root__', new Set()).immediateSend
}

/**
 * Filter active message-level automations down to only those that actually
 * suppress a duplicate AI auto-reply right now.
 *
 * - Ignores delayed follow-up automations (`wait` before any send step) and
 *   non-messaging automations (tagging, field updates, webhooks, etc.).
 * - For `keyword_match`, when `inboundMessageText` is provided, suppresses only
 *   when the inbound message actually matches the automation's keywords.
 * - When `accountWideOnly` is true (used by account-level UI banners), ignores
 *   conditional `keyword_match` triggers and reports only unconditional
 *   `new_message_received` responders.
 */
export function filterSuppressingAutoResponders(
  candidates: AutoResponderCandidate[],
  options: {
    inboundMessageText?: string | null
    accountWideOnly?: boolean
  } = {},
): SuppressingAutomation[] {
  const result: SuppressingAutomation[] = []

  for (const row of candidates) {
    const triggerType = row.trigger_type ?? 'new_message_received'

    if (options.accountWideOnly && triggerType === 'keyword_match') {
      continue
    }

    if (
      triggerType === 'keyword_match' &&
      options.inboundMessageText !== undefined
    ) {
      const matched = triggerMatches(row as unknown as Automation, {
        message_text: options.inboundMessageText ?? '',
      })
      if (!matched) continue
    }

    if (!automationSendsImmediateReply(row.automation_steps)) {
      continue
    }

    result.push({ id: row.id, triggerType })
  }

  return result
}

/**
 * Query active `new_message_received` / `keyword_match` automations for an
 * account and return those that actually send an immediate customer-facing reply.
 */
export async function findSuppressingAutoResponders(
  db: SupabaseClient,
  accountId: string,
  options: {
    inboundMessageText?: string | null
    accountWideOnly?: boolean
  } = {},
): Promise<SuppressingAutomation[]> {
  try {
    const { data, error } = await db
      .from('automations')
      .select(
        'id, trigger_type, trigger_config, automation_steps(id, parent_step_id, branch, position, step_type)',
      )
      .eq('account_id', accountId)
      .eq('is_active', true)
      .in('trigger_type', ['new_message_received', 'keyword_match'])
      .limit(50)

    if (error) {
      console.warn('[ai auto-reply] active automation lookup failed (continuing):', error)
      return []
    }

    return filterSuppressingAutoResponders(
      (data ?? []) as AutoResponderCandidate[],
      options,
    )
  } catch (err) {
    console.warn('[ai auto-reply] active automation lookup threw (continuing):', err)
    return []
  }
}
