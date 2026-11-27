-- Database schema. Every statement is idempotent (IF NOT EXISTS), so the backend
-- runs this whole file on every start: new tables and columns reach existing
-- databases without a separate migration tool.
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS documents (
    id            SERIAL PRIMARY KEY,
    filename      TEXT NOT NULL UNIQUE,          -- re-upload of same name replaces chunks
    mime_type     TEXT NOT NULL,
    content_hash  TEXT NOT NULL,                 -- skip re-embedding if unchanged
    status        TEXT NOT NULL DEFAULT 'processing'
                  CHECK (status IN ('processing', 'ready', 'failed')),
    error         TEXT,
    full_text     TEXT,                          -- used by the citation viewer
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS chunks (
    id            SERIAL PRIMARY KEY,
    document_id   INT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    chunk_index   INT NOT NULL,
    content       TEXT NOT NULL,
    start_char    INT NOT NULL,                  -- offsets into documents.full_text,
    end_char      INT NOT NULL,                  -- so citations can highlight the exact passage
    page          INT,                           -- PDF page number, NULL for md/txt
    embedding     vector(384) NOT NULL
);
CREATE INDEX IF NOT EXISTS chunks_embedding_idx ON chunks USING hnsw (embedding vector_cosine_ops);
CREATE INDEX IF NOT EXISTS chunks_document_idx ON chunks (document_id);

CREATE TABLE IF NOT EXISTS conversations (
    id            SERIAL PRIMARY KEY,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS messages (
    id              SERIAL PRIMARY KEY,
    conversation_id INT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    role            TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
    content         TEXT NOT NULL,
    citations       JSONB NOT NULL DEFAULT '[]', -- [{chunk_id, document_id, filename, start_char, end_char}]
    no_answer       BOOLEAN NOT NULL DEFAULT FALSE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS tickets (
    id              SERIAL PRIMARY KEY,
    title           TEXT NOT NULL,
    question        TEXT NOT NULL,
    user_name       TEXT NOT NULL,
    conversation_id INT REFERENCES conversations(id) ON DELETE SET NULL,
    status          TEXT NOT NULL DEFAULT 'open',
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Login: users with a role, and server-side sessions.
CREATE TABLE IF NOT EXISTS users (
    id            SERIAL PRIMARY KEY,
    username      TEXT NOT NULL UNIQUE,
    display_name  TEXT NOT NULL,
    password_hash TEXT NOT NULL,                 -- "salt$pbkdf2-sha256 hash", never the password
    role          TEXT NOT NULL CHECK (role IN ('employee', 'manager', 'admin')),
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS user_sessions (
    token_hash    TEXT PRIMARY KEY,              -- sha256 of the cookie value, so a DB leak can't log anyone in
    user_id       INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at    TIMESTAMPTZ NOT NULL
);

ALTER TABLE conversations ADD COLUMN IF NOT EXISTS user_id INT REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE tickets ADD COLUMN IF NOT EXISTS user_id INT REFERENCES users(id) ON DELETE SET NULL;

-- Ticket management: the help desk replies and moves tickets through their statuses.
ALTER TABLE tickets ADD COLUMN IF NOT EXISTS response TEXT;
ALTER TABLE tickets ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();
ALTER TABLE tickets ADD COLUMN IF NOT EXISTS resolved_at TIMESTAMPTZ;
ALTER TABLE tickets DROP CONSTRAINT IF EXISTS tickets_status_check;
ALTER TABLE tickets ADD CONSTRAINT tickets_status_check CHECK (status IN ('open', 'in_progress', 'resolved'));

-- Access control: some documents are for managers (and admins) only.
ALTER TABLE documents ADD COLUMN IF NOT EXISTS visibility TEXT NOT NULL DEFAULT 'everyone'
    CHECK (visibility IN ('everyone', 'managers'));

-- Feedback: thumbs up (1) or down (-1) on an answer, NULL = not rated.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS feedback SMALLINT CHECK (feedback IN (-1, 1));

-- Observability: how long each answer took and how many tokens it used.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS latency_ms INT;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS prompt_tokens INT;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS completion_tokens INT;

-- Suggested questions: written once per document by the LLM after ingestion.
ALTER TABLE documents ADD COLUMN IF NOT EXISTS suggested_questions JSONB NOT NULL DEFAULT '[]';

-- Reporting lines (who manages whom) and deactivated accounts.
ALTER TABLE users ADD COLUMN IF NOT EXISTS manager_id INT REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE users ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT TRUE;

-- Self-learning knowledge base: a help-desk reply can become a document.
ALTER TABLE tickets ADD COLUMN IF NOT EXISTS document_id INT REFERENCES documents(id) ON DELETE SET NULL;

-- Onboarding journey: which checklist tasks each user finished, and quiz questions per document.
CREATE TABLE IF NOT EXISTS onboarding_progress (
    user_id       INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    task_id       TEXT NOT NULL,                 -- an id from app/onboarding.py, or 'quiz'
    score         INT,                           -- best quiz score in percent (task 'quiz' only)
    completed_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, task_id)
);
ALTER TABLE documents ADD COLUMN IF NOT EXISTS quiz JSONB NOT NULL DEFAULT '[]';

-- Help-desk calls: admins choose when they take calls; every call is logged.
ALTER TABLE users ADD COLUMN IF NOT EXISTS available_for_calls BOOLEAN NOT NULL DEFAULT TRUE;
CREATE TABLE IF NOT EXISTS call_log (
    id           SERIAL PRIMARY KEY,
    caller_id    INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    answerer_id  INT REFERENCES users(id) ON DELETE SET NULL,
    status       TEXT NOT NULL CHECK (status IN ('missed', 'answered')),
    started_at   TIMESTAMPTZ NOT NULL,
    ended_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    ticket_id    INT REFERENCES tickets(id) ON DELETE SET NULL,  -- follow-up ticket for a missed call
    dismissed    BOOLEAN NOT NULL DEFAULT FALSE
);
