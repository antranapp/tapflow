-- 025_runners.sql
-- Runner accounts (2026-12-06): an automation client — an AI coding agent or a CI job — that may reserve a device,
-- install and run its app, and nothing else. A runner is not a user: it cannot sign in, is not a teammate, and its
-- tokens live apart from personal_access_tokens so no runner token can ever carry a person's rights.

CREATE TABLE runners (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  label       TEXT NOT NULL UNIQUE CHECK (trim(label) <> ''),
  -- SET NULL: removing the Admin who made it keeps the runner working; any Admin can manage it.
  created_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  -- A disabled runner keeps its history; its tokens are refused while this is set.
  disabled_at TEXT
);

CREATE TABLE runner_tokens (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  runner_id    INTEGER NOT NULL REFERENCES runners(id) ON DELETE CASCADE,
  -- sha256 of the raw `tflw_run_…` token, as personal_access_tokens stores its own.
  token_hash   TEXT NOT NULL UNIQUE,
  expires_at   TEXT,
  last_used_at TEXT,
  created_at   TEXT NOT NULL DEFAULT (datetime('now'))
);

-- A runner's upload is a scratch build: kept for a day, out of people's build lists and never an app's latest build.
-- runner_id has no ON DELETE: deleting a runner deletes its scratch builds through `deleteBuildsWithDependents`,
-- which also removes their files.
ALTER TABLE builds ADD COLUMN scratch INTEGER NOT NULL DEFAULT 0 CHECK (scratch IN (0, 1));
ALTER TABLE builds ADD COLUMN runner_id INTEGER REFERENCES runners(id);

-- Who recorded a run when it was a runner. created_by stays NULL for those.
ALTER TABLE flow_runs ADD COLUMN runner_id INTEGER REFERENCES runners(id) ON DELETE SET NULL;

-- Devices an Admin lets runners lease. A runner's run resets the device, so only these are ever offered to one.
ALTER TABLE device_prefs ADD COLUMN runner_pool INTEGER NOT NULL DEFAULT 0 CHECK (runner_pool IN (0, 1));

DROP VIEW builds_effective;
CREATE VIEW builds_effective AS
SELECT
  id, app_id, bundle_id, status_label, file_path, label, version_label, uploader_id, uploaded_at, platform,
  completed_at, delete_after, scratch, runner_id,
  COALESCE(version_name_override, version_name) AS version_name,
  COALESCE(build_number_override, build_number) AS build_number,
  version_name AS binary_version_name,
  build_number AS binary_build_number
FROM builds;
