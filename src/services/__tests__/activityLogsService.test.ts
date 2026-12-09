import { describe, expect, it } from "bun:test";
import { testDb } from "../../db/__tests__/helpers/db";
import { createTenant } from "../../db/__tests__/helpers/factories";
import { ActivityLogsService } from "../activityLogsService";
import { CatalogCategoriesService } from "../catalogCategoriesService";
import { TaxClassesService } from "../taxClassesService";

/**
 * Service tests for the workspace activity feed, seeded through real
 * mutations (category and tax class creates write audit rows on their
 * transactions) so the rows under test are the ones production writes.
 */

async function seedWorkspaceActivity(workspaceId: string, userId: string) {
  const categories = new CatalogCategoriesService(testDb);
  const taxClasses = new TaxClassesService(testDb);

  const first = await categories.createCategory({
    workspaceId,
    userId,
    name: "Starters",
  });
  const tax = await taxClasses.createTaxClass({
    workspaceId,
    userId,
    name: "VAT 8.25%",
    rate: 825,
  });
  const second = await categories.createCategory({
    workspaceId,
    userId,
    name: "Mains",
  });

  if (!first.category || !second.category || !tax.taxClass) {
    throw new Error("seed mutations returned no rows");
  }

  return { first: first.category, second: second.category, tax: tax.taxClass };
}

describe("ActivityLogsService.getWorkspaceActivity", () => {
  it("returns the workspace's audit rows newest first", async () => {
    const tenant = await createTenant(testDb);
    const seeded = await seedWorkspaceActivity(
      tenant.workspace.id,
      tenant.user.id,
    );

    const { activity } = await new ActivityLogsService(
      testDb,
    ).getWorkspaceActivity({ workspaceId: tenant.workspace.id });

    const seededIds = [
      seeded.first.id,
      seeded.tax.id,
      seeded.second.id,
    ];
    // Creating the workspace itself wrote the feed's remaining rows
    // (workspace.created, workspace_member.created); the seeded mutations are
    // the newest rows and come back in write order, newest first.
    expect(activity.map((row) => row.entityId)).toEqual([
      ...seededIds.reverse(),
      ...activity
        .filter((row) => !seededIds.includes(row.entityId))
        .map((row) => row.entityId),
    ]);
  });

  it("never leaks rows of another workspace", async () => {
    const own = await createTenant(testDb);
    const other = await createTenant(testDb);
    const seeded = await seedWorkspaceActivity(
      other.workspace.id,
      other.user.id,
    );

    const { activity } = await new ActivityLogsService(
      testDb,
    ).getWorkspaceActivity({ workspaceId: own.workspace.id });

    // A fresh workspace still carries its own creation audit rows, but
    // nothing from the other workspace ever appears.
    const otherEntityIds = new Set([
      seeded.first.id,
      seeded.tax.id,
      seeded.second.id,
      other.workspace.id,
    ]);
    expect(
      activity.every((row) => !otherEntityIds.has(row.entityId)),
    ).toBe(true);
    expect(
      activity.every((row) => row.workspaceId === own.workspace.id),
    ).toBe(true);
  });

  it("filters to one entity type", async () => {
    const tenant = await createTenant(testDb);
    await seedWorkspaceActivity(tenant.workspace.id, tenant.user.id);

    const { activity } = await new ActivityLogsService(
      testDb,
    ).getWorkspaceActivity({
      workspaceId: tenant.workspace.id,
      entityType: "tax_class",
    });

    expect(activity.length).toBeGreaterThan(0);
    expect(
      activity.every((row) => row.entityType === "tax_class"),
    ).toBe(true);
  });

  it("filters to one entity", async () => {
    const tenant = await createTenant(testDb);
    const seeded = await seedWorkspaceActivity(
      tenant.workspace.id,
      tenant.user.id,
    );

    const { activity } = await new ActivityLogsService(
      testDb,
    ).getWorkspaceActivity({
      workspaceId: tenant.workspace.id,
      entityId: seeded.first.id,
    });

    expect(activity).toHaveLength(1);
    expect(activity[0]?.entityId).toBe(seeded.first.id);
  });

  it("paginates with the before cursor without shifting pages", async () => {
    const tenant = await createTenant(testDb);
    await seedWorkspaceActivity(tenant.workspace.id, tenant.user.id);

    const firstPage = await new ActivityLogsService(testDb)
      .getWorkspaceActivity({
        workspaceId: tenant.workspace.id,
        limit: 2,
      });
    const lastId = firstPage.activity[1]?.id;
    if (lastId === undefined) {
      throw new Error("expected two rows on the first page");
    }

    const secondPage = await new ActivityLogsService(testDb)
      .getWorkspaceActivity({
        workspaceId: tenant.workspace.id,
        limit: 2,
        before: lastId,
      });

    // Every row on the second page is older than the cursor.
    expect(secondPage.activity.every((row) => row.id < lastId)).toBe(true);
    expect(secondPage.activity.length).toBeGreaterThan(0);
  });
});
