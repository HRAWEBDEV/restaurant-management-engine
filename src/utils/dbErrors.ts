/**
 * Postgres reports unique-constraint violations with SQLSTATE 23505. Drizzle
 * wraps driver errors in `DrizzleQueryError`, so the `errno` may sit on the
 * error itself or on its `cause`.
 */
function isUniqueViolation(error: unknown) {
  return hasSqlstate(error, "23505");
}

/**
 * Postgres reports foreign-key violations with SQLSTATE 23503 (fk_violation)
 * or 23001 (restrict_violation — what an ON DELETE RESTRICT refusal raises
 * through Bun.SQL). Used to catch restrict FKs (e.g. deleting an ingredient
 * still referenced by a recipe/purchase/count line) and fall back to a
 * friendly error instead of a raw 500.
 */
function isForeignKeyViolation(error: unknown) {
  return hasSqlstate(error, "23503") || hasSqlstate(error, "23001");
}

function hasSqlstate(error: unknown, sqlstate: string) {
  if (typeof error !== "object" || error === null) {
    return false;
  }

  if ("errno" in error && error.errno === sqlstate) {
    return true;
  }

  const cause = "cause" in error ? error.cause : null;

  return (
    typeof cause === "object" &&
    cause !== null &&
    "errno" in cause &&
    cause.errno === sqlstate
  );
}

export { isUniqueViolation, isForeignKeyViolation };
