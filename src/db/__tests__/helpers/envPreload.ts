import { testDatabaseUrl } from "./db";

/**
 * Runs before the suite loads (bun test --preload): points DATABASE_URL at
 * the test database before any module reads it, so code paths that use the
 * shared `db` instance (route handlers, Better Auth) operate on the test
 * database as well. Also pins the webhook encryption key so webhook secret
 * cryptography works in every test process.
 */
process.env.DATABASE_URL = testDatabaseUrl;
process.env.WEBHOOK_ENCRYPTION_KEY ??=
  "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=";
