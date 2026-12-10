import { and, eq } from "drizzle-orm";
import type { DBExecutor } from "../../db/connect";
import { unitConversions } from "../../db/schemas/unitConversions";
import { ConflictError } from "../../utils/ConflictError";

/**
 * Resolves the multiplicative factor from one unit to another through the
 * workspace's explicit `unit_conversions` rows. Identity when the units are
 * equal; null when no explicit row exists — the inverse of a declared row is
 * never assumed (no implicit math).
 */
async function resolveConversionFactor(
  db: DBExecutor,
  workspaceId: string,
  fromUnit: string,
  toUnit: string,
): Promise<number | null> {
  if (fromUnit === toUnit) {
    return 1;
  }

  const [row] = await db
    .select({ factor: unitConversions.factor })
    .from(unitConversions)
    .where(
      and(
        eq(unitConversions.workspaceId, workspaceId),
        eq(unitConversions.fromUnit, fromUnit),
        eq(unitConversions.toUnit, toUnit),
      ),
    )
    .limit(1);

  return row?.factor ?? null;
}

/**
 * Converts a quantity into the given base unit, raising `ConflictError`
 * when the workspace has no explicit conversion for the pair — a mismatched
 * unit is a configuration conflict, not a silent assumption. Signed
 * quantities keep their sign (factors are always positive).
 */
async function convertQuantityToBase(
  db: DBExecutor,
  workspaceId: string,
  quantity: number,
  fromUnit: string,
  baseUnit: string,
): Promise<number> {
  const factor = await resolveConversionFactor(
    db,
    workspaceId,
    fromUnit,
    baseUnit,
  );

  if (factor === null) {
    throw new ConflictError(
      `no unit conversion from "${fromUnit}" to "${baseUnit}" is declared in this workspace`,
    );
  }

  return quantity * factor;
}

export { resolveConversionFactor, convertQuantityToBase };
