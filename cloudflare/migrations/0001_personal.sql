CREATE TABLE records (
  owner TEXT NOT NULL, collection TEXT NOT NULL, id TEXT NOT NULL,
  payload TEXT NOT NULL CHECK(json_valid(payload)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY(owner, collection, id)
);
CREATE INDEX records_date ON records(owner, collection, json_extract(payload,'$.date'));
CREATE TABLE private_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires INTEGER NOT NULL);
CREATE INDEX private_state_expiry ON private_state(expires);
