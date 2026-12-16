import { describe, it, expect, vi } from 'vitest'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createTranslator, NextIntlClientProvider } from 'next-intl'
import enMessages from '../../../messages/en.json'
import esMessages from '../../../messages/es.json'
import koMessages from '../../../messages/ko.json'
import ptMessages from '../../../messages/pt.json'
import { AiThreadBanner, resolveAiBannerState } from './ai-thread-banner'

const h = vi.hoisted(() => ({
  fetchAiThreadStatus: vi.fn(),
}))

vi.mock('@/hooks/use-auth', () => ({
  useAuth: () => ({ accountId: 'acct-1' }),
}))
vi.mock('@/lib/ai/account-status-cache', () => ({
  fetchAiThreadStatus: h.fetchAiThreadStatus,
}))

describe('resolveAiBannerState', () => {
  const baseAccount = {
    autoReplyOn: true,
    maxRepliesPerConversation: 20,
    suppressedByAutomation: false,
  }

  it('returns hidden when account AI is disabled or loading', () => {
    expect(
      resolveAiBannerState({
        accountStatus: null,
        paused: false,
        aiReplyCount: 0,
      }),
    ).toEqual({ kind: 'hidden' })

    expect(
      resolveAiBannerState({
        accountStatus: { ...baseAccount, autoReplyOn: false },
        paused: false,
        aiReplyCount: 0,
      }),
    ).toEqual({ kind: 'hidden' })
  })

  it('never reports active when reply cap is reached', () => {
    expect(
      resolveAiBannerState({
        accountStatus: { ...baseAccount, maxRepliesPerConversation: 2 },
        paused: false,
        aiReplyCount: 2,
      }),
    ).toEqual({ kind: 'cap_reached', count: 2, max: 2 })
  })

  it('returns active when cap has not been reached under limit 20', () => {
    expect(
      resolveAiBannerState({
        accountStatus: baseAccount,
        paused: false,
        aiReplyCount: 2,
      }),
    ).toEqual({ kind: 'active' })
  })

  it('never reports active when an immediate automation suppresses AI', () => {
    expect(
      resolveAiBannerState({
        accountStatus: { ...baseAccount, suppressedByAutomation: true },
        paused: false,
        aiReplyCount: 0,
      }),
    ).toEqual({ kind: 'suppressed_by_automation' })
  })

  it('returns paused with handoff summary when disabled on thread', () => {
    expect(
      resolveAiBannerState({
        accountStatus: baseAccount,
        paused: true,
        handoffSummary: 'Customer asked for manager',
        aiReplyCount: 1,
      }),
    ).toEqual({ kind: 'paused', handoffSummary: 'Customer asked for manager' })
  })
})

describe('AiThreadBanner translations & rendering', () => {
  it.each([
    ['en', enMessages],
    ['es', esMessages],
    ['ko', koMessages],
    ['pt', ptMessages],
  ])('formats capReachedTitle and suppressedTitle cleanly in %s', (locale, messages) => {
    const t = createTranslator({
      locale,
      messages,
      namespace: 'Inbox.aiBanner' as never,
      onError: (e) => {
        throw e
      },
    }) as unknown as (key: string, values?: Record<string, unknown>) => string

    const cap = t('capReachedTitle', { count: 20, max: 20 })
    const suppressed = t('suppressedTitle')
    expect(cap).toContain('20/20')
    expect(cap).not.toMatch(/[{}]/)
    expect(suppressed.length).toBeGreaterThan(10)
  })

  it('renders cleanly inside NextIntlClientProvider without throwing', () => {
    h.fetchAiThreadStatus.mockResolvedValue({
      autoReplyOn: true,
      maxRepliesPerConversation: 20,
      suppressedByAutomation: false,
    })
    const html = renderToStaticMarkup(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <AiThreadBanner conversationId="conv-1" disabled={false} aiReplyCount={0} />
      </NextIntlClientProvider>,
    )
    expect(typeof html).toBe('string')
  })
})
