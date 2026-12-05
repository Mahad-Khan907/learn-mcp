-- Step 14: MCP Tasks Extension Metadata on Reports (Progress, Cancellation, Elicitation)

ALTER TABLE reports ADD COLUMN IF NOT EXISTS months INT NOT NULL DEFAULT 12;
ALTER TABLE reports ADD COLUMN IF NOT EXISTS progress INT NOT NULL DEFAULT 0;
ALTER TABLE reports ADD COLUMN IF NOT EXISTS status_message TEXT;
ALTER TABLE reports ADD COLUMN IF NOT EXISTS elicitation_json JSONB;
ALTER TABLE reports ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ;
