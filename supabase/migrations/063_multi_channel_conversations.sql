-- ============================================================
-- 063_multi_channel_conversations
--
-- Phase 3C PROPOSAL (DO NOT APPLY WITHOUT EXPLICIT APPROVAL):
-- Replaces the single-channel unique index `idx_conversations_account_contact`
-- on (account_id, contact_id) with channel-scoped partial unique indexes
-- so the same contact can hold independent conversations per WhatsApp
-- number (`+1 555-160-9701` legacy NULL vs `+91 88601 49325` channel UUID)
-- while preserving 100% of historical threads and preventing cross-channel
-- hijacking.
--
-- Preservation & Impact:
--   1. Existing historical conversations keep `whatsapp_channel_id IS NULL`
--      and remain governed by `idx_conversations_account_contact_legacy`.
--      Zero existing rows are moved, deleted, or modified.
--   2. Channel-pinned conversations (`whatsapp_channel_id IS NOT NULL`)
--      are uniquely keyed by (account_id, contact_id, whatsapp_channel_id).
--   3. `merge_duplicate_conversations()` is updated to group by
--      (account_id, contact_id, whatsapp_channel_id) so a legacy thread
--      can never be merged into a dedicated channel thread.
--
-- Pair with application query cutover: scope `findOrCreateConversation`
-- (webhook) and `findOrCreateConversationRow` (resolve-conversation)
-- by `whatsapp_channel_id` (`.eq('whatsapp_channel_id', channelId)` vs
-- `.is('whatsapp_channel_id', null)`).
-- ============================================================

-- 1. Update merge_duplicate_conversations() so it respects channel scope
--    (never collapsing conversations from two different WhatsApp channels).
CREATE OR REPLACE FUNCTION public.merge_duplicate_conversations()
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_group    RECORD;
  v_survivor UUID;
  v_losers   UUID[];
  v_all      UUID[];
  v_merged   INTEGER := 0;
BEGIN
  FOR v_group IN
    SELECT account_id,
           contact_id,
           whatsapp_channel_id,
           array_agg(id ORDER BY created_at ASC, id ASC) AS ids,
           COALESCE(SUM(unread_count), 0)                AS total_unread
    FROM public.conversations
    GROUP BY account_id, contact_id, whatsapp_channel_id
    HAVING count(*) > 1
  LOOP
    v_all      := v_group.ids;
    v_survivor := v_all[1];
    v_losers   := v_all[2:array_length(v_all, 1)];

    UPDATE public.messages          SET conversation_id = v_survivor WHERE conversation_id = ANY(v_losers);
    UPDATE public.message_reactions SET conversation_id = v_survivor WHERE conversation_id = ANY(v_losers);
    UPDATE public.deals             SET conversation_id = v_survivor WHERE conversation_id = ANY(v_losers);
    UPDATE public.flow_runs         SET conversation_id = v_survivor WHERE conversation_id = ANY(v_losers);
    UPDATE public.notifications     SET conversation_id = v_survivor WHERE conversation_id = ANY(v_losers);
    UPDATE public.ai_usage_log      SET conversation_id = v_survivor WHERE conversation_id = ANY(v_losers);

    UPDATE public.conversations c
    SET unread_count      = v_group.total_unread,
        last_message_text = lm.content_text,
        last_message_at   = lm.created_at,
        updated_at        = NOW()
    FROM (
      SELECT content_text, created_at
      FROM public.messages
      WHERE conversation_id = v_survivor
      ORDER BY created_at DESC
      LIMIT 1
    ) lm
    WHERE c.id = v_survivor;

    UPDATE public.conversations
    SET unread_count = v_group.total_unread,
        updated_at   = NOW()
    WHERE id = v_survivor
      AND NOT EXISTS (SELECT 1 FROM public.messages WHERE conversation_id = v_survivor);

    DELETE FROM public.conversations WHERE id = ANY(v_losers);

    v_merged := v_merged + COALESCE(array_length(v_losers, 1), 0);
  END LOOP;

  RETURN v_merged;
END;
$$;

ALTER FUNCTION public.merge_duplicate_conversations() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.merge_duplicate_conversations() FROM PUBLIC;

-- 2. Replace single-channel unique index with channel-scoped partial unique indexes.
DROP INDEX IF EXISTS public.idx_conversations_account_contact;

-- Legacy single-number (`whatsapp_config`) threads remain unique per (account_id, contact_id)
-- when whatsapp_channel_id IS NULL.
CREATE UNIQUE INDEX IF NOT EXISTS idx_conversations_account_contact_legacy
  ON public.conversations (account_id, contact_id)
  WHERE whatsapp_channel_id IS NULL;

-- Multi-number (`whatsapp_channels`) threads are unique per (account_id, contact_id, whatsapp_channel_id).
CREATE UNIQUE INDEX IF NOT EXISTS idx_conversations_account_contact_channel
  ON public.conversations (account_id, contact_id, whatsapp_channel_id)
  WHERE whatsapp_channel_id IS NOT NULL;

-- Non-unique supporting index for contact-centric CRM lookups across channels.
CREATE INDEX IF NOT EXISTS idx_conversations_account_contact_lookup
  ON public.conversations (account_id, contact_id, created_at ASC);
