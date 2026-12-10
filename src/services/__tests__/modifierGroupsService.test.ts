import { and, eq } from "drizzle-orm";
import { describe, expect, it } from "bun:test";
import { testDb } from "../../db/__tests__/helpers/db";
import {
  createTestOrganization,
  createTestUser,
  createTestWorkspace,
} from "../../db/__tests__/helpers/factories";
import { activityLogs } from "../../db/schemas/activityLogs";
import { domainEvents } from "../../db/schemas/domainEvents";
import { modifierGroupNesting } from "../../db/schemas/modifierGroupNesting";
import { modifierGroups } from "../../db/schemas/modifierGroups";
import { modifiers } from "../../db/schemas/modifiers";
import { ConflictError } from "../../utils/ConflictError";
import { ModifierGroupsService } from "../modifierGroupsService";

const modifierGroupsService = new ModifierGroupsService(testDb);

/** Creates a workspace and returns everything the tests need. */
async function createWorkspace() {
  const owner = await createTestUser(testDb, { name: "Hamid" });
  const { organization } = await createTestOrganization(testDb, owner.id);
  const workspace = await createTestWorkspace(testDb, organization.id, owner.id);

  return { owner, organization, workspace };
}

async function createGroup(
  workspaceId: string,
  userId: string,
  name: string,
  props: { minSelects?: number; maxSelects?: number | null } = {},
) {
  const { modifierGroup } = await modifierGroupsService.createModifierGroup({
    workspaceId,
    userId,
    name,
    ...(props.minSelects !== undefined ? { minSelects: props.minSelects } : {}),
    ...(props.maxSelects !== undefined ? { maxSelects: props.maxSelects } : {}),
  });

  if (!modifierGroup) {
    throw new Error(`modifier group "${name}" was not created`);
  }

  return modifierGroup;
}

async function createModifier(
  modifierGroupId: string,
  workspaceId: string,
  userId: string,
  name: string,
  priceDelta = 0,
) {
  const { modifier } = await modifierGroupsService.createModifier({
    modifierGroupId,
    workspaceId,
    userId,
    name,
    priceDelta,
  });

  if (!modifier) {
    throw new Error(`modifier "${name}" was not created`);
  }

  return modifier;
}

