-- One row per person: the Gmail account they connected and the permission Google gave, encrypted.
CREATE TABLE gmail_connections (
  user_id TEXT PRIMARY KEY NOT NULL,          -- the Supabase user id
  google_email TEXT NOT NULL,                 -- the connected Gmail address, shown as "From"
  refresh_token_enc TEXT NOT NULL,            -- the long-lived permission, sealed
  access_token_enc TEXT,                      -- the current short-lived token, sealed; null when none is kept
  access_token_expires_at INTEGER,            -- when that token ends, in seconds since 1970
  scopes TEXT NOT NULL,                       -- what Google said was granted
  connected_at INTEGER NOT NULL,              -- seconds since 1970
  updated_at INTEGER NOT NULL                 -- seconds since 1970
) STRICT;
