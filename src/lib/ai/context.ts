import type { SupabaseClient } from '@supabase/supabase-js'
import type { ChatMessage } from './types'
import { aiContextMessageLimit } from './defaults'

interface DbMessage {
  sender_type: 'customer' | 'agent' | 'bot'
  content_type?: string | null
  content_text: string | null
  media_type?: string | null
  template_name?: string | null
}

function formatMessageContent(m: DbMessage): string | null {
  const text = m.content_text?.trim() ?? ''
  const type = m.content_type ?? 'text'
  const isCustomer = m.sender_type === 'customer'
  const actor = isCustomer ? 'Customer' : 'Business'

  switch (type) {
    case 'text':
      return text || null

    case 'image':
      if (isCustomer) {
        return text
          ? `[Customer sent an image — image content is not available to inspect] Caption: ${text}`
          : '[Customer sent an image — image content is not available to inspect]'
      }
      return text
        ? `[Business sent an image] Caption: ${text}`
        : '[Business sent an image]'

    case 'video':
      if (isCustomer) {
        return text
          ? `[Customer sent a video — video content is not available to inspect] Caption: ${text}`
          : '[Customer sent a video — video content is not available to inspect]'
      }
      return text
        ? `[Business sent a video] Caption: ${text}`
        : '[Business sent a video]'

    case 'document': {
      const mimeNote = m.media_type ? ` (${m.media_type})` : ''
      if (isCustomer) {
        return text
          ? `[Customer sent a document${mimeNote} — document contents are not available to read] Details/Caption: ${text}`
          : `[Customer sent a document${mimeNote} — document contents are not available to read]`
      }
      return text
        ? `[Business sent a document${mimeNote}] Details/Caption: ${text}`
        : `[Business sent a document${mimeNote}]`
    }

    case 'audio':
      if (isCustomer) {
        return text
          ? `[Customer sent an audio/voice message — audio is not available to listen or transcribe] Note: ${text}`
          : '[Customer sent an audio/voice message — audio is not available to listen or transcribe]'
      }
      return text
        ? `[Business sent an audio message] Note: ${text}`
        : '[Business sent an audio message]'

    case 'location':
      return text
        ? `[${actor} shared a location: ${text}]`
        : `[${actor} shared a location]`

    case 'template':
      if (text) return text
      return m.template_name
        ? `[${actor} sent template message: ${m.template_name}]`
        : `[${actor} sent a template message]`

    case 'interactive':
      return text || `[${actor} sent an interactive reply]`

    default:
      return text || `[${actor} sent a ${type} message — content is not available]`
  }
}

/**
 * Fetch the last N messages of a conversation (including text, image, video,
 * document, audio, location, template, and interactive messages) and map them
 * to the provider-neutral chat shape. Customer messages become `user`; agent
 * and bot messages become `assistant`.
 *
 * Media messages without inspectable content are represented with explicit,
 * honest placeholders while preserving captions/text so the model never guesses
 * unseen media or triggers a false handoff from missing attachment context.
 *
 * Ordered oldest-first (chronological) so the transcript reads
 * naturally and the most recent message lands last.
 */
export async function buildConversationContext(
  db: SupabaseClient,
  conversationId: string,
  limit: number = aiContextMessageLimit(),
): Promise<ChatMessage[]> {
  const { data, error } = await db
    .from('messages')
    .select('sender_type, content_type, content_text, media_type, template_name')
    .eq('conversation_id', conversationId)
    .order('created_at', { ascending: false })
    .limit(limit)

  if (error) throw error

  const rows = ((data ?? []) as DbMessage[]).reverse()
  const out: ChatMessage[] = []
  for (const m of rows) {
    const content = formatMessageContent(m)
    if (!content) continue
    out.push({
      role: m.sender_type === 'customer' ? 'user' : 'assistant',
      content,
    })
  }
  return out
}
