CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;

CREATE TABLE devices (
  id TEXT PRIMARY KEY,          -- Gateway location ID
  name TEXT NOT NULL,
  location TEXT NOT NULL UNIQUE, -- Gateway location name, as it appears in logs
  kind TEXT NOT NULL,
  host TEXT NOT NULL,
  ipv4 TEXT,
  created INTEGER NOT NULL,
  last_seen INTEGER
) WITHOUT ROWID;

-- Each slot is one Gateway list holding up to 1,000 domains.
CREATE TABLE slots (slot INTEGER PRIMARY KEY, list_id TEXT NOT NULL, hash TEXT NOT NULL);

CREATE TABLE custom (
  domain TEXT NOT NULL,
  device TEXT NOT NULL DEFAULT '', -- '' means every device
  action TEXT NOT NULL,
  created INTEGER NOT NULL,
  PRIMARY KEY (domain, device)
) WITHOUT ROWID;

-- One row per minute, device and domain. The key order makes "newest first" cheap.
CREATE TABLE log (
  minute INTEGER NOT NULL,
  device TEXT NOT NULL,
  domain TEXT NOT NULL,
  blocked INTEGER NOT NULL,
  policy TEXT NOT NULL DEFAULT '',
  count INTEGER NOT NULL,
  PRIMARY KEY (minute, device, domain, blocked, policy)
) WITHOUT ROWID;

CREATE TABLE hours (
  hour INTEGER NOT NULL,
  device TEXT NOT NULL,
  blocked INTEGER NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (hour, device, blocked)
) WITHOUT ROWID;
