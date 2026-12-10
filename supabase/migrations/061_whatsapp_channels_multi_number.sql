-- ============================================================
-- 061_whatsapp_channels_multi_number
--
-- Phase 1 (Additive Multi-Number & Coexistence Foundation):
-- Introduces `public.whatsapp_channels` so an account can connect
-- multiple WhatsApp numbers (Cloud API manual, Embedded Signup, or
-- WhatsApp Business App Coexistence) WITHOUT modifying, weakening, or
-- migrating the existing `public.whatsapp_config` table or its active
-- test-number configuration.
--
-- Strict safety guarantees:
--   1. `public.whatsapp_config` and all existing constraints
--      (`whatsapp_config_account_id_key`, `whatsapp_config_phone_number_id_key`)
--      remain completely untouched.
--   2. No existing rows in `whatsapp_config`, `contacts`,
--      `conversations`, `messages`, `ai_configs`, `automations`,
--      `flows`, `message_templates`, or `broadcasts` are modified or
--      backfilled.
--   3. Existing message sending, webhook routing, AI, and automation
--      behavior remain unchanged until later phases opt into reading
--      `whatsapp_channels`.
--   4. Encrypted credential columns (`access_token`, `verify_token`)
--      use the exact same AES-256-GCM ciphertext format and
--      `ENCRYPTION_KEY` compatibility as `whatsapp_config`.
--
-- Idempotent — safe to re-run.
-- ============================================================

-- ============================================================
-- 1. public.whatsapp_channels
-- ============================================================
CREATE TABLE IF NOT EXISTS public.whatsapp_channels (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,

  -- Channel identity & Meta identifiers
  label TEXT,
  phone_number_id TEXT NOT NULL,
  waba_id TEXT,
  display_phone_number TEXT,
  verified_name TEXT,

  -- Encrypted credentials (AES-256-GCM `<iv>:<ct>:<tag>`, same ENCRYPTION_KEY)
  access_token TEXT NOT NULL,
  verify_token TEXT,

  -- Connection & Cloud API lifecycle state
  status TEXT NOT NULL DEFAULT 'disconnected'
    CHECK (status IN ('connected', 'disconnected')),
  is_primary BOOLEAN NOT NULL DEFAULT FALSE,
  mirror_inbound_media BOOLEAN NOT NULL DEFAULT TRUE,
  connected_at TIMESTAMPTZ,
  registered_at TIMESTAMPTZ,
  subscribed_apps_at TIMESTAMPTZ,
  last_registration_error TEXT,

  -- Onboarding & WhatsApp Business App Coexistence metadata
  onboarding_mode TEXT NOT NULL DEFAULT 'manual'
    CHECK (onboarding_mode IN ('manual', 'embedded_signup', 'coexistence')),
  is_coexistence BOOLEAN NOT NULL DEFAULT FALSE,
  platform_type TEXT,
  is_on_biz_app BOOLEAN,
  coexistence_status TEXT NOT NULL DEFAULT 'none'
    CHECK (coexistence_status IN ('none', 'pending', 'active', 'offboarded', 'disconnected')),
  onboarded_at TIMESTAMPTZ,
  coexistence_disconnected_at TIMESTAMPTZ,
  coexistence_disconnect_reason TEXT,
  coexistence_disconnect_initiator TEXT,

  -- One-time smb_app_data sync tracking (24-hour post-onboarding window)
  smb_state_sync_status TEXT NOT NULL DEFAULT 'not_started'
    CHECK (smb_state_sync_status IN ('not_started', 'pending', 'accepted', 'completed', 'failed', 'unknown')),
  smb_state_sync_request_id TEXT,
  smb_state_sync_at TIMESTAMPTZ,
  smb_state_sync_error TEXT,

  history_sync_status TEXT NOT NULL DEFAULT 'not_started'
    CHECK (history_sync_status IN ('not_started', 'pending', 'accepted', 'completed', 'failed', 'unknown')),
  history_sync_request_id TEXT,
  history_sync_at TIMESTAMPTZ,
  history_sync_error TEXT,

  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  -- One channel/account globally per Meta phone_number_id (webhook routing).
  CONSTRAINT whatsapp_channels_phone_number_id_key UNIQUE (phone_number_id),
  -- Composite key enabling tenant-locked foreign keys from child CRM tables.
  CONSTRAINT whatsapp_channels_id_account_id_key UNIQUE (id, account_id)
);

CREATE INDEX IF NOT EXISTS idx_whatsapp_channels_account_id
  ON public.whatsapp_channels (account_id);

CREATE INDEX IF NOT EXISTS idx_whatsapp_channels_waba_id
  ON public.whatsapp_channels (waba_id)
  WHERE waba_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_whatsapp_channels_one_primary_per_account
  ON public.whatsapp_channels (account_id)
  WHERE is_primary = TRUE;

CREATE INDEX IF NOT EXISTS idx_whatsapp_channels_coexistence_status
  ON public.whatsapp_channels (account_id, coexistence_status)
  WHERE is_coexistence = TRUE;

DROP TRIGGER IF EXISTS set_updated_at ON public.whatsapp_channels;
CREATE TRIGGER set_updated_at
  BEFORE UPDATE ON public.whatsapp_channels
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

