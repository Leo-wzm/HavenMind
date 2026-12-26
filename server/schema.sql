CREATE EXTENSION IF NOT EXISTS vector;
CREATE TABLE IF NOT EXISTS accounts (
 id uuid PRIMARY KEY, handle text UNIQUE NOT NULL, salt text NOT NULL, pass text NOT NULL,
 model boolean DEFAULT false, remember boolean DEFAULT false, epoch int DEFAULT 1,
 created timestamptz DEFAULT now()
);
CREATE TABLE IF NOT EXISTS sessions (
 digest text PRIMARY KEY, owner uuid REFERENCES accounts ON DELETE CASCADE, expires timestamptz NOT NULL
);
CREATE TABLE IF NOT EXISTS limits (
 bucket text PRIMARY KEY, used int NOT NULL, expires timestamptz NOT NULL
);
CREATE TABLE IF NOT EXISTS conversations (
 id uuid PRIMARY KEY, owner uuid NOT NULL REFERENCES accounts ON DELETE CASCADE, title text NOT NULL,
 state text, revision int DEFAULT 0, updated timestamptz DEFAULT now(), UNIQUE(id,owner)
);
CREATE INDEX IF NOT EXISTS threads ON conversations(owner,updated DESC);
CREATE TABLE IF NOT EXISTS runs (
 id uuid PRIMARY KEY, owner uuid NOT NULL, thread uuid NOT NULL, request_id uuid NOT NULL, finger text NOT NULL,
 rev int NOT NULL, epoch int NOT NULL, status text DEFAULT 'queued', lease uuid, until_ts timestamptz,
 attempts int DEFAULT 0, calls int DEFAULT 0, steps int DEFAULT 0, reserved int DEFAULT 0, token_count int DEFAULT 0,
 checkpoint text, started timestamptz, created timestamptz DEFAULT clock_timestamp(), ended timestamptz,
 UNIQUE(owner,request_id), FOREIGN KEY(thread,owner) REFERENCES conversations(id,owner) ON DELETE CASCADE
);
ALTER TABLE runs ADD COLUMN IF NOT EXISTS excluded boolean NOT NULL DEFAULT false;
ALTER TABLE runs ADD COLUMN IF NOT EXISTS scope text NOT NULL DEFAULT 'standard' CHECK(scope IN ('standard','private','once'));
CREATE INDEX IF NOT EXISTS ready ON runs(status,created);
CREATE INDEX IF NOT EXISTS recent_for_thread ON runs(thread,rev DESC) WHERE NOT excluded;
CREATE UNIQUE INDEX IF NOT EXISTS active ON runs(thread) WHERE status IN ('queued','running');
CREATE TABLE IF NOT EXISTS messages (
 id uuid PRIMARY KEY, run uuid NOT NULL REFERENCES runs ON DELETE CASCADE, role text NOT NULL,
 body text NOT NULL, meta text, created timestamptz DEFAULT clock_timestamp(), UNIQUE(run,role)
);
CREATE TABLE IF NOT EXISTS events (
 seq bigserial PRIMARY KEY, run uuid NOT NULL REFERENCES runs ON DELETE CASCADE, stage text NOT NULL,
 data jsonb DEFAULT '{}', created timestamptz DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS cursor_events ON events(run,seq);
CREATE TABLE IF NOT EXISTS memories (
 id uuid PRIMARY KEY, owner uuid NOT NULL REFERENCES accounts ON DELETE CASCADE,
 origin uuid REFERENCES messages ON DELETE CASCADE, kind text NOT NULL, body text,
 status text NOT NULL, scope text NOT NULL DEFAULT 'personal', version int DEFAULT 1, replaced uuid,
 expires timestamptz DEFAULT now()+interval '30 days',created timestamptz DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS personal ON memories(owner,status,expires);
CREATE TABLE IF NOT EXISTS uses_memory (
 run uuid REFERENCES runs ON DELETE CASCADE, memory uuid REFERENCES memories ON DELETE CASCADE, PRIMARY KEY(run,memory)
);
CREATE TABLE IF NOT EXISTS feedback (
 id uuid PRIMARY KEY, owner uuid REFERENCES accounts ON DELETE CASCADE, msg uuid UNIQUE REFERENCES messages ON DELETE CASCADE,
 value text NOT NULL, created timestamptz DEFAULT now()
);
CREATE TABLE IF NOT EXISTS consent_log (
 id bigserial PRIMARY KEY, owner uuid REFERENCES accounts ON DELETE CASCADE, kind text NOT NULL, version int, created timestamptz DEFAULT now()
);
CREATE TABLE IF NOT EXISTS handoff (
 id uuid PRIMARY KEY, owner uuid NOT NULL REFERENCES accounts ON DELETE CASCADE, body text,
 version int DEFAULT 1, status text DEFAULT 'draft', created timestamptz DEFAULT now(), confirmed timestamptz
);
CREATE TABLE IF NOT EXISTS jobs (
 id uuid PRIMARY KEY, ref uuid UNIQUE REFERENCES handoff ON DELETE CASCADE, attempts int DEFAULT 0, status text DEFAULT 'pending',
 available timestamptz DEFAULT now()
);
CREATE TABLE IF NOT EXISTS receipts (
 ref uuid PRIMARY KEY REFERENCES handoff ON DELETE CASCADE, created timestamptz DEFAULT now()
);
ALTER TABLE receipts ADD COLUMN IF NOT EXISTS acknowledged timestamptz;
ALTER TABLE receipts ADD COLUMN IF NOT EXISTS closed timestamptz;
CREATE TABLE IF NOT EXISTS knowledge (
 id text PRIMARY KEY, doc text NOT NULL, data jsonb NOT NULL, embedding vector(512), active boolean DEFAULT true
);
CREATE TABLE IF NOT EXISTS worker_health (id int PRIMARY KEY, last_seen timestamptz, configured boolean);
ALTER TABLE runs ADD COLUMN IF NOT EXISTS attempt_start timestamptz;
ALTER TABLE runs ADD COLUMN IF NOT EXISTS elapsed_ms integer NOT NULL DEFAULT 0;
ALTER TABLE runs ADD COLUMN IF NOT EXISTS tool_count integer NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS support_tasks (
 id uuid PRIMARY KEY,thread uuid REFERENCES conversations ON DELETE CASCADE,version int NOT NULL DEFAULT 1,
 phase text NOT NULL, detail text, updated timestamptz DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS one_open_task ON support_tasks(thread) WHERE phase IN ('working','waiting');
ALTER TABLE runs ADD COLUMN IF NOT EXISTS task uuid REFERENCES support_tasks ON DELETE SET NULL;
ALTER TABLE runs ADD COLUMN IF NOT EXISTS task_version integer;
CREATE TABLE IF NOT EXISTS tool_invocations (
 id uuid PRIMARY KEY,run uuid REFERENCES runs ON DELETE CASCADE,role text NOT NULL,name text NOT NULL,
 status text NOT NULL,ms integer,created timestamptz DEFAULT clock_timestamp()
);
CREATE TABLE IF NOT EXISTS memory_sources (
 run uuid REFERENCES runs ON DELETE CASCADE, memory uuid REFERENCES memories ON DELETE CASCADE, PRIMARY KEY(run,memory)
);
ALTER TABLE memories ADD COLUMN IF NOT EXISTS topic text;
ALTER TABLE handoff ADD COLUMN IF NOT EXISTS recipient uuid REFERENCES accounts ON DELETE SET NULL;
ALTER TABLE handoff ADD COLUMN IF NOT EXISTS desk boolean DEFAULT false;
ALTER TABLE receipts ADD COLUMN IF NOT EXISTS actor uuid REFERENCES accounts ON DELETE SET NULL;
CREATE TABLE IF NOT EXISTS operators (account uuid PRIMARY KEY REFERENCES accounts ON DELETE CASCADE,enabled boolean NOT NULL DEFAULT true);
ALTER TABLE operators ADD COLUMN IF NOT EXISTS grant_version integer NOT NULL DEFAULT 1;
ALTER TABLE handoff ADD COLUMN IF NOT EXISTS grant_version integer;
-- Also fence direct, local administrative changes. A renewed grant cannot revive old shares.
-- An authorization identifier is never reused when an operator row is deleted
-- and re-created. Advance past existing grants on first installation or upgrade.
CREATE SEQUENCE IF NOT EXISTS operator_grant_ids AS integer;
SELECT setval('operator_grant_ids',GREATEST(
 (SELECT last_value FROM operator_grant_ids),
 COALESCE((SELECT max(grant_version) FROM operators),1),
 COALESCE((SELECT max(grant_version) FROM handoff),1)
));
CREATE OR REPLACE FUNCTION bump_operator_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='INSERT' OR NEW.enabled IS DISTINCT FROM OLD.enabled THEN
    NEW.grant_version := nextval('operator_grant_ids');
  ELSE
    NEW.grant_version := OLD.grant_version;
  END IF;
  RETURN NEW;
END; $$;
CREATE OR REPLACE TRIGGER operator_version BEFORE INSERT OR UPDATE OF enabled,grant_version ON operators
 FOR EACH ROW EXECUTE FUNCTION bump_operator_version();
CREATE OR REPLACE FUNCTION close_interrupted_tools() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status='running' AND NEW.status IN ('cancelled','failed','fallback','local','published') THEN
    UPDATE tool_invocations SET status='interrupted' WHERE run=NEW.id AND status='running';
  END IF;
  RETURN NEW;
END; $$;
CREATE OR REPLACE TRIGGER terminal_tool_status AFTER UPDATE OF status ON runs
 FOR EACH ROW EXECUTE FUNCTION close_interrupted_tools();
