ALTER TABLE devices ADD COLUMN ipv6 TEXT;
ALTER TABLE devices ADD COLUMN home_ip TEXT;  -- the public IPv4 address Gateway expects a router to use
ALTER TABLE devices ADD COLUMN request TEXT;  -- makes adding a device safe to retry
