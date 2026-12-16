import { describe, it, expect } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { buildConversationContext } from './context'

/** Minimal fake matching the query chain in buildConversationContext:
 *  from().select().eq().eq().order().limit() → { data, error }. */
function fakeDb(rows: unknown[]): SupabaseClient {
  const chain = {
    from: () => chain,
    select: () => chain,
    eq: () => chain,
    order: () => chain,
    limit: () => Promise.resolve({ data: rows, error: null }),
  }
  return chain as unknown as SupabaseClient
}

describe('buildConversationContext', () => {
  it('maps sender_type to role and returns chronological order', async () => {
    // DB returns newest-first (created_at DESC); the fn reverses it.
    const rows = [
      { sender_type: 'customer', content_text: 'third' },
      { sender_type: 'agent', content_text: 'second' },
      { sender_type: 'customer', content_text: 'first' },
    ]
    const out = await buildConversationContext(fakeDb(rows), 'conv-1')
    expect(out).toEqual([
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'second' },
      { role: 'user', content: 'third' },
    ])
  })

  it('treats bot messages as assistant', async () => {
    const out = await buildConversationContext(
      fakeDb([{ sender_type: 'bot', content_text: 'auto reply' }]),
      'conv-1',
    )
    expect(out).toEqual([{ role: 'assistant', content: 'auto reply' }])
  })

  it('drops empty / whitespace-only messages', async () => {
    const out = await buildConversationContext(
      fakeDb([
        { sender_type: 'customer', content_text: '   ' },
        { sender_type: 'customer', content_text: null },
        { sender_type: 'customer', content_text: 'real' },
      ]),
      'conv-1',
    )
    expect(out).toEqual([{ role: 'user', content: 'real' }])
  })

  it('includes image, video, document, and audio messages chronologically with honest placeholders and captions', async () => {
    const rows = [
      { sender_type: 'customer', content_type: 'text', content_text: 'Price batao' },
      { sender_type: 'customer', content_type: 'audio', content_text: null },
      {
        sender_type: 'customer',
        content_type: 'document',
        content_text: 'rc-copy.pdf',
        media_type: 'application/pdf',
      },
      { sender_type: 'customer', content_type: 'video', content_text: 'Engine video' },
      { sender_type: 'customer', content_type: 'image', content_text: null },
      { sender_type: 'bot', content_type: 'text', content_text: 'Sir, Welcome!' },
    ]
    const out = await buildConversationContext(fakeDb(rows), 'conv-1')
    expect(out).toEqual([
      { role: 'assistant', content: 'Sir, Welcome!' },
      {
        role: 'user',
        content: '[Customer sent an image — image content is not available to inspect]',
      },
      {
        role: 'user',
        content:
          '[Customer sent a video — video content is not available to inspect] Caption: Engine video',
      },
      {
        role: 'user',
        content:
          '[Customer sent a document (application/pdf) — document contents are not available to read] Details/Caption: rc-copy.pdf',
      },
      {
        role: 'user',
        content:
          '[Customer sent an audio/voice message — audio is not available to listen or transcribe]',
      },
      { role: 'user', content: 'Price batao' },
    ])
  })

  it('preserves image captions and business media messages without claiming visual inspection', async () => {
    const out = await buildConversationContext(
      fakeDb([
        { sender_type: 'bot', content_type: 'image', content_text: 'Yard photo' },
        { sender_type: 'customer', content_type: 'image', content_text: 'My Honda Activa' },
      ]),
      'conv-1',
    )
    expect(out).toEqual([
      {
        role: 'user',
        content:
          '[Customer sent an image — image content is not available to inspect] Caption: My Honda Activa',
      },
      {
        role: 'assistant',
        content: '[Business sent an image] Caption: Yard photo',
      },
    ])
  })
})
