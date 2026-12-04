-- Security review: store Better Auth's rate-limit counters in D1, so every
-- copy of the Worker sees the same counts (memory is per copy).
-- Generated table definition from: npx auth generate (rateLimit.storage = "database")
create table "rateLimit" ("id" text not null primary key, "key" text not null unique, "count" integer not null, "lastRequest" bigint not null);
