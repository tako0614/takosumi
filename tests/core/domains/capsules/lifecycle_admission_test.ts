import { expect, test } from "bun:test";
import type { Capsule } from "takosumi-contract/capsules";
import { createCapsuleLifecycleAdmission } from "../../../../core/domains/capsules/lifecycle_admission.ts";
import { CAPSULE_LIFECYCLE_BUSY_REASON } from "../../../../core/domains/capsules/mod.ts";
import {
  capsuleLeaseScope,
  InMemoryCapsuleCoordination,
  type CapsuleCoordination,
} from "../../../../core/domains/deploy-control/capsule_lease.ts";
import { InMemoryOpenTofuControlStore } from "../../../../core/domains/deploy-control/store.ts";
import { seedCapsuleModel } from "../../../helpers/deploy-control/model_fixture.ts";

async function fixtureCapsule(): Promise<Capsule> {
  const store = new InMemoryOpenTofuControlStore();
  return (await seedCapsuleModel(store)).capsule;
}

test("lifecycle admission holds the shared lease through the reread and work, then releases it", async () => {
  const capsule = await fixtureCapsule();
  const current = { ...capsule, status: "stale" as const };
  const inner = new InMemoryCapsuleCoordination();
  const events: string[] = [];
  const coordination: CapsuleCoordination = {
    acquireLease: async (input) => {
      events.push(`acquire:${input.joinExistingHolder}`);
      return await inner.acquireLease(input);
    },
    renewLease: (input) => inner.renewLease(input),
    releaseLease: async (input) => {
      events.push("release");
      return await inner.releaseLease(input);
    },
  };
  const admission = createCapsuleLifecycleAdmission(coordination, {
    getCapsule: async (id) => {
      expect(id).toBe(capsule.id);
      events.push("reread");
      return current;
    },
  });

  const result = await admission(
    { capsule, holderId: "lifecycle", joinExistingHolder: true },
    async (fresh) => {
      expect(fresh).toBe(current);
      events.push("work");
      const competing = await inner.acquireLease({
        scope: capsuleLeaseScope(capsule.id, capsule.environment),
        holderId: "other",
        ttlMs: 1000,
      });
      expect(competing.acquired).toBe(false);
      return "admitted";
    },
  );
  expect(result).toBe("admitted");
  expect(events).toEqual(["acquire:true", "reread", "work", "release"]);
  const after = await inner.acquireLease({
    scope: capsuleLeaseScope(capsule.id, capsule.environment),
    holderId: "other",
    ttlMs: 1000,
  });
  expect(after.acquired).toBe(true);
});

test("lifecycle admission rejects changed Capsule identity facts under the lease", async () => {
  const capsule = await fixtureCapsule();
  const mismatches: (Capsule | undefined)[] = [
    undefined,
    { ...capsule, workspaceId: "other" },
    { ...capsule, installingPrincipalId: "other" },
    { ...capsule, environment: "other" },
    { ...capsule, status: "destroyed" },
  ];
  for (const current of mismatches) {
    const inner = new InMemoryCapsuleCoordination();
    const admission = createCapsuleLifecycleAdmission(inner, {
      getCapsule: async () => current,
    });
    let worked = false;
    await expect(admission({ capsule, holderId: "lifecycle" }, async () => {
      worked = true;
    })).rejects.toMatchObject({
      code: "failed_precondition",
      message: `capsule ${capsule.id} lifecycle changed before admission`,
      details: { reason: CAPSULE_LIFECYCLE_BUSY_REASON },
    });
    expect(worked).toBe(false);
    expect((await inner.acquireLease({
      scope: capsuleLeaseScope(capsule.id, capsule.environment),
      holderId: "other",
      ttlMs: 1000,
    })).acquired).toBe(true);
  }
});

test("lifecycle admission maps lease contention and preserves work failures", async () => {
  const capsule = await fixtureCapsule();
  const coordination = new InMemoryCapsuleCoordination();
  const scope = capsuleLeaseScope(capsule.id, capsule.environment);
  const held = await coordination.acquireLease({
    scope,
    holderId: "first",
    ttlMs: 1000,
  });
  const admission = createCapsuleLifecycleAdmission(coordination, {
    getCapsule: async () => capsule,
  });
  await expect(admission({ capsule, holderId: "second" }, async () => {}))
    .rejects.toMatchObject({
      code: "failed_precondition",
      message: `capsule ${capsule.id} is busy with another lifecycle operation`,
      details: { reason: CAPSULE_LIFECYCLE_BUSY_REASON },
    });
  await coordination.releaseLease(held);
  const workError = new Error("work failed");
  await expect(admission({ capsule, holderId: "second" }, async () => {
    throw workError;
  })).rejects.toBe(workError);
  expect((await coordination.acquireLease({
    scope,
    holderId: "third",
    ttlMs: 1000,
  })).acquired).toBe(true);
});
