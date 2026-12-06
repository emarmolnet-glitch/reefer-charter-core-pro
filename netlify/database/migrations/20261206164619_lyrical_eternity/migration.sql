DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_constraint c
    JOIN pg_class t ON c.conrelid = t.oid
    WHERE c.conname = 'session_sync_pkey'
      AND t.relname = 'session_sync'
      AND pg_get_constraintdef(c.oid) ILIKE '%user_id%'
  ) THEN
    ALTER TABLE "session_sync" DROP CONSTRAINT "session_sync_pkey";
  END IF;
END $$;--> statement-breakpoint
ALTER TABLE "session_sync" ADD COLUMN IF NOT EXISTS "module_type" text DEFAULT 'CORE_PRO_MATCHING' NOT NULL;--> statement-breakpoint
ALTER TABLE "session_sync" ALTER COLUMN "last_action_module" SET DEFAULT 'CORE_PRO_MATCHING';--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "session_sync_sync_id_module_type_uidx" ON "session_sync" ("sync_id","module_type");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "session_sync_user_id_idx" ON "session_sync" ("user_id");
