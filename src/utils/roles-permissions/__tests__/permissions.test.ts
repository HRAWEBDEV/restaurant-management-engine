import { describe, expect, it } from "bun:test";
import { checkLevelPermissions } from "../checkLevelPermissions";
import type { LevelPermission } from "../checkLevelPermissions";
import { workspaceDomainPermissions } from "../domainPermissions";
import { organizationPermissions } from "../organizationPermissions";
import { workspacePermissions } from "../workspacePermissions";

/**
 * Catalog structure tests, derived from the catalogs themselves so they keep
 * passing as grants are tuned: every declared string must be namespaced by
 * its domain, must appear exactly once across the whole workspace-level
 * vocabulary, and must be resolved by checkLevelPermissions for the role that
 * carries it. No grant values are asserted beyond what the data provides.
 */

const domainEntries = Object.entries(workspaceDomainPermissions) as [
  string,
  readonly string[],
][];

const allDomainPermissions = domainEntries.flatMap(
  ([, permissions]) => permissions,
);

const workspaceAdminGrants = workspacePermissions.admin as readonly string[];

describe("workspaceDomainPermissions", () => {
  it("namespace every string with its domain key", () => {
    for (const [domain, permissions] of domainEntries) {
      for (const permission of permissions) {
        expect(permission.startsWith(`${domain}:`)).toBe(true);
      }
    }
  });

  it("declare each string exactly once across the catalog", () => {
    const seen = new Set<string>();
    for (const permission of allDomainPermissions) {
      expect(seen.has(permission)).toBe(false);
      seen.add(permission);
    }
  });

  it("are fully wired into the workspace role map", () => {
    for (const permission of allDomainPermissions) {
      expect(workspaceAdminGrants.includes(permission)).toBe(true);
    }
  });

  it("resolve through checkLevelPermissions for the granting role", () => {
    for (const permission of allDomainPermissions) {
      expect(
        checkLevelPermissions({
          level: "workspace",
          permission: permission as LevelPermission,
          workspaceRole: "admin",
        }),
      ).toBe(true);
    }
  });
});

describe("checkLevelPermissions with catalog inputs", () => {
  it("return false for a permission no role carries", () => {
    expect(
      checkLevelPermissions({
        level: "workspace",
        permission: "catalog:nonexistent:action" as LevelPermission,
        workspaceRole: "admin",
      }),
    ).toBe(false);
  });

  it("return false when the workspace role is missing", () => {
    const permission = workspaceAdminGrants[0];
    if (!permission) throw new Error("workspace admin grants must not be empty");

    expect(
      checkLevelPermissions({
        level: "workspace",
        permission: permission as LevelPermission,
      }),
    ).toBe(false);
  });
});

describe("organizationPermissions", () => {
  it("resolve through checkLevelPermissions for every granted role", () => {
    for (const [role, grants] of Object.entries(organizationPermissions)) {
      for (const permission of grants) {
        expect(
          checkLevelPermissions({
            level: "organization",
            permission: permission as LevelPermission,
            organizationRole: role as "owner" | "admin" | "member",
          }),
        ).toBe(true);
      }
    }
  });
});
