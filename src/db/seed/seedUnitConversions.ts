import { eq } from "drizzle-orm";
import { workspaces } from "../schemas/workspaces";
import { unitConversions } from "../schemas/unitConversions";
import { unitConversionSeedRows } from "./unitConversions.data";
import { closeConnection, db, type DBExecutor } from "../connect";

type SeedResult = {
  inserted: number;
  skipped: number;
  total: number;
};

/**
 * Inserts the systematic unit conversion rows into a workspace. Idempotent:
 * rows whose `(workspace_id, from_unit, to_unit)` pair already exists are
 * skipped, so the script is safe to re-run and never rewrites a conversion
 * someone has since edited. Config data, not operational state — no audit
 * rows and no domain events.
 */
async function seedUnitConversions(
  db: DBExecutor,
  workspaceId: string,
): Promise<SeedResult> {
  const rows = unitConversionSeedRows.map((row) => ({
    ...row,
    workspaceId,
  }));

  const inserted = await db
    .insert(unitConversions)
    .values(rows)
    .onConflictDoNothing({
      target: [
        unitConversions.workspaceId,
        unitConversions.fromUnit,
        unitConversions.toUnit,
      ],
    })
    .returning({ id: unitConversions.id });

  return {
    inserted: inserted.length,
    skipped: rows.length - inserted.length,
    total: rows.length,
  };
}

/** CLI entry: `bun src/db/seed/seedUnitConversions.ts --workspace-id <uuid>`. */
async function main() {
  const workspaceIdIndex = process.argv.indexOf("--workspace-id");
  const workspaceId =
    workspaceIdIndex >= 0 ? process.argv[workspaceIdIndex + 1] : undefined;

  if (!workspaceId) {
    console.error(
      "usage: bun src/db/seed/seedUnitConversions.ts --workspace-id <uuid>",
    );
    process.exit(1);
  }

  const [workspace] = await db
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId));

  if (!workspace) {
    console.error(`workspace ${workspaceId} does not exist`);
    process.exit(1);
  }

  const result = await seedUnitConversions(db, workspaceId);
  console.log(
    `unit conversions for workspace ${workspaceId}: ` +
      `${result.inserted} inserted, ${result.skipped} already present ` +
      `(${result.total} seed rows)`,
  );

  await closeConnection();
}

if (import.meta.main) {
  await main();
}

export { seedUnitConversions };
export type { SeedResult };