-- ============================================================
-- 2. RLS & Account Isolation on public.whatsapp_channels
-- ============================================================
ALTER TABLE public.whatsapp_channels ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS whatsapp_channels_select ON public.whatsapp_channels;
DROP POLICY IF EXISTS whatsapp_channels_insert ON public.whatsapp_channels;
DROP POLICY IF EXISTS whatsapp_channels_update ON public.whatsapp_channels;
DROP POLICY IF EXISTS whatsapp_channels_delete ON public.whatsapp_channels;

CREATE POLICY whatsapp_channels_select
  ON public.whatsapp_channels FOR SELECT
  USING (public.is_account_member(account_id));

CREATE POLICY whatsapp_channels_insert
  ON public.whatsapp_channels FOR INSERT
  WITH CHECK (public.is_account_member(account_id, 'admin'));

CREATE POLICY whatsapp_channels_update
  ON public.whatsapp_channels FOR UPDATE
  USING (public.is_account_member(account_id, 'admin'))
  WITH CHECK (public.is_account_member(account_id, 'admin'));

CREATE POLICY whatsapp_channels_delete
  ON public.whatsapp_channels FOR DELETE
  USING (public.is_account_member(account_id, 'admin'));

REVOKE ALL ON TABLE public.whatsapp_channels FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.whatsapp_channels TO authenticated, service_role;

-- ============================================================
-- 3. Nullable Channel References on Justified CRM Tables
--    (No backfill; existing NULL rows & routing remain unchanged)
-- ============================================================

-- 3a. conversations: nullable tenant-locked channel reference
ALTER TABLE public.conversations
  ADD COLUMN IF NOT EXISTS whatsapp_channel_id UUID;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'conversations_whatsapp_channel_account_fkey'
      AND conrelid = 'public.conversations'::regclass
  ) THEN
    ALTER TABLE public.conversations
      ADD CONSTRAINT conversations_whatsapp_channel_account_fkey
      FOREIGN KEY (whatsapp_channel_id, account_id)
      REFERENCES public.whatsapp_channels (id, account_id)
      ON DELETE SET NULL (whatsapp_channel_id);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_conversations_whatsapp_channel_id
  ON public.conversations (whatsapp_channel_id)
  WHERE whatsapp_channel_id IS NOT NULL;

-- 3b. broadcasts: nullable tenant-locked channel reference
ALTER TABLE public.broadcasts
  ADD COLUMN IF NOT EXISTS whatsapp_channel_id UUID;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'broadcasts_whatsapp_channel_account_fkey'
      AND conrelid = 'public.broadcasts'::regclass
  ) THEN
    ALTER TABLE public.broadcasts
      ADD CONSTRAINT broadcasts_whatsapp_channel_account_fkey
      FOREIGN KEY (whatsapp_channel_id, account_id)
      REFERENCES public.whatsapp_channels (id, account_id)
      ON DELETE SET NULL (whatsapp_channel_id);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_broadcasts_whatsapp_channel_id
  ON public.broadcasts (whatsapp_channel_id)
  WHERE whatsapp_channel_id IS NOT NULL;

-- 3c. messages: nullable channel reference + account-isolation guard
ALTER TABLE public.messages
  ADD COLUMN IF NOT EXISTS whatsapp_channel_id UUID;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'messages_whatsapp_channel_id_fkey'
      AND conrelid = 'public.messages'::regclass
  ) THEN
    ALTER TABLE public.messages
      ADD CONSTRAINT messages_whatsapp_channel_id_fkey
      FOREIGN KEY (whatsapp_channel_id)
      REFERENCES public.whatsapp_channels (id)
      ON DELETE SET NULL;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_messages_whatsapp_channel_id
  ON public.messages (whatsapp_channel_id)
  WHERE whatsapp_channel_id IS NOT NULL;

CREATE OR REPLACE FUNCTION public.enforce_message_channel_account_match()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_conv_account_id UUID;
  v_chan_account_id UUID;
BEGIN
  IF NEW.whatsapp_channel_id IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT account_id INTO v_conv_account_id
  FROM public.conversations
  WHERE id = NEW.conversation_id;

  SELECT account_id INTO v_chan_account_id
  FROM public.whatsapp_channels
  WHERE id = NEW.whatsapp_channel_id;

  IF v_conv_account_id IS NULL
     OR v_chan_account_id IS NULL
     OR v_conv_account_id IS DISTINCT FROM v_chan_account_id
  THEN
    RAISE EXCEPTION
      'messages.whatsapp_channel_id must belong to the same account as conversations.account_id'
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  RETURN NEW;
END;
$$;

ALTER FUNCTION public.enforce_message_channel_account_match() OWNER TO postgres;

DROP TRIGGER IF EXISTS enforce_message_channel_account_match ON public.messages;
CREATE TRIGGER enforce_message_channel_account_match
  BEFORE INSERT OR UPDATE OF whatsapp_channel_id, conversation_id ON public.messages
  FOR EACH ROW EXECUTE FUNCTION public.enforce_message_channel_account_match();
