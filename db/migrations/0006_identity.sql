-- People and how they sign in. Tables and columns are named as Better Auth 1.7 expects them, in a schema of their own:
-- a person belongs to no organisation, so there is no org_id and no row security here. Which organisations somebody
-- is in is only in katodoc.memberships.
-- Stored so that this table alone lets nobody in: passwords as scrypt hashes, reset links as hashes, the second
-- factor encrypted with AUTH_SECRET, and a session only counts with a signature made with AUTH_SECRET.
SET LOCAL ROLE NONE; -- a new schema needs rights on the database, which katodoc_owner doesn't have
CREATE SCHEMA katodoc_auth AUTHORIZATION katodoc_owner;
SET LOCAL ROLE katodoc_owner;
GRANT USAGE ON SCHEMA katodoc_auth TO katodoc_app;

CREATE TABLE katodoc_auth."user" (
  "id"                text PRIMARY KEY CHECK (length("id") BETWEEN 1 AND 200),
  "name"              text NOT NULL CHECK (length("name") BETWEEN 1 AND 200),
  "email"             text NOT NULL UNIQUE CHECK ("email" = lower("email") AND "email" LIKE '%_@_%' AND length("email") <= 320),
  "emailVerified"     boolean NOT NULL,
  "image"             text,
  "twoFactorEnabled"  boolean DEFAULT false,
  "createdAt"         timestamptz NOT NULL DEFAULT now(),
  "updatedAt"         timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE katodoc_auth."session" (
  "id"         text PRIMARY KEY,
  "token"      text NOT NULL UNIQUE,
  "userId"     text NOT NULL REFERENCES katodoc_auth."user" ("id") ON DELETE CASCADE,
  "expiresAt"  timestamptz NOT NULL,
  "ipAddress"  text,
  "userAgent"  text,
  "createdAt"  timestamptz NOT NULL DEFAULT now(),
  "updatedAt"  timestamptz NOT NULL
);
CREATE INDEX ON katodoc_auth."session" ("userId");
CREATE INDEX ON katodoc_auth."session" ("expiresAt");

CREATE TABLE katodoc_auth."account" (
  "id"                     text PRIMARY KEY,
  "accountId"              text NOT NULL,
  "providerId"             text NOT NULL,
  "userId"                 text NOT NULL REFERENCES katodoc_auth."user" ("id") ON DELETE CASCADE,
  "accessToken"            text,
  "refreshToken"           text,
  "idToken"                text,
  "accessTokenExpiresAt"   timestamptz,
  "refreshTokenExpiresAt"  timestamptz,
  "scope"                  text,
  "password"               text,
  "createdAt"              timestamptz NOT NULL DEFAULT now(),
  "updatedAt"              timestamptz NOT NULL,
  UNIQUE ("providerId", "accountId")
);
CREATE INDEX ON katodoc_auth."account" ("userId");

CREATE TABLE katodoc_auth."verification" (
  "id"          text PRIMARY KEY,
  "identifier"  text NOT NULL,
  "value"       text NOT NULL,
  "expiresAt"   timestamptz NOT NULL,
  "createdAt"   timestamptz NOT NULL DEFAULT now(),
  "updatedAt"   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON katodoc_auth."verification" ("identifier");
CREATE INDEX ON katodoc_auth."verification" ("expiresAt");

CREATE TABLE katodoc_auth."twoFactor" (
  "id"                       text PRIMARY KEY,
  "secret"                   text NOT NULL,
  "backupCodes"              text NOT NULL,
  "userId"                   text NOT NULL UNIQUE REFERENCES katodoc_auth."user" ("id") ON DELETE CASCADE,
  "verified"                 boolean DEFAULT false,
  "failedVerificationCount"  integer DEFAULT 0,
  "lockedUntil"              timestamptz
);

GRANT SELECT, INSERT, UPDATE         ON katodoc_auth."user", katodoc_auth."account"                                TO katodoc_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON katodoc_auth."session", katodoc_auth."verification", katodoc_auth."twoFactor" TO katodoc_app;

-- No cascade: a person can't disappear while an organisation still counts on them, perhaps as its last owner.
ALTER TABLE katodoc.memberships ADD FOREIGN KEY (user_id) REFERENCES katodoc_auth."user" ("id");

-- The one organisation at this address if nobody is in it yet: its first owner hasn't accepted the invite.
-- For the operator, who may have to send it again. It finds nothing once there is a member.
CREATE FUNCTION katodoc.find_unclaimed(org_slug text)
  RETURNS TABLE (org_id uuid, name text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = katodoc, pg_temp AS $$
  SELECT o.id, o.name FROM katodoc.organizations o
  WHERE o.slug = org_slug AND o.status = 'active' AND NOT EXISTS (SELECT FROM katodoc.memberships m WHERE m.org_id = o.id)
$$;
GRANT EXECUTE ON FUNCTION katodoc.find_unclaimed(text) TO katodoc_app;
GRANT CREATE ON SCHEMA katodoc TO katodoc_lookup;
ALTER FUNCTION katodoc.find_unclaimed(text) OWNER TO katodoc_lookup;
REVOKE CREATE ON SCHEMA katodoc FROM katodoc_lookup;
