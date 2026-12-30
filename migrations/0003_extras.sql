-- Each row is one Gateway list holding up to 1,000 domains of an extra blocklist.
CREATE TABLE extras (
  extra TEXT NOT NULL,
  piece INTEGER NOT NULL,
  list_id TEXT NOT NULL,
  hash TEXT NOT NULL,           -- '' until loaded, 'out' when it has to make room
  PRIMARY KEY (extra, piece)
) WITHOUT ROWID;
