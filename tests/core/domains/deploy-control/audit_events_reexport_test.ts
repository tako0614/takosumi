import { expect, test } from "bun:test";
import {
  auditEvent as auditEventFromDomain,
  defaultProviderMirrorRequiredForProfile as defaultProviderMirrorRequiredForProfileFromDomain,
  providerInstallationAuditEvents as providerInstallationAuditEventsFromDomain,
} from "../../../../core/domains/deploy-control/mod.ts";
import {
  auditEvent,
  providerInstallationAuditEvents,
} from "../../../../core/domains/deploy-control/audit_events.ts";
import { defaultProviderMirrorRequiredForProfile } from "../../../../core/domains/deploy-control/runner_profiles.ts";

test("deploy-control keeps audit helper runtime reexports identical", () => {
  expect(auditEventFromDomain).toBe(auditEvent);
  expect(providerInstallationAuditEventsFromDomain).toBe(
    providerInstallationAuditEvents,
  );
  expect(defaultProviderMirrorRequiredForProfileFromDomain).toBe(
    defaultProviderMirrorRequiredForProfile,
  );
});
