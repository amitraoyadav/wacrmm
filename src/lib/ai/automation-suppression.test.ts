import { describe, it, expect } from 'vitest'
import {
  automationSendsImmediateReply,
  filterSuppressingAutoResponders,
  type AutoResponderCandidate,
} from './automation-suppression'

describe('automationSendsImmediateReply', () => {
  it('returns false for delayed follow-up automations starting with a wait step', () => {
    expect(
      automationSendsImmediateReply([
        { id: 's1', position: 0, step_type: 'wait' },
        { id: 's2', position: 1, step_type: 'send_message' },
      ]),
    ).toBe(false)
  })

  it('returns false when non-messaging steps run before wait then send_message', () => {
    expect(
      automationSendsImmediateReply([
        { id: 's1', position: 0, step_type: 'add_tag' },
        { id: 's2', position: 1, step_type: 'update_contact_field' },
        { id: 's3', position: 2, step_type: 'wait' },
        { id: 's4', position: 3, step_type: 'send_message' },
      ]),
    ).toBe(false)
  })

  it('returns false for non-messaging automations with no customer send steps', () => {
    expect(
      automationSendsImmediateReply([
        { id: 's1', position: 0, step_type: 'add_tag' },
        { id: 's2', position: 1, step_type: 'send_webhook' },
      ]),
    ).toBe(false)
  })

  it.each(['send_message', 'send_buttons', 'send_list', 'send_template'])(
    'returns true when %s runs before any wait step',
    (stepType) => {
      expect(
        automationSendsImmediateReply([
          { id: 's1', position: 0, step_type: 'add_tag' },
          { id: 's2', position: 1, step_type: stepType },
          { id: 's3', position: 2, step_type: 'wait' },
        ]),
      ).toBe(true)
    },
  )

  it('returns false when both condition branches suspend on wait before sending', () => {
    expect(
      automationSendsImmediateReply([
        { id: 'c1', position: 0, step_type: 'condition' },
        { id: 'y1', parent_step_id: 'c1', branch: 'yes', position: 0, step_type: 'wait' },
        { id: 'y2', parent_step_id: 'c1', branch: 'yes', position: 1, step_type: 'send_message' },
        { id: 'n1', parent_step_id: 'c1', branch: 'no', position: 0, step_type: 'wait' },
        { id: 'n2', parent_step_id: 'c1', branch: 'no', position: 1, step_type: 'send_message' },
        { id: 'after', position: 1, step_type: 'send_message' },
      ]),
    ).toBe(false)
  })

  it('returns true when a condition branch sends immediately before wait', () => {
    expect(
      automationSendsImmediateReply([
        { id: 'c1', position: 0, step_type: 'condition' },
        { id: 'y1', parent_step_id: 'c1', branch: 'yes', position: 0, step_type: 'send_message' },
        { id: 'n1', parent_step_id: 'c1', branch: 'no', position: 0, step_type: 'wait' },
      ]),
    ).toBe(true)
  })
})

describe('filterSuppressingAutoResponders', () => {
  const delayedFollowUp: AutoResponderCandidate = {
    id: 'auto-delayed',
    trigger_type: 'new_message_received',
    automation_steps: [
      { id: 's1', position: 0, step_type: 'wait' },
      { id: 's2', position: 1, step_type: 'send_message' },
    ],
  }

  const immediateResponder: AutoResponderCandidate = {
    id: 'auto-immediate',
    trigger_type: 'new_message_received',
    automation_steps: [{ id: 's1', position: 0, step_type: 'send_message' }],
  }

  const keywordResponder: AutoResponderCandidate = {
    id: 'auto-kw',
    trigger_type: 'keyword_match',
    trigger_config: { keywords: ['menu'], match_type: 'contains' },
    automation_steps: [{ id: 's1', position: 0, step_type: 'send_buttons' }],
  }

  it('does not suppress AI for delayed follow-up automations', () => {
    expect(filterSuppressingAutoResponders([delayedFollowUp])).toEqual([])
  })

  it('suppresses AI for immediate new_message_received responders', () => {
    expect(filterSuppressingAutoResponders([delayedFollowUp, immediateResponder])).toEqual([
      { id: 'auto-immediate', triggerType: 'new_message_received' },
    ])
  })

  it('evaluates keyword_match responders against the inbound message text', () => {
    expect(
      filterSuppressingAutoResponders([keywordResponder], { inboundMessageText: 'Honda Activa Noida' }),
    ).toEqual([])
    expect(
      filterSuppressingAutoResponders([keywordResponder], { inboundMessageText: 'Show me the menu please' }),
    ).toEqual([{ id: 'auto-kw', triggerType: 'keyword_match' }])
  })

  it('ignores conditional keyword_match responders when checking account-wide banner suppression', () => {
    expect(
      filterSuppressingAutoResponders([delayedFollowUp, keywordResponder], { accountWideOnly: true }),
    ).toEqual([])
    expect(
      filterSuppressingAutoResponders([immediateResponder, keywordResponder], { accountWideOnly: true }),
    ).toEqual([{ id: 'auto-immediate', triggerType: 'new_message_received' }])
  })
})
