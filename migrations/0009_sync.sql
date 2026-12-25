-- Sync with another Daidal instance by access token (worker/src/sync.ts, docs/sync.md). Off unless the instance
-- sets DAIDAL_SYNC_KEY, so the hosted site never writes here.

-- A remote: another instance, reached with an access token made there. The token is sealed with a key from
-- DAIDAL_SYNC_KEY and never sent back; token_hint is its last four characters, to tell remotes apart.
CREATE TABLE sync_remotes (
  id           TEXT PRIMARY KEY,
  owner_email  TEXT NOT NULL REFERENCES users(email) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  base_url     TEXT NOT NULL,
  token_sealed TEXT NOT NULL,
  token_hint   TEXT NOT NULL,
  created_at   INTEGER NOT NULL
);
CREATE INDEX sync_remotes_owner ON sync_remotes (owner_email);

-- A link: one workspace here kept in step with one workspace on the remote, in one direction or both.
CREATE TABLE sync_links (
  id                  TEXT PRIMARY KEY,
  remote_id           TEXT NOT NULL REFERENCES sync_remotes(id) ON DELETE CASCADE,
  workspace_id        TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  remote_workspace_id TEXT NOT NULL,
  direction           TEXT NOT NULL CHECK (direction IN ('push', 'pull', 'both')),
  last_synced_at      INTEGER,
  created_at          INTEGER NOT NULL,
  UNIQUE (remote_id, workspace_id, remote_workspace_id)
);

-- Which diagram here is which diagram there, and the revision each side had when they last matched: a side whose
-- revision has moved since has changed, and both moving is a conflict.
CREATE TABLE sync_items (
  link_id           TEXT NOT NULL REFERENCES sync_links(id) ON DELETE CASCADE,
  diagram_id        TEXT NOT NULL REFERENCES diagrams(id) ON DELETE CASCADE,
  remote_diagram_id TEXT NOT NULL,
  local_rev         INTEGER NOT NULL,
  remote_rev        INTEGER NOT NULL,
  PRIMARY KEY (link_id, diagram_id),
  UNIQUE (link_id, remote_diagram_id)
);