describe("ModifierGroupsService.createModifierGroup", () => {
  it("creates the group with selection-rule defaults and writes the audit and event rows", async () => {
    const { owner, organization, workspace } = await createWorkspace();

    const group = await createGroup(workspace.id, owner.id, "Toppings", {
      minSelects: 0,
      maxSelects: 5,
    });

    expect(group).toMatchObject({
      workspaceId: workspace.id,
      minSelects: 0,
      maxSelects: 5,
      isActive: true,
    });

    const defaults = await createGroup(workspace.id, owner.id, "Size");
    expect(defaults.minSelects).toBe(0);
    expect(defaults.maxSelects).toBeNull();

    const [log] = await testDb
      .select()
      .from(activityLogs)
      .where(eq(activityLogs.entityId, group.id));
    expect(log).toMatchObject({
      action: "created",
      entityType: "modifier_group",
      organizationId: organization.id,
      workspaceId: workspace.id,
      actorUserId: owner.id,
      actorLabel: "Hamid",
    });

    const [event] = await testDb
      .select()
      .from(domainEvents)
      .where(eq(domainEvents.workspaceId, workspace.id))
      .orderBy(domainEvents.seq);
    expect(event).toMatchObject({
      type: "catalog.modifier_group.created",
      payload: { modifierGroupId: group.id },
    });
  });

  it("raises ConflictError when minSelects exceeds maxSelects", async () => {
    const { owner, workspace } = await createWorkspace();

    await expect(
      modifierGroupsService.createModifierGroup({
        workspaceId: workspace.id,
        userId: owner.id,
        name: "Impossible",
        minSelects: 3,
        maxSelects: 2,
      }),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it("raises ConflictError when the name is already used in the workspace", async () => {
    const { owner, workspace } = await createWorkspace();
    await createGroup(workspace.id, owner.id, "Toppings");

    await expect(
      modifierGroupsService.createModifierGroup({
        workspaceId: workspace.id,
        userId: owner.id,
        name: "Toppings",
      }),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it("allows the same name in another workspace", async () => {
    const { owner, workspace } = await createWorkspace();
    await createGroup(workspace.id, owner.id, "Toppings");
    const other = await createWorkspace();

    const group = await createGroup(other.workspace.id, other.owner.id, "Toppings");

    expect(group.workspaceId).toBe(other.workspace.id);
  });

  it("returns null when the workspace does not exist", async () => {
    const owner = await createTestUser(testDb);

    const { modifierGroup } =
      await modifierGroupsService.createModifierGroup({
        workspaceId: "00000000-0000-4000-8000-000000000001",
        userId: owner.id,
        name: "Nowhere",
      });

    expect(modifierGroup).toBeNull();
  });
});

describe("ModifierGroupsService.updateModifierGroup", () => {
  it("updates the rules and name with the audit diff", async () => {
    const { owner, workspace } = await createWorkspace();
    const group = await createGroup(workspace.id, owner.id, "Toppings", {
      minSelects: 0,
      maxSelects: 5,
    });

    const { modifierGroup } = await modifierGroupsService.updateModifierGroup({
      id: group.id,
      workspaceId: workspace.id,
      name: "Extra Toppings",
      minSelects: 1,
      maxSelects: 3,
      userId: owner.id,
    });

    expect(modifierGroup).toMatchObject({
      name: "Extra Toppings",
      minSelects: 1,
      maxSelects: 3,
    });

    const [log] = await testDb
      .select()
      .from(activityLogs)
      .where(
        and(
          eq(activityLogs.entityId, group.id),
          eq(activityLogs.action, "updated"),
        ),
      );
    expect(log).toMatchObject({
      changes: {
        name: { from: "Toppings", to: "Extra Toppings" },
        minSelects: { from: 0, to: 1 },
        maxSelects: { from: 5, to: 3 },
      },
    });
  });

  it("raises ConflictError when merged rules have min exceeding max", async () => {
    const { owner, workspace } = await createWorkspace();
    const group = await createGroup(workspace.id, owner.id, "Toppings", {
      minSelects: 2,
    });

    await expect(
      modifierGroupsService.updateModifierGroup({
        id: group.id,
        workspaceId: workspace.id,
        maxSelects: 1,
        userId: owner.id,
      }),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it("returns the current row without an audit row on a no-change request", async () => {
    const { owner, workspace } = await createWorkspace();
    const group = await createGroup(workspace.id, owner.id, "Toppings");

    const { modifierGroup } = await modifierGroupsService.updateModifierGroup({
      id: group.id,
      workspaceId: workspace.id,
      name: "Toppings",
      userId: owner.id,
    });

    expect(modifierGroup?.id).toBe(group.id);

    const logs = await testDb
      .select()
      .from(activityLogs)
      .where(eq(activityLogs.entityId, group.id));
    expect(logs).toHaveLength(1);
    expect(logs[0]?.action).toBe("created");
  });

  it("returns null for another workspace's group", async () => {
    const { owner, workspace } = await createWorkspace();
    const group = await createGroup(workspace.id, owner.id, "Toppings");
    const other = await createWorkspace();

    const { modifierGroup } = await modifierGroupsService.updateModifierGroup({
      id: group.id,
      workspaceId: other.workspace.id,
      name: "Renamed",
      userId: other.owner.id,
    });

    expect(modifierGroup).toBeNull();
  });
});

describe("ModifierGroupsService.archiveModifierGroup", () => {
  it("archives instead of deleting, idempotently", async () => {
    const { owner, workspace } = await createWorkspace();
    const group = await createGroup(workspace.id, owner.id, "Toppings");

    const { modifierGroup: archived } =
      await modifierGroupsService.archiveModifierGroup({
        id: group.id,
        workspaceId: workspace.id,
        userId: owner.id,
      });
    expect(archived?.isActive).toBe(false);

    const again = await modifierGroupsService.archiveModifierGroup({
      id: group.id,
      workspaceId: workspace.id,
      userId: owner.id,
    });
    expect(again.modifierGroup?.isActive).toBe(false);

    const [row] = await testDb
      .select()
      .from(modifierGroups)
      .where(eq(modifierGroups.id, group.id));
    expect(row?.id).toBe(group.id);

    const logs = await testDb
      .select()
      .from(activityLogs)
      .where(eq(activityLogs.entityId, group.id))
      .orderBy(activityLogs.id);
    expect(logs.map((log) => log.action)).toEqual(["created", "archived"]);
  });
});

describe("ModifierGroupsService modifiers", () => {
  it("creates modifiers appended in order, accepts negative deltas, and writes audit + event rows", async () => {
    const { owner, workspace } = await createWorkspace();
    const group = await createGroup(workspace.id, owner.id, "Toppings");

    const first = await createModifier(
      group.id,
      workspace.id,
      owner.id,
      "Extra Cheese",
      100,
    );
    const second = await createModifier(
      group.id,
      workspace.id,
      owner.id,
      "No Onions",
      -50,
    );

    expect(first.position).toBe(0);
    expect(second).toMatchObject({ priceDelta: -50, position: 1 });

    const [log] = await testDb
      .select()
      .from(activityLogs)
      .where(eq(activityLogs.entityId, second.id));
    expect(log).toMatchObject({
      action: "created",
      entityType: "modifier",
      workspaceId: workspace.id,
    });

    const events = await testDb
      .select()
      .from(domainEvents)
      .where(eq(domainEvents.workspaceId, workspace.id))
      .orderBy(domainEvents.seq);
    const modifierEvents = events.filter(
      (event) => event.type === "catalog.modifier.created",
    );
    expect(modifierEvents).toHaveLength(2);
    expect(modifierEvents[0]).toMatchObject({
      payload: { modifierGroupId: group.id, modifierId: first.id },
    });
  });

  it("raises ConflictError for a duplicate modifier name in the group and allows it in another group", async () => {
    const { owner, workspace } = await createWorkspace();
    const toppings = await createGroup(workspace.id, owner.id, "Toppings");
    const sizes = await createGroup(workspace.id, owner.id, "Sizes");
    await createModifier(
      toppings.id,
      workspace.id,
      owner.id,
      "Large",
    );

    await expect(
      modifierGroupsService.createModifier({
        modifierGroupId: toppings.id,
        workspaceId: workspace.id,
        userId: owner.id,
        name: "Large",
        priceDelta: 0,
      }),
    ).rejects.toBeInstanceOf(ConflictError);

    const allowed = await createModifier(
      sizes.id,
      workspace.id,
      owner.id,
      "Large",
    );
    expect(allowed.modifierGroupId).toBe(sizes.id);
  });

  it("returns null for a group of another workspace", async () => {
    const { owner, workspace } = await createWorkspace();
    const other = await createWorkspace();
    const group = await createGroup(workspace.id, owner.id, "Toppings");

    const result = await modifierGroupsService.createModifier({
      modifierGroupId: group.id,
      workspaceId: other.workspace.id,
      userId: owner.id,
      name: "Extra Cheese",
      priceDelta: 100,
    });

    expect(result.modifier).toBeNull();
  });

  it("updates a modifier with the audit diff and archives idempotently", async () => {
    const { owner, workspace } = await createWorkspace();
    const group = await createGroup(workspace.id, owner.id, "Toppings");
    const modifier = await createModifier(
      group.id,
      workspace.id,
      owner.id,
      "Extra Cheese",
      100,
    );

    const { modifier: updated } = await modifierGroupsService.updateModifier({
      modifierGroupId: group.id,
      modifierId: modifier.id,
      workspaceId: workspace.id,
      priceDelta: 200,
      userId: owner.id,
    });
    expect(updated?.priceDelta).toBe(200);

    const { modifier: archived } = await modifierGroupsService.archiveModifier({
      modifierGroupId: group.id,
      modifierId: modifier.id,
      workspaceId: workspace.id,
      userId: owner.id,
    });
    expect(archived?.isActive).toBe(false);

    const again = await modifierGroupsService.archiveModifier({
      modifierGroupId: group.id,
      modifierId: modifier.id,
      workspaceId: workspace.id,
      userId: owner.id,
    });
    expect(again.modifier?.isActive).toBe(false);

    const logs = await testDb
      .select()
      .from(activityLogs)
      .where(eq(activityLogs.entityId, modifier.id))
      .orderBy(activityLogs.id);
    expect(logs.map((log) => log.action)).toEqual([
      "created",
      "updated",
      "archived",
    ]);
  });

  it("returns null for a modifier of another group", async () => {
    const { owner, workspace } = await createWorkspace();
    const toppings = await createGroup(workspace.id, owner.id, "Toppings");
    const sizes = await createGroup(workspace.id, owner.id, "Sizes");
    const modifier = await createModifier(
      toppings.id,
      workspace.id,
      owner.id,
      "Large",
    );

    const result = await modifierGroupsService.updateModifier({
      modifierGroupId: sizes.id,
      modifierId: modifier.id,
      workspaceId: workspace.id,
      name: "Hijacked",
      userId: owner.id,
    });

    expect(result.modifier).toBeNull();
  });
});

describe("ModifierGroupsService nesting", () => {
  it("nests a child group with the audit row and event, in position order", async () => {
    const { owner, workspace } = await createWorkspace();
    const combo = await createGroup(workspace.id, owner.id, "Combo");
    const drink = await createGroup(workspace.id, owner.id, "Drink Choice");

    const { nesting } = await modifierGroupsService.attachChildGroup({
      parentGroupId: combo.id,
      childGroupId: drink.id,
      workspaceId: workspace.id,
      userId: owner.id,
    });

    expect(nesting).toMatchObject({
      parentGroupId: combo.id,
      childGroupId: drink.id,
      position: 0,
    });

    const [log] = await testDb
      .select()
      .from(activityLogs)
      .where(
        and(
          eq(activityLogs.entityId, drink.id),
          eq(activityLogs.action, "nested"),
        ),
      );
    expect(log?.summary).toContain("Drink Choice");
    expect(log?.summary).toContain("Combo");

    const events = await testDb
      .select()
      .from(domainEvents)
      .where(eq(domainEvents.workspaceId, workspace.id))
      .orderBy(domainEvents.seq);
    const nestedEvents = events.filter(
      (event) => event.type === "catalog.modifier_group.nested",
    );
    expect(nestedEvents).toHaveLength(1);
    expect(nestedEvents[0]).toMatchObject({
      payload: { parentGroupId: combo.id, childGroupId: drink.id },
    });

    const children = await modifierGroupsService.getChildren({
      parentGroupId: combo.id,
      workspaceId: workspace.id,
    });
    expect(children?.children.map((child) => child.group.id)).toEqual([
      drink.id,
    ]);
  });

  it("rejects self-nesting, cycles, depth past the cap, and duplicate pairs", async () => {
    const { owner, workspace } = await createWorkspace();
    const a = await createGroup(workspace.id, owner.id, "A");
    const b = await createGroup(workspace.id, owner.id, "B");
    const c = await createGroup(workspace.id, owner.id, "C");
    const d = await createGroup(workspace.id, owner.id, "D");

    // Self-nesting.
    await expect(
      modifierGroupsService.attachChildGroup({
        parentGroupId: a.id,
        childGroupId: a.id,
        workspaceId: workspace.id,
        userId: owner.id,
      }),
    ).rejects.toBeInstanceOf(ConflictError);

    // Legal chain A -> B -> C (three groups).
    await modifierGroupsService.attachChildGroup({
      parentGroupId: a.id,
      childGroupId: b.id,
      workspaceId: workspace.id,
      userId: owner.id,
    });
    await modifierGroupsService.attachChildGroup({
      parentGroupId: b.id,
      childGroupId: c.id,
      workspaceId: workspace.id,
      userId: owner.id,
    });

    // Cycle: C already reaches A through the chain.
    await expect(
      modifierGroupsService.attachChildGroup({
        parentGroupId: c.id,
        childGroupId: a.id,
        workspaceId: workspace.id,
        userId: owner.id,
      }),
    ).rejects.toBeInstanceOf(ConflictError);

    // Depth: D under C would build a four-group chain A-B-C-D.
    await expect(
      modifierGroupsService.attachChildGroup({
        parentGroupId: c.id,
        childGroupId: d.id,
        workspaceId: workspace.id,
        userId: owner.id,
      }),
    ).rejects.toBeInstanceOf(ConflictError);

    // Duplicate pair.
    await expect(
      modifierGroupsService.attachChildGroup({
        parentGroupId: a.id,
        childGroupId: b.id,
        workspaceId: workspace.id,
        userId: owner.id,
      }),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it("allows a diamond: one child under two different parents", async () => {
    const { owner, workspace } = await createWorkspace();
    const left = await createGroup(workspace.id, owner.id, "Left");
    const right = await createGroup(workspace.id, owner.id, "Right");
    const shared = await createGroup(workspace.id, owner.id, "Shared");

    await modifierGroupsService.attachChildGroup({
      parentGroupId: left.id,
      childGroupId: shared.id,
      workspaceId: workspace.id,
      userId: owner.id,
    });
    const second = await modifierGroupsService.attachChildGroup({
      parentGroupId: right.id,
      childGroupId: shared.id,
      workspaceId: workspace.id,
      userId: owner.id,
    });

    expect(second.nesting).toMatchObject({
      parentGroupId: right.id,
      childGroupId: shared.id,
    });
  });

  it("returns null when either group is outside the workspace", async () => {
    const { owner, workspace } = await createWorkspace();
    const other = await createWorkspace();
    const parent = await createGroup(workspace.id, owner.id, "Parent");
    const foreignChild = await createGroup(
      other.workspace.id,
      other.owner.id,
      "Foreign Child",
    );

    const result = await modifierGroupsService.attachChildGroup({
      parentGroupId: parent.id,
      childGroupId: foreignChild.id,
      workspaceId: workspace.id,
      userId: owner.id,
    });

    expect(result.nesting).toBeNull();
  });

  it("detaches the nesting edge and 404s a missing edge", async () => {
    const { owner, workspace } = await createWorkspace();
    const combo = await createGroup(workspace.id, owner.id, "Combo");
    const drink = await createGroup(workspace.id, owner.id, "Drink Choice");
    await modifierGroupsService.attachChildGroup({
      parentGroupId: combo.id,
      childGroupId: drink.id,
      workspaceId: workspace.id,
      userId: owner.id,
    });

    const { nesting } = await modifierGroupsService.detachChildGroup({
      parentGroupId: combo.id,
      childGroupId: drink.id,
      workspaceId: workspace.id,
      userId: owner.id,
    });

    expect(nesting?.childGroupId).toBe(drink.id);

    const [row] = await testDb
      .select()
      .from(modifierGroupNesting)
      .where(eq(modifierGroupNesting.parentGroupId, combo.id));
    expect(row).toBeUndefined();

    const missing = await modifierGroupsService.detachChildGroup({
      parentGroupId: combo.id,
      childGroupId: drink.id,
      workspaceId: workspace.id,
      userId: owner.id,
    });
    expect(missing.nesting).toBeNull();
  });

  it("deleting a group removes its modifiers and nesting edges (cascade)", async () => {
    const { owner, workspace } = await createWorkspace();
    const parent = await createGroup(workspace.id, owner.id, "Parent");
    const child = await createGroup(workspace.id, owner.id, "Child");
    await modifierGroupsService.attachChildGroup({
      parentGroupId: parent.id,
      childGroupId: child.id,
      workspaceId: workspace.id,
      userId: owner.id,
    });
    const modifier = await createModifier(
      parent.id,
      workspace.id,
      owner.id,
      "Extra Cheese",
    );

    // The service layer never hard-deletes groups; go through the table to
    // exercise the FK cascades directly.
    await testDb.delete(modifierGroups).where(eq(modifierGroups.id, parent.id));

    const [modifierRow] = await testDb
      .select()
      .from(modifiers)
      .where(eq(modifiers.id, modifier.id));
    expect(modifierRow).toBeUndefined();

    const [nestingRow] = await testDb
      .select()
      .from(modifierGroupNesting)
      .where(eq(modifierGroupNesting.parentGroupId, parent.id));
    expect(nestingRow).toBeUndefined();
  });
});
