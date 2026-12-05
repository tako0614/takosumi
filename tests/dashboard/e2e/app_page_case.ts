/**
 * Installed app page and Home (TASK-0115), against a deterministic portable
 * fixture. The page is organised around keeping an installed app: open it,
 * see its state and problems, update or change its version, change its
 * settings and connections, see what it created and what it costs, read its
 * history, uninstall. Its state, primary action, problems and screens come
 * from the control plane's app view (`GET /capsules/:id/app`) and its history
 * from the app's own Runs (`GET /capsules/:id/runs`). Every change is
 * reviewed in place and applies only from the explicit approval click.
 * `/apps/:id` is the canonical URL; older app URLs redirect there.
 */
import { type BrowserContext, expect, test, type Page, type Route } from "@playwright/test";
import { REFERENCE_CREDENTIAL_RECIPES } from "../../../providers/credential-recipes.generated.ts";
import reAdoptionCoreSeam from "../fixtures/re-adoption-core-seam.json" with { type: "json" };
import {
  PORTABLE_APPS,
  PORTABLE_CAPSULES,
  PORTABLE_CLOUDFLARE_PROVIDER_CONNECTIONS,
  PORTABLE_EXPECTATIONS,
  PORTABLE_SHARED_APP_MEMBERS,
  PORTABLE_SOURCE_COMMIT,
  portableAppConnectionLabels,
} from "./fixture-data.ts";
import { monitorDashboardTraffic } from "./traffic-monitor.ts";
import { resolvePortableOrigin } from "./portable-origin.ts";
import {
  shouldRecordControlPlaneMutation,
  type DashboardE2EMode,
} from "./traffic-policy.ts";

const CAPSULE_ID = "cap_repository_office";
const INSTALL_CONFIG_ID = `cfg_${CAPSULE_ID}`;
const SOURCE_ID = `src_${CAPSULE_ID}`;
const AUTHORITY_GUARD = `sha256:${"a".repeat(64)}`;
const NEW_COMMIT = "fedcba9876543210fedcba9876543210fedcba98";
const CLOUDFLARE = "registry.opentofu.org/cloudflare/cloudflare";
const UPDATE_PLAN = "run_update_plan_e2e";
const UPDATE_APPLY = "run_update_apply_e2e";
const CONFIG_PLAN = "run_configuration_plan_e2e";

type AppPane = "settings" | "version" | "connections" | "links" | "created" | "history" | "sharing" | "phone" | "danger";

function appOverviewRow(page: Page, section: AppPane) {
  return page.getByTestId("app-management").locator(`[data-app-section-link="${section}"]`);
}

async function showAppOverview(page: Page): Promise<void> {
  await page.getByTestId("app-section-back").click();
  await expect(page.getByTestId("app-page")).toHaveAttribute("data-app-section", "overview");
}

async function openAppPane(page: Page, section: AppPane): Promise<void> {
  await appOverviewRow(page, section).click();
  await expect(page).toHaveURL(new RegExp(`#${section}$`, "u"));
  await expect(page.getByTestId("app-page")).toHaveAttribute("data-app-section", section);
}

function pageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.stack ?? error.message));
  return errors;
}

async function expectNoHorizontalOverflow(page: Page, label: string): Promise<void> {
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
    `${label} must not overflow horizontally`,
  ).toBeLessThanOrEqual(1);
}

/** Desktop 1440×900 and mobile 390×844 full-page captures. */
async function capture(page: Page, name: string): Promise<void> {
  const original = page.viewportSize();
  for (const [suffix, size] of [["desktop", { width: 1440, height: 900 }], ["mobile", { width: 390, height: 844 }]] as const) {
    await page.setViewportSize(size);
    await expectNoHorizontalOverflow(page, `${name} at ${size.width}px`);
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
    await page.screenshot({ path: test.info().outputPath(`${name}-${suffix}.png`), fullPage: true });
  }
  if (original) await page.setViewportSize(original);
}

function snapshot(id: string, commit: string, fetchedAt: string) {
  return {
    id, origin: "git", workspaceId: "ws_alpha", sourceId: SOURCE_ID,
    url: "https://github.com/example/repository-office.git", ref: "main",
    resolvedCommit: commit, path: ".", archiveRef: "fixture",
    archiveDigest: `sha256:${"e".repeat(64)}`, archiveSizeBytes: 1,
    fetchedByRunId: "run_sync_e2e", fetchedAt,
  };
}

function lifecycleRun(id: string, type: string, status: string, createdAt: string, extra: Record<string, unknown> = {}) {
  return { id, workspaceId: "ws_alpha", capsuleId: CAPSULE_ID, type, status, createdBy: "portable-e2e", createdAt, ...extra };
}

/** A control-plane app view; tests override the state they exercise. */
function appView(capsuleId: string, name: string, patch: Record<string, unknown> = {}) {
  return {
    kind: "takosumi.capsule-app@v1", capsuleId, workspaceId: "ws_alpha", projectId: "prj_alpha", name,
    environment: "production", status: "active", applied: true, state: "installed", primaryAction: "open",
    problems: [], screens: [], links: { uses: [], usedBy: [] }, version: { updateAvailable: false, stale: false, autoUpdate: false },
    progress: { revisionPreparing: false }, uninstall: { mode: "scheduled", graceDays: 7, impact: { usedBy: [] } },
    observedAt: "2026-10-28T00:00:00.000Z", ...patch,
  };
}

/** One page of an app's Runs, newest first, as the server lists them. */
function runPage(runs: readonly { readonly createdAt: string }[]) {
  return { runs: [...runs].sort((a, b) => b.createdAt.localeCompare(a.createdAt)) };
}

export function registerAppPageCases(mode: DashboardE2EMode) {
  test.describe("Installed app page", () => {
    test.skip(mode !== "portable", "deterministic app page fixture; not production evidence");

    test("a stopped uninstall explains the reservation permissions and only offers cancellation when allowed", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      const now = new Date().toISOString();
      const mutations: string[] = [];
      const origin = resolvePortableOrigin();
      page.on("request", (request) => {
        if (shouldRecordControlPlaneMutation(mode, origin, request.url(), request.method())) {
          mutations.push(request.method());
        }
      });
      let cancellable = true;
      await page.route(`**/api/v1/capsules/${CAPSULE_ID}/app`, (route) =>
        route.fulfill({ json: { app: appView(CAPSULE_ID, PORTABLE_EXPECTATIONS.appName, {
          status: "uninstalled",
          state: "needs_attention",
          primaryAction: cancellable ? "cancel_uninstall" : "none",
          problems: [{ code: "uninstall_blocked", severity: "error", reason: "uninstall_requester_denied" }],
          uninstall: {
            mode: "scheduled", graceDays: 7, impact: { usedBy: [] },
            scheduled: { phase: "scheduled", requestedAt: now, deleteAfter: now, cancellable, blocked: true },
          },
        }) } }));

      await page.goto(`/apps/${CAPSULE_ID}`, { waitUntil: "domcontentloaded" });
      const card = page.getByTestId("app-problems").locator('[data-problem="uninstall"]');
      const explanation = "the permissions used to schedule it could no longer be verified";
      const guidance = card.getByText("cancel this reservation and request it again with your current permissions", { exact: false });
      const cancel = page.getByRole("button", { name: "Cancel uninstall", exact: true });
      await expect(card).toContainText(explanation);
      await expect(card).not.toContainText("uninstall_requester_denied");
      await expect(guidance).toBeVisible();
      await expect(cancel).toBeVisible();

      cancellable = false;
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(card).toContainText(explanation);
      await expect(guidance).toHaveCount(0);
      await expect(cancel).toHaveCount(0);
      expect(mutations).toEqual([]);
    });

    for (const revoked of [false, true]) {
      test(`an interrupted session check preserves navigation before ${revoked ? "sign-in" : "settings recovery"}`, async ({ page }) => {
        await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
        const start = Date.now();
        await page.clock.setFixedTime(start);
        let connectionLost = false;
        let signedOut = false;
        const mutations: string[] = [];
        const documents: string[] = [];
        const appSettings = `/apps/${CAPSULE_ID}#settings`;
        const healthPath = "/auth/oidc/session";

        await page.route(`**${healthPath}`, (route) => connectionLost
          ? route.abort("internetdisconnected")
          : route.fulfill({ status: signedOut ? 401 : 200, json: { authenticated: !signedOut } }));
        await page.route("**/api/v1/**", async (route) => {
          const request = route.request();
          if (request.method() !== "GET") mutations.push(request.method());
          if (signedOut && new URL(request.url()).pathname === "/api/v1/dashboard/bootstrap") {
            return route.fulfill({ status: 401, json: { error: "invalid_token" } });
          }
          const response = await route.fetch();
          return route.fulfill({ response, headers: {
            ...response.headers(), "x-takosumi-shared-auth-read": "1",
          } });
        });

        await page.goto(appSettings, { waitUntil: "domcontentloaded" });
        await expect(page.getByTestId("app-page")).toHaveAttribute("data-app-section", "settings");
        const menu = page.locator(".sidebar-nav");
        await menu.getByRole("link", { name: "Home", exact: true }).click();
        const settings = page.getByRole("link", { name: `Settings for ${PORTABLE_EXPECTATIONS.appName}` });
        await expect(settings).toBeVisible();

        page.on("request", (request) => {
          if (request.isNavigationRequest()) documents.push(new URL(request.url()).pathname);
        });
        await page.clock.setFixedTime(start + 31_000);
        connectionLost = true;
        const failedHealth = page.waitForEvent("requestfailed", (request) =>
          new URL(request.url()).pathname === healthPath);
        await settings.evaluate((link: HTMLAnchorElement) => link.click());
        await failedHealth;
        const retry = page.getByRole("button", { name: "Retry", exact: true });
        await expect(retry).toBeVisible();
        await expect(menu).toBeVisible();
        await expect(page.getByTestId("app-management")).toHaveCount(0);
        await expect(page.locator(".topbar-actions")).toHaveCount(0);
        expect(documents).toEqual([]);

        connectionLost = false;
        signedOut = revoked;
        await retry.click();
        if (revoked) {
          await expect(page).toHaveURL(/\/sign-in\?return=/u);
          expect(new URL(page.url()).searchParams.get("return")).toBe(appSettings);
          await expect(menu).toHaveCount(0);
          await expect(page.getByTestId("app-management")).toHaveCount(0);
          expect(documents).toEqual(["/sign-in"]);
        } else {
          await expect(page.getByTestId("app-page")).toHaveAttribute("data-app-section", "settings");
          await expect(menu).toBeVisible();
          expect(documents).toEqual([]);
        }
        expect(mutations).toEqual([]);
      });
    }

    for (const stalled of [false, true]) test(stalled
      ? "previous versions share one deadline, hide a refused page and recover with reads only"
      : "previous versions can be retried after a service failure", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      if (stalled) {
        await page.clock.install();
        await page.addInitScript(() => {
          const fetchResponse = window.fetch.bind(window);
          window.fetch = async (input, init) => {
            const response = await fetchResponse(input, init);
            if (response.headers.has("x-fixture-held-version-body")) {
              Object.defineProperty(response, "json", { value: () => {
                document.documentElement.dataset.versionBodyHeld = "true";
                return new Promise(() => {});
              } });
            }
            return response;
          };
        });
      }
      const contextPath = `/api/v1/capsules/${CAPSULE_ID}`;
      const versionsPath = `${contextPath}/state-versions`;
      const current = {
        id: "sv_history_current", capsuleId: CAPSULE_ID, workspaceId: "ws_alpha", environment: "production",
        generation: 2, createdByRunId: "run_history_current", createdAt: "2026-11-21T00:00:00.000Z",
      };
      const previous = { ...current, id: "sv_history_previous", generation: 1, createdByRunId: "run_history_previous" };
      const cursors: (string | null)[] = [];
      const writes: string[] = [];
      let initialPage: Route | undefined;
      let phase: "initial" | "refused" | "recovered" = "initial";
      await page.route("**/api/v1/**", route => {
        const request = route.request();
        const url = new URL(request.url());
        if (request.method() !== "GET") writes.push(`${request.method()} ${url.pathname}`);
        if (url.pathname === contextPath) return route.fulfill({ json: {
          capsule: { ...PORTABLE_CAPSULES.ws_alpha[0], currentStateVersionId: current.id, currentStateGeneration: current.generation },
          installConfigReAdoption: { authorityGuard: AUTHORITY_GUARD },
        } });
        if (url.pathname !== versionsPath) return route.fallback();
        const cursor = url.searchParams.get("cursor");
        cursors.push(cursor);
        if (phase === "initial" && !stalled) return route.fulfill({ status: 503, json: { error: "history_unavailable" } });
        if (cursor === null) {
          if (phase === "initial") { initialPage = route; return; }
          return route.fulfill({ json: { stateVersions: [current], nextCursor: "earlier" } });
        }
        if (phase === "refused") return route.fulfill({ status: 403, json: { error: "forbidden" } });
        return route.fulfill({
          json: { stateVersions: [previous] },
          ...(phase === "initial" ? { headers: { "x-fixture-held-version-body": "1" } } : {}),
        });
      });

      try {
        await page.goto(`/apps/${CAPSULE_ID}#version`, { waitUntil: "domcontentloaded" });
        const section = page.getByTestId("app-version");
        const failed = section.getByText("Couldn't load previous versions.", { exact: true });
        const retry = section.getByRole("button", { name: "Retry", exact: true });
        const rollback = section.getByRole("button", { name: "Go back to this version", exact: true });
        if (stalled) {
          await expect.poll(() => Boolean(initialPage)).toBe(true);
          await page.clock.fastForward(25_000);
          await initialPage!.fulfill({ json: { stateVersions: [current], nextCursor: "earlier" } });
          initialPage = undefined;
          await expect(page.locator("html")).toHaveAttribute("data-version-body-held", "true");
          await page.clock.fastForward(5_100);
        }
        await expect(failed).toBeVisible();
        await expect(rollback).toHaveCount(0);
        await expect(retry).toBeVisible();
        if (stalled) {
          phase = "refused";
          const denied = page.waitForResponse(response =>
            new URL(response.url()).pathname === versionsPath && response.status() === 403);
          await retry.click();
          await denied;
          await expect(retry).toBeEnabled();
          await expect(failed).toBeVisible();
          await expect(rollback).toHaveCount(0);
          await expect(section.getByText("No previous versions yet.", { exact: true })).toHaveCount(0);
        }
        phase = "recovered";
        await retry.click();
        await expect(rollback).toBeEnabled();
        await expect(section.getByTestId("app-previous-versions").getByRole("listitem")).toHaveCount(1);
        expect(cursors).toEqual(stalled ? [null, "earlier", null, "earlier", null, "earlier"] : [null, null, "earlier"]);
        expect(writes).toEqual([]);
      } finally {
        await initialPage?.abort("failed").catch(() => undefined);
      }
    });

    test("app Run history retries timed-out and older pages without retaining refused history", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      await page.clock.install();
      await page.addInitScript(() => {
        const fetchResponse = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const response = await fetchResponse(input, init);
          const held = response.headers.get("x-fixture-held-history-body");
          if (held) {
            Object.defineProperty(response, "json", { value: () => {
              document.documentElement.dataset.historyBodyHeld = held;
              return new Promise(() => {});
            } });
          }
          return response;
        };
      });
      const path = `/api/v1/capsules/${CAPSULE_ID}/runs`;
      const failures: { readonly status: number; readonly body: string }[] = [];
      const writes: string[] = [];
      const cursors: (string | null)[] = [];
      const first = lifecycleRun("run_history_first", "apply", "succeeded", "2026-11-23T00:00:00Z");
      const older = lifecycleRun("run_history_older", "apply", "failed", "2026-11-22T00:00:00Z");
      const recovered = lifecycleRun("run_history_recovered", "apply", "succeeded", "2026-11-24T00:00:00Z");
      await page.route("**/api/v1/**", (route) => {
        const request = route.request();
        const url = new URL(request.url());
        if (request.method() !== "GET") writes.push(request.method());
        if (url.pathname !== path) return route.fallback();
        const cursor = url.searchParams.get("cursor");
        cursors.push(cursor);
        switch (cursors.length) {
          case 1: return route.fulfill({
            headers: { "x-fixture-held-history-body": "first" },
            json: { runs: [first], nextCursor: "earlier" },
          });
          case 2: return route.fulfill({ json: { runs: [first], nextCursor: "earlier" } });
          case 3: return route.fulfill({ status: 503, json: { error: "history_unavailable" } });
          case 4: return route.fulfill({ json: { runs: [older], nextCursor: "oldest" } });
          case 5: return route.fulfill({
            status: 403,
            headers: { "x-fixture-held-history-body": "refused" },
            json: { error: "forbidden" },
          });
          default: return route.fulfill({ json: { runs: [recovered] } });
        }
      });
      page.on("response", (response) => {
        const held = response.headers()["x-fixture-held-history-body"];
        if (held) failures.push({ status: response.status(), body: held });
      });

      await page.goto(`/apps/${CAPSULE_ID}#history`, { waitUntil: "domcontentloaded" });
      const section = page.getByTestId("app-history");
      const retry = section.getByRole("button", { name: "Retry", exact: true });
      const more = section.getByRole("button", { name: "Show more", exact: true });
      const alert = section.getByRole("alert");
      const runLink = (id: string) => section.locator(`a[href="/runs/${id}"]`);
      await expect(page.locator("html")).toHaveAttribute("data-history-body-held", "first");
      await page.clock.fastForward(30_100);
      await expect(alert).toHaveText("Couldn't load the history.");
      await retry.click();
      await expect(runLink(first.id)).toBeVisible();

      await more.click();
      await expect(alert).toBeVisible();
      await expect(runLink(first.id)).toBeVisible();
      await more.click();
      await expect(runLink(older.id)).toBeVisible();
      await expect(runLink(first.id)).toBeVisible();
      await expect(alert).toHaveCount(0);

      await more.click();
      await expect(page.locator("html")).toHaveAttribute("data-history-body-held", "refused");
      await page.clock.fastForward(30_100);
      await expect(alert).toHaveText("Couldn't load the history.");
      await expect(runLink(first.id)).toHaveCount(0);
      await expect(runLink(older.id)).toHaveCount(0);
      await expect(more).toHaveCount(0);
      await retry.click();
      await expect(runLink(recovered.id)).toBeVisible();
      await expect(runLink(first.id)).toHaveCount(0);
      await expect(runLink(older.id)).toHaveCount(0);
      await expect(more).toHaveCount(0);
      expect(cursors).toEqual([null, null, "earlier", "earlier", "oldest", null]);
      expect(failures).toEqual([{ status: 200, body: "first" }, { status: 403, body: "refused" }]);
      expect(writes).toEqual([]);
    });

    for (const refusal of [false, true]) test(refusal
      ? "a history refusal fences an already-started first page before its body returns"
      : "a first history refresh failure keeps displayed rows and offers a GET retry", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      await page.clock.install();
      if (refusal) {
        await page.addInitScript(() => {
          const fetchResponse = window.fetch.bind(window);
          window.fetch = async (input, init) => {
            const response = await fetchResponse(input, init);
            const held = response.headers.get("x-fixture-held-history-body");
            if (held) {
              const body = await response.json();
              Object.defineProperty(response, "json", { value: () => {
                document.documentElement.setAttribute(`data-history-${held}-held`, "true");
                return new Promise((resolve) => {
                  document.addEventListener(`fixture-release-history-${held}`, () => resolve(body), { once: true });
                });
              } });
            }
            return response;
          };
        });
      }
      const path = `/api/v1/capsules/${CAPSULE_ID}`;
      const cursors: (string | null)[] = [];
      const writes: string[] = [];
      let appPhase: "preparing" | "updating" | "settled" = "preparing";
      const first = lifecycleRun("run_refresh_original", "apply", "succeeded", "2026-11-22T00:00:00Z");
      const superseded = lifecycleRun("run_refresh_superseded", "apply", "succeeded", "2026-11-23T00:00:00Z");
      const recovered = lifecycleRun("run_refresh_recovered", "apply", "succeeded", "2026-11-24T00:00:00Z");
      await page.route("**/api/v1/**", (route) => {
        const request = route.request();
        const url = new URL(request.url());
        if (request.method() !== "GET") writes.push(request.method());
        if (url.pathname === `${path}/app`) return route.fulfill({ json: {
          app: appView(CAPSULE_ID, PORTABLE_EXPECTATIONS.appName, {
            state: appPhase === "updating" ? "updating" : "installed",
            progress: { revisionPreparing: appPhase === "preparing" },
          }),
        } });
        if (url.pathname !== `${path}/runs`) return route.fallback();
        const cursor = url.searchParams.get("cursor");
        cursors.push(cursor);
        if (cursor) return route.fulfill({
          status: 403,
          headers: { "x-fixture-held-history-body": "refusal" },
          json: { error: "forbidden" },
        });
        if (cursors.length === 1) return route.fulfill({ json: { runs: [first], nextCursor: "earlier" } });
        if (cursors.length === 2) return refusal
          ? route.fulfill({
            headers: { "x-fixture-held-history-body": "refresh" },
            json: { runs: [superseded], nextCursor: "earlier" },
          })
          : route.fulfill({ status: 503, json: { error: "history_unavailable" } });
        return route.fulfill({ json: { runs: [recovered] } });
      });

      await page.goto(`/apps/${CAPSULE_ID}#history`, { waitUntil: "domcontentloaded" });
      const section = page.getByTestId("app-history");
      const retry = section.getByRole("button", { name: "Retry", exact: true });
      const more = section.getByRole("button", { name: "Show more", exact: true });
      const runLink = (id: string) => section.locator(`a[href="/runs/${id}"]`);
      await expect(runLink(first.id)).toBeVisible();
      appPhase = "updating";
      await page.clock.fastForward(15_100);
      await expect(page.getByTestId("app-page")).toHaveAttribute("data-app-state", "updating");
      appPhase = "settled";
      await page.clock.fastForward(15_100);
      await expect.poll(() => cursors).toEqual([null, null]);
      if (refusal) {
        await expect(page.locator("html")).toHaveAttribute("data-history-refresh-held", "true");
        await more.click();
        await expect(page.locator("html")).toHaveAttribute("data-history-refusal-held", "true");
        await page.evaluate(() => {
          document.dispatchEvent(new Event("fixture-release-history-refresh"));
        });
        await expect(section.getByRole("alert")).toHaveText("Couldn't load the history.");
        await expect(runLink(first.id)).toHaveCount(0);
        await expect(runLink(superseded.id)).toHaveCount(0);
        await expect(more).toHaveCount(0);
      } else {
        await expect(retry).toBeVisible();
        await expect(runLink(first.id)).toBeVisible();
        await expect(more).toBeVisible();
      }

      await retry.click();
      await expect(runLink(recovered.id)).toBeVisible();
      await expect(runLink(first.id)).toHaveCount(0);
      await expect(runLink(superseded.id)).toHaveCount(0);
      await expect(retry).toHaveCount(0);
      expect(cursors).toEqual(refusal ? [null, null, "earlier", null] : [null, null, null]);
      expect(writes).toEqual([]);
    });

    for (const stalled of [false, true]) test(stalled
      ? "a held inventory body can be retried on What it created"
      : "an unavailable inventory can be retried on What it created", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      if (stalled) await page.clock.install();
      const inventoryPath = `/api/v1/capsules/${CAPSULE_ID}/current-resource-inventory`;
      const usagePath = `/api/v1/capsules/${CAPSULE_ID}/usage-summary`;
      await page.addInitScript((path) => {
        const read = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const url = new URL(input instanceof Request ? input.url : input, location.href);
          if (url.pathname !== path) return read(input, init);
          if (init?.cache === "no-store") document.documentElement.dataset.inventoryFreshRead = "true";
          const response = await read(input, init);
          if (response.headers.has("x-fixture-held-inventory-body")) {
            Object.defineProperty(response, "json", { value: () => {
              document.documentElement.dataset.inventoryBodyHeld = String(response.status);
              return new Promise(() => {});
            } });
          }
          return response;
        };
      }, inventoryPath);
      const inventory = {
        kind: "takosumi.capsule-current-resource-inventory@v1", capsuleId: CAPSULE_ID, workspaceId: "ws_alpha",
        environment: "production", stateVersionId: "sv_created_retry", generation: 2,
        applyRunId: "run_created_apply", planRunId: "run_created_plan", recordedAt: "2026-11-23T00:00:00Z",
        availability: "recorded", resources: stalled
          ? [{ type: "cloudflare_workers_script", address: "cloudflare_workers_script.app", providerSource: CLOUDFLARE }]
          : [],
      };
      const reads: string[] = [];
      const writes: string[] = [];
      let usageReads = 0;
      await page.route("**/api/v1/**", (route) => {
        const request = route.request();
        const url = new URL(request.url());
        if (request.method() !== "GET") writes.push(request.method());
        if (url.pathname === usagePath) usageReads++;
        if (url.pathname !== inventoryPath) return route.fallback();
        reads.push(request.method());
        if (reads.length === 1) return stalled
          ? route.fulfill({ headers: { "x-fixture-held-inventory-body": "1" }, json: { inventory } })
          : route.fulfill({ status: 503, json: { error: "inventory_unavailable" } });
        if (reads.length === 2) return route.fulfill({
          status: 403, json: { error: "forbidden" },
          ...(stalled ? { headers: { "x-fixture-held-inventory-body": "1" } } : {}),
        });
        return route.fulfill({ json: { inventory } });
      });

      await page.goto(`/apps/${CAPSULE_ID}#created`, { waitUntil: "domcontentloaded" });
      const section = page.getByTestId("app-created");
      const retry = section.getByRole("button", { name: "Retry", exact: true });
      const failed = section.getByText("Couldn't load what it created.", { exact: true });
      const empty = section.getByText("No resources were created.", { exact: true });
      const groups = section.getByTestId("app-created-groups");
      if (stalled) {
        await expect(page.locator("html")).toHaveAttribute("data-inventory-body-held", "200");
        await page.clock.fastForward(30_100);
      }
      await expect(failed).toBeVisible();
      await expect(empty).toHaveCount(0);
      await expect(groups).toHaveCount(0);
      await expect.poll(() => usageReads).toBe(1);
      await expect(retry).toBeVisible();
      const denied = page.waitForResponse((response) =>
        new URL(response.url()).pathname === inventoryPath && response.status() === 403);
      await retry.click();
      await denied;
      if (stalled) {
        await expect(page.locator("html")).toHaveAttribute("data-inventory-body-held", "403");
        await page.clock.fastForward(30_100);
      }
      await expect(failed).toBeVisible();
      await expect(empty).toHaveCount(0);
      await expect(groups).toHaveCount(0);
      await retry.click();
      if (stalled) await expect(groups).toContainText("Workers Script");
      else await expect(empty).toBeVisible();
      await expect(failed).toHaveCount(0);
      await expect(retry).toHaveCount(0);
      await expect(page.locator("html")).toHaveAttribute("data-inventory-fresh-read", "true");
      expect(reads).toEqual(["GET", "GET", "GET"]);
      expect(usageReads).toBe(1);
      expect(writes).toEqual([]);
    });

    test("a stalled app read offers Retry and opens the app with reads only", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      await page.clock.install();
      const appPath = `/api/v1/capsules/${CAPSULE_ID}/app`;
      const reads: string[] = [];
      const mutations: string[] = [];
      let release = () => {};
      const held = new Promise<void>((resolve) => { release = resolve; });
      await page.route("**/api/v1/**", async (route) => {
        const request = route.request();
        const path = new URL(request.url()).pathname;
        if (request.method() !== "GET") mutations.push(path);
        if (path !== appPath) return route.fallback();
        reads.push(request.method());
        if (reads.length === 1) {
          await held;
          return route.abort().catch(() => {});
        }
        return route.fulfill({ json: { app: appView(CAPSULE_ID, "Repository Office") } });
      });

      try {
        await page.goto(`/apps/${CAPSULE_ID}`, { waitUntil: "domcontentloaded" });
        await expect.poll(() => reads.length).toBe(1);
        await page.clock.fastForward(30_100);
        await expect(page.getByText("Couldn't load this app", { exact: true })).toBeVisible();
        expect(reads).toEqual(["GET"]);

        await page.getByRole("button", { name: "Retry", exact: true }).click();
        await expect(page.getByTestId("app-management")).toBeVisible();
        expect(reads).toEqual(["GET", "GET"]);
        expect(mutations).toEqual([]);
      } finally {
        release();
      }
    });

    test("an app read refusal closes its open confirmation until both app reads succeed", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      await page.clock.install();
      const contextPath = `/api/v1/capsules/${CAPSULE_ID}`;
      const appPath = `${contextPath}/app`;
      await page.addInitScript(path => {
        const fetchResponse = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const response = await fetchResponse(input, init);
          if (new URL(response.url).pathname === path && response.status === 404) {
            Object.defineProperty(response, "json", { value: () => {
              document.documentElement.dataset.appRefusalBodyHeld = "true";
              return new Promise(() => {});
            } });
          }
          return response;
        };
      }, appPath);

      let phase: "initial" | "transient" | "denied" | "partial" | "current" = "initial";
      const writes: string[] = [];
      let currentRoleReads = 0;
      const screenUrl = "https://apps.example.test/current-office";
      await page.route("**/api/v1/**", route => {
        const request = route.request();
        const path = new URL(request.url()).pathname;
        if (request.method() !== "GET") writes.push(path);
        if (path === "/api/v1/apps" && phase === "current") {
          currentRoleReads += 1;
          return route.fulfill({ json: { apps: PORTABLE_APPS.map(app =>
            app.capsuleId === CAPSULE_ID ? { ...app, role: "member" } : app) } });
        }
        if (path === contextPath && phase === "partial") {
          return route.fulfill({ status: 503, json: { error: "configuration_unavailable" } });
        }
        if (path !== appPath) return route.fallback();
        if (phase === "transient") return route.fulfill({ status: 503, json: { error: "app_unavailable" } });
        if (phase === "denied") return route.fulfill({ status: 404, json: { error: "route_missing" } });
        return route.fulfill({ json: { app: appView(CAPSULE_ID, PORTABLE_EXPECTATIONS.appName, {
          progress: { revisionPreparing: phase === "initial" },
          screens: [{ interfaceId: "if_current", name: "app.launcher", title: "Office", url: screenUrl }],
        }) } });
      });

      await page.goto(`/apps/${CAPSULE_ID}#danger`, { waitUntil: "domcontentloaded" });
      const appPage = page.getByTestId("app-page");
      const dialog = page.getByRole("dialog");
      const loadFailed = page.getByRole("heading", { name: "Couldn't load this app", exact: true });
      const retry = page.getByRole("button", { name: "Retry", exact: true });
      await expect(appPage).toHaveAttribute("data-app-section", "danger");
      await page.getByTestId("app-uninstall").getByRole("button", { name: "Schedule removal in 7 days", exact: true }).click();
      await expect(dialog).toBeVisible();

      phase = "transient";
      const transient = page.waitForResponse(response =>
        new URL(response.url()).pathname === appPath && response.status() === 503);
      await page.clock.fastForward(15_001);
      await transient;
      await expect(appPage.getByText("Couldn't fetch the latest state", { exact: false })).toBeVisible();
      await expect(dialog).toBeVisible();

      phase = "denied";
      await page.clock.fastForward(15_001);
      await expect(page.locator("html")).toHaveAttribute("data-app-refusal-body-held", "true");
      await page.clock.fastForward(30_001);
      await expect(loadFailed).toBeVisible();
      await expect(page.getByRole("heading", { name: "App not found", exact: true })).toHaveCount(0);
      await expect(appPage).toHaveCount(0);
      await expect(dialog).toHaveCount(0);
      await expect(page).not.toHaveTitle(new RegExp(PORTABLE_EXPECTATIONS.appName, "u"));

      phase = "partial";
      const partialContext = page.waitForResponse(response =>
        new URL(response.url()).pathname === contextPath && response.status() === 503);
      const partialApp = page.waitForResponse(response =>
        new URL(response.url()).pathname === appPath && response.ok());
      await retry.click();
      await Promise.all([partialContext, partialApp]);
      await expect(retry).toBeEnabled();
      await expect(loadFailed).toBeVisible();
      await expect(appPage).toHaveCount(0);

      phase = "current";
      await retry.click();
      await expect(appPage).toHaveAttribute("data-app-section", "danger");
      await expect(dialog).toHaveCount(0);
      await expect.poll(() => currentRoleReads).toBe(1);
      await expect(page.getByTestId("app-uninstall")).toHaveCount(0);
      await showAppOverview(page);
      await expect(appPage.getByRole("link", { name: "Open", exact: true })).toHaveAttribute("href", screenUrl);
      expect(writes).toEqual([]);
    });

    test("a sharing confirmation closes when app access is refused", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      await page.clock.install();
      const appPath = `/api/v1/capsules/${CAPSULE_ID}/app`;
      const writes: string[] = [];
      let refused = false;
      await page.route("**/api/v1/**", route => {
        const request = route.request();
        const path = new URL(request.url()).pathname;
        if (request.method() !== "GET") writes.push(`${request.method()} ${path}`);
        if (path !== appPath) return route.fallback();
        return refused
          ? route.fulfill({ status: 403, json: { error: "forbidden" } })
          : route.fulfill({ json: { app: appView(CAPSULE_ID, PORTABLE_EXPECTATIONS.appName, {
            progress: { revisionPreparing: true },
          }) } });
      });
      await page.goto(`/apps/${CAPSULE_ID}#sharing`, { waitUntil: "domcontentloaded" });
      const remove = page.getByTestId("app-sharing").getByRole("button", { name: /^Remove Hanako Sato .* as a member$/u });
      await expect(remove).toBeEnabled();
      await remove.evaluate((button: HTMLButtonElement) => button.click());
      const dialog = page.getByRole("dialog");
      await expect(dialog.getByRole("button", { name: "Remove member", exact: true })).toBeVisible();

      refused = true;
      const denied = page.waitForResponse(response =>
        new URL(response.url()).pathname === appPath && response.status() === 403);
      await page.clock.fastForward(15_001);
      await denied;
      await expect(page.getByRole("heading", { name: "Couldn't load this app", exact: true })).toBeVisible();
      await expect(dialog).toHaveCount(0);
      expect(writes).toEqual([]);
    });

    for (const [operation, sameApp, title] of [
      ["remove", false, "a confirmed member removal cannot dispatch after navigating to a different app"],
      ["remove", true, "a confirmed member removal can finish after moving to another pane of the same app"],
      ["invite", false, "a member invitation cannot dispatch after navigating to a different app"],
      ["cancel", false, "an ownership transfer cancellation cannot dispatch after navigating to a different app"],
    ] as const) test(title, async ({ page }) => {
      await page.addInitScript((readMarker) => {
        localStorage.setItem("tg_lang", "en");
        const fetchResponse = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const response = await fetchResponse(input, init);
          if (new Headers(init?.headers).get(readMarker) !== "1") return response;
          const headers = new Headers(response.headers);
          headers.set(readMarker, "1");
          return new Response(response.body, { status: response.status, headers });
        };
      }, "x-takosumi-shared-auth-read");
      const writes: string[] = [];
      const origin = resolvePortableOrigin();
      page.on("request", (request) => {
        if (shouldRecordControlPlaneMutation(mode, origin, request.url(), request.method())) {
          writes.push(request.method());
        }
      });
      await page.route(`**/api/v1/capsules/${CAPSULE_ID}/members/*`, route =>
        route.request().method() === "DELETE" ? route.fulfill({ status: 204 }) : route.fallback());
      if (operation === "cancel") {
        await page.route(`**/api/v1/capsules/${CAPSULE_ID}/ownership-transfers?state=pending`, route =>
          route.fulfill({ json: { ownershipTransfers: [{
            transferId: "transfer_pending_fixture", capsuleId: CAPSULE_ID,
            fromAccountId: "sub_portable_e2e", toAccountId: "tsub_hanako0123456789", state: "pending",
          }] } }));
      }
      let holdConfirmationProbe = false;
      let held: Route | undefined;
      const authenticated = { json: { authenticated: true } };
      await page.route("**/auth/oidc/session", (route) => {
        if (holdConfirmationProbe && !held) { held = route; return; }
        return route.fulfill(authenticated);
      });
      try {
        await page.goto(`/apps/${CAPSULE_ID}#sharing`, { waitUntil: "domcontentloaded" });
        const sharing = page.getByTestId("app-sharing");
        let submit;
        if (operation === "remove") {
          const remove = sharing.getByRole("button", { name: /^Remove Hanako Sato .* as a member$/u });
          await expect(remove).toBeEnabled();
          await remove.evaluate((button: HTMLButtonElement) => button.click());
          submit = page.getByRole("dialog").getByRole("button", { name: "Remove member", exact: true });
        } else if (operation === "invite") {
          await sharing.getByRole("textbox", { name: "Email address", exact: true }).fill("new-member@example.test");
          await sharing.getByRole("checkbox", { name: /^This member can use your connections/u }).check();
          submit = sharing.getByRole("button", { name: "Invite", exact: true });
        } else {
          submit = sharing.getByRole("button", { name: "Cancel transfer", exact: true });
        }
        await expect(submit).toBeEnabled();
        holdConfirmationProbe = true;
        await submit.click();
        await expect.poll(() => Boolean(held)).toBe(true);
        const replacement = PORTABLE_CAPSULES.ws_beta[0];
        const destination = sameApp ? `/apps/${CAPSULE_ID}/#settings` : `/apps/${replacement.id}`;
        await page.evaluate((target) => {
          history.pushState(null, "", target);
          window.dispatchEvent(new PopStateEvent("popstate"));
        }, destination);
        await expect(page).toHaveURL(`${origin}${destination}`);
        holdConfirmationProbe = false;
        await held!.fulfill(authenticated);
        held = undefined;
        if (sameApp) {
          await expect(page.getByTestId("app-page")).toHaveAttribute("data-app-section", "settings");
          await expect.poll(() => writes).toEqual(["DELETE"]);
        } else {
          await expect(page.getByRole("heading", { level: 1, name: replacement.name })).toBeVisible();
          expect(writes).toEqual([]);
        }
      } finally {
        await held?.abort("failed").catch(() => undefined);
      }
    });

    test("a missing Capsule after progress ends retires the old app", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      await page.clock.install();
      const contextPath = `/api/v1/capsules/${CAPSULE_ID}`;
      let phase: "preparing" | "applying" | "completed" = "preparing";
      await page.route("**/api/v1/**", route => {
        const path = new URL(route.request().url()).pathname;
        if (path === contextPath && phase === "completed") {
          return route.fulfill({ status: 404, json: { error: "not_found" } });
        }
        if (path !== `${contextPath}/app`) return route.fallback();
        return route.fulfill({ json: { app: appView(CAPSULE_ID, PORTABLE_EXPECTATIONS.appName, {
          state: phase === "applying" ? "updating" : "installed",
          primaryAction: phase === "applying" ? "none" : "open",
          progress: { revisionPreparing: phase === "preparing" },
        }) } });
      });

      await page.goto(`/apps/${CAPSULE_ID}`, { waitUntil: "domcontentloaded" });
      await expect(page.getByTestId("app-page")).toHaveAttribute("data-app-state", "installed");
      phase = "applying";
      await page.clock.fastForward(15_001);
      await expect(page.getByTestId("app-page")).toHaveAttribute("data-app-state", "updating");
      phase = "completed";
      const contextDenied = page.waitForResponse(response =>
        new URL(response.url()).pathname === contextPath && response.status() === 404);
      await page.clock.fastForward(15_001);
      await contextDenied;
      await expect(page.getByRole("heading", { name: "App not found", exact: true })).toBeVisible();
      await expect(page.getByTestId("app-page")).toHaveCount(0);
    });

    for (const response of ["lost response", "save timeout", "stalled readback"] as const) {
      test(`an ordinary uninstall reopens the submitted Plan after a ${response}`, async ({ page }) => {
        await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
        if (response === "stalled readback") await page.clock.install();
        const base = `/api/v1/capsules/${CAPSULE_ID}`;
        const plan = lifecycleRun("plan_first_removal", "destroy_plan", "waiting_approval", "2026-11-26T00:00:00.000Z", {
          policyStatus: "pass", requiresApproval: true,
          summary: { add: 0, change: 0, destroy: 1 },
          planResources: [{ address: "test_resource.app", type: "test_resource", actions: ["delete"] }],
        });
        const pendingPlan = { ...plan, status: response === "lost response" ? "running" : "queued" };
        const runPath = `/api/v1/runs/${plan.id}`;
        const mutations: string[] = [];
        let submitted = false;
        let stored = false;
        let reviewReady = false;
        let uncommittedReads = 0;
        let planReads = 0;
        let releaseReadback = () => {};
        const heldReadback = new Promise<void>((resolve) => { releaseReadback = resolve; });
        await page.route("**/api/v1/**", async (route) => {
          const request = route.request();
          const { pathname, search } = new URL(request.url());
          if (request.method() !== "GET") mutations.push(`${request.method()} ${pathname}${search}`);
          if (pathname === base && search === "?immediate=true" && request.method() === "DELETE") {
            submitted = true;
            if (response === "lost response") {
              stored = true;
              return route.abort("failed");
            }
            return route.fulfill({ status: 409, json: { error: {
              code: "failed_precondition", message: "Timed out saving the Plan.",
              details: { reason: "capsule_plan_creation_timeout", stage: "plan_run_create" },
            } } });
          }
          if (pathname === `${base}/app`) {
            if (submitted && !stored) {
              uncommittedReads += 1;
              if (response === "stalled readback") {
                await heldReadback;
                // The browser already aborted this request at its read deadline.
                return route.abort("failed").catch(() => {});
              }
            }
            const pending = stored && !reviewReady;
            const latestRun = pending ? pendingPlan : plan;
            return route.fulfill({ json: { app: appView(CAPSULE_ID, "Repository Office", {
              uninstall: response === "stalled readback"
                ? { mode: "none", impact: { usedBy: [] } }
                : { mode: "scheduled", graceDays: response === "save timeout" ? 0 : 7, impact: { usedBy: [] } },
              ...(stored ? {
                latestRun,
                state: pending ? "uninstalling" : "installed",
                primaryAction: pending ? "none" : "open",
                progress: pending ? { revisionPreparing: false, run: latestRun } : {
                  revisionPreparing: false, review: { runId: plan.id, runType: plan.type },
                },
              } : {}),
            }) } });
          }
          if (pathname === runPath && request.method() === "GET" && stored) {
            planReads += 1;
            return route.fulfill({ json: { run: reviewReady ? plan : pendingPlan } });
          }
          if (pathname === `${runPath}/cost`) return route.fulfill({ json: { cost: {
            runId: plan.id, billingMode: "disabled", estimatedUsdMicros: 0, ratingStatus: "not_applicable", blocked: false, reasons: [],
          } } });
          if (pathname === `${runPath}/logs`) return route.fulfill({ json: { diagnostics: [], auditEvents: [] } });
          if (pathname === `${runPath}/stream`) return route.fulfill({ contentType: "text/event-stream", body: "" });
          return route.fallback();
        });

        await page.goto(`/apps/${CAPSULE_ID}`, { waitUntil: "domcontentloaded" });
        await openAppPane(page, "danger");
        const removal = page.getByTestId("app-uninstall");
        await expect(removal.getByRole("button", { name: "Schedule removal in 7 days" }))
          .toHaveCount(response === "lost response" ? 1 : 0);
        const automatic = removal.getByRole("button", { name: "Queue automatic removal", exact: true });
        if (response === "save timeout") {
          await automatic.click();
          const dialog = page.getByRole("dialog");
          await expect(dialog).toContainText("on the next cleanup run");
          await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
          expect(mutations).toEqual([]);
        }
        if (response === "lost response") {
          const viewport = page.viewportSize()!;
          for (const width of [320, 375, 414, 768]) {
            await page.setViewportSize({ width, height: viewport.height });
            await expectNoHorizontalOverflow(page, `Removal options at ${width}px`);
          }
          await page.setViewportSize(viewport);
          expect(mutations).toEqual([]);
        }
        await removal.getByRole("button", { name: "Review removal", exact: true }).click();
        const unconfirmed = page.getByTestId("app-uninstall-plan-unconfirmed");
        if (response !== "lost response") {
          // The timed-out save can land after the browser's first automatic readback.
          await expect.poll(() => uncommittedReads).toBe(1);
          await expect(page.getByTestId("app-page")).toHaveAttribute("data-app-state", "installed");
          if (response === "save timeout") await expect(automatic).toBeDisabled();
          const refresh = unconfirmed.getByRole("button", { name: "Refresh", exact: true });
          if (response === "stalled readback") {
            await expect(refresh).toBeDisabled();
            try {
              await page.clock.fastForward(30_001);
              await expect(refresh).toBeEnabled();
            } finally {
              releaseReadback();
            }
          }
          stored = true;
          await refresh.click();
        }
        // Verify the app discovers the original Run through readback before any reload.
        await expect(page.getByTestId("app-page")).toHaveAttribute("data-app-state", "uninstalling");
        await expect(unconfirmed).toHaveCount(0);
        reviewReady = response === "lost response";
        await page.reload({ waitUntil: "domcontentloaded" });
        if (reviewReady) {
          await page.locator('[data-problem="review-waiting"]').getByRole("button", { name: "Review", exact: true }).click();
          await expect(page.getByTestId("app-review").getByRole("heading", { name: "What uninstalling removes" })).toBeVisible();
        } else {
          const progress = page.getByRole("link", { name: "View uninstall progress", exact: true });
          await expect(progress).toHaveAttribute("href", `/runs/${plan.id}`);
          await progress.click();
          await expect(page).toHaveURL(new RegExp(`/runs/${plan.id}$`, "u"));
          await expect(page.getByText("Waiting to run…", { exact: true })).toBeVisible();
        }
        expect(planReads).toBeGreaterThan(0);
        expect(mutations).toEqual([`DELETE ${base}?immediate=true`]);
      });
    }

    test("an ordinary uninstall recovers the saved Plan through interrupted app reads", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      const base = `/api/v1/capsules/${CAPSULE_ID}`;
      const plan = lifecycleRun("plan_uninstall_readback", "destroy_plan", "waiting_approval", "2026-11-26T00:00:00.000Z", {
        policyStatus: "pass", requiresApproval: true,
        summary: { add: 0, change: 0, destroy: 1 },
        planResources: [{ address: "test_resource.removal_readback", type: "test_resource", actions: ["delete"] }],
      });
      const runPath = `/api/v1/runs/${plan.id}`;
      const writes: string[] = [];
      let saved = false;
      let appReads = 0;
      let planReads = 0;
      await page.route("**/api/v1/**", async (route) => {
        const req = route.request();
        const { pathname, search } = new URL(req.url());
        if (req.method() !== "GET") writes.push(`${req.method()} ${pathname}${search}`);
        if (req.method() === "DELETE" && pathname === base && search === "?immediate=true") {
          saved = true;
          return route.abort("failed");
        }
        if (pathname === `${base}/app`) {
          if (saved) {
            appReads += 1;
            if (appReads === 1) return route.fulfill({ status: 503, json: { error: "unavailable" } });
            if (appReads === 2) return route.abort("failed");
          }
          return route.fulfill({ json: { app: appView(CAPSULE_ID, "Repository Office", {
            uninstall: { mode: "none", impact: { usedBy: [] } },
            ...(saved ? {
              latestRun: plan,
              progress: { revisionPreparing: false, review: { runId: plan.id, runType: plan.type } },
            } : {}),
          }) } });
        }
        if (pathname === runPath && req.method() === "GET") {
          planReads += 1;
          return route.fulfill({ json: { run: plan } });
        }
        return route.fallback();
      });

      await page.goto(`/apps/${CAPSULE_ID}`, { waitUntil: "domcontentloaded" });
      await openAppPane(page, "danger");
      await page.getByTestId("app-uninstall").getByRole("button", { name: "Review removal", exact: true }).click();
      await expect.poll(() => appReads).toBe(3);
      await page.locator('[data-problem="review-waiting"]').getByRole("button", { name: "Review", exact: true }).click();
      await expect(page.getByTestId("app-review").getByRole("heading", { name: "What uninstalling removes" })).toBeVisible();
      expect(planReads).toBeGreaterThan(0);
      expect(writes).toEqual([`DELETE ${base}?immediate=true`]);
    });

    test("an explicit immediate uninstall retry reuses its key after reloading", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      const base = `/api/v1/capsules/${CAPSULE_ID}`;
      const plan = lifecycleRun("plan_same_immediate_uninstall", "destroy_plan", "waiting_approval", "2026-11-26T00:00:00.000Z", {
        policyStatus: "pass", requiresApproval: true,
        summary: { add: 0, change: 0, destroy: 1 },
        planResources: [{ address: "test_resource.app", type: "test_resource", actions: ["delete"] }],
      });
      const writes: string[] = [];
      let stored = false;
      const requestKeys: Array<string | undefined> = [];
      await page.route("**/api/v1/**", async (route) => {
        const req = route.request();
        const { pathname, search } = new URL(req.url());
        if (req.method() !== "GET") writes.push(`${req.method()} ${pathname}${search}`);
        if (req.method() === "DELETE" && pathname === base && search === "?immediate=true") {
          requestKeys.push(req.headers()["idempotency-key"]);
          // Until the first queued save is visible, both navigation and Refresh
          // can only read the previous app view.
          if (requestKeys.length === 1) return route.abort("failed");
          stored = true;
          return route.fulfill({ status: 202, json: { run: plan } });
        }
        if (pathname === `${base}/app`) return route.fulfill({ json: { app: appView(CAPSULE_ID, "Repository Office", {
          uninstall: { mode: "none", impact: { usedBy: [] } },
          ...(stored ? {
            latestRun: plan,
            progress: { revisionPreparing: false, review: { runId: plan.id, runType: plan.type } },
          } : {}),
        }) } });
        if (pathname === `/api/v1/runs/${plan.id}`) return route.fulfill({ json: { run: plan } });
        return route.fallback();
      });

      await page.goto(`/apps/${CAPSULE_ID}`, { waitUntil: "domcontentloaded" });
      await openAppPane(page, "danger");
      const uninstall = page.getByTestId("app-uninstall").getByRole("button", { name: "Review removal", exact: true });
      await uninstall.click();
      const refresh = page.getByTestId("app-uninstall-plan-unconfirmed").getByRole("button", { name: "Refresh", exact: true });
      await refresh.click();
      expect(writes).toEqual([`DELETE ${base}?immediate=true`]);
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(uninstall).toBeVisible();
      expect(writes).toEqual([`DELETE ${base}?immediate=true`]);
      await uninstall.click();
      await expect(page.getByTestId("app-review").getByRole("heading", { name: "What uninstalling removes" })).toBeVisible();
      expect(requestKeys[0]).toMatch(/^[0-9a-f-]{36}$/u);
      expect(requestKeys).toEqual([requestKeys[0], requestKeys[0]]);
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.getByTestId("app-uninstall").getByRole("button", { name: "Open latest removal review", exact: true }).click();
      await expect(page.getByTestId("app-review").getByRole("heading", { name: "What uninstalling removes" })).toBeVisible();
      expect(writes).toEqual(Array(2).fill(`DELETE ${base}?immediate=true`));
    });

    test("a reopened app links its owner to the accepted uninstall Run", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      const errors = pageErrors(page);
      const now = "2026-11-21T00:00:00.000Z";
      const plan = lifecycleRun("run_saved_removal_review", "destroy_plan", "succeeded", now);
      const apply = lifecycleRun("run_accepted_removal", "destroy_apply", "running", now, { planRunId: plan.id });
      let scene: "no-run" | "review" | "scheduled-plan" | "member" | "owner" = "no-run";
      let runReads = 0;
      const mutations: string[] = [];
      await page.route("**/api/v1/**", async (route) => {
        const request = route.request();
        const path = new URL(request.url()).pathname;
        if (request.method() !== "GET") mutations.push(`${request.method()} ${path}`);
        if (path === "/api/v1/apps") {
          return route.fulfill({ json: { apps: PORTABLE_APPS.map((app) => app.capsuleId === CAPSULE_ID
            ? { ...app, role: scene === "member" ? "member" : "owner" }
            : app) } });
        }
        if (path === `/api/v1/capsules/${CAPSULE_ID}/app`) {
          const progress = scene === "review" ? { review: { runId: plan.id, runType: plan.type } }
            : scene === "scheduled-plan" ? { run: { ...plan, status: "queued" } }
            : scene === "no-run" ? {} : { run: apply };
          return route.fulfill({ json: { app: appView(CAPSULE_ID, "Repository Office", {
            state: "uninstalling", primaryAction: scene === "review" ? "review" : "none",
            progress: { revisionPreparing: false, ...progress },
            ...(scene === "scheduled-plan" ? { status: "uninstalled", uninstall: {
              mode: "scheduled", graceDays: 7, impact: { usedBy: [] },
              scheduled: { phase: "destroying", requestedAt: now, deleteAfter: now, cancellable: false, blocked: false },
            } } : {}),
          }) } });
        }
        if (path === `/api/v1/runs/${apply.id}`) {
          runReads += 1;
          return route.fulfill({ json: { run: apply } });
        }
        if (path === `/api/v1/runs/${apply.id}/stream`) return route.fulfill({ contentType: "text/event-stream", body: "" });
        if (path === `/api/v1/runs/${apply.id}/logs`) return route.fulfill({ json: { diagnostics: [], auditEvents: [] } });
        if (path === `/api/v1/runs/${apply.id}/cost`) return route.fulfill({ json: { cost: {
          runId: apply.id, billingMode: "disabled", estimatedUsdMicros: 0, ratingStatus: "not_applicable", blocked: false, reasons: [],
        } } });
        return route.fallback();
      });
      await page.goto(`/apps/${CAPSULE_ID}`, { waitUntil: "domcontentloaded" });
      const actions = page.getByTestId("app-primary");
      const progressLink = actions.getByRole("link", { name: "View uninstall progress", exact: true });
      for (const state of ["no-run", "review", "scheduled-plan", "member", "owner"] as const) {
        scene = state;
        await page.reload({ waitUntil: "domcontentloaded" });
        await expect(appOverviewRow(page, "sharing")).toBeVisible();
        await expect(page.getByTestId("app-page")).toHaveAttribute("data-app-state", "uninstalling");
        if (state === "owner") {
          await expect(progressLink).toHaveAttribute("href", `/runs/${apply.id}`);
        } else {
          await expect(progressLink).toHaveCount(0);
        }
        expect(runReads).toBe(0);
      }
      await progressLink.click();
      await expect(page).toHaveURL(new RegExp(`/runs/${apply.id}$`, "u"));
      await expect.poll(() => runReads).toBeGreaterThan(0);
      expect(mutations).toEqual([]);
      expect(errors).toEqual([]);
    });

    test("a member can choose only marked owner connection labels in app settings", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      const requests: string[] = [];
      const configurationBodies: unknown[] = [];
      const capsuleId = "cap_beta_office";
      const configId = `cfg_${capsuleId}`;
      page.on("request", (request) => {
        const url = new URL(request.url());
        if (url.pathname === "/api/v1/connections") requests.push(`${request.method()} ${url.pathname}${url.search}`);
      });
      await page.route("**/api/v1/**", async (route) => {
        const request = route.request();
        const url = new URL(request.url());
        const path = url.pathname;
        if (path === "/api/v1/apps") {
          return route.fulfill({ json: { apps: [{
            capsuleId, name: "Beta Office", displayName: "Beta Office", role: "member",
            ownerDisplayName: "Hanako Sato", state: "installed", primaryAction: "open",
          }] } });
        }
        if (path === "/api/v1/connections" && url.searchParams.get("projection") === "labels") {
          return route.fulfill({ json: portableAppConnectionLabels(capsuleId) });
        }
        if (path === `/api/v1/capsules/${capsuleId}/members`) {
          return route.fulfill({ json: PORTABLE_SHARED_APP_MEMBERS });
        }
        if (path === `/api/v1/capsules/${capsuleId}`) {
          return route.fulfill({ json: { capsule: {
            id: capsuleId, workspaceId: "ws_beta", name: "Beta Office", slug: "beta-office",
            sourceId: `src_${capsuleId}`, installConfigId: configId, environment: "production",
            currentStateVersionId: "sv_member", currentStateGeneration: 1, status: "active",
            freshness: "fresh", createdAt: "2026-10-01T00:00:00.000Z", updatedAt: "2026-10-01T00:00:00.000Z",
          }, installConfigReAdoption: { authorityGuard: AUTHORITY_GUARD } } });
        }
        if (path === `/api/v1/capsules/${capsuleId}/app`) {
          return route.fulfill({ json: { app: appView(capsuleId, "Beta Office", {
            version: { updateAvailable: false, stale: false, autoUpdate: false },
            uninstall: { mode: "scheduled", graceDays: 7, impact: { usedBy: [] } },
          }) } });
        }
        if (path === `/api/v1/capsules/${capsuleId}/provider-bindings`) {
          return route.fulfill({ json: { providerBindingSet: {
            id: "pbs_member_e2e", workspaceId: "ws_beta", capsuleId, environment: "production",
            bindings: [
              { provider: CLOUDFLARE, moduleLocalName: "cloudflare", connectionId: "pc_hanako_cloudflare" },
              { provider: "registry.opentofu.org/hashicorp/aws", moduleLocalName: "aws", connectionId: "pc_hanako_aws" },
            ],
            createdAt: "2026-10-01T00:00:00.000Z", updatedAt: "2026-10-01T00:00:00.000Z",
          } } });
        }
        if (path === `/api/v1/capsule-configs/${configId}`) {
          return route.fulfill({ json: { installConfig: {
            id: configId, workspaceId: "ws_beta", name: "Beta Office",
            sourceSelector: { kind: "git", url: "https://github.com/example/beta-office.git", ref: "main", path: "." },
            policy: {}, variableMapping: {}, outputAllowlist: {}, interfaceBlueprints: [],
            createdAt: "2026-10-01T00:00:00.000Z", updatedAt: "2026-10-01T00:00:00.000Z",
          } } });
        }
        if (path === `/api/v1/capsules/${capsuleId}/state-versions`) return route.fulfill({ json: { stateVersions: [] } });
        if (path === `/api/v1/capsules/${capsuleId}/runs`) return route.fulfill({ json: { runs: [] } });
        if (path === `/api/v1/capsules/${capsuleId}/current-resource-inventory`) return route.fulfill({ json: { inventory: null } });
        if (path === `/api/v1/capsules/${capsuleId}/usage-summary`) return route.fulfill({ json: { summary: { capsuleId, usdMicros: 0, eventCount: 0, ratedEventCount: 0, unratedEventCount: 0 } } });
        if (path === `/api/v1/capsules/${capsuleId}/configuration-plans` && request.method() === "POST") {
          configurationBodies.push(request.postDataJSON());
          return route.fulfill({ status: 201, json: {
            capsule: { id: capsuleId, workspaceId: "ws_beta", name: "Beta Office", installConfigId: configId },
            configurationPlan: { replayed: false, previousInstallConfigId: configId, targetInstallConfigId: `${configId}_next`, sourceSnapshotId: "snap_member", planRunId: "run_member_configuration_plan" },
            links: { run: "/api/v1/runs/run_member_configuration_plan" },
          } });
        }
        if (path === "/api/v1/runs/run_member_configuration_plan") return route.fulfill({ json: { run: { id: "run_member_configuration_plan", type: "plan", status: "succeeded", capsuleId, summary: { add: 0, change: 1, destroy: 0 }, policyStatus: "pass", planResources: [] } } });
        if (path === "/api/v1/runs/run_member_configuration_plan/cost") return route.fulfill({ json: { cost: { runId: "run_member_configuration_plan", billingMode: "disabled", estimatedUsdMicros: 0, ratingStatus: "not_applicable", blocked: false, reasons: [] } } });
        if (path === "/api/v1/runs/run_member_configuration_plan/logs") return route.fulfill({ json: { diagnostics: [], auditEvents: [] } });
        return route.fallback();
      });

      await page.goto(`/apps/${capsuleId}`, { waitUntil: "domcontentloaded" });
      await openAppPane(page, "connections");
      const settings = page.getByTestId("app-settings");
      await expect(settings.getByTestId("app-connection-row").nth(0).locator("select")).toHaveValue("pc_hanako_cloudflare");
      await expect(settings.locator('option[value="pc_hanako_cloudflare"]')).toHaveCount(1);
      await expect(settings.getByRole("button", { name: /Connect|Add connection/u })).toHaveCount(0);
      await expect.poll(() => requests.length).toBeGreaterThan(0);
      expect(requests).toEqual([`GET /api/v1/connections?capsuleId=${capsuleId}&projection=labels`]);
      const cloudflare = settings.getByTestId("app-connection-row").nth(0).locator("select");
      await cloudflare.selectOption("pc_hanako_cloudflare_alt");
      await settings.getByRole("button", { name: "Review", exact: true }).click();
      await expect.poll(() => configurationBodies.length).toBe(1);
      expect(configurationBodies[0]).toEqual({
        variablePatch: { set: {}, remove: [] },
        providerBindings: [
          { provider: CLOUDFLARE, moduleLocalName: "cloudflare", connectionId: "pc_hanako_cloudflare_alt" },
          { provider: "registry.opentofu.org/hashicorp/aws", moduleLocalName: "aws", connectionId: "pc_hanako_aws" },
        ],
        interfaceBlueprints: [],
        expected: { authorityGuard: AUTHORITY_GUARD },
      });
    });

    test("target user inputs recover a failed update and stop at explicit Plan review", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      const errors = pageErrors(page);
      // Captured provider-free actual Core public responses; no live provider.
      const core = reAdoptionCoreSeam;
      const context = core.contextBody.installConfigReAdoptionContext;
      const id = context.capsuleId, sourceId = context.sourceId;
      const base = `/api/v1/capsules/${id}`;
      const adoptedConfig = core.currentBody.capsule.installConfigId;
      let failed = false, adopted = false, contextReads = 0;
      const writes: Array<{ path: string; key: string | undefined; body: unknown }> = [];
      const capsule = () => ({ ...core.currentBody.capsule,
        installConfigId: adopted ? adoptedConfig : context.currentInstallConfigId,
      });
      const failedRun = core.failedRunBody.run;
      const targetPlan = { ...lifecycleRun(core.targetRevisionResponse.revisionPlan.planRunId, "plan", "succeeded", "2026-10-03T00:00:00.000Z", { capsuleId: id }),
        summary: { add: 0, change: 1, destroy: 0 }, policyStatus: "pass",
        planResources: [{ address: "fixture_resource.entry", type: "fixture_resource", actions: ["update"] }],
      };
      const revision = (ready: boolean) => ready ? core.targetRevisionResponse : core.failedRevisionResponse;
      await page.route("**/api/v1/**", async route => {
        const request = route.request(), url = new URL(request.url()), path = url.pathname;
        if (request.method() !== "GET") writes.push({ path, key: request.headers()["idempotency-key"], body: request.postDataJSON() });
        if (path === "/api/v1/apps") return route.fulfill({ json: { apps: [{ capsuleId: id, name: "Input recovery fixture", role: "owner", state: "installed", primaryAction: "retry", screens: [] }] } });
        if (path === base) return route.fulfill({ json: { capsule: capsule(), installConfigReAdoption: { authorityGuard: context.authorityGuard } } });
        if (path === `${base}/app`) return route.fulfill({ json: failed
          ? adopted ? core.appAfterAdoption : core.appBefore
          : { app: { ...core.appBefore.app, state: "installed", primaryAction: "none", problems: [], latestRun: undefined } },
        });
        if (path === `${base}/install-config-re-adoption-context`) {
          expect(url.searchParams.get("revisionPlanId")).toBe(context.revisionPlanId);
          contextReads++;
          return route.fulfill({ json: { installConfigReAdoptionContext: context } });
        }
        if (path === `${base}/install-config-re-adoptions`) {
          adopted = true;
          return route.fulfill({ json: { capsule: capsule(), installConfigReAdoption: {
            replayed: false, targetInstallConfigId: adoptedConfig, sourceSnapshotId: context.sourceSnapshotId,
          } } });
        }
        if (path === `${base}/revision-plans`) {
          failed = true;
          return route.fulfill({ status: 201, json: revision(adopted) });
        }
        if (path === `${base}/runs`) return route.fulfill({ json: { runs: failed ? [failedRun] : [] } });
        if (path === `${base}/state-versions`) return route.fulfill({ json: { stateVersions: [] } });
        if (path === `${base}/current-resource-inventory`) return route.fulfill({ json: { inventory: null } });
        if (path === `${base}/usage-summary`) return route.fulfill({ json: { summary: { capsuleId: id, usdMicros: 0, eventCount: 0, ratedEventCount: 0, unratedEventCount: 0 } } });
        if (path === `${base}/provider-bindings`) return route.fulfill({ json: { providerBindingSet: { id: "pbs_inputs", capsuleId: id, workspaceId: "ws_alpha", environment: "production", bindings: [] } } });
        if (path === `/api/v1/capsule-configs/${capsule().installConfigId}`) return route.fulfill({ json: { installConfig: {
          id: capsule().installConfigId, name: "Input recovery fixture", workspaceId: "ws_alpha", policy: {}, variableMapping: {}, outputAllowlist: {}, interfaceBlueprints: [],
          createdAt: "2026-10-01T00:00:00.000Z", updatedAt: "2026-10-01T00:00:00.000Z",
        } } });
        for (const run of [failedRun, targetPlan]) {
          if (path === `/api/v1/runs/${run.id}`) return route.fulfill({ json: { run } });
          if (path === `/api/v1/runs/${run.id}/cost`) return route.fulfill({ json: { cost: { runId: run.id, billingMode: "disabled", estimatedUsdMicros: 0, ratingStatus: "not_applicable", blocked: false, reasons: [] } } });
          if (path === `/api/v1/runs/${run.id}/logs`) return route.fulfill({ json: { diagnostics: [], auditEvents: [] } });
          if (path === `/api/v1/runs/${run.id}/stream`) return route.fulfill({ status: 200, contentType: "text/event-stream", body: "" });
        }
        return route.fallback();
      });
      await page.goto(`/apps/${id}`, { waitUntil: "domcontentloaded" });
      await openAppPane(page, "version");
      const version = page.getByTestId("app-version");
      await version.locator(".ap-version-form input").fill(context.targetRef);
      await version.locator(".ap-version-form button[type=submit]").click();
      const form = page.getByTestId("app-target-inputs");
      await expect(form.getByRole("button", { name: "Read target inputs", exact: true })).toBeVisible();
      expect(contextReads).toBe(0);
      // Fresh reload loses local catch state; the separate failed-Plan hint remains.
      await page.reload({ waitUntil: "domcontentloaded" });
      await form.getByRole("button", { name: "Read target inputs", exact: true }).click();
      await expect(form.getByRole("combobox", { name: "How to use Release note", exact: true })).toHaveValue("unresolved");
      await form.getByRole("button", { name: "Adopt settings and review changes", exact: true }).click();
      expect(writes).toHaveLength(1);
      await form.getByRole("combobox", { name: "How to use Release note", exact: true }).selectOption("set");
      await form.getByRole("textbox", { name: "Release note", exact: true }).fill(core.adoptionRequest.reviewedUserVariables.release_note);
      await form.getByRole("combobox", { name: "How to use Clear optional", exact: true }).selectOption("unset");
      await form.getByRole("button", { name: "Adopt settings and review changes", exact: true }).click();
      await expect(page.getByTestId("app-review").getByRole("button", { name: "Allow and update", exact: true })).toBeEnabled();
      expect(contextReads).toBe(1);
      expect(writes.map(write => write.path)).toEqual([`${base}/revision-plans`, `${base}/install-config-re-adoptions`, `${base}/revision-plans`]);
      expect(writes[1]!.body).toEqual({ baseInstallConfigId: context.baseInstallConfigId, sourceSnapshotId: context.sourceSnapshotId,
        reason: "Review declared target user inputs", expected: { authorityGuard: context.authorityGuard },
        reviewedUserVariables: core.adoptionRequest.reviewedUserVariables });
      expect(writes[2]!.body).toEqual({ ref: context.targetRef });
      expect(writes[1]!.key).toBeTruthy();
      expect(writes[2]!.key).not.toBe(writes[1]!.key);
      expect(writes.some(write => /\/(apply|approve)$/u.test(write.path))).toBe(false);
      expect(errors).toEqual([]);
    });

    for (const response of ["accepted", "interrupted", "held receipt", "held conflict"] as const) {
      test(`screen retry (${response}) uses the app and refreshes without another write`, async ({ page }) => {
        await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
        const base = `/api/v1/capsules/${CAPSULE_ID}`;
        const failure = {
          id: "screen_intent_fixture", failureDigest: `sha256:${"d".repeat(64)}`, stateVersionId: "sv_screen_retry",
          stateGeneration: 3, errorCode: "interface_materialization_failed",
        };
        const retryPath = `${base}/interface-materialization-failures/${failure.id}/retries`;
        const held = response === "held receipt" || response === "held conflict";
        if (held) {
          await page.clock.install();
          await page.addInitScript((path) => {
            const send = window.fetch.bind(window);
            window.fetch = async (input, init) => {
              const result = await send(input, init);
              if (init?.method === "POST" && new URL(result.url).pathname === path) {
                Object.defineProperty(result, "json", { value: () => {
                  document.documentElement.dataset.screenRetryBodyHeld = "true";
                  return new Promise(() => {});
                } });
              }
              return result;
            };
          }, retryPath);
        }
        const screenUrl = "https://apps.example.test/recovered-screen";
        const writes: { path: string; body: unknown }[] = [];
        let submitted = false;
        let pending = false;
        let screenAvailable = false;
        let readbacks = 0;
        await page.route("**/api/v1/**", async (route) => {
          const request = route.request();
          const path = new URL(request.url()).pathname;
          if (["POST", "PUT", "PATCH", "DELETE"].includes(request.method())) {
            writes.push({ path, body: request.postDataJSON() });
          }
          if (request.method() === "POST" && path.endsWith("/retries")) {
            if (path !== retryPath) return route.fulfill({ status: 403, json: { error: "workspace_role_required" } });
            submitted = true;
            if (response === "held conflict") return route.fulfill({ status: 409, json: { error: "failed_precondition" } });
            pending = true;
            if (response === "interrupted") return route.abort("failed");
            return route.fulfill({ json: { retry: {
              id: failure.id, capsuleId: CAPSULE_ID, stateVersionId: failure.stateVersionId,
              stateGeneration: failure.stateGeneration, status: "pending",
            } } });
          }
          if (path === `${base}/app`) {
            if (submitted) readbacks += 1;
            return route.fulfill({ json: { app: appView(CAPSULE_ID, PORTABLE_EXPECTATIONS.appName, {
              state: pending ? "installed" : "needs_attention",
              primaryAction: screenAvailable ? "open" : pending ? "view_resources" : "retry_screen",
              problems: pending ? [] : [{ code: "screen_unavailable", severity: "error", screenFailure: failure }],
              screens: screenAvailable
                ? [{ interfaceId: "if_recovered", name: "app.launcher", title: "Recovered screen", url: screenUrl }]
                : [],
            }) } });
          }
          return route.fallback();
        });

        await page.goto(`/apps/${CAPSULE_ID}`);
        await page.getByTestId("app-primary").getByRole("button", { name: "Try again", exact: true }).click();
        if (held) {
          await expect(page.locator("html")).toHaveAttribute("data-screen-retry-body-held", "true");
          await page.clock.fastForward(30_001);
        }
        const notice = page.getByTestId("screen-retry-result");
        const message = response === "accepted" ? "The screen retry was accepted." :
          response === "held conflict" ? "The screen’s status changed. Check the current status." : "Could not confirm the screen retry.";
        await expect(notice).toContainText(message);
        await expect(page.getByTestId("app-page")).toHaveAttribute("data-app-state", pending ? "installed" : "needs_attention");
        await expect(page.getByRole("link", { name: "Open", exact: true })).toHaveCount(0);
        await expect.poll(() => readbacks).toBe(1);

        pending = true;
        screenAvailable = true;
        await notice.getByRole("button", { name: "Refresh", exact: true }).click();
        await expect(page.getByRole("link", { name: "Open", exact: true })).toHaveAttribute("href", screenUrl);
        expect(readbacks).toBe(2);
        expect(writes).toEqual([{ path: retryPath, body: {
          failureDigest: failure.failureDigest, stateVersionId: failure.stateVersionId, stateGeneration: failure.stateGeneration,
        } }]);
      });
    }

    for (const scenario of [
      "saved", "unsaved", "refused", "retired", "overlapping read", "stalled opt-out saved", "stalled opt-out unsaved",
      "stalled confirmation", "superseded confirmation",
    ] as const) {
      test(`automatic update setting confirms its saved value (${scenario})`, async ({ page }) => {
        const capsulePath = `/api/v1/capsules/${CAPSULE_ID}`;
        const replacement = PORTABLE_CAPSULES.ws_beta[0];
        const overlapping = scenario === "overlapping read";
        const stalled = scenario === "stalled opt-out saved" || scenario === "stalled opt-out unsaved";
        const stalledConfirmation = scenario === "stalled confirmation";
        const supersededConfirmation = scenario === "superseded confirmation";
        const recoverConfirmation = stalledConfirmation || supersededConfirmation;
        const willSave = scenario === "saved" || overlapping || scenario === "stalled opt-out saved" || recoverConfirmation;
        const requestedValue = !stalled;
        if (overlapping || stalled || stalledConfirmation) await page.clock.install();
        await page.addInitScript((path) => {
          localStorage.setItem("tg_lang", "en");
          const fetch = window.fetch.bind(window);
          window.fetch = async (...args) => {
            const response = await fetch(...args);
            if (response.status === 401 && new URL(response.url).pathname === path) {
              requestAnimationFrame(() => requestAnimationFrame(() => {
                document.documentElement.dataset.retiredAutoUpdateSettled = "true";
              }));
            }
            return response;
          };
        }, capsulePath);
        let release!: () => void;
        const held = new Promise<void>((resolve) => { release = resolve; });
        let stalledRequest: Route | undefined;
        let newerRequest: Route | undefined;
        let screenRetry: Route | undefined;
        const screenFailure = {
          id: "screen_intent_fixture", failureDigest: `sha256:${"d".repeat(64)}`, stateVersionId: "sv_screen_retry",
          stateGeneration: 3, errorCode: "interface_materialization_failed",
        };
        const screenRetryPath = `${capsulePath}/interface-materialization-failures/${screenFailure.id}/retries`;
        let readsBeforeWrite = 0;
        let savedAutoUpdate = !requestedValue;
        let appReadsAfterWrite = 0;
        let wroteSetting = false;
        const writes: { method: string; path: string; body: unknown }[] = [];
        const appResponse = (written: boolean, autoUpdate: boolean) => ({
          app: appView(CAPSULE_ID, PORTABLE_EXPECTATIONS.appName, {
            progress: { revisionPreparing: overlapping && !written },
            version: {
              updateAvailable: false, stale: false, autoUpdate,
              current: { ref: "main", commit: written ? "2222222" : "1111111" },
            },
            ...(supersededConfirmation && !written ? {
              state: "needs_attention", primaryAction: "retry_screen",
              problems: [{ code: "screen_unavailable", severity: "error", screenFailure }],
            } : {}),
          }),
        });
        await page.route("**/api/v1/**", async (route) => {
          const request = route.request();
          const path = new URL(request.url()).pathname;
          const method = request.method();
          if (method !== "GET") writes.push({ method, path, body: request.postDataJSON() });
          if (supersededConfirmation && path === screenRetryPath && method === "POST") {
            screenRetry = route;
            return;
          }
          if (path === capsulePath && method === "PATCH") {
            wroteSetting = true;
            if (scenario === "refused") return route.fulfill({ status: 409, json: { error: "write_refused" } });
            if (scenario === "retired") {
              await held;
              return route.fulfill({ status: 401, json: { error: "unauthenticated" } });
            }
            if (willSave) savedAutoUpdate = requestedValue;
            if (stalled) {
              stalledRequest = route;
              return;
            }
            if (recoverConfirmation) return route.fulfill({ json: {} });
            return route.abort("failed");
          }
          if (path === `${capsulePath}/app`) {
            const written = wroteSetting;
            const observedAutoUpdate = savedAutoUpdate;
            if (written) appReadsAfterWrite += 1;
            else if (++readsBeforeWrite === 2 && overlapping) await held;
            if (recoverConfirmation && appReadsAfterWrite === 1) {
              stalledRequest = route;
              return;
            }
            if (supersededConfirmation && appReadsAfterWrite === 2) {
              newerRequest = route;
              return;
            }
            return route.fulfill({ json: appResponse(written, observedAutoUpdate) });
          }
          if (path === `${capsulePath}/state-versions` ||
            path === `/api/v1/capsules/${replacement.id}/state-versions`) {
            return route.fulfill({ json: { stateVersions: [] } });
          }
          return route.fallback();
        });

        try {
          await page.goto(`/apps/${CAPSULE_ID}#version`, { waitUntil: "domcontentloaded" });
          if (supersededConfirmation) {
            await page.getByTestId("app-primary").getByRole("button", { name: "Try again", exact: true }).click();
            await expect.poll(() => Boolean(screenRetry)).toBe(true);
          }
          const checkbox = page.getByRole("checkbox", { name: "Update automatically when a newer version is found" });
          const feedback = page.getByTestId("app-version").getByRole("alert");
          await expect(checkbox).toBeChecked({ checked: !requestedValue });
          if (overlapping) {
            await page.clock.fastForward(16_000);
            await expect.poll(() => readsBeforeWrite).toBe(2);
          }
          await checkbox.click();
          if (stalled) {
            await expect.poll(() => Boolean(stalledRequest)).toBe(true);
            await expect(checkbox).toBeDisabled();
            await page.clock.fastForward(30_001);
          }

          if (recoverConfirmation) {
            await expect.poll(() => Boolean(stalledRequest)).toBe(true);
            if (supersededConfirmation) {
              await screenRetry!.fulfill({ json: { retry: {
                id: screenFailure.id, capsuleId: CAPSULE_ID, stateVersionId: screenFailure.stateVersionId,
                stateGeneration: screenFailure.stateGeneration, status: "pending",
              } } });
              await expect(page.getByTestId("screen-retry-result")).toContainText("The screen retry was accepted.");
              await expect.poll(() => Boolean(newerRequest)).toBe(true);
              await stalledRequest!.fulfill({ json: appResponse(true, savedAutoUpdate) });
            } else {
              await page.clock.fastForward(30_001);
            }
            await expect(feedback).toBeVisible();
            await expect(checkbox).not.toBeChecked();
            await expect(checkbox).toBeDisabled();
            await page.getByRole("button", { name: "Check saved setting", exact: true }).click();
            await expect(checkbox).toBeChecked();
            await expect(checkbox).toBeEnabled();
            await expect(feedback).toHaveCount(0);
          } else if (scenario === "retired") {
            await expect.poll(() => writes.length).toBe(1);
            await page.evaluate((id) => {
              history.pushState(null, "", `/apps/${id}#version`);
              window.dispatchEvent(new PopStateEvent("popstate"));
            }, replacement.id);
            await expect(page.getByRole("heading", { level: 1, name: replacement.name })).toBeVisible();
            const settled = Promise.race([
              page.waitForRequest((request) => request.isNavigationRequest() &&
                new URL(request.url()).pathname === "/sign-in").then(() => "redirected"),
              page.waitForFunction(() => document.documentElement.dataset.retiredAutoUpdateSettled === "true").then(() => "stayed"),
            ]);
            release();
            expect(await settled).toBe("stayed");
            await expect(page.getByRole("heading", { level: 1, name: replacement.name })).toBeVisible();
            await expect(feedback).toHaveCount(0);
          } else if (willSave) {
            await expect.poll(() => appReadsAfterWrite).toBe(1);
            await expect(checkbox).toBeChecked({ checked: requestedValue });
            await expect(checkbox).toBeEnabled();
            await expect(feedback).toHaveCount(0);
            if (overlapping) {
              const staleResponse = page.waitForResponse((response) => new URL(response.url()).pathname === `${capsulePath}/app`);
              release();
              await (await staleResponse).finished();
              await page.evaluate(() => new Promise<void>((resolve) => {
                requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
              }));
              await expect(page.getByTestId("app-current-version")).toHaveText("main · 2222222");
              await expect(checkbox).toBeChecked();
            }
          } else {
            await expect(feedback).toBeVisible();
            await expect(checkbox).toBeChecked({ checked: !requestedValue });
            await expect(checkbox).toBeEnabled();
          }
          const expectedReads = supersededConfirmation ? 3 : stalledConfirmation ? 2 :
            scenario === "refused" || scenario === "retired" ? 0 : 1;
          expect(appReadsAfterWrite).toBe(expectedReads);
          expect(writes.filter(({ method }) => method === "PATCH")).toEqual([
            { method: "PATCH", path: capsulePath, body: { autoUpdate: requestedValue } },
          ]);
          expect(writes.filter(({ method, path }) => method !== "PATCH" && path === screenRetryPath))
            .toHaveLength(supersededConfirmation ? 1 : 0);
          expect(writes).toHaveLength(supersededConfirmation ? 2 : 1);
        } finally {
          release();
          await stalledRequest?.abort("failed").catch(() => undefined);
          await newerRequest?.abort("failed").catch(() => undefined);
          await screenRetry?.abort("failed").catch(() => undefined);
        }
      });
    }

    test("keeps an installed app: open, update, settings, what it created and history in place", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      await page.clock.install();
      const errors = pageErrors(page);
      const traffic = monitorDashboardTraffic(page, mode);
      const origin = resolvePortableOrigin();
      let multipleSurfaces = false;
      let stale = false;
      let updateApplied = false;
      let autoUpdate = false;
      let failedLatest = false;
      let configReadUnavailable = true;
      let bindingsReadUnavailable = false;
      let changedConfiguration = false;
      const latestConfigId = `${INSTALL_CONFIG_ID}_external`;
      const latestGuard = `sha256:${"b".repeat(64)}`;
      const bindingsPath = `/api/v1/capsules/${CAPSULE_ID}/provider-bindings`;
      const configPath = (id: string) => `/api/v1/capsule-configs/${id}`;
      const revisionPlanBodies: unknown[] = [];
      const configurationPlanBodies: unknown[] = [];
      const seenMutations: string[] = [];
      const historyQueries: string[] = [];
      const detailReads: string[] = [];
      page.on("request", (request) => {
        if (request.method() !== "GET") return;
        const path = new URL(request.url()).pathname;
        const prefix = `/api/v1/capsules/${CAPSULE_ID}/`;
        if (path === configPath(INSTALL_CONFIG_ID)) detailReads.push("capsule-config");
        if (path.startsWith(prefix) && /^(runs|state-versions|current-resource-inventory|usage-summary|provider-bindings|members)$/u.test(path.slice(prefix.length))) {
          detailReads.push(path.slice(prefix.length));
        }
      });
      const adopted = () => updateApplied
        ? { sourceSnapshotId: "snap_main_new", ref: "main", path: ".", resolvedCommit: NEW_COMMIT }
        : { sourceSnapshotId: "snap_main_1", ref: "main", path: ".", resolvedCommit: PORTABLE_SOURCE_COMMIT };
      const capsule = () => ({
        id: CAPSULE_ID, workspaceId: "ws_alpha", name: PORTABLE_EXPECTATIONS.appName,
        slug: "repository-office", sourceId: SOURCE_ID,
        installConfigId: changedConfiguration ? latestConfigId : INSTALL_CONFIG_ID,
        environment: "production",
        currentStateVersionId: updateApplied ? "sv_3" : "sv_2",
        currentStateGeneration: updateApplied ? 3 : 2,
        status: "active", freshness: stale && !updateApplied ? "stale" : "fresh",
        autoUpdate, adoptedSourceRevision: adopted(),
        createdAt: "2026-10-01T00:00:00.000Z", updatedAt: "2026-10-10T00:00:00.000Z",
      });
      const stateVersions = () => [
        { id: "sv_1", workspaceId: "ws_alpha", capsuleId: CAPSULE_ID, environment: "production", generation: 1, createdByRunId: "run_install_apply", createdAt: "2026-10-01T00:05:00.000Z" },
        { id: "sv_2", workspaceId: "ws_alpha", capsuleId: CAPSULE_ID, environment: "production", generation: 2, createdByRunId: "run_settings_apply", createdAt: "2026-10-10T00:05:00.000Z" },
        ...(updateApplied ? [{ id: "sv_3", workspaceId: "ws_alpha", capsuleId: CAPSULE_ID, environment: "production", generation: 3, createdByRunId: UPDATE_APPLY, createdAt: new Date().toISOString() }] : []),
      ];
      const runs = () => [
        lifecycleRun("run_install_apply", "apply", "succeeded", "2026-10-01T00:04:00.000Z", { sourceSnapshotId: "snap_main_1" }),
        lifecycleRun("run_settings_apply", "apply", "succeeded", "2026-10-10T00:04:00.000Z", { sourceSnapshotId: "snap_main_1" }),
        ...(updateApplied ? [lifecycleRun(UPDATE_APPLY, "apply", "succeeded", new Date().toISOString(), { planRunId: UPDATE_PLAN, sourceSnapshotId: "snap_main_new" })] : []),
        ...(failedLatest ? [failedApply] : []),
      ];
      // A settings change whose apply failed: its plan records that origin.
      const failedApply = lifecycleRun("run_failed_apply", "apply", "failed", "2099-01-01T00:00:00.000Z", { errorCode: "apply_failed", planRunId: "run_failed_settings_plan" });
      const failedSettingsPlan = lifecycleRun("run_failed_settings_plan", "plan", "succeeded", "2098-12-31T23:59:00.000Z", { policyStatus: "pass", origin: { kind: "configuration" } });
      const updatePlan = {
        ...lifecycleRun(UPDATE_PLAN, "plan", "succeeded", "2026-10-20T00:00:00.000Z", { sourceSnapshotId: "snap_main_new" }),
        summary: { add: 1, change: 1, destroy: 0 }, policyStatus: "pass",
        planResources: [
          { address: "cloudflare_workers_script.app", type: "cloudflare_workers_script", actions: ["update"] },
          { address: "cloudflare_r2_bucket.files", type: "cloudflare_r2_bucket", actions: ["create"] },
        ],
      };
      const updateApply = { ...lifecycleRun(UPDATE_APPLY, "apply", "succeeded", "2026-10-20T00:01:00.000Z", { planRunId: UPDATE_PLAN }) };
      const configPlan = {
        ...lifecycleRun(CONFIG_PLAN, "plan", "succeeded", "2026-10-20T00:02:00.000Z"),
        summary: { add: 0, change: 1, destroy: 0 }, policyStatus: "pass",
        planResources: [{ address: "cloudflare_workers_script.app", type: "cloudflare_workers_script", actions: ["update"] }],
      };
      const notApplicableCost = (runId: string) => ({ cost: { runId, billingMode: "disabled", estimatedUsdMicros: 0, ratingStatus: "not_applicable", blocked: false, reasons: [] } });

      await page.route("**/api/v1/**", async (route) => {
        const request = route.request();
        const url = new URL(request.url());
        const path = url.pathname;
        if (shouldRecordControlPlaneMutation(mode, origin, request.url(), request.method())) {
          seenMutations.push(`${request.method()} ${path}`);
        }
        if (path === `/api/v1/capsules/${CAPSULE_ID}`) {
          if (request.method() === "PATCH") autoUpdate = (request.postDataJSON() as { autoUpdate: boolean }).autoUpdate;
          return route.fulfill({ json: { capsule: capsule(), installConfigReAdoption: {
            authorityGuard: changedConfiguration ? latestGuard : AUTHORITY_GUARD,
          } } });
        }
        if (path === `/api/v1/capsules/${CAPSULE_ID}/app`) {
          const screen = (id: string, title: string, url: string) => ({ interfaceId: `if_${id}`, name: `app.${id}`, title, url });
          return route.fulfill({ json: { app: appView(CAPSULE_ID, "internal-office-deployment", {
            displayName: { ja: PORTABLE_EXPECTATIONS.appName, en: PORTABLE_EXPECTATIONS.appName },
            screens: multipleSurfaces
              // The server returns every screen in its declared order.
              ? [screen("control", "Control panel", "https://apps.example.test/control"), screen("documentation", "Documentation", "https://apps.example.test/documentation")]
              : [screen("launcher", PORTABLE_EXPECTATIONS.appName, PORTABLE_EXPECTATIONS.appUrl)],
            version: {
              repository: { url: "https://github.com/example/repository-office.git", defaultRef: "main" },
              current: { sourceSnapshotId: adopted().sourceSnapshotId, ref: "main", path: ".", commit: adopted().resolvedCommit },
              ...(stale && !updateApplied ? { latest: { sourceSnapshotId: "snap_main_new", ref: "main", commit: NEW_COMMIT, fetchedAt: "2026-10-19T00:00:00.000Z" } } : {}),
              updateAvailable: stale && !updateApplied, stale: stale && !updateApplied, autoUpdate,
            },
            ...(failedLatest
              ? {
                  state: "needs_attention", primaryAction: "retry",
                  problems: [{ code: "run_failed", severity: "error", runId: "run_failed_apply", runType: "apply", errorCode: "apply_failed" }],
                }
              : {}),
          }) } });
        }
        if (path === `/api/v1/capsules/${CAPSULE_ID}/runs`) {
          historyQueries.push(url.search);
          return route.fulfill({ json: runPage(runs()) });
        }
        if (path === `/api/v1/capsules/${CAPSULE_ID}/state-versions`) return route.fulfill({ json: { stateVersions: stateVersions() } });
        if (path === `/api/v1/capsules/${CAPSULE_ID}/current-resource-inventory`) {
          return route.fulfill({ json: { inventory: {
            kind: "takosumi.capsule-current-resource-inventory@v1", capsuleId: CAPSULE_ID, workspaceId: "ws_alpha",
            environment: "production", stateVersionId: "sv_2", generation: 2, applyRunId: "run_settings_apply",
            planRunId: "run_settings_plan", recordedAt: "2026-10-10T00:05:00.000Z", availability: "recorded",
            resources: [
              { address: "cloudflare_workers_script.app", type: "cloudflare_workers_script", providerSource: CLOUDFLARE },
              { address: "cloudflare_d1_database.data", type: "cloudflare_d1_database", providerSource: CLOUDFLARE },
              { address: "cloudflare_d1_database.cache", type: "cloudflare_d1_database", providerSource: CLOUDFLARE },
            ],
          } } });
        }
        if (path === configPath(INSTALL_CONFIG_ID) || path === configPath(latestConfigId)) {
          if (configReadUnavailable) return route.fulfill({ status: 503, json: { error: { code: "unavailable" } } });
          const external = path === configPath(latestConfigId);
          return route.fulfill({ json: { installConfig: {
            id: external ? latestConfigId : INSTALL_CONFIG_ID, workspaceId: "ws_alpha", name: PORTABLE_EXPECTATIONS.appName,
            sourceSelector: { kind: "git", url: "https://github.com/example/repository-office.git", ref: "main", path: "." },
            policy: {}, variableMapping: { region: external ? "server-latest" : "initial", multiplier: 1 },
            variablePresentation: [
              { name: "region", type: "string", required: true, label: { ja: "リージョン", en: "Region" } },
              { name: "multiplier", type: "number", required: true, label: { ja: "倍率", en: "Multiplier" } },
            ],
            outputAllowlist: {}, interfaceBlueprints: [],
            createdAt: "2026-10-01T00:00:00.000Z", updatedAt: "2026-10-01T00:00:00.000Z",
          } } });
        }
        if (path === bindingsPath) {
          if (bindingsReadUnavailable) return route.fulfill({ status: 503, json: { error: { code: "unavailable" } } });
          return route.fulfill({ json: { providerBindingSet: {
            id: "pbs_app_page_e2e", workspaceId: "ws_alpha", capsuleId: CAPSULE_ID, environment: "production",
            bindings: [{ provider: CLOUDFLARE, moduleLocalName: "cloudflare", connectionId: "pc_cloudflare_direct" }],
            createdAt: "2026-10-01T00:00:00.000Z", updatedAt: "2026-10-01T00:00:00.000Z",
          } } });
        }
        if (path === "/api/v1/connections") return route.fulfill({ json: { connections: PORTABLE_CLOUDFLARE_PROVIDER_CONNECTIONS } });
        if (path === "/api/v1/provider-connections") return route.fulfill({ json: { providerConnections: PORTABLE_CLOUDFLARE_PROVIDER_CONNECTIONS } });
        if (path === `/api/v1/capsules/${CAPSULE_ID}/usage-summary`) {
          return route.fulfill({ json: { summary: { capsuleId: CAPSULE_ID, usdMicros: 1_230_000, eventCount: 5, ratedEventCount: 5, unratedEventCount: 0 } } });
        }
        if (path === "/api/v1/sources" && request.method() === "GET") {
          return route.fulfill({ json: { sources: [{
            id: SOURCE_ID, workspaceId: "ws_alpha", name: PORTABLE_EXPECTATIONS.appName,
            url: "https://github.com/example/repository-office.git", defaultRef: "main", defaultPath: ".",
            status: "active", autoSync: true, createdAt: "2026-10-01T00:00:00.000Z", updatedAt: "2026-10-01T00:00:00.000Z",
          }] } });
        }
        if (path === `/api/v1/sources/${SOURCE_ID}/snapshots`) {
          return route.fulfill({ json: { snapshots: [
            snapshot("snap_main_1", PORTABLE_SOURCE_COMMIT, "2026-10-01T00:00:00.000Z"),
            ...(stale || updateApplied ? [snapshot("snap_main_new", NEW_COMMIT, "2026-10-19T00:00:00.000Z")] : []),
          ] } });
        }
        if (path === `/api/v1/capsules/${CAPSULE_ID}/revision-plans` && request.method() === "POST") {
          revisionPlanBodies.push(request.postDataJSON());
          return route.fulfill({ status: 201, json: {
            revisionPlan: { id: "grp_update_e2e", operation: "revision", phase: "review_ready", generation: 1, capsuleId: CAPSULE_ID, planRunId: UPDATE_PLAN },
            nextAction: "review_run",
            links: { self: "/api/v1/revision-plans/grp_update_e2e", run: `/api/v1/runs/${UPDATE_PLAN}` },
          } });
        }
        if (path === `/api/v1/capsules/${CAPSULE_ID}/configuration-plans` && request.method() === "POST") {
          configurationPlanBodies.push(request.postDataJSON());
          return route.fulfill({ status: 201, json: {
            capsule: capsule(),
            configurationPlan: { replayed: false, previousInstallConfigId: capsule().installConfigId, targetInstallConfigId: "cfg_configuration_e2e", sourceSnapshotId: "snap_main_1", planRunId: CONFIG_PLAN },
            links: { run: `/api/v1/runs/${CONFIG_PLAN}` },
          } });
        }
        if (path === `/api/v1/runs/${UPDATE_PLAN}/apply` && request.method() === "POST") {
          updateApplied = true;
          return route.fulfill({ status: 201, json: { run: updateApply } });
        }
        for (const run of [updatePlan, updateApply, configPlan, failedApply, failedSettingsPlan]) {
          if (path === `/api/v1/runs/${run.id}`) return route.fulfill({ json: { run } });
          if (path === `/api/v1/runs/${run.id}/cost`) return route.fulfill({ json: notApplicableCost(run.id) });
          if (path === `/api/v1/runs/${run.id}/logs`) return route.fulfill({ json: { diagnostics: [], auditEvents: [] } });
          if (path === `/api/v1/runs/${run.id}/stream`) return route.fulfill({ status: 200, contentType: "text/event-stream", body: "" });
        }
        return route.fallback();
      });

      await page.setViewportSize({ width: 1440, height: 900 });
      // An old app URL lands on the canonical page.
      await page.goto(`/workloads/${CAPSULE_ID}`, { waitUntil: "domcontentloaded" });
      await expect(page).toHaveURL(new RegExp(`/apps/${CAPSULE_ID}$`, "u"));
      const app = page.getByTestId("app-page");
      const header = page.getByTestId("app-header");
      await expect(header.getByRole("heading", { level: 1 })).toHaveText(PORTABLE_EXPECTATIONS.appName);
      await expect(page.getByTestId("app-state-sentence")).toHaveCount(0);
      await expect(app).toHaveAttribute("data-app-state", "installed");
      const open = header.getByRole("link", { name: "Open", exact: true });
      await expect(open).toHaveAttribute("href", PORTABLE_EXPECTATIONS.appUrl);
      await expect(open).toHaveAttribute("target", "_blank");
      await expect(open).toHaveAttribute("rel", "noreferrer noopener");
      await expect(app.getByTestId("app-problems")).toHaveCount(0);
      await expect(appOverviewRow(page, "history")).toBeVisible();
      await expect(app.getByTestId("app-version")).toHaveCount(0);
      await expect(app.getByTestId("app-history")).toHaveCount(0);
      // The ready overview does not prefetch the separate management panes.
      await capture(page, "app-page-healthy");
      expect(detailReads).toEqual([]);

      await openAppPane(page, "danger");
      await expect(app.getByTestId("app-uninstall").getByRole("button", { name: "Schedule removal in 7 days" })).toBeVisible();
      await expect(app.getByTestId("app-uninstall")).not.toContainText("Team Wiki");
      await showAppOverview(page);
      await expect(appOverviewRow(page, "danger")).toBeFocused();

      await openAppPane(page, "links");
      await expect(app.getByTestId("app-linked")).toContainText("No apps are linked.");
      await showAppOverview(page);

      await openAppPane(page, "created");
      // What it created: per cloud, readable names and counts, never raw addresses.
      const created = app.getByTestId("app-created");
      await expect(created.locator('[data-provider="cloudflare"]')).toContainText("Cloudflare");
      await expect(created).toContainText("Workers Script");
      await expect(created).toContainText("D1 Database");
      await expect(created).toContainText("×2");
      await expect(created).toContainText("Through Cloudflare (direct)");
      await expect(created).not.toContainText("cloudflare_workers_script");
      await expect(created).not.toContainText("run_settings");
      await expect(app.getByTestId("app-cost")).toContainText("$1.23");
      expect(detailReads).toContain("current-resource-inventory");
      expect(detailReads).not.toContain("runs");
      await showAppOverview(page);
      await openAppPane(page, "connections");
      const settings = app.getByTestId("app-settings");
      const reviewSettings = settings.getByRole("button", { name: "Review", exact: true });
      const retryReads = settings.getByRole("button", { name: "Retry", exact: true });
      const configReadError = settings.locator('[data-settings-read-error="config"]');
      // Connections cannot review against settings it could not read.
      await expect(configReadError).toBeVisible();
      await expect(reviewSettings).toBeDisabled();
      configReadUnavailable = false;
      await retryReads.click();
      await expect(configReadError).toHaveCount(0);
      // One connection row per provider; no alias inputs or screen JSON editor.
      const connectionRow = app.getByTestId("app-connection-row");
      const connection = connectionRow.locator("select");
      await expect(connectionRow).toHaveCount(1);
      await expect(connectionRow).toContainText("Cloudflare");
      await expect(connection).toHaveValue("pc_cloudflare_direct");
      await showAppOverview(page);
      await openAppPane(page, "settings");
      await expect(app.getByTestId("app-settings").getByRole("textbox", { name: /^Region/u })).toHaveValue("initial");
      await expect(app.getByTestId("app-settings").locator("textarea")).toHaveCount(0);
      await showAppOverview(page);

      // History is the app's own lifecycle Runs; each event opens its run.
      await openAppPane(page, "history");
      await expect.poll(() => historyQueries.length).toBeGreaterThan(0);
      expect(new URLSearchParams(historyQueries[0]).getAll("type").sort()).toEqual(["apply", "destroy_apply", "destroy_plan", "plan", "state_recovery"]);
      const history = app.getByTestId("app-history-list");
      await expect(history.locator("li").first()).toContainText("Changed settings");
      await expect(history.locator("li").last()).toContainText("Installed");
      await expect(history.locator("li").last()).toContainText("main · 0123456");
      await expect(history.locator("li").first().getByRole("link", { name: /Details/u })).toHaveAttribute("href", "/runs/run_settings_apply");
      await app.getByTestId("app-history").screenshot({ path: test.info().outputPath("app-history-desktop.png") });
      await page.setViewportSize({ width: 390, height: 844 });
      await app.getByTestId("app-history").screenshot({ path: test.info().outputPath("app-history-mobile.png") });
      await page.setViewportSize({ width: 1440, height: 900 });

      await showAppOverview(page);
      await openAppPane(page, "version");
      await expect(app.getByTestId("app-current-version")).toHaveText("main · 0123456");
      await showAppOverview(page);
      await expect(app.getByTestId("app-version")).not.toBeVisible();

      // Several screens: the declared primary opens from the button, every
      // other screen from its menu.
      multipleSurfaces = true;
      await page.reload({ waitUntil: "domcontentloaded" });
      const primary = header.getByRole("link", { name: /^Open\b.*Control panel/u });
      await expect(primary).toHaveAttribute("href", "https://apps.example.test/control");
      await header.getByRole("button", { name: "Other screens" }).click();
      await expect(header.getByRole("menuitem", { name: "Documentation" })).toHaveAttribute("href", "https://apps.example.test/documentation");
      await page.keyboard.press("Escape");
      await expect(header.getByRole("menuitem")).toHaveCount(0);
      for (const width of [320, 375, 414, 768]) {
        await page.setViewportSize({ width, height: 844 });
        await expect(primary).toBeVisible();
        await expectNoHorizontalOverflow(page, `app page with several screens at ${width}px`);
        const settingsRow = app.getByTestId("app-management").locator('[data-app-section-link="settings"]');
        expect((await settingsRow.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      }
      await page.setViewportSize({ width: 1440, height: 900 });
      multipleSurfaces = false;

      // Automatic updates are a plain switch.
      await openAppPane(page, "version");
      const [autoUpdateResponse] = await Promise.all([
        page.waitForResponse((response) =>
          response.url() === `${origin}/api/v1/capsules/${CAPSULE_ID}` &&
          response.request().method() === "PATCH",
        ),
        app.getByRole("checkbox", { name: "Update automatically when a newer version is found" }).click(),
      ]);
      expect(autoUpdateResponse.status()).toBe(200);
      expect(await autoUpdateResponse.finished()).toBeNull();
      await expect.poll(() => autoUpdate).toBe(true);
      await expect(app.getByRole("checkbox", { name: "Update automatically when a newer version is found" })).toBeChecked();

      // A newer version: reviewed in place, applied only by Allow and update.
      stale = true;
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(app).toHaveAttribute("data-app-section", "version");
      const versionSection = app.getByTestId("app-version");
      await expect(versionSection.getByTestId("app-update")).toContainText("A newer version is available");
      await expect(versionSection.getByTestId("app-new-version")).toHaveText("main · fedcba9");
      await showAppOverview(page);
      await openAppPane(page, "connections");
      await connection.selectOption("pc_takosumi_cloud");
      await showAppOverview(page);
      await openAppPane(page, "version");
      await expect(connection).not.toBeVisible();
      await versionSection.getByRole("button", { name: "Update", exact: true }).click();
      await expect.poll(() => revisionPlanBodies).toEqual([{ ref: "main" }]);
      const review = versionSection.getByTestId("app-review");
      await expect(review.getByRole("heading", { name: "What the update changes" })).toBeVisible();
      await expect(review.getByTestId("install-plan-resources")).toContainText("Cloudflare R2 Bucket");
      await expect(review.getByTestId("install-plan-cost")).toContainText("No estimate. Cloud usage charges may apply.");
      await expect(page).toHaveURL(new RegExp(`/apps/${CAPSULE_ID}#version$`, "u"));
      await capture(page, "app-update-review");
      // A clean Plan waits for consent: no Apply across Run poll intervals.
      const mutationsBeforeApprovalWindow = [...seenMutations];
      await page.clock.runFor(3_500);
      expect(seenMutations).toEqual(mutationsBeforeApprovalWindow);
      expect(seenMutations.filter((entry) => entry.endsWith("/apply"))).toEqual([]);
      await expect(review.getByRole("button", { name: "Allow and update", exact: true })).toBeEnabled();
      // Completing the update refetches bindings while its unchanged settings draft is hidden.
      const rereadBindings = page.waitForResponse((response) =>
        new URL(response.url()).pathname === bindingsPath && response.ok());
      await review.getByRole("button", { name: "Allow and update", exact: true }).click();
      await rereadBindings;
      await expect(versionSection.getByRole("status").filter({ hasText: "Updated." })).toBeVisible({ timeout: 15_000 });
      await expect(versionSection.getByTestId("app-review")).toHaveCount(0);
      await expect(app.getByTestId("app-current-version")).toHaveText("main · fedcba9");
      await showAppOverview(page);
      await openAppPane(page, "connections");
      await expect(connection).toBeEnabled();
      await expect(connection).toHaveValue("pc_takosumi_cloud");
      await expect(reviewSettings).toBeEnabled();

      // A later context read returns a different saved config and authority receipt.
      await showAppOverview(page);
      await openAppPane(page, "version");
      changedConfiguration = true;
      const readLatest = page.waitForResponse((response) =>
        new URL(response.url()).pathname === configPath(latestConfigId) && response.ok());
      await versionSection.getByRole("checkbox", { name: "Update automatically when a newer version is found" }).click();
      await readLatest;
      await expect(versionSection.getByRole("checkbox", { name: "Update automatically when a newer version is found" })).not.toBeChecked();
      await showAppOverview(page);
      await openAppPane(page, "connections");
      const conflict = settings.getByTestId("app-settings-draft-conflict");
      await expect(conflict.getByRole("alert")).toBeVisible();
      await expect(connection).toHaveValue("pc_takosumi_cloud");
      await expect(reviewSettings).toBeDisabled();
      expect(configurationPlanBodies).toEqual([]);
      await conflict.getByRole("button", { name: "Discard edits and reload", exact: true }).click();
      await expect(conflict).toHaveCount(0);
      await expect(connection).toHaveValue("pc_cloudflare_direct");

      await showAppOverview(page);
      await openAppPane(page, "history");
      await expect(history.locator("li").first()).toContainText("Updated");
      await expect(history.locator("li").first()).toContainText("main · fedcba9");
      await expect(page.getByTestId("app-state-sentence")).toHaveCount(0);

      // Settings: values and connections, reviewed in place.
      await showAppOverview(page);
      await openAppPane(page, "settings");
      const region = settings.getByRole("textbox", { name: /^Region/u });
      await expect(region).toHaveValue("server-latest");
      await region.fill("edited");

      // Same-app pane navigation, including browser history, keeps the draft.
      await showAppOverview(page);
      await openAppPane(page, "connections");
      await page.goBack();
      await expect(app).toHaveAttribute("data-app-section", "overview");
      await page.goBack();
      await expect(app).toHaveAttribute("data-app-section", "settings");
      await expect(region).toHaveValue("edited");
      await page.goForward();
      await expect(app).toHaveAttribute("data-app-section", "overview");
      await page.goForward();
      await expect(app).toHaveAttribute("data-app-section", "connections");
      await showAppOverview(page);
      await openAppPane(page, "settings");
      await expect(region).toHaveValue("edited");
      const discardDialog = page.getByRole("dialog");
      await expect(discardDialog).toHaveCount(0);
      expect(configurationPlanBodies).toEqual([]);

      // Leaving the app still asks before losing the draft.
      await page.locator(".sidebar").getByRole("link", { name: "Home", exact: true }).click();
      await expect(discardDialog).toContainText("Discard your changes?");
      await discardDialog.getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(page).toHaveURL(new RegExp(`/apps/${CAPSULE_ID}#settings$`, "u"));
      await expect(region).toHaveValue("edited");

      // A valid fractional input still goes into the one Plan from Connections.
      const multiplier = settings.getByRole("spinbutton", { name: /^Multiplier/u });
      await multiplier.fill("0.5");
      expect(await multiplier.evaluate((input) => (input as HTMLInputElement).validity.valid)).toBe(true);
      await showAppOverview(page);
      await openAppPane(page, "connections");
      await expect(region).not.toBeVisible();
      await reviewSettings.click();
      await expect.poll(() => configurationPlanBodies.length).toBe(1);
      expect(configurationPlanBodies).toEqual([{
        variablePatch: { set: { region: "edited", multiplier: 0.5 }, remove: [] },
        providerBindings: [{ provider: CLOUDFLARE, moduleLocalName: "cloudflare", connectionId: "pc_cloudflare_direct" }],
        interfaceBlueprints: [],
        expected: { authorityGuard: latestGuard },
      }]);
      const settingsReview = settings.getByTestId("app-review");
      await expect(settingsReview.getByRole("heading", { name: "What this changes" })).toBeVisible();
      await expect(settingsReview.getByRole("button", { name: "Allow and apply", exact: true })).toBeVisible();
      await expect(page).toHaveURL(new RegExp(`/apps/${CAPSULE_ID}#connections$`, "u"));
      await settings.scrollIntoViewIfNeeded();
      await capture(page, "app-settings-review");
      await settingsReview.getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(settings.getByTestId("app-review")).toHaveCount(0);
      // Cancelled, so the form shows what the app runs, not the unapplied edit.
      await showAppOverview(page);
      await openAppPane(page, "settings");
      await expect(region).toHaveValue("server-latest");
      await expect(multiplier).toHaveValue("1");
      await expect(reviewSettings).toBeDisabled();

      // Settings cannot review while its hidden Connections read has failed.
      bindingsReadUnavailable = true;
      await page.reload({ waitUntil: "domcontentloaded" });
      const bindingsReadError = settings.locator('[data-settings-read-error="bindings"]');
      await expect(bindingsReadError).toBeVisible();
      await expect(reviewSettings).toBeDisabled();
      bindingsReadUnavailable = false;
      await retryReads.click();
      await expect(bindingsReadError).toHaveCount(0);
      await showAppOverview(page);
      await openAppPane(page, "connections");
      await expect(connection).toBeEnabled();
      await expect(connection).toHaveValue("pc_cloudflare_direct");

      // A problem appears on the app it belongs to; the server's one primary
      // action is the header's button, the card says what happened.
      await showAppOverview(page);
      failedLatest = true;
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(app).toHaveAttribute("data-app-state", "needs_attention");
      const problem = app.getByTestId("app-problems").locator('[data-problem="run_failed"]');
      await expect(problem).toContainText("The last change couldn't be applied");
      await expect(header.getByRole("button", { name: "Review again", exact: true })).toBeVisible();
      await expect(problem.getByRole("button", { name: "Review again", exact: true })).toHaveCount(0);
      // The screen the server still lists stays openable beside the primary action.
      await expect(header.getByRole("link", { name: "Open", exact: true })).toHaveAttribute("href", PORTABLE_EXPECTATIONS.appUrl);
      await expect(problem.getByRole("link", { name: "See reason and logs" })).toHaveAttribute("href", "/runs/run_failed_apply");
      await expect(page.getByTestId("app-state-sentence")).toContainText("Something needs your attention");
      await capture(page, "app-page-needs-attention");
      failedLatest = false;

      // Old tab links open their detail view at its canonical fragment.
      for (const [from, section, testId] of [
        [`/workloads/${CAPSULE_ID}/danger`, "danger", "app-uninstall"],
        [`/workloads/${CAPSULE_ID}/settings`, "settings", "app-settings"],
        [`/capsules/${CAPSULE_ID}/history`, "history", "app-history"],
      ] as const) {
        await page.goto(from, { waitUntil: "domcontentloaded" });
        await expect(page, from).toHaveURL(new RegExp(`/apps/${CAPSULE_ID}#${section}$`, "u"));
        await expect(app.getByTestId(testId)).toBeInViewport();
      }
      for (const from of [`/services/${CAPSULE_ID}`, `/apps/${CAPSULE_ID}/overview`, `/new?capsule=${CAPSULE_ID}`]) {
        await page.goto(from, { waitUntil: "domcontentloaded" });
        await expect(page, from).toHaveURL(new RegExp(`/apps/${CAPSULE_ID}$`, "u"));
        await expect(header.getByRole("heading", { level: 1 })).toHaveText(PORTABLE_EXPECTATIONS.appName);
      }
      // The same fragment opens from the overview with the keyboard.
      const historyLink = appOverviewRow(page, "history");
      await historyLink.focus();
      await page.keyboard.press("Enter");
      await expect(page).toHaveURL(new RegExp(`/apps/${CAPSULE_ID}#history$`, "u"));
      await expect(app.getByTestId("app-history")).toBeInViewport();
      await showAppOverview(page);
      await expect(historyLink).toBeFocused();

      expect(seenMutations).toEqual([
        `PATCH /api/v1/capsules/${CAPSULE_ID}`,
        `POST /api/v1/capsules/${CAPSULE_ID}/revision-plans`,
        `POST /api/v1/runs/${UPDATE_PLAN}/apply`,
        `PATCH /api/v1/capsules/${CAPSULE_ID}`,
        `POST /api/v1/capsules/${CAPSULE_ID}/configuration-plans`,
      ]);
      expect(errors).toEqual([]);
      expect(traffic.failures.map(({ kind, url, status }) => ({ kind, path: new URL(url).pathname, status }))).toEqual([
        { kind: "response", path: configPath(INSTALL_CONFIG_ID), status: 503 },
        { kind: "response", path: bindingsPath, status: 503 },
      ]);
    });

    for (const stale of [false, true]) test(stale
      ? "an embedded stale Update closes and creates a fresh review on request"
      : "an embedded Update recovers its accepted Apply after a lost response without another mutation", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      const errors = pageErrors(page);
      const now = "2026-11-17T00:00:00.000Z";
      const planId = "plan_embedded_update";
      const applyId = "apply_embedded_update";
      const plan = {
        ...lifecycleRun(planId, "plan", "succeeded", now),
        capsuleId: CAPSULE_ID, baseStateGeneration: 1, summary: { add: 0, change: 1, destroy: 0 }, policyStatus: "pass",
        planResources: [{ address: "fixture_resource.embedded", type: "fixture_resource", actions: ["update"] }],
      };
      const apply = { ...lifecycleRun(applyId, "apply", "failed", now), capsuleId: CAPSULE_ID, planRunId: planId };
      const freshPlan = { ...plan, id: "plan_embedded_update_fresh", baseStateGeneration: 2 };
      let attempts = 0, effects = 0, historyReads = 0, applyReads = 0;
      let afterRefusalReads = 0;
      const revisionKeys: (string | undefined)[] = [];
      const held: { release?: () => Promise<void> } = {};
      const mutations: string[] = [];
      await page.route("**/api/v1/**", async (route) => {
        const request = route.request(), url = new URL(request.url()), path = url.pathname;
        if (request.method() !== "GET") mutations.push(`${request.method()} ${path}`);
        if (stale && attempts > 0 && path === `/api/v1/capsules/${CAPSULE_ID}/app`) afterRefusalReads += 1;
        if (path === `/api/v1/capsules/${CAPSULE_ID}/app`) return route.fulfill({ json: { app: appView(CAPSULE_ID, "Repository Office", {
          primaryAction: "view_resources",
          version: { current: { sourceSnapshotId: "snap_embedded", ref: "main", path: ".", commit: PORTABLE_SOURCE_COMMIT }, updateAvailable: false, stale: false, autoUpdate: false },
        }) } });
        if (path === `/api/v1/capsules/${CAPSULE_ID}/revision-plans` && request.method() === "POST") {
          const current = stale && attempts > 0 ? freshPlan : plan;
          const revisionId = current === freshPlan ? "revision_embedded_fresh" : "revision_embedded";
          revisionKeys.push(request.headers()["idempotency-key"]);
          return route.fulfill({ status: 201, json: { revisionPlan: { id: revisionId, phase: "review_ready", generation: 1, planRunId: current.id }, nextAction: "review_run", links: { self: `/api/v1/revision-plans/${revisionId}` } } });
        }
        if (path === `/api/v1/runs/${planId}/apply` && request.method() === "POST") {
          attempts += 1;
          if (stale) return route.fulfill({ status: 409, json: { error: {
            code: "failed_precondition", details: { reason: "state_version_mismatch" },
          } } });
          if (effects === 0) effects += 1;
          return route.abort("failed");
        }
        if (path === `/api/v1/capsules/${CAPSULE_ID}/runs`) {
          if (effects === 1 && url.searchParams.getAll("type").join() === "apply" &&
            url.searchParams.get("planRunId") === planId) {
            historyReads += 1;
            return route.fulfill({ json: { runs: [apply] } });
          }
          return route.fulfill({ json: { runs: [] } });
        }
        if (path === `/api/v1/runs/${planId}`) return route.fulfill({ json: { run: plan } });
        if (stale && path === `/api/v1/runs/${freshPlan.id}`) return route.fulfill({ json: { run: freshPlan } });
        if (path === `/api/v1/runs/${applyId}`) {
          applyReads += 1;
          // The recovery authorizes the exact Run first; hold the separate
          // in-place resource read after that identity has been accepted.
          if (applyReads === 1) return route.fulfill({ json: { run: apply } });
          await new Promise<void>((resolve) => {
            held.release = async () => { await route.fulfill({ json: { run: apply } }); resolve(); };
          });
          return;
        }
        if (path === `/api/v1/runs/${planId}/cost`) return route.fulfill({ json: { cost: { runId: planId, billingMode: "disabled", estimatedUsdMicros: 0, ratingStatus: "not_applicable", blocked: false, reasons: [] } } });
        if (path.endsWith("/stream") && path.startsWith("/api/v1/runs/")) return route.fulfill({ contentType: "text/event-stream", body: "" });
        if (path.endsWith("/logs") && path.startsWith("/api/v1/runs/")) return route.fulfill({ json: { diagnostics: [], auditEvents: [] } });
        return route.fallback();
      });
      await page.goto(`/apps/${CAPSULE_ID}`, { waitUntil: "domcontentloaded" });
      await expect(page.getByTestId("app-page")).toHaveAttribute("data-app-state", "installed");
      await expect(page.getByTestId("app-state-sentence")).toHaveCount(0);
      await openAppPane(page, "version");
      const version = page.getByTestId("app-version");
      await version.getByRole("button", { name: "Check for updates", exact: true }).click();
      const review = version.getByTestId("app-review");
      await review.getByRole("button", { name: "Allow and update", exact: true }).click();
      if (stale) {
        const alert = review.getByRole("alert").filter({ hasText: "Another change was applied first. Review again before applying." });
        await expect(alert).toBeVisible();
        await expect(review.getByRole("button", { name: "Allow and update", exact: true })).toHaveCount(0);
        const readsBeforeClose = afterRefusalReads;
        await alert.getByRole("button", { name: "Close", exact: true }).click();
        await expect(review).toHaveCount(0);
        await expect.poll(() => afterRefusalReads).toBeGreaterThan(readsBeforeClose);
        expect(mutations).toEqual([
          `POST /api/v1/capsules/${CAPSULE_ID}/revision-plans`,
          `POST /api/v1/runs/${planId}/apply`,
        ]);
        await version.getByRole("button", { name: "Check for updates", exact: true }).click();
        await expect(review.locator(`a[href="/runs/${freshPlan.id}"]`).first()).toBeVisible();
        await expect(review.getByRole("button", { name: "Allow and update", exact: true })).toBeEnabled();
        expect(revisionKeys).toHaveLength(2);
        expect(revisionKeys.every(Boolean)).toBe(true);
        expect(revisionKeys[1]).not.toBe(revisionKeys[0]);
        expect(mutations).toEqual([
          `POST /api/v1/capsules/${CAPSULE_ID}/revision-plans`,
          `POST /api/v1/runs/${planId}/apply`,
          `POST /api/v1/capsules/${CAPSULE_ID}/revision-plans`,
        ]);
        expect(errors).toEqual([]);
        return;
      }
      await expect.poll(() => attempts).toBe(1);
      await expect.poll(() => historyReads).toBe(1);
      await expect.poll(() => applyReads).toBe(2);
      await expect(review.getByRole("button", { name: "Allow and update", exact: true })).toHaveCount(0);
      await expect(review.getByRole("button", { name: "Cancel", exact: true })).toHaveCount(0);
      await held.release?.();
      await expect(review).toContainText("The update couldn't finish");
      await expect(review.locator(`a[href="/runs/${applyId}"]`)).toBeVisible();
      expect(effects).toBe(1);
      expect(mutations).toEqual([
        `POST /api/v1/capsules/${CAPSULE_ID}/revision-plans`,
        `POST /api/v1/runs/${planId}/apply`,
      ]);
      await expect(page).toHaveURL(new RegExp(`/apps/${CAPSULE_ID}#version$`, "u"));
      expect(errors).toEqual([]);
    });

    for (const action of ["update", "retireUpdate", "reloadUpdate", "rollback", "rollbackDeadline", "rollbackReadback"] as const) test({
      update: "a lost Update response reads the same app once and recovers only its existing review",
      retireUpdate: "leaving a version check lets the user continue its accepted request from the app",
      reloadUpdate: "a lost revision create response keeps the same request after reload",
      rollback: "a lost rollback response recovers the same review from history after reload",
      rollbackDeadline: "a stalled rollback response body respects the deadline and preserves the decision",
      rollbackReadback: "an uncertain rollback with two interrupted app reads recovers its saved Plan",
    }[action], async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      const errors = pageErrors(page);
      const now = "2026-10-01T00:00:00.000Z";
      const retireUpdate = action === "retireUpdate";
      const rollbackDeadline = action === "rollbackDeadline";
      const rollbackReadback = action === "rollbackReadback";
      const rollback = action === "rollback" || rollbackDeadline || rollbackReadback;
      const reloadUpdate = action === "reloadUpdate";
      if (rollbackDeadline) {
        await page.clock.install();
        await page.addInitScript(() => {
          const request = window.fetch.bind(window);
          window.fetch = async (...args) => {
            const response = await request(...args);
            if (!response.headers.has("x-fixture-stalled-rollback-body")) return response;
            document.documentElement.dataset.rollbackAckBody = "stalled";
            return new Response(new ReadableStream(), { status: response.status, headers: response.headers });
          };
        });
      }
      const previousState = "sv_lost_response_previous";
      const currentState = "sv_lost_response_current";
      const actionPath = rollback ? `/api/v1/state-versions/${previousState}/rollback-plan` : `/api/v1/capsules/${CAPSULE_ID}/revision-plans`;
      const actionName = rollback ? "Go back to this version" : "Check for updates";
      const resourceName = rollback ? "existing_rollback" : "existing_update";
      const planId = `run_${action}_response_lost`;
      const plan = {
        ...lifecycleRun(planId, "plan", "succeeded", now),
        capsuleId: CAPSULE_ID, baseStateGeneration: 1,
        origin: rollback ? { kind: "rollback", stateVersionId: previousState } : { kind: "revision", ref: "main" },
        summary: { add: 0, change: 1, destroy: 0 }, policyStatus: "pass",
        planResources: [{ address: `cloudflare_workers_script.${resourceName}`, type: "cloudflare_workers_script", actions: ["update"] }],
      };
      let acceptUpdate = true;
      let definiteRejection = false;
      let rollbackSaveTimeout = false;
      let stalledRollbackStatus: 201 | 403 | 409 | undefined;
      let truncatedRollbackStatus: 201 | 409 | undefined;
      let holdReadback = false;
      let releaseReadback: (() => Promise<void>) | undefined;
      let committed = false;
      let releaseCreation: (() => Promise<void>) | undefined;
      const revisionId = "grp_retired_version_check";
      const revision = { id: revisionId, capsuleId: CAPSULE_ID, revision: { targetRef: "main" } };
      let submitted = false;
      let appReadsAfterSubmit = 0;
      const mutations: string[] = [];
      const appReadIds: string[] = [];
      const requestKeys: (string | undefined)[] = [];
      await page.route("**/api/v1/**", async (route) => {
        const request = route.request();
        const path = new URL(request.url()).pathname;
        if (["POST", "PUT", "PATCH", "DELETE"].includes(request.method())) {
          mutations.push(`${request.method()} ${path}`);
        }
        if (path.endsWith("/app") && path.startsWith("/api/v1/capsules/")) {
          appReadIds.push(path);
        }
        if (path === `/api/v1/capsules/${CAPSULE_ID}/app`) {
          if (submitted) appReadsAfterSubmit += 1;
          if (rollbackReadback && submitted && appReadsAfterSubmit <= 2) {
            return appReadsAfterSubmit === 1
              ? route.fulfill({ status: 503, json: { error: "fixture_unavailable" } })
              : route.fulfill({ contentType: "application/json", body: "{" });
          }
          if (submitted && holdReadback) {
            return await new Promise<void>((resolve) => {
              releaseReadback = async () => { await route.abort("failed"); resolve(); };
            });
          }
          return route.fulfill({ json: { app: appView(CAPSULE_ID, "Repository Office", {
            primaryAction: committed && !rollback ? "review" : retireUpdate && submitted ? "none" : "view_resources",
            ...(retireUpdate && submitted && !committed ? { state: "updating" } : {}),
            version: {
              current: { sourceSnapshotId: "snap_update_response", ref: "main", path: ".", commit: PORTABLE_SOURCE_COMMIT },
              updateAvailable: false, stale: false, autoUpdate: false,
            },
            progress: committed
              ? { revisionPreparing: false, review: { runId: planId, runType: "plan" } }
              : {
                revisionPreparing: retireUpdate && submitted,
                ...(retireUpdate && submitted ? { revisionPlanId: revisionId } : {}),
              },
          }) } });
        }
        if ((rollback || reloadUpdate) && path === `/api/v1/capsules/${CAPSULE_ID}`) {
          return route.fulfill({ json: {
            capsule: { ...PORTABLE_CAPSULES.ws_alpha[0], currentStateVersionId: currentState, currentStateGeneration: 2 },
            installConfigReAdoption: { authorityGuard: `sha256:${"a".repeat(64)}` },
          } });
        }
        if (rollback && path === `/api/v1/capsules/${CAPSULE_ID}/state-versions`) {
          return route.fulfill({ json: { stateVersions: [{
            id: previousState, capsuleId: CAPSULE_ID, workspaceId: "ws_alpha", environment: "production",
            generation: 1, createdByRunId: "run_previous_apply", createdAt: now,
          }] } });
        }
        if (path === actionPath && request.method() === "POST") {
          if (rollback) {
            requestKeys.push(request.headers()["idempotency-key"]);
            if (requestKeys.length === 2) {
              const run = requestKeys[1] === requestKeys[0] ? plan : { ...plan, id: `${plan.id}_duplicate` };
              return route.fulfill({ status: 201, json: { run } });
            }
          } else {
            expect(request.postDataJSON()).toEqual({ ref: "main" });
            expect(request.headers()["idempotency-key"]).toBeTruthy();
            if (reloadUpdate) {
              const key = request.headers()["idempotency-key"];
              requestKeys.push(key);
              if (requestKeys.length === 2) {
                if (key !== requestKeys[0]) return route.fulfill({ status: 409, json: {
                  error: { code: "failed_precondition", message: "An update is already being prepared." },
                } });
                return route.fulfill({ status: 200, json: {
                  revisionPlan: { ...revision, phase: "planning" }, nextAction: "reconcile",
                } });
              }
              submitted = true;
              return route.fulfill({ status: 502, json: { error: "fixture_response_lost" } });
            }
          }
          // Model server acceptance independently of the response observed by
          // the actual browser fetch. No second operation is manufactured.
          committed = acceptUpdate && !retireUpdate;
          submitted = true;
          if (truncatedRollbackStatus !== undefined) {
            return route.fulfill({ status: truncatedRollbackStatus, contentType: "application/json", body: "{" });
          }
          if (stalledRollbackStatus !== undefined) {
            return route.fulfill({
              status: stalledRollbackStatus,
              headers: { "x-fixture-stalled-rollback-body": "1" },
              json: stalledRollbackStatus === 201 ? { run: plan } : { error: "fixture_rollback_status" },
            });
          }
          if (retireUpdate) {
            return await new Promise<void>((resolve) => {
              releaseCreation = async () => {
                await route.fulfill({ status: 201, json: {
                  revisionPlan: { ...revision, phase: "planning" }, nextAction: "reconcile",
                } });
                resolve();
              };
            });
          }
          if (rollback && (rollbackSaveTimeout || definiteRejection)) {
            return route.fulfill({ status: 409, json: { error: {
              code: "failed_precondition",
              details: { reason: "capsule_plan_creation_timeout", stage: rollbackSaveTimeout ? "plan_run_create" : "capsule_load" },
            } } });
          }
          if (definiteRejection) {
            return route.fulfill({ status: 409, json: { error: { code: "fixture_update_refused", message: "The update was refused." } } });
          }
          if (rollback) return route.fulfill({ status: 502, json: { error: "fixture_response_lost" } });
          return route.abort("failed");
        }
        if (path === `/api/v1/revision-plans/${revisionId}/reconcile` && request.method() === "POST") {
          committed = true;
          return route.fulfill({ json: {
            revisionPlan: { ...revision, phase: "reviewable", planRunId: planId }, nextAction: "review_run",
          } });
        }
        if (path === `/api/v1/runs/${planId}`) return route.fulfill({ json: { run: plan } });
        if (path === `/api/v1/runs/${planId}/cost`) return route.fulfill({ json: { cost: { runId: planId, billingMode: "disabled", estimatedUsdMicros: 0, ratingStatus: "not_applicable", blocked: false, reasons: [] } } });
        if (path === `/api/v1/runs/${planId}/logs`) return route.fulfill({ json: { diagnostics: [], auditEvents: [] } });
        if (path === `/api/v1/runs/${planId}/stream`) return route.fulfill({ status: 200, contentType: "text/event-stream", body: "" });
        return route.fallback();
      });

      if (reloadUpdate) {
        await page.goto(`/apps/${CAPSULE_ID}#version`, { waitUntil: "domcontentloaded" });
        const start = page.getByTestId("app-version").getByRole("button", { name: actionName, exact: true });
        await start.click();
        await expect.poll(() => appReadsAfterSubmit).toBe(1);
        await expect(start).toBeEnabled();
        expect(requestKeys).toHaveLength(1);
        expect(requestKeys[0]).toBeTruthy();
        await page.reload({ waitUntil: "domcontentloaded" });
        await expect(start).toBeEnabled();
        expect(mutations).toEqual([`POST ${actionPath}`]);
        await start.click();
        await expect.poll(() => requestKeys.length).toBe(2);
        expect(requestKeys).toEqual([requestKeys[0], requestKeys[0]]);
        const review = page.getByTestId("app-review");
        await expect(review).toContainText("existing_update");
        await expect(review.getByRole("button", { name: "Allow and update", exact: true })).toBeVisible();
        expect(mutations).toEqual([
          `POST ${actionPath}`, `POST ${actionPath}`, `POST /api/v1/revision-plans/${revisionId}/reconcile`,
        ]);
        expect(errors).toEqual([]);
        return;
      }

      if (retireUpdate) {
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.goto(`/apps/${CAPSULE_ID}`, { waitUntil: "domcontentloaded" });
        await openAppPane(page, "version");
        await page.getByTestId("app-version").getByRole("button", { name: "Check for updates", exact: true }).click();
        await expect.poll(() => Boolean(releaseCreation)).toBe(true);
        await page.locator(".sidebar").getByRole("link", { name: "Home", exact: true }).click();
        await expect(page).toHaveURL(/\/$/u);
        await expect(page.getByTestId("app-page")).toHaveCount(0);

        const accepted = page.waitForResponse((response) => response.status() === 201 &&
          response.url().endsWith(`/capsules/${CAPSULE_ID}/revision-plans`));
        await releaseCreation!();
        await (await accepted).finished();
        // Reload a fresh owner view rather than relying on local controller state.
        await page.goto(`/apps/${CAPSULE_ID}`, { waitUntil: "domcontentloaded" });
        await expect(page.getByTestId("app-page")).toHaveAttribute("data-app-section", "overview");

        await expect(page.locator('[data-progress="preparing"]')).toBeVisible();
        const resume = page.getByRole("button", { name: "Continue", exact: true });
        await expect(resume).toBeVisible();
        expect(mutations).toEqual([`POST /api/v1/capsules/${CAPSULE_ID}/revision-plans`]);
        await resume.click();
        const review = page.getByTestId("app-review");
        await expect(review).toContainText("existing_update");
        await expect(review.getByRole("button", { name: "Allow and update", exact: true })).toBeVisible();
        expect(mutations).toEqual([
          `POST /api/v1/capsules/${CAPSULE_ID}/revision-plans`,
          `POST /api/v1/revision-plans/${revisionId}/reconcile`,
        ]);
        expect(errors).toEqual([]);
        return;
      }

      const scenes = rollbackDeadline
        ? ["rollback-body-saved", "rollback-body-conflict", "rollback-body-refused",
          "rollback-body-truncated", "rollback-conflict-truncated"] as const
        : rollbackReadback ? ["accepted"] as const
        : ["accepted", "not-accepted", "definite-rejection", "readback-pending", "rollback-save-timeout"] as const;
      for (const scene of scenes) {
        rollbackSaveTimeout = scene === "rollback-save-timeout";
        stalledRollbackStatus = scene === "rollback-body-saved" ? 201 :
          scene === "rollback-body-conflict" ? 409 : scene === "rollback-body-refused" ? 403 : undefined;
        truncatedRollbackStatus = scene === "rollback-body-truncated" ? 201 : scene === "rollback-conflict-truncated" ? 409 : undefined;
        if (rollbackSaveTimeout && !rollback) continue;
        const accepted = scene === "accepted" || rollbackSaveTimeout || stalledRollbackStatus === 201 ||
          stalledRollbackStatus === 409 || truncatedRollbackStatus !== undefined;
        acceptUpdate = accepted || (rollback && scene === "readback-pending");
        definiteRejection = scene === "definite-rejection" || scene === "rollback-body-refused";
        holdReadback = scene === "readback-pending";
        releaseReadback = undefined;
        committed = false;
        submitted = false;
        appReadsAfterSubmit = 0;
        mutations.length = 0;
        appReadIds.length = 0;
        requestKeys.length = 0;
        await page.goto(`/apps/${CAPSULE_ID}`, { waitUntil: "domcontentloaded" });
        await openAppPane(page, "version");
        const rejected = definiteRejection
          ? page.waitForResponse((response) => response.url().endsWith(actionPath) && response.status() === (stalledRollbackStatus ?? 409))
          : undefined;
        const start = page.getByTestId("app-version").getByRole("button", { name: actionName, exact: true });
        await expect(start).toBeEnabled();
        await start.click();
        if (rollback) await expect.poll(() => requestKeys.length).toBe(1);
        if (stalledRollbackStatus !== undefined) {
          await expect(page.locator("html")).toHaveAttribute("data-rollback-ack-body", "stalled");
          await expect(start).toBeDisabled();
          await page.clock.fastForward(30_100);
        }
        if (rejected) {
          await rejected;
          await expect(start).toBeEnabled();
          expect(appReadsAfterSubmit).toBe(0);
        } else {
          await expect.poll(() => appReadsAfterSubmit).toBe(rollbackReadback ? 3 : 1);
          if (holdReadback) {
            // The background recovery read leaves the original action usable
            // while it remains pending.
            await expect(start).toBeEnabled();
          }
        }
        expect(appReadIds.every((path) => path === `/api/v1/capsules/${CAPSULE_ID}/app`)).toBe(true);
        if (accepted) {
          // An installed app keeps its normal primary action. Its pending
          // rollback review is shown in the app's attention section.
          const reviewHost = rollback ? page.locator('[data-problem="review-waiting"]') : page.getByTestId("app-header");
          const openReview = reviewHost.getByRole("button", { name: "Review", exact: true });
          await expect(openReview).toBeVisible();
          if (rollback) await expect(start).toBeDisabled();
          await openReview.click();
          const review = page.getByTestId("app-review");
          await expect(review).toContainText(resourceName);
          await expect(review.getByRole("button", { name: "Allow and apply", exact: true })).toBeVisible();
          if (rollback) {
            await expect(reviewHost).toHaveCount(0);
            await expect(page).toHaveURL(new RegExp(`/apps/${CAPSULE_ID}#version$`, "u"));
          }
        } else {
          await expect(page.locator('[data-problem="review-waiting"]')).toHaveCount(0);
          await expect(page.getByTestId("app-review")).toHaveCount(0);
          await expect(page.getByTestId("app-header").getByRole("button", { name: "Review", exact: true })).toHaveCount(0);
        }
        expect(mutations).toEqual([`POST ${actionPath}`]);
        expect(appReadsAfterSubmit).toBe(definiteRejection ? 0 : rollbackReadback ? 3 : 1);
        await (releaseReadback as (() => Promise<void>) | undefined)?.();
        if (rollback) {
          expect(requestKeys).toHaveLength(1);
          expect(requestKeys[0]).toBeTruthy();
          if (holdReadback) {
            // The original Plan is durable but neither the create response
            // nor the first read reached the browser. The first app view after
            // reload has not listed it yet. Retrying is still explicit.
            holdReadback = false;
            committed = false;
            await page.reload({ waitUntil: "domcontentloaded" });
            await expect(start).toBeEnabled();
            expect(mutations).toEqual([`POST ${actionPath}`]);
            await start.click();
            await expect.poll(() => requestKeys.length).toBe(2);
            expect(requestKeys).toEqual([requestKeys[0], requestKeys[0]]);
            const review = page.getByTestId("app-review");
            await expect(review).toContainText(resourceName);
            await expect(review.getByRole("button", { name: "Allow and apply", exact: true })).toBeVisible();
            expect(mutations).toEqual([`POST ${actionPath}`, `POST ${actionPath}`]);
          }
        }
      }
      expect(errors).toEqual([]);
    });

    for (const [outcome, title] of [
      ["matching", "recovers its exact settings review with the same key when retried explicitly"],
      ["missing", "leaves nothing to approve without a saved Plan"],
      ["saved-timeout", "reads back the saved settings and reopens the same Plan"],
      ["prepared-timeout", "resumes a saved configuration whose Plan has not been created"],
      ["stalled-response", "reopens the saved Plan when the browser receives no response"],
      ["incomplete-conflict", "reopens the saved Plan after an unreadable 409 response"],
      ["competing", "does not offer a replay when another Plan is pending and only the guard changed"],
      ["unrelated", "keeps the draft after applying a different Plan with the same values"],
    ] as const) test(
      `a lost settings response ${title}`,
      async ({ page }) => {
        const preparedOnly = outcome === "prepared-timeout";
        const stalledResponse = outcome === "stalled-response";
        const incompleteConflict = outcome === "incomplete-conflict";
        const planSaveTimeout = outcome === "saved-timeout" || preparedOnly;
        const saved = outcome !== "missing" && !preparedOnly;
        const rebound = outcome !== "missing" && outcome !== "competing";
        const retryExact = outcome === "matching" || planSaveTimeout;
        let planSaved = saved;
        if (stalledResponse) await page.clock.install();
        await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
        const errors = pageErrors(page);
        const now = "2026-10-01T00:00:00.000Z";
        const planId = "run_saved_settings_review";
        const appPath = `/api/v1/capsules/${CAPSULE_ID}`;
        const planPath = `${appPath}/configuration-plans`;
        const plan = {
          ...lifecycleRun(planId, "plan", "succeeded", now),
          origin: { kind: "configuration" },
          baseStateGeneration: 1,
          summary: { add: 0, change: 1, destroy: 0 },
          policyStatus: "pass",
          planResources: [{ address: "terraform_data.settings_change", type: "terraform_data", actions: ["update"] }],
        };
        const apply = lifecycleRun("run_recovered_settings_apply", "apply", "succeeded", now, { planRunId: plan.id });
        const successor = "cfg_recovered_settings";
        const mutations: string[] = [];
        const origin = resolvePortableOrigin();
        let submitted = false;
        let applied = false;
        let appReadsAfterSubmit = 0;
        let stalled: Route | undefined;
        let originalRequest: { readonly body: unknown; readonly key: string } | undefined;
        await page.route("**/api/v1/**", async (route) => {
          const request = route.request();
          const path = new URL(request.url()).pathname;
          if (shouldRecordControlPlaneMutation(mode, origin, request.url(), request.method())) {
            mutations.push(`${request.method()} ${path}`);
          }
          if (path === appPath) return route.fulfill({ json: {
            capsule: {
              ...PORTABLE_CAPSULES.ws_alpha[0],
              ...(submitted && rebound ? { installConfigId: successor } : {}),
              ...(applied ? { currentStateGeneration: 2, currentStateVersionId: "sv_recovered_settings" } : {}),
            },
            installConfigReAdoption: {
              authorityGuard: submitted && (saved || rebound) ? `sha256:${"b".repeat(64)}` : AUTHORITY_GUARD,
              ...(submitted && preparedOnly && !planSaved ? { configurationPlanResumable: true } : {}),
            },
          } });
          if (path === `${appPath}/app`) {
            if (submitted) appReadsAfterSubmit += 1;
            return route.fulfill({ json: { app: appView(CAPSULE_ID, "Repository Office", {
              progress: { revisionPreparing: false, ...(submitted && planSaved && !applied ? { review: { runId: planId, runType: "plan" } } : {}) },
            }) } });
          }
          if (path === `${appPath}/provider-bindings`) return route.fulfill({ json: { providerBindingSet: null } });
          const configId = path.split("/").at(-1);
          if (path.startsWith("/api/v1/capsule-configs/") && (configId === INSTALL_CONFIG_ID || configId === successor)) {
            return route.fulfill({ json: { installConfig: {
              id: configId, workspaceId: "ws_alpha", name: "Repository Office", policy: {},
              variableMapping: { region: configId === INSTALL_CONFIG_ID ? "initial" : "changed" },
              outputAllowlist: {}, interfaceBlueprints: [], variablePresentation: [{ name: "region", type: "string", required: true }],
              createdAt: now, updatedAt: now,
            } } });
          }
          if (path === planPath && request.method() === "POST") {
            const body = request.postDataJSON();
            const key = request.headers()["idempotency-key"]!;
            expect(key).toBeTruthy();
            expect(body.variablePatch).toEqual({ set: { region: "changed" }, remove: [] });
            if (originalRequest) {
              expect(retryExact).toBe(true);
              expect({ body, key }).toEqual(originalRequest);
              const replayed = planSaved;
              planSaved = true;
              return route.fulfill({ status: replayed ? 200 : 201, json: {
                configurationPlan: { replayed, targetInstallConfigId: successor, planRunId: plan.id },
              } });
            }
            originalRequest = { body, key };
            submitted = true;
            if (stalledResponse) {
              stalled = route;
              return;
            }
            if (incompleteConflict) {
              return route.fulfill({ status: 409, contentType: "application/json", body: '{"error":' });
            }
            if (planSaveTimeout) return route.fulfill({ status: 409, json: { error: {
              code: "failed_precondition", message: "Timed out saving the Plan.",
              details: { reason: "capsule_plan_creation_timeout", stage: "plan_run_create", timeoutMs: 25_000 },
            } } });
            return route.fulfill({ status: 502, json: { error: { code: "unavailable", message: "The response was lost." } } });
          }
          if (path === `/api/v1/runs/${planId}/apply` && request.method() === "POST") {
            applied = true;
            return route.fulfill({ status: 201, json: { run: apply } });
          }
          if (path === `${appPath}/state-versions`) return route.fulfill({ json: {
            stateVersions: applied ? [{
              id: "sv_recovered_settings", workspaceId: "ws_alpha", capsuleId: CAPSULE_ID, environment: "production",
              generation: 2, createdByRunId: apply.id, createdAt: now,
            }] : [],
          } });
          if (path === `${appPath}/activity`) return route.fulfill({ json: { events: [] } });
          if (path === `/api/v1/runs/${planId}` && planSaved) return route.fulfill({ json: { run: plan } });
          if (path === `/api/v1/runs/${apply.id}` && applied) return route.fulfill({ json: { run: apply } });
          if (path === `/api/v1/runs/${planId}/logs`) return route.fulfill({ json: { diagnostics: [], auditEvents: [] } });
          if (path === `/api/v1/runs/${planId}/stream`) return route.fulfill({ contentType: "text/event-stream", body: "" });
          return route.fallback();
        });

        await page.goto(`/apps/${CAPSULE_ID}#settings`, { waitUntil: "domcontentloaded" });
        const settings = page.getByTestId("app-settings");
        const region = settings.getByRole("textbox", { name: /^region/iu });
        const start = settings.getByRole("button", { name: "Review", exact: true });
        await region.fill("changed");
        const lost = stalledResponse ? undefined : page.waitForResponse((response) =>
          response.url().endsWith(planPath) && response.status() === (planSaveTimeout || incompleteConflict ? 409 : 502));
        const contextReadback = page.waitForResponse((response) =>
          submitted && new URL(response.url()).pathname === appPath && response.status() === 200);
        await start.click();
        if (stalledResponse) {
          await expect.poll(() => Boolean(stalled)).toBe(true);
          await page.clock.fastForward(30_001);
        } else {
          await lost;
        }
        await expect.poll(() => appReadsAfterSubmit).toBe(1);
        await contextReadback;
        await stalled?.abort("failed").catch(() => undefined);
        const waiting = page.locator('[data-problem="review-waiting"]');
        if (saved || preparedOnly) {
          if (preparedOnly) {
            await expect(waiting).toHaveCount(0);
            await expect(page.getByTestId("app-review")).toHaveCount(0);
          } else {
            await expect(waiting).toBeVisible();
          }
          expect(mutations).toEqual([`POST ${planPath}`]);
          const retry = settings.getByRole("button", { name: "Review again", exact: true });
          if (outcome === "competing") {
            await expect(retry).toHaveCount(0);
            await expect(start).toBeDisabled();
            expect(errors).toEqual([]);
            return;
          }
          if (retryExact) {
            await retry.click();
          } else {
            await waiting.getByRole("button", { name: "Review", exact: true }).click();
          }
          const review = page.getByTestId("app-review");
          const authorize = review.getByRole("button", { name: "Allow and apply", exact: true });
          await expect(authorize).toBeVisible();
          await expect(review).toContainText("settings_change");
          const expectedSubmissions = retryExact ? [`POST ${planPath}`, `POST ${planPath}`] : [`POST ${planPath}`];
          expect(mutations).toEqual(expectedSubmissions);
          await authorize.click();
          await expect(review).toHaveCount(0);
          const conflict = settings.getByTestId("app-settings-draft-conflict");
          if (retryExact) {
            await expect(conflict).toHaveCount(0);
            await page.locator(".sidebar").getByRole("link", { name: "Home", exact: true }).click();
            await expect(page).toHaveURL(/\/$/u);
          } else {
            await expect(conflict).toBeVisible();
            await expect(region).toHaveValue("changed");
          }
          expect(mutations).toEqual([...expectedSubmissions, `POST /api/v1/runs/${planId}/apply`]);
        } else {
          await expect(waiting).toHaveCount(0);
          await expect(page.getByTestId("app-review")).toHaveCount(0);
          await expect(region).toHaveValue("changed");
          await expect(start).toBeEnabled();
          expect(mutations).toEqual([`POST ${planPath}`]);
        }
        expect(errors).toEqual([]);
      },
    );

    test("reviews never replay a returned plan, retry through their own request, and never leak to another app", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      const errors = pageErrors(page);
      const traffic = monitorDashboardTraffic(page, mode);
      const origin = resolvePortableOrigin();
      const seenMutations: string[] = [];
      const revisionKeys: string[] = [];
      const configurationKeys: string[] = [];
      const configurationBodies: unknown[] = [];
      const now = "2026-10-01T00:00:00.000Z";
      const apps = {
        cap_keep_a: { name: "Keep Alpha", freshness: "stale", source: "src_keep_a" },
        cap_keep_b: { name: "Keep Beta", freshness: "fresh", source: "src_keep_b" },
      } as const;
      type AppId = keyof typeof apps;
      const capsule = (id: AppId) => ({
        id, workspaceId: "ws_alpha", name: apps[id].name, slug: id, sourceId: apps[id].source,
        installConfigId: `cfg_${id}`, environment: "production", currentStateVersionId: `sv_${id}`,
        currentStateGeneration: 1, status: "active", freshness: apps[id].freshness,
        adoptedSourceRevision: { sourceSnapshotId: `snap_${id}`, ref: "main", path: ".", resolvedCommit: PORTABLE_SOURCE_COMMIT },
        createdAt: now, updatedAt: now,
      });
      const plan = (n: number) => ({
        ...lifecycleRun(`run_rev_plan_${n}`, "plan", n === 2 ? "failed" : "succeeded", now, n === 2 ? { errorCode: "plan_failed" } : {}),
        capsuleId: "cap_keep_a", summary: { add: 1, change: 0, destroy: 0 }, policyStatus: "pass",
        planResources: [{ address: `cloudflare_r2_bucket.revision_${n}`, type: "cloudflare_r2_bucket", actions: ["create"] }],
      });
      const configPlan = (n: number) => ({
        ...lifecycleRun(`run_config_plan_${n}`, "plan", "succeeded", now), capsuleId: "cap_keep_a",
        summary: { add: 0, change: 1, destroy: 0 }, policyStatus: "pass",
        planResources: [{ address: "cloudflare_workers_script.app", type: "cloudflare_workers_script", actions: ["update"] }],
      });
      const runs = new Map<string, unknown>();

      await page.route("**/api/v1/**", async (route) => {
        const request = route.request();
        const path = new URL(request.url()).pathname;
        if (shouldRecordControlPlaneMutation(mode, origin, request.url(), request.method())) {
          seenMutations.push(`${request.method()} ${path}`);
        }
        if (path === "/api/v1/apps") {
          return route.fulfill({ json: { apps: (Object.keys(apps) as AppId[]).map((id) => ({
            capsuleId: id,
            name: apps[id].name,
            role: "owner",
            ownerDisplayName: "Portable E2E",
            state: "installed",
            primaryAction: "open",
          })) } });
        }
        const app = (Object.keys(apps) as AppId[]).find((id) => path.startsWith(`/api/v1/capsules/${id}`));
        if (app) {
          const rest = path.slice(`/api/v1/capsules/${app}`.length);
          if (rest === "") return route.fulfill({ json: { capsule: capsule(app), installConfigReAdoption: { authorityGuard: AUTHORITY_GUARD } } });
          if (rest === "/members") return route.fulfill({ json: { owner: { accountId: "sub_portable_e2e", displayName: "Portable E2E", email: "portable-e2e@example.test" }, members: [] } });
          if (rest === "/state-versions") return route.fulfill({ json: { stateVersions: [{ id: `sv_${app}`, workspaceId: "ws_alpha", capsuleId: app, environment: "production", generation: 1, createdByRunId: `run_install_${app}`, createdAt: now }] } });
          if (rest === "/app") {
            return route.fulfill({ json: { app: appView(app, apps[app].name, {
              // Neither app has a screen: the primary action shows what it created.
              primaryAction: "view_resources",
              version: {
                repository: { url: `https://github.com/example/${app}.git`, defaultRef: "main" },
                current: { sourceSnapshotId: `snap_${app}`, ref: "main", path: ".", commit: PORTABLE_SOURCE_COMMIT },
                updateAvailable: false, stale: apps[app].freshness === "stale", autoUpdate: false,
              },
            }) } });
          }
          if (rest === "/runs") return route.fulfill({ json: { runs: [] } });
          // Keep Alpha has no provider binding set at all.
          if (rest === "/provider-bindings") return route.fulfill({ json: { providerBindingSet: null } });
          if (rest === "/current-resource-inventory") return route.fulfill({ json: { inventory: { kind: "takosumi.capsule-current-resource-inventory@v1", capsuleId: app, workspaceId: "ws_alpha", environment: "production", stateVersionId: `sv_${app}`, generation: 1, applyRunId: `run_install_${app}`, planRunId: `run_install_plan_${app}`, recordedAt: now, availability: "legacy_unavailable" } } });
          if (rest === "/usage-summary") return route.fulfill({ json: { summary: { capsuleId: app, usdMicros: 0, eventCount: 0, ratedEventCount: 0, unratedEventCount: 0 } } });
          if (rest === "/revision-plans" && request.method() === "POST") {
            revisionKeys.push(request.headers()["idempotency-key"] ?? "");
            const n = revisionKeys.length;
            runs.set(`run_rev_plan_${n}`, plan(n));
            return route.fulfill({ status: 201, json: { revisionPlan: { id: `grp_${n}`, phase: "review_ready", generation: 1, planRunId: `run_rev_plan_${n}` }, nextAction: "review_run", links: { self: `/api/v1/revision-plans/grp_${n}` } } });
          }
          if (rest === "/configuration-plans" && request.method() === "POST") {
            configurationKeys.push(request.headers()["idempotency-key"] ?? "");
            configurationBodies.push(request.postDataJSON());
            const n = configurationKeys.length;
            runs.set(`run_config_plan_${n}`, configPlan(n));
            return route.fulfill({ status: 201, json: { capsule: capsule(app), configurationPlan: { replayed: false, previousInstallConfigId: `cfg_${app}`, targetInstallConfigId: `cfg_next_${n}`, sourceSnapshotId: `snap_${app}`, planRunId: `run_config_plan_${n}` }, links: { run: `/api/v1/runs/run_config_plan_${n}` } } });
          }
        }
        const config = (Object.keys(apps) as AppId[]).find((id) => path === `/api/v1/capsule-configs/cfg_${id}`);
        if (config) {
          return route.fulfill({ json: { installConfig: {
            id: `cfg_${config}`, workspaceId: "ws_alpha", name: apps[config].name, policy: {},
            variableMapping: { region: config === "cap_keep_a" ? "alpha-region" : "beta-region" },
            variablePresentation: [{ name: "region", type: "string", required: true, label: { ja: "リージョン", en: "Region" } }],
            outputAllowlist: {}, interfaceBlueprints: [], createdAt: now, updatedAt: now,
          } } });
        }
        if (path === "/api/v1/provider-connections") return route.fulfill({ json: { providerConnections: [] } });
        if (path === "/api/v1/sources" && request.method() === "GET") {
          return route.fulfill({ json: { sources: (Object.keys(apps) as AppId[]).map((id) => ({
            id: apps[id].source, workspaceId: "ws_alpha", name: apps[id].name, url: `https://github.com/example/${id}.git`,
            defaultRef: "main", defaultPath: ".", status: "active", autoSync: true, createdAt: now, updatedAt: now,
          })) } });
        }
        if (path.startsWith("/api/v1/sources/") && path.endsWith("/snapshots")) return route.fulfill({ json: { snapshots: [] } });
        const runMatch = path.match(/^\/api\/v1\/runs\/([^/]+)(\/[a-z]+)?$/u);
        if (runMatch && runs.has(runMatch[1]!)) {
          const [, id, suffix] = runMatch;
          // The apply's outcome is lost: the review must hold it, not retry.
          if (suffix === "/apply") return route.fulfill({ status: 503, json: { error: "fixture_outcome_unknown" } });
          if (suffix === "/cost") return route.fulfill({ json: { cost: { runId: id, billingMode: "disabled", estimatedUsdMicros: 0, ratingStatus: "not_applicable", blocked: false, reasons: [] } } });
          if (suffix === "/logs") return route.fulfill({ json: { diagnostics: [], auditEvents: [] } });
          if (suffix === "/stream") return route.fulfill({ status: 200, contentType: "text/event-stream", body: "" });
          return route.fulfill({ json: { run: runs.get(id!) } });
        }
        return route.fallback();
      });

      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto("/apps/cap_keep_a", { waitUntil: "domcontentloaded" });
      const app = page.getByTestId("app-page");
      const version = app.getByTestId("app-version");
      await expect(page.getByTestId("app-header").getByRole("heading", { level: 1 })).toHaveText("Keep Alpha");
      // An app without a screen still offers its resource details.
      await expect(page.getByTestId("app-header").getByRole("link", { name: "Open" })).toHaveCount(0);
      await openAppPane(page, "created");
      await expect(app.getByTestId("app-created")).toBeInViewport();
      await showAppOverview(page);
      await openAppPane(page, "version");

      // Update → Cancel → Update: the second Update is a new request, not a
      // replay of the plan that was already returned.
      await version.getByRole("button", { name: "Update", exact: true }).click();
      await expect(version.getByTestId("app-review")).toContainText("revision_1");
      await version.getByTestId("app-review").getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(version.getByTestId("app-review")).toHaveCount(0);
      await version.getByRole("button", { name: "Update", exact: true }).click();
      // The second plan failed: Review again goes back through the revision
      // request with a fresh key, never through a plain re-plan of the app.
      const review = version.getByTestId("app-review");
      await expect(review).toContainText("The update couldn't finish");
      await review.getByRole("button", { name: "Review again", exact: true }).click();
      await expect(review.getByRole("button", { name: "Allow and update", exact: true })).toBeVisible();
      await expect(review).toContainText("revision_3");
      expect(revisionKeys).toHaveLength(3);
      expect(new Set(revisionKeys).size).toBe(3);
      expect(seenMutations.some((entry) => entry.endsWith("/plan"))).toBe(false);

      // An unconfirmed Apply stays held while the review can still close.
      await review.getByRole("button", { name: "Allow and update", exact: true }).click();
      await expect(review.getByRole("alert").filter({ hasText: "We couldn't confirm the result." })).toBeVisible();
      await expect(review.getByRole("button", { name: "Allow and update", exact: true })).toBeDisabled();
      await review.getByRole("button", { name: "Close", exact: true }).click();
      await expect(version.getByTestId("app-review")).toHaveCount(0);
      await showAppOverview(page);
      await openAppPane(page, "danger");
      await expect(app.getByTestId("app-uninstall").getByRole("button", { name: "Review removal", exact: true })).toBeEnabled();
      expect(seenMutations.filter((entry) => entry.endsWith("/apply"))).toHaveLength(1);

      // Settings work for an app without a provider binding set; a reviewed
      // change leaves a clean form, a cancelled one shows what the app runs,
      // and the next change is a new request.
      await showAppOverview(page);
      await openAppPane(page, "connections");
      const settings = app.getByTestId("app-settings");
      await expect(settings.getByTestId("app-connections")).toContainText("This app doesn't use any connections.");
      await showAppOverview(page);
      await openAppPane(page, "settings");
      const region = settings.getByRole("textbox", { name: /^Region/u });
      await expect(region).toHaveValue("alpha-region");
      await region.fill("first-edit");
      await settings.getByRole("button", { name: "Review", exact: true }).click();
      await expect(settings.getByTestId("app-review").getByRole("button", { name: "Allow and apply", exact: true })).toBeVisible();
      await settings.getByTestId("app-review").getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(settings.getByTestId("app-review")).toHaveCount(0);
      await expect(region).toHaveValue("alpha-region");
      await expect(settings.getByRole("button", { name: "Review", exact: true })).toBeDisabled();
      await region.fill("first-edit");
      await settings.getByRole("button", { name: "Review", exact: true }).click();
      await expect(settings.getByTestId("app-review").getByRole("button", { name: "Allow and apply", exact: true })).toBeVisible();
      expect(configurationKeys).toHaveLength(2);
      expect(new Set(configurationKeys).size).toBe(2);
      expect(configurationBodies[0]).toEqual(configurationBodies[1]);
      expect((configurationBodies[0] as { providerBindings: unknown }).providerBindings).toEqual([]);
      await settings.getByTestId("app-review").getByRole("button", { name: "Cancel", exact: true }).click();

      expect(errors).toEqual([]);
      // The only failed request is the Apply whose outcome the fixture lost.
      expect(traffic.failures.map(({ kind, url, status }) => ({ kind, path: new URL(url).pathname, status }))).toEqual([
        { kind: "response", path: "/api/v1/runs/run_rev_plan_3/apply", status: 503 },
      ]);
    });

    test("uninstall now keeps the removal confirmation, and try again keeps the failed operation", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      const errors = pageErrors(page);
      const traffic = monitorDashboardTraffic(page, mode);
      const origin = resolvePortableOrigin();
      const seenMutations: string[] = [];
      const planBodies: unknown[] = [];
      const rollbackPlansByKey = new Map<string | undefined, string>();
      let loseRollbackAck = false;
      const now = "2026-10-01T00:00:00.000Z";
      let removals = 0;
      const removeApp = {
        id: "cap_remove_c", workspaceId: "ws_alpha", name: "Remove Gamma", slug: "remove-gamma", sourceId: "src_remove_c",
        installConfigId: "cfg_cap_remove_c", environment: "production", currentStateVersionId: "sv_remove_c",
        currentStateGeneration: 1, status: "uninstalled",
        uninstall: { phase: "destroying", requestedAt: now, scheduledDestroyAt: now, blockedReason: "teardown_unconfirmed" },
        createdAt: now, updatedAt: now,
      };
      const retryApp = {
        ...removeApp, id: "cap_retry_d", name: "Retry Delta", slug: "retry-delta", sourceId: "src_retry_d",
        installConfigId: "cfg_cap_retry_d", currentStateVersionId: "sv_retry_d", status: "error", uninstall: undefined,
      };
      const destroyPlan = (n: number) => ({
        ...lifecycleRun(`run_destroy_plan_${n}`, "destroy_plan", n === 1 ? "succeeded" : "waiting_approval", now),
        capsuleId: "cap_remove_c", summary: { add: 0, change: 0, destroy: 0 }, policyStatus: "pass",
      });
      const failedApply = { ...lifecycleRun("run_failed_retry", "apply", "failed", "2026-10-02T00:00:00.000Z", { errorCode: "apply_failed", baseStateGeneration: 1, planRunId: "run_failed_retry_plan" }), capsuleId: "cap_retry_d" };
      // The failed apply's plan records the change it was made for.
      const failedPlan = (origin: Record<string, unknown>) => ({
        ...lifecycleRun("run_failed_retry_plan", "plan", "succeeded", "2026-10-01T23:59:00.000Z", { baseStateGeneration: 1, policyStatus: "pass", origin }),
        capsuleId: "cap_retry_d",
      });
      const revisionBodies: unknown[] = [];
      const runs = new Map<string, unknown>([
        [failedApply.id, failedApply],
        ["run_failed_retry_plan", failedPlan({ kind: "revision", ref: "v2" })],
      ]);
      const retryPlanRun = (id: string) => ({ ...lifecycleRun(id, "plan", "succeeded", now), capsuleId: "cap_retry_d", summary: { add: 0, change: 1, destroy: 0 }, policyStatus: "pass", planResources: [{ address: "cloudflare_workers_script.app", type: "cloudflare_workers_script", actions: ["update"] }] });
      const configFor = (id: string) => ({ installConfig: { id: `cfg_${id}`, workspaceId: "ws_alpha", name: id, policy: {}, variableMapping: {}, variablePresentation: [], outputAllowlist: {}, interfaceBlueprints: [], createdAt: now, updatedAt: now } });

      await page.route("**/api/v1/**", async (route) => {
        const request = route.request();
        const url = new URL(request.url());
        const path = url.pathname;
        if (shouldRecordControlPlaneMutation(mode, origin, request.url(), request.method())) {
          seenMutations.push(`${request.method()} ${path}${url.search}`);
        }
        if (path === "/api/v1/apps") {
          return route.fulfill({ json: { apps: [removeApp, retryApp].map((app) => ({
            capsuleId: app.id,
            name: app.name,
            role: "owner",
            ownerDisplayName: "Portable E2E",
            state: "needs_attention",
            primaryAction: "retry",
          })) } });
        }
        for (const app of [removeApp, retryApp]) {
          const base = `/api/v1/capsules/${app.id}`;
          if (!path.startsWith(base)) continue;
          const rest = path.slice(base.length);
          if (rest === "/members") return route.fulfill({ json: { owner: { accountId: "sub_portable_e2e", displayName: "Portable E2E", email: "portable-e2e@example.test" }, members: [] } });
          if (rest === "" && request.method() === "DELETE" && url.searchParams.get("immediate") === "true") {
            removals += 1;
            runs.set(`run_destroy_plan_${removals}`, destroyPlan(removals));
            return route.fulfill({ json: { run: destroyPlan(removals) } });
          }
          if (rest === "") return route.fulfill({ json: { capsule: app, installConfigReAdoption: { authorityGuard: AUTHORITY_GUARD } } });
          if (rest === "/app") {
            return route.fulfill({ json: { app: app.id === removeApp.id
              // The stopped teardown can still be cancelled: that is the
              // primary action, and uninstalling now stays on the card.
              ? appView(app.id, app.name, {
                  status: "uninstalled", state: "needs_attention", primaryAction: "cancel_uninstall",
                  problems: [{ code: "uninstall_blocked", severity: "error", reason: "teardown_unconfirmed" }],
                  uninstall: { mode: "scheduled", graceDays: 7, scheduled: { phase: "destroying", requestedAt: now, deleteAfter: now, cancellable: true, blocked: true } },
                })
              : appView(app.id, app.name, {
                  status: "error", state: "needs_attention", primaryAction: "retry",
                  problems: [{ code: "run_failed", severity: "error", runId: failedApply.id, runType: "apply", errorCode: "apply_failed" }],
                }) } });
          }
          if (rest === "/runs") return route.fulfill({ json: runPage(app.id === retryApp.id ? [failedApply] : []) });
          if (rest === "/state-versions") return route.fulfill({ json: { stateVersions: [{ id: app.currentStateVersionId, workspaceId: "ws_alpha", capsuleId: app.id, environment: "production", generation: 1, createdByRunId: `run_install_${app.id}`, createdAt: now }] } });
          if (rest === "/provider-bindings") return route.fulfill({ json: { providerBindingSet: null } });
          if (rest === "/current-resource-inventory") return route.fulfill({ json: { inventory: { kind: "takosumi.capsule-current-resource-inventory@v1", capsuleId: app.id, workspaceId: "ws_alpha", environment: "production", stateVersionId: app.currentStateVersionId, generation: 1, applyRunId: "run_x", planRunId: "run_y", recordedAt: now, availability: "legacy_unavailable" } } });
          if (rest === "/usage-summary") return route.fulfill({ json: { summary: { capsuleId: app.id, usdMicros: 0, eventCount: 0, ratedEventCount: 0, unratedEventCount: 0 } } });
          if (rest === "/plan" && request.method() === "POST") {
            planBodies.push(request.postDataJSON());
            return route.fulfill({ status: 500, json: { error: "retry_must_not_plan_the_default_ref" } });
          }
          // A failed version change is retried as the same version change.
          if (rest === "/revision-plans" && request.method() === "POST") {
            revisionBodies.push(request.postDataJSON());
            runs.set("run_retry_revision", retryPlanRun("run_retry_revision"));
            return route.fulfill({ status: 201, json: {
              revisionPlan: { id: "grp_retry", operation: "revision", phase: "review_ready", generation: 1, capsuleId: app.id, planRunId: "run_retry_revision" },
              nextAction: "review_run", links: { self: "/api/v1/revision-plans/grp_retry", run: "/api/v1/runs/run_retry_revision" },
            } });
          }
        }
        if (path === "/api/v1/capsule-configs/cfg_cap_remove_c") return route.fulfill({ json: configFor("cap_remove_c") });
        if (path === "/api/v1/capsule-configs/cfg_cap_retry_d") return route.fulfill({ json: configFor("cap_retry_d") });
        if (path === "/api/v1/provider-connections") return route.fulfill({ json: { providerConnections: [] } });
        if (path === "/api/v1/sources" && request.method() === "GET") return route.fulfill({ json: { sources: [] } });
        // A failed rollback is retried as a rollback to the same version.
        if (path === "/api/v1/state-versions/sv_retry_prev/rollback-plan" && request.method() === "POST") {
          const key = request.headers()["idempotency-key"];
          const id = rollbackPlansByKey.get(key) ?? `run_retry_rollback_${rollbackPlansByKey.size + 1}`;
          rollbackPlansByKey.set(key, id);
          runs.set(id, retryPlanRun(id));
          if (loseRollbackAck) {
            loseRollbackAck = false;
            return route.fulfill({ status: 502, json: { error: "test_response_lost" } });
          }
          return route.fulfill({ status: 201, json: { run: runs.get(id) } });
        }
        const runMatch = path.match(/^\/api\/v1\/runs\/([^/]+)(\/[a-z]+)?$/u);
        if (runMatch && runs.has(runMatch[1]!)) {
          const [, id, suffix] = runMatch;
          if (suffix === "/approve") return route.fulfill({ json: { run: runs.get(id!) } });
          if (suffix === "/cost") return route.fulfill({ json: { cost: { runId: id, billingMode: "disabled", estimatedUsdMicros: 0, ratingStatus: "not_applicable", blocked: false, reasons: [] } } });
          if (suffix === "/logs") return route.fulfill({ json: { diagnostics: [], auditEvents: [] } });
          if (suffix === "/stream") return route.fulfill({ status: 200, contentType: "text/event-stream", body: "" });
          return route.fulfill({ json: { run: runs.get(id!) } });
        }
        return route.fallback();
      });

      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto("/apps/cap_remove_c", { waitUntil: "domcontentloaded" });
      const problems = page.getByTestId("app-problems");
      const scheduled = problems.locator('[data-problem="uninstall"]');
      await expect(scheduled).toContainText("was stopped because it couldn't be confirmed safe");
      await expect(scheduled).toContainText("teardown_unconfirmed");
      await expect(page.getByTestId("app-header").getByRole("button", { name: "Cancel uninstall", exact: true })).toBeVisible();
      await expect(scheduled.getByRole("button", { name: "Cancel uninstall", exact: true })).toHaveCount(0);
      await expect(page.getByTestId("app-uninstall")).toHaveCount(0);
      await scheduled.getByRole("button", { name: "Uninstall now", exact: true }).click();
      const review = problems.getByTestId("app-review");
      await expect(review.getByRole("heading", { name: "What uninstalling removes" })).toBeVisible();
      // A removal that recorded no deletions has unknown counts, not 0/0/0,
      // and always needs the explicit check before it can run.
      await expect(review.getByRole("definition")).toHaveCount(0);
      const allow = review.getByRole("button", { name: "Allow and uninstall", exact: true });
      await expect(allow).toBeDisabled();
      await review.getByRole("checkbox", { name: "I reviewed these changes" }).check();
      await expect(allow).toBeEnabled();
      await review.getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(problems.getByTestId("app-review")).toHaveCount(0);

      // A removal that waits for approval asks before approving.
      await scheduled.getByRole("button", { name: "Uninstall now", exact: true }).click();
      await problems.getByTestId("app-review").getByRole("button", { name: "Approve this change", exact: true }).click();
      const dialog = page.getByRole("dialog");
      await expect(dialog).toContainText("Run this deletion?");
      await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
      expect(seenMutations.some((entry) => entry.endsWith("/approve"))).toBe(false);
      expect(seenMutations.some((entry) => entry.endsWith("/apply"))).toBe(false);

      // Leaving the embedded removal review dismisses its confirmation.
      await problems.getByTestId("app-review").getByRole("button", { name: "Approve this change", exact: true }).click();
      await expect(dialog).toContainText("Run this deletion?");
      await expect(dialog.getByRole("button", { name: "Approve this change", exact: true })).toBeEnabled();
      const beforeSwitch = seenMutations.length;
      await page.evaluate(() => {
        history.pushState(null, "", "/apps/cap_retry_d");
        window.dispatchEvent(new PopStateEvent("popstate"));
      });
      await expect(page.getByTestId("app-header")).toContainText("Retry Delta");
      await expect(dialog).toHaveCount(0);
      expect(seenMutations.slice(beforeSwitch)).toEqual([]);
      // The newly mounted app's normal review is the completion witness.
      await page.getByTestId("app-header").getByRole("button", { name: "Review again", exact: true }).click();
      await expect(page.getByTestId("app-problems").getByTestId("app-review")).toBeVisible();
      expect(seenMutations.some((entry) => entry.endsWith("/approve"))).toBe(false);

      // Try again on an installed app repeats the change that failed — the
      // same version change, or the same rollback — never a plan of the
      // Source's default ref.
      await page.goto("/apps/cap_retry_d", { waitUntil: "domcontentloaded" });
      await expect(page.getByTestId("app-problems").locator('[data-problem="run_failed"]')).toContainText("The last change couldn't be applied");
      await page.getByTestId("app-header").getByRole("button", { name: "Review again", exact: true }).click();
      await expect(page.getByTestId("app-problems").getByTestId("app-review").getByRole("button", { name: "Allow and apply", exact: true })).toBeVisible();
      expect(revisionBodies).toEqual([{ ref: "v2" }, { ref: "v2" }]);
      runs.set("run_failed_retry_plan", failedPlan({ kind: "rollback", stateVersionId: "sv_retry_prev" }));
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.getByTestId("app-header").getByRole("button", { name: "Review again", exact: true }).click();
      await expect(page.getByTestId("app-problems").getByTestId("app-review").getByRole("button", { name: "Allow and apply", exact: true })).toBeVisible();
      expect(planBodies).toEqual([]);
      expect(seenMutations).toEqual([
        "DELETE /api/v1/capsules/cap_remove_c?immediate=true",
        "DELETE /api/v1/capsules/cap_remove_c?immediate=true",
        "POST /api/v1/capsules/cap_retry_d/revision-plans",
        "POST /api/v1/capsules/cap_retry_d/revision-plans",
        "POST /api/v1/state-versions/sv_retry_prev/rollback-plan",
      ]);
      expect(errors).toEqual([]);
      traffic.assertNoFailures();

      // The server accepts a retry from the failed Run, but the acknowledgement
      // is lost before the browser reloads. The next explicit retry must open
      // the accepted Plan without creating or applying another one.
      const failedRollbackId = "run_failed_rollback_plan";
      runs.set(failedRollbackId, {
        ...failedPlan({ kind: "rollback", stateVersionId: "sv_retry_prev" }),
        id: failedRollbackId,
        status: "failed",
        errorCode: "opentofu_plan_failed",
      });
      const rollbackPath = "/api/v1/state-versions/sv_retry_prev/rollback-plan";
      const retry = page.getByRole("button", { name: "Review changes again", exact: true });
      const mutationFloor = seenMutations.length;
      await page.goto(`/runs/${failedRollbackId}`, { waitUntil: "domcontentloaded" });
      loseRollbackAck = true;
      const lost = page.waitForResponse((response) => new URL(response.url()).pathname === rollbackPath && response.status() === 502);
      await retry.click();
      await lost;
      const acceptedPlan = [...rollbackPlansByKey.values()].at(-1);
      expect(acceptedPlan).toBe("run_retry_rollback_2");
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(retry).toBeEnabled();
      expect(seenMutations.slice(mutationFloor)).toEqual([`POST ${rollbackPath}`]);
      await retry.click();
      await expect(page).toHaveURL(new RegExp(`/runs/${acceptedPlan}$`, "u"));
      expect(rollbackPlansByKey.size).toBe(2);
      expect(seenMutations.slice(mutationFloor)).toEqual([`POST ${rollbackPath}`, `POST ${rollbackPath}`]);
      expect(errors).toEqual([]);
    });

    for (const scenario of ["states", "reviewDifferentConnection", "reviewDifferentConnectionInventoryUnavailable", "reviewDifferentConnectionPreflightDeadline", "reviewDifferentConnectionLostResponse", "reviewDifferentConnectionReadbackDeadline", "reviewDifferentConnectionSavedLate", "reviewDifferentConnectionTimedOut", "reviewDifferentConnectionReserved", "reviewDifferentConnectionReloaded", "reviewDifferentConnectionApprovedElsewhere", "reviewDifferentConnectionRejected", "reviewDifferentConnectionSetupRequired", "reviewDifferentConnectionRemoved", "staleReview", "staleReviewSetupRequired", "lostReplacementResponse", "lostReplacementOnInstalledApp", "partialRecovery", "replacementExpiresBeforeReview", "replacementRowDisappears", "replacementRowBecomesRequired", "replacementInventoryChanges", "replacementAccountChanges", "firstRemovalReserved", "sharedKeyConflict", "effectiveRequiredNoOption", "effectiveRequiredWithOption", "restoreOriginal", "effectiveHealthyOptional", "unusedUnavailable", "scheduledUnavailable", "uninstallScheduledDuringReplacement", "unusedOnlyUnavailable", "firstRemovalRefusal", "failedOpenReview", "indeterminateOpenReview", "noReplacement", "refreshInitialReplacement", "reverifyReplacement", "unconfirmedNewReplacement"] as const) test({
      states: "each state the server reports reads as it is, with its one next step in place",
      reviewDifferentConnection: "an owner can choose another uninstall connection before approving",
      reviewDifferentConnectionInventoryUnavailable: "an uninstall review holds old approval until checking replacement connections finishes",
      reviewDifferentConnectionPreflightDeadline: "an uninstall review can retry when prerequisite reads time out",
      reviewDifferentConnectionLostResponse: "a missing uninstall Plan response keeps the previous approval held during readback",
      reviewDifferentConnectionReadbackDeadline: "an uninstall review can refresh after its replacement readback times out",
      reviewDifferentConnectionSavedLate: "an uninstall connection change keeps the old approval held when its Plan is saved late",
      reviewDifferentConnectionTimedOut: "an uninstall Plan save timeout keeps old approval held and permits an explicit new review",
      reviewDifferentConnectionReserved: "a timed-out removal reads only its reserved Plan before an explicit cancel",
      reviewDifferentConnectionReloaded: "reloading during an uninstall connection change keeps the old approval held",
      reviewDifferentConnectionApprovedElsewhere: "a held uninstall review stays in the same tab if the old Plan was approved elsewhere",
      reviewDifferentConnectionRejected: "a definite uninstall connection mismatch releases only its provisional hold",
      reviewDifferentConnectionSetupRequired: "a policy refusal when changing uninstall connections releases the previous review",
      reviewDifferentConnectionRemoved: "a connection removed as uninstall review begins lets the owner choose another key",
      staleReview: "a refused uninstall Apply can open a fresh review with another connection",
      staleReviewSetupRequired: "an uninstall connection rejected by the current policy can be replaced after approval",
      lostReplacementResponse: "a lost replacement Plan response leaves its saved uninstall review reachable",
      lostReplacementOnInstalledApp: "a lost replacement Plan response leaves its saved uninstall review reachable on an installed app",
      partialRecovery: "a partial uninstall can replace more than the unavailable original connection",
      replacementExpiresBeforeReview: "an expired selected uninstall key does not submit a partial selection",
      replacementRowDisappears: "an uninstall with a withdrawn binding allows a fresh selection",
      replacementRowBecomesRequired: "uninstall review rechecks a newly required binding on the same Run",
      replacementInventoryChanges: "uninstall review refreshes a removed key and offers the newly verified key",
      replacementAccountChanges: "uninstall review rechecks the account of a selected key before sending a Plan",
      firstRemovalReserved: "an uninstall without an open review can read its reserved Plan and cancel it",
      sharedKeyConflict: "a shared-key Destroy Plan failure explains how to review both provider rows with one verified connection",
      effectiveRequiredNoOption: "a failed uninstall cannot review another replacement while its effective key has no alternative",
      effectiveRequiredWithOption: "a failed uninstall requires the effective unavailable key even when another replacement is selected",
      restoreOriginal: "a failed uninstall can restore its original connection and select it for a second binding",
      effectiveHealthyOptional: "a prior effective key can keep a revoked original without forcing its replacement",
      unusedUnavailable: "uninstall replacement only asks for unavailable connections used by the applied plan",
      scheduledUnavailable: "an owner can review uninstall with a replacement when scheduling is available",
      uninstallScheduledDuringReplacement: "a newly scheduled uninstall stops a pending replacement review",
      unusedOnlyUnavailable: "ordinary uninstall proceeds when only an unused saved alias is unavailable",
      firstRemovalRefusal: "a refused first uninstall refreshes the app and offers a replacement connection",
      failedOpenReview: "a failed uninstall offers another connection inside its open review",
      indeterminateOpenReview: "an indeterminate uninstall offers no new removal from its open review",
      noReplacement: "uninstall recovery opens connections when no verified replacement is available",
      refreshInitialReplacement: "uninstall recovery refreshes an empty connection chooser without leaving the app",
      reverifyReplacement: "uninstall recovery can return after rechecking a saved connection",
      unconfirmedNewReplacement: "uninstall waits for explicit verification of a new replacement after an unreadable response",
    }[scenario], async ({ page }) => {
      const lostReplacementOnInstalledApp = scenario === "lostReplacementOnInstalledApp";
      const replacementReadbackDeadline = scenario === "reviewDifferentConnectionReadbackDeadline";
      const savesReplacementLate = scenario === "reviewDifferentConnectionSavedLate" || replacementReadbackDeadline;
      const replacementReserved = scenario === "reviewDifferentConnectionReserved";
      const replacementSaveTimesOut = scenario === "reviewDifferentConnectionTimedOut" || replacementReserved;
      const approvedElsewhere = scenario === "reviewDifferentConnectionApprovedElsewhere";
      const reloadsBeforeReplacementResponse = scenario === "reviewDifferentConnectionReloaded" || approvedElsewhere;
      const replacementPreflightDeadline = scenario === "reviewDifferentConnectionPreflightDeadline";
      const replacementInventoryUnavailable = scenario === "reviewDifferentConnectionInventoryUnavailable" || replacementPreflightDeadline;
      let stallOwnershipPreflight = false;
      let ownershipPreflightStarted = false;
      let finishOwnershipPreflight = () => {};
      const ownershipPreflightPending = replacementPreflightDeadline
        ? new Promise<void>((resolve) => { finishOwnershipPreflight = resolve; })
        : Promise.resolve();
      let stallAppPreflight = false;
      let appPreflightStarted = false;
      let finishAppPreflight = () => {};
      const appPreflightPending = replacementPreflightDeadline
        ? new Promise<void>((resolve) => { finishAppPreflight = resolve; })
        : Promise.resolve();
      let checkInventory = false;
      let inventoryCheckStarted = false;
      let finishInventoryCheck = () => {};
      const inventoryCheckPending = replacementInventoryUnavailable
        ? new Promise<void>((resolve) => { finishInventoryCheck = resolve; })
        : Promise.resolve();
      const replacementSetupRequired = scenario === "reviewDifferentConnectionSetupRequired";
      const replacementRemoved = scenario === "reviewDifferentConnectionRemoved";
      const replacementIsRejected = scenario === "reviewDifferentConnectionRejected" || replacementSetupRequired || replacementRemoved;
      const lostResponseBeforeApproval = scenario === "reviewDifferentConnectionLostResponse" || savesReplacementLate;
      const reviewDifferentConnection = scenario === "reviewDifferentConnection" || replacementInventoryUnavailable ||
        lostResponseBeforeApproval ||
        replacementSaveTimesOut || reloadsBeforeReplacementResponse || replacementIsRejected;
      const staleReviewSetupRequired = scenario === "staleReviewSetupRequired";
      const startsAwaitingApproval = reviewDifferentConnection || scenario === "staleReview" || staleReviewSetupRequired;
      const installedUninstallReview = startsAwaitingApproval || lostReplacementOnInstalledApp;
      const lostReplacementResponse = scenario === "lostReplacementResponse" || lostReplacementOnInstalledApp;
      const staleUninstallReview = scenario === "staleReview" || staleReviewSetupRequired || lostReplacementResponse;
      const firstRemovalReserved = scenario === "firstRemovalReserved";
      const replacementExpiresBeforeReview = scenario === "replacementExpiresBeforeReview";
      const replacementRowDisappears = scenario === "replacementRowDisappears";
      const replacementRowBecomesRequired = scenario === "replacementRowBecomesRequired";
      let requireSecondRecoveryRow = false;
      const replacementInventoryChanges = scenario === "replacementInventoryChanges";
      const replacementAccountChanges = scenario === "replacementAccountChanges";
      const recheckReplacements = replacementInventoryChanges || replacementAccountChanges;
      let replacementInventoryChanged = false;
      const partialRecovery = scenario === "partialRecovery" || firstRemovalReserved ||
        replacementExpiresBeforeReview || replacementRowDisappears || replacementRowBecomesRequired || recheckReplacements;
      let omitSecondRecoveryRow = false;
      const replacementExpiry = "2026-11-25T12:01:00.000Z";
      const sharedKeyConflict = scenario === "sharedKeyConflict";
      const effectiveRequiredNoOption = scenario === "effectiveRequiredNoOption";
      const effectiveRequiredWithOption = scenario === "effectiveRequiredWithOption";
      const effectiveHealthyOptional = scenario === "effectiveHealthyOptional";
      const restoreOriginal = scenario === "restoreOriginal";
      const effectiveRecovery = effectiveRequiredNoOption || effectiveRequiredWithOption || effectiveHealthyOptional || restoreOriginal;
      const scheduleDuringReplacement = scenario === "uninstallScheduledDuringReplacement";
      const canScheduleUninstall = scenario === "scheduledUnavailable" || scheduleDuringReplacement;
      let scheduleOnNextAppRead = false;
      let reservationReadStarted = false;
      let releaseReservationRead = () => {};
      const reservationRead = scheduleDuringReplacement
        ? new Promise<void>((resolve) => { releaseReservationRead = resolve; })
        : Promise.resolve();
      const unusedUnavailable = scenario === "unusedUnavailable" || canScheduleUninstall;
      const unusedOnlyUnavailable = scenario === "unusedOnlyUnavailable";
      const firstRemovalRefusal = scenario === "firstRemovalRefusal";
      const replacementAccountId = "a".repeat(32);
      const otherAccountId = "b".repeat(32);
      const cloudflareAccount = (accountId: string, workersSubdomain: string) => ({
        credentialVerification: {
          kind: "takosumi.credential-verification@v1",
          capabilities: ["cloudflare.account-workers-subdomain.v1"],
          verifierId: "cloudflare/account-workers-subdomain@v1",
        },
        scopeHints: {
          providerSettings: { accountId, workersSubdomain },
          moduleInputDefaults: {
            cloudflare_account_id: accountId,
            cloudflare_workers_subdomain: workersSubdomain,
          },
        },
      });
      const indeterminateOpenReview = scenario === "indeterminateOpenReview";
      const openReviewFailure = scenario === "failedOpenReview" || indeterminateOpenReview;
      const reverifyReplacement = scenario === "reverifyReplacement";
      const refreshInitialReplacement = scenario === "refreshInitialReplacement";
      const unconfirmedNewReplacement = scenario === "unconfirmedNewReplacement";
      const noReplacement = scenario === "noReplacement" || refreshInitialReplacement || reverifyReplacement || unconfirmedNewReplacement;
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      const installAttemptPath = "/api/v1/install-plans/gip_00000000005ea7e5";
      const installReconcilePath = `${installAttemptPath}/reconcile`;
      const revisionAttemptPath = "/api/v1/revision-plans/grp_states_e";
      const revisionReconcilePath = `${revisionAttemptPath}/reconcile`;
      if (scenario === "states") {
        await page.clock.install();
        await page.addInitScript(() => {
          const send = window.fetch.bind(window);
          window.fetch = async (input, init) => {
            const response = await send(input, init);
            if (init?.method === "POST" && response.ok &&
              document.documentElement.dataset.holdProgressPath === new URL(response.url).pathname) {
              Object.defineProperty(response, "json", { value: () => new Promise(() => {}) });
            }
            return response;
          };
        });
      }
      if (replacementExpiresBeforeReview) {
        await page.clock.setFixedTime(new Date("2026-11-25T12:00:00.000Z"));
      }
      const errors = pageErrors(page);
      const traffic = monitorDashboardTraffic(page, mode);
      const origin = resolvePortableOrigin();
      const seenMutations: string[] = [];
      const ID = "cap_states_e";
      const NAME = "State Echo";
      const now = "2026-10-20T00:00:00.000Z";
      type Scene = "uninstall_scheduled" | "uninstall_immediate" | "uninstall_failed" | "uninstall_stale_review" | "updating" | "policy_blocked" | "installing" | "install_stalled" | "awaiting_input" | "awaiting_your_input" | "revision_stalled" | "revision_stalled_behind_review" | "review_pending" | "incomplete" | "uninstalled";
      let scene: Scene = partialRecovery || sharedKeyConflict || effectiveRecovery ? "uninstall_failed"
        : firstRemovalRefusal || unusedUnavailable || unusedOnlyUnavailable || noReplacement ? "uninstall_immediate"
          : reviewDifferentConnection || staleUninstallReview || openReviewFailure ? "uninstall_stale_review" : "uninstall_scheduled";
      let connectionRemoved = noReplacement;
      let replacementAvailable = reverifyReplacement || (!noReplacement && !restoreOriginal);
      let replacementVerified = !noReplacement;
      let incompleteReplacementTested = false;
      let replacementTesting = false;
      let replacementTestPosts = 0;
      let releaseReplacementVerification = () => {};
      const replacementVerification = noReplacement
        ? new Promise<void>((resolve) => { releaseReplacementVerification = resolve; })
        : Promise.resolve();
      const replacementPlanBodies: unknown[] = [];
      let finishReplacementPlan = () => {};
      const replacementPlanPending = reviewDifferentConnection
        ? new Promise<void>((resolve) => { finishReplacementPlan = resolve; })
        : Promise.resolve();
      let finishReplacementReadback = () => {};
      const replacementReadbackPending = lostResponseBeforeApproval || replacementSaveTimesOut
        ? new Promise<void>((resolve) => { finishReplacementReadback = resolve; })
        : Promise.resolve();
      let replacementReadbackStarted = false;
      let stallManualReadback = false;
      let manualReadbackStarted = false;
      let finishManualReadback = () => {};
      const manualReadbackPending = replacementReadbackDeadline
        ? new Promise<void>((resolve) => { finishManualReadback = resolve; })
        : Promise.resolve();
      let failedUninstallBindingReads = 0;
      let sharedKeyFailedAppReads = 0;
      let sharedKeyFailedRunReads = 0;
      let firstRemovalAttempts = 0;
      let appReadsAfterFirstRemoval = 0;
      const connectionProblem = {
        code: "connection_unavailable", severity: "error", provider: "registry.opentofu.org/cloudflare/cloudflare", connectionId: "conn_removed", connectionStatus: "revoked",
      } as const;
      const unusedConnectionProblem = {
        ...connectionProblem, connectionId: "conn_unused", connectionStatus: "expired" as const,
      };
      let attemptAwaitsInput = false;
      let installReviewSaved = false;
      let revisionReviewSaved = false;
      let viewUnavailable = false;
      const uninstallReservationId = "uninstall_states_e";
      const capsule = () => ({
        id: ID, workspaceId: "ws_alpha", name: NAME, slug: "state-echo", sourceId: "src_states_e", installConfigId: "cfg_states_e",
        environment: "production",
        ...(scene === "installing" || scene === "install_stalled" || scene === "awaiting_input" || scene === "awaiting_your_input" || scene === "uninstalled" ? { currentStateGeneration: 0 } : { currentStateVersionId: "sv_states_e", currentStateGeneration: 1 }),
        status: scene === "uninstall_scheduled" ? "uninstalled" : scene === "uninstalled" ? "destroyed" : scene === "installing" || scene === "install_stalled" || scene === "awaiting_input" || scene === "awaiting_your_input" ? "pending" : "active",
        ...(scene === "uninstall_scheduled" ? { uninstall: {
          id: uninstallReservationId, revision: 1, phase: "scheduled", requestedAt: now,
          scheduledDestroyAt: deleteAfter, previousStatus: "active",
        } } : {}),
        createdAt: now, updatedAt: now,
      });
      const deleteAfter = "2099-01-08T00:00:00.000Z";
      const blockedPlan = {
        ...lifecycleRun("run_blocked_plan", "plan", "succeeded", "2026-10-21T00:00:00.000Z", { capsuleId: ID }),
        policyStatus: "deny", summary: { add: 1, change: 0, destroy: 0 },
        planResources: [{ address: "aws_s3_bucket.files", type: "aws_s3_bucket", actions: ["create"] }],
        policyReasons: [
          { code: "provider_not_allowed", layer: "provider", provider: "registry.opentofu.org/hashicorp/aws" },
          { code: "resource_type_not_allowed", layer: "resource", resourceType: "aws_s3_bucket" },
        ],
      };
      const updateApply = { ...lifecycleRun("run_states_apply", "apply", "running", "2026-10-22T00:00:00.000Z", { capsuleId: ID, planRunId: "run_states_plan" }) };
      const installPlan = {
        ...lifecycleRun("run_install_plan", "plan", "succeeded", "2026-10-23T00:00:00.000Z", { capsuleId: ID }),
        policyStatus: "pass", summary: { add: 1, change: 0, destroy: 0 },
        planResources: [{ address: "cloudflare_workers_script.app", type: "cloudflare_workers_script", actions: ["create"] }],
      };
      const revisionPlanRun = {
        ...lifecycleRun("run_revision_continued", "plan", "succeeded", "2026-10-24T00:00:00.000Z", { capsuleId: ID }),
        policyStatus: "pass", summary: { add: 0, change: 1, destroy: 0 }, origin: { kind: "revision", ref: "v2" },
        planResources: [{ address: "cloudflare_workers_script.app", type: "cloudflare_workers_script", actions: ["update"] }],
      };
      const failedRemoval = lifecycleRun("run_failed_removal", "destroy_apply", "failed", now, {
        capsuleId: ID, planRunId: "run_refused_uninstall",
        errorCode: indeterminateOpenReview ? "runner_mutation_indeterminate" : "apply_failed",
      });
      const recoveryPlan = {
        ...lifecycleRun("run_states_destroy_recovery", "destroy_plan", "waiting_approval", now, { capsuleId: ID }),
        policyStatus: "pass", requiresApproval: true, summary: { add: 0, change: 0, destroy: 1 },
        planResources: [{ address: "cloudflare_workers_script.app", type: "cloudflare_workers_script", actions: ["delete"] }],
      };
      const reservedPlan = { ...recoveryPlan, id: "plan_0123456789abcdef", status: "queued" as const };
      let reservedReadback: "missing" | "other-workspace" | "saved" | "cancelled" = "missing";
      let reservedReads = 0;
      let advertisesQueuedRemoval = false;
      const sharedKeyFailedPlan = {
        ...recoveryPlan, id: "run_shared_key_conflict", status: "failed" as const,
        errorCode: "provider_credential_env_conflict",
      };
      let sharedKeyPlanPhase: "initial" | "failed" | "ready" = "initial";
      const refusedPlan = {
        ...recoveryPlan, id: "run_refused_uninstall",
        status: startsAwaitingApproval ? "waiting_approval" as const : "succeeded" as const,
      };
      let currentUninstallReview: Pick<typeof recoveryPlan, "id" | "status"> = refusedPlan;
      let staleReviewApplyAttempts = 0;
      const runsById = new Map<string, Record<string, unknown>>([
        [blockedPlan.id, blockedPlan], [updateApply.id, updateApply], [installPlan.id, installPlan],
        [revisionPlanRun.id, revisionPlanRun], [recoveryPlan.id, recoveryPlan], [sharedKeyFailedPlan.id, sharedKeyFailedPlan],
        [failedRemoval.id, failedRemoval], [refusedPlan.id, refusedPlan],
      ]);
      // Older history: thirty-two applied changes, read twenty at a time.
      const olderRuns = Array.from({ length: 32 }, (_, index) =>
        lifecycleRun(`run_old_${String(index).padStart(2, "0")}`, "apply", "succeeded", new Date(Date.parse("2026-09-01T00:00:00.000Z") + index * 3_600_000).toISOString(), { capsuleId: ID }));
      const screen = { interfaceId: "if_states_e", name: "app.launcher", title: NAME, url: "https://apps.example.test/state-echo" };
      const view = () => {
        switch (scene) {
          case "uninstall_scheduled":
            return appView(ID, NAME, {
              status: "uninstalled", state: "uninstall_scheduled", primaryAction: "cancel_uninstall", screens: [screen],
              problems: [...(connectionRemoved ? [connectionProblem] : []), { code: "uninstall_scheduled", severity: "warning" }],
              uninstall: { mode: "scheduled", graceDays: 7, scheduled: { id: uninstallReservationId, phase: "scheduled", requestedAt: now, deleteAfter, cancellable: true, blocked: false, preDestroyExport: { status: "skipped" } } },
            });
          case "uninstall_immediate":
            return appView(ID, NAME, {
              screens: [screen],
              ...(unusedUnavailable
                ? { problems: [connectionProblem, unusedConnectionProblem], state: "needs_attention", primaryAction: "fix_connection" }
                : unusedOnlyUnavailable
                  ? { problems: [unusedConnectionProblem], state: "needs_attention", primaryAction: "fix_connection" }
                : connectionRemoved ? { problems: [connectionProblem] } : {}),
              uninstall: {
                mode: canScheduleUninstall ? "scheduled" : "none", impact: { usedBy: [] },
                ...(canScheduleUninstall ? { graceDays: 7 } : {}),
                ...(unusedUnavailable ? { recoveryConnectionIds: ["conn_removed"] } : {}),
                ...(unusedOnlyUnavailable ? { requiredConnectionIds: ["conn_removed"] } : {}),
              },
            });
          case "uninstall_failed":
            if (advertisesQueuedRemoval) return appView(ID, NAME, {
              state: "uninstalling", primaryAction: "none", latestRun: reservedPlan,
              progress: { revisionPreparing: false, run: reservedPlan },
            });
            return appView(ID, NAME, {
              screens: [screen],
              ...(sharedKeyConflict && sharedKeyPlanPhase === "ready"
                ? {
                    state: "installed" as const, primaryAction: "review" as const,
                    latestRun: recoveryPlan,
                    progress: { revisionPreparing: false, review: { runId: recoveryPlan.id, runType: "destroy_plan" as const } },
                    problems: [],
                  }
                : {
                    state: "needs_attention" as const, primaryAction: "retry" as const,
                    latestRun: sharedKeyConflict && sharedKeyPlanPhase === "failed" ? sharedKeyFailedPlan : failedRemoval,
                    problems: [
                      ...(partialRecovery || effectiveRequiredWithOption || effectiveHealthyOptional ? [connectionProblem] : []),
                      ...(effectiveRequiredNoOption ? [{ ...connectionProblem, provider: "registry.opentofu.org/hashicorp/aws", connectionId: "conn_aws_required" }] : []),
                      sharedKeyConflict && sharedKeyPlanPhase === "failed"
                        ? { code: "run_failed", severity: "error", runId: sharedKeyFailedPlan.id, runType: "destroy_plan" }
                        : { code: "run_failed", severity: "error", runId: failedRemoval.id, runType: "destroy_apply" },
                    ],
                  }),
              uninstall: {
                mode: "none", impact: { usedBy: [] },
                ...(effectiveRecovery ? { unavailableRecoveryConnectionIds: effectiveRequiredNoOption
                  ? ["conn_aws_required"] : restoreOriginal ? ["conn_removed", "conn_second"]
                    : effectiveRequiredWithOption ? ["conn_removed"] : [] } : {}),
                ...(replacementRowBecomesRequired ? {
                  recoveryConnectionIds: ["conn_removed", "conn_second"],
                  unavailableRecoveryConnectionIds: requireSecondRecoveryRow ? ["conn_removed", "conn_second"] : ["conn_removed"],
                } : {}),
                ...(restoreOriginal ? { restorableOriginalConnectionIds: ["conn_removed", "conn_second"] } : {}),
                ...(replacementRowDisappears ? {
                  recoveryConnectionIds: omitSecondRecoveryRow ? ["conn_removed"] : ["conn_removed", "conn_second"],
                } : {}),
              },
            });
          case "uninstall_stale_review":
            return appView(ID, NAME, {
              ...(installedUninstallReview
                ? { status: "active", state: (savesReplacementLate || reloadsBeforeReplacementResponse) &&
                    currentUninstallReview.id === recoveryPlan.id ? "needs_attention" : "installed", primaryAction: "open", screens: [screen] }
                : { status: "uninstalled", state: "uninstalling", primaryAction: "review" }),
              latestRun: { ...recoveryPlan, ...currentUninstallReview },
              progress: { revisionPreparing: false, review: { runId: currentUninstallReview.id, runType: "destroy_plan" } },
              uninstall: installedUninstallReview
                ? { mode: "none", impact: { usedBy: [] }, ...(reviewDifferentConnection ? { recoveryConnectionIds: ["conn_removed"] } : {}) }
                : { mode: "scheduled", graceDays: 7, scheduled: { phase: "destroying", requestedAt: now, deleteAfter, cancellable: false, blocked: true } },
            });
          case "updating":
            return appView(ID, NAME, {
              state: "updating", primaryAction: "none",
              progress: { revisionPreparing: false, run: { id: updateApply.id, type: "apply", status: "running", createdAt: updateApply.createdAt } },
            });
          case "policy_blocked":
            return appView(ID, NAME, {
              state: "needs_attention", primaryAction: "review", screens: [screen, { ...screen, interfaceId: "if_states_docs", name: "app.docs", title: "Docs", url: "https://apps.example.test/state-echo-docs" }],
              problems: [{ code: "policy_blocked", severity: "error", runId: blockedPlan.id, runType: "plan" }],
            });
          case "installing":
            return appView(ID, NAME, {
              status: "pending", applied: false, state: "installing", primaryAction: "review",
              progress: { revisionPreparing: false, review: { runId: installPlan.id, runType: "plan" } },
              uninstall: { mode: "discard" },
            });
          case "install_stalled":
            // The install attempt that owns this app stopped moving.
            return appView(ID, NAME, {
              status: "pending", applied: false, state: "needs_attention", primaryAction: "continue_install",
              problems: [{ code: "install_incomplete", severity: "error" }],
              progress: { revisionPreparing: false, installPlanId: "gip_00000000005ea7e5" },
              uninstall: { mode: "discard" },
            });
          case "awaiting_input":
            // Someone else's install attempt waits for their input.
            return appView(ID, NAME, {
              status: "pending", applied: false, state: "installing", primaryAction: "none",
              progress: { revisionPreparing: true, installPlanId: "gip_states_e", installPlanAwaitingInput: "other" },
              uninstall: { mode: "discard" },
            });
          case "awaiting_your_input":
            // The viewer's own install attempt waits for their input.
            return appView(ID, NAME, {
              status: "pending", applied: false, state: "installing", primaryAction: "none",
              progress: { revisionPreparing: true, installPlanId: "gip_00000000005ea7e5", installPlanAwaitingInput: "viewer" },
              uninstall: { mode: "discard" },
            });
          case "revision_stalled":
            return appView(ID, NAME, {
              screens: [screen],
              version: { current: { sourceSnapshotId: "snap_e", ref: "v1", path: ".", commit: PORTABLE_SOURCE_COMMIT }, updateAvailable: true, stale: false, autoUpdate: false },
              progress: { revisionPreparing: false, revisionPlanId: "grp_states_e" },
            });
          case "revision_stalled_behind_review":
            // A newer change waits for its review while an older one stopped.
            return appView(ID, NAME, {
              screens: [screen],
              version: { current: { sourceSnapshotId: "snap_e", ref: "v1", path: ".", commit: PORTABLE_SOURCE_COMMIT }, updateAvailable: true, stale: false, autoUpdate: false },
              progress: { revisionPreparing: false, revisionPlanId: "grp_states_e", review: { runId: revisionPlanRun.id, runType: "plan" } },
            });
          case "review_pending":
            return appView(ID, NAME, {
              screens: [screen],
              version: { current: { sourceSnapshotId: "snap_e", ref: "v1", path: ".", commit: PORTABLE_SOURCE_COMMIT }, updateAvailable: true, stale: false, autoUpdate: false },
              progress: { revisionPreparing: false, review: { runId: revisionPlanRun.id, runType: "plan" } },
            });
          case "incomplete":
            return appView(ID, NAME, { incomplete: ["screens", "version"], ...(connectionRemoved ? { problems: [connectionProblem] } : {}) });
          case "uninstalled":
            return appView(ID, NAME, {
              // A screen listed for a removed app is never offered.
              status: "destroyed", applied: false, state: "uninstalled", primaryAction: "reinstall", screens: [screen],
              displayName: { en: "State Echo", ja: "State Echo" },
              version: {
                uninstalled: true, updateAvailable: false, stale: false, autoUpdate: false,
                reinstall: {
                  url: "https://github.com/example/state-echo.git", commit: PORTABLE_SOURCE_COMMIT,
                  sourcePath: "apps/state", modulePath: "deploy/opentofu",
                },
              },
              uninstall: { mode: "none" },
            });
        }
      };

      await page.route("**/api/v1/**", async (route) => {
        const request = route.request();
        const url = new URL(request.url());
        const path = url.pathname;
        if (shouldRecordControlPlaneMutation(mode, origin, request.url(), request.method())) {
          seenMutations.push(`${request.method()} ${path}`);
        }
        if (path === "/api/v1/apps") {
          if (stallOwnershipPreflight) {
            ownershipPreflightStarted = true;
            await ownershipPreflightPending;
            await route.fulfill({ status: 401, json: { error: "fixture_late_ownership_response" } }).catch(() => {});
            return;
          }
          return route.fulfill({ json: { apps: [{
            capsuleId: ID,
            name: NAME,
            role: "owner",
            ownerDisplayName: "Portable E2E",
            state: "installed",
            primaryAction: "open",
          }] } });
        }
        const base = `/api/v1/capsules/${ID}`;
        if (noReplacement && path === "/api/v1/credential-recipes") {
          return route.fulfill({ json: { recipes: REFERENCE_CREDENTIAL_RECIPES } });
        }
        if (noReplacement && path === "/api/v1/connections" && request.method() === "POST") {
          expect(request.postDataJSON()).toMatchObject({
            provider: "cloudflare/cloudflare",
            credentialRecipe: { id: "cloudflare", authMode: "api_token", secretPartition: "provider-credentials" },
            displayName: "Existing Cloudflare connection",
            values: { CLOUDFLARE_API_TOKEN: "fixture-only-token", CLOUDFLARE_ACCOUNT_ID: "fixture-account" },
          });
          replacementAvailable = true;
          return route.fulfill({ status: 201, json: { connection: {
            id: "conn_saved", displayName: "Existing Cloudflare connection", providerSource: connectionProblem.provider,
            scope: "personal", status: "pending",
          } } });
        }
        if (noReplacement && path === "/api/v1/connections/conn_saved/test" && request.method() === "POST") {
          replacementTesting = true;
          replacementTestPosts += 1;
          await replacementVerification;
          replacementVerified = true;
          if (unconfirmedNewReplacement && replacementTestPosts === 2) {
            return route.fulfill({ status: 403, json: { error: "forbidden" } });
          }
          return route.fulfill({ json: unconfirmedNewReplacement && replacementTestPosts === 1 ? {} : { status: "verified" } });
        }
        if (reverifyReplacement && path === "/api/v1/connections/conn_incomplete/test" && request.method() === "POST") {
          incompleteReplacementTested = true;
          return route.fulfill({ json: { status: "verified" } });
        }
        if (path === "/api/v1/connections" && checkInventory) {
          inventoryCheckStarted = true;
          await inventoryCheckPending;
          if (replacementPreflightDeadline) {
            await route.fulfill({ status: 401, json: { error: "fixture_late_connection_response" } }).catch(() => {});
            return;
          }
          return route.fulfill({ status: 503, json: { error: "connections_unavailable" } });
        }
        if (path === "/api/v1/connections") return route.fulfill({ json: { connections: [
          { id: "conn_removed", displayName: "Original Cloudflare connection", providerSource: connectionProblem.provider, scope: "personal",
            status: partialRecovery || effectiveRequiredWithOption || effectiveHealthyOptional || (firstRemovalRefusal && connectionRemoved) || unusedUnavailable || noReplacement ? "revoked" : "verified",
            ...(restoreOriginal || reviewDifferentConnection ? cloudflareAccount(replacementAccountId, "fixture-team") : {}),
          },
          ...(replacementAvailable ? [{ id: "conn_saved", displayName: "Existing Cloudflare connection", providerSource: connectionProblem.provider, scope: "personal", status: replacementVerified ? "verified" : "pending",
            ...(replacementVerified ? replacementAccountChanges && replacementInventoryChanged
              ? cloudflareAccount(otherAccountId, "other-team")
              : cloudflareAccount(replacementAccountId, "fixture-team") : {}),
            ...(replacementExpiresBeforeReview ? { expiresAt: replacementExpiry } : {}),
          }] : []),
          ...(replacementExpiresBeforeReview || replacementRowDisappears || replacementInventoryChanged || replacementRemoved ? [{
            id: "conn_later", displayName: "Other verified key", providerSource: connectionProblem.provider,
            scope: "personal", status: "verified", ...cloudflareAccount(replacementAccountId, "fixture-team"),
          }] : []),
          ...(reverifyReplacement ? [{ id: "conn_incomplete", displayName: "Second Cloudflare connection", providerSource: connectionProblem.provider,
            scope: "personal", status: incompleteReplacementTested ? "verified" : "pending",
          }] : []),
          ...(firstRemovalRefusal ? [{
            id: "conn_other_account", displayName: "Existing Cloudflare connection", providerSource: connectionProblem.provider,
            scope: "personal", status: "verified", ...cloudflareAccount(otherAccountId, "other-team"),
          }, {
            id: "conn_legacy", displayName: "Older Cloudflare connection", providerSource: connectionProblem.provider,
            scope: "personal", status: "verified", scopeHints: cloudflareAccount(otherAccountId, "other-team").scopeHints,
          }, {
            id: "conn_unverified_account", displayName: "Cloudflare token without account confirmation", providerSource: connectionProblem.provider,
            scope: "personal", status: "verified", ...cloudflareAccount(replacementAccountId, "fixture-team"),
            credentialVerification: { kind: "takosumi.credential-verification@v1", verifierId: "cloudflare/token@v1" },
          }] : []),
          { id: "conn_expired", displayName: "Expired connection", providerSource: connectionProblem.provider, scope: "personal", status: "expired" },
          { id: "conn_aws", displayName: "AWS connection", providerSource: "registry.opentofu.org/hashicorp/aws", scope: "personal", status: effectiveRequiredNoOption ? "expired" : "verified" },
          ...(effectiveRequiredNoOption ? [{ id: "conn_aws_required", displayName: "Required AWS connection", providerSource: "registry.opentofu.org/hashicorp/aws", scope: "personal", status: "revoked" }] : []),
          ...(unusedUnavailable || unusedOnlyUnavailable ? [{ id: "conn_unused", displayName: "Unused alias connection", providerSource: connectionProblem.provider, scope: "personal", status: "expired" }] : []),
          ...(scene === "uninstall_failed" ? [{
            id: "conn_second", displayName: "Secondary Cloudflare connection", providerSource: connectionProblem.provider,
            scope: "personal", status: restoreOriginal ? "revoked" : "verified", ...cloudflareAccount(replacementAccountId, "fixture-team"),
          }] : []),
        ] } });
        if (path === `${base}/destroy-plan` && request.method() === "POST") {
          replacementPlanBodies.push(request.postDataJSON());
          if (sharedKeyConflict) {
            sharedKeyPlanPhase = replacementPlanBodies.length === 1 ? "failed" : "ready";
            return route.fulfill({ status: 201, json: { run: sharedKeyPlanPhase === "failed" ? sharedKeyFailedPlan : recoveryPlan } });
          }
          await replacementPlanPending;
          if (replacementRemoved && replacementPlanBodies.length === 1) {
            replacementAvailable = false;
            return route.fulfill({ status: 404, json: { error: {
              code: "not_found", message: "The selected Provider Connection was not found.",
              details: { reason: "provider_connection_setup_required" },
            } } });
          }
          if (replacementIsRejected && !replacementRemoved) {
            return route.fulfill({ status: 409, json: { error: {
              code: "failed_precondition",
              message: "The selected connection could not be verified for removal.",
              details: { reason: replacementSetupRequired
                ? "provider_connection_setup_required"
                : "destroy_connection_recovery_unproven" },
            } } });
          }
          if ((replacementSaveTimesOut || firstRemovalReserved) && replacementPlanBodies.length === 1) {
            return route.fulfill({ status: 409, json: { error: {
              code: "failed_precondition",
              message: "Timed out saving the Plan.",
              details: { reason: "capsule_plan_creation_timeout", stage: "plan_run_create",
                ...(replacementReserved || firstRemovalReserved ? { reservedPlanRunId: reservedPlan.id } : {}) },
            } } });
          }
          if (scene === "uninstall_stale_review" && !savesReplacementLate) currentUninstallReview = recoveryPlan;
          if (lostReplacementResponse || lostResponseBeforeApproval) {
            return route.fulfill({ status: 502, json: { error: { code: "unavailable", message: "The Plan response was lost." } } });
          }
          return route.fulfill({ status: 201, json: { run: recoveryPlan } });
        }
        if (path === `${base}/members`) return route.fulfill({ json: { owner: { accountId: "sub_portable_e2e", displayName: "Portable E2E", email: "portable-e2e@example.test" }, members: [] } });
        if (firstRemovalRefusal && path === base && request.method() === "DELETE" && url.searchParams.get("immediate") === "true") {
          firstRemovalAttempts += 1;
          connectionRemoved = firstRemovalAttempts === 2;
          return route.fulfill({ status: 409, json: { error: {
            code: "failed_precondition",
            message: connectionRemoved ? "Provider Connection conn_removed status revoked is not verified" : "An unrelated conflict.",
            details: { reason: connectionRemoved ? "provider_connection_not_ready" : "unrelated_conflict" },
          } } });
        }
        if (unusedOnlyUnavailable && path === base && request.method() === "DELETE" && url.searchParams.get("immediate") === "true") {
          return route.fulfill({ status: 201, json: { run: recoveryPlan } });
        }
        if (path === base) return route.fulfill({ json: { capsule: capsule(), installConfigReAdoption: { authorityGuard: AUTHORITY_GUARD } } });
        if (path === `${base}/app`) {
          if (scheduleOnNextAppRead) {
            reservationReadStarted = true;
            await reservationRead;
            const app = view();
            return route.fulfill({ json: { app: {
              ...app, state: "uninstall_scheduled", status: "uninstalled", primaryAction: "cancel_uninstall",
              uninstall: {
                ...app.uninstall,
                scheduled: { phase: "scheduled", requestedAt: now, deleteAfter, cancellable: true, blocked: false },
              },
            } } });
          }
          if (stallAppPreflight) {
            appPreflightStarted = true;
            await appPreflightPending;
            await route.fulfill({ status: 401, json: { error: "fixture_late_app_response" } }).catch(() => {});
            return;
          }
          if (stallManualReadback) {
            manualReadbackStarted = true;
            await manualReadbackPending;
            await route.fulfill({ status: 401, json: { error: "fixture_late_readback_response" } }).catch(() => {});
            return;
          }
          if ((lostResponseBeforeApproval || replacementSaveTimesOut) && replacementPlanBodies.length > 0 &&
            (!replacementReadbackDeadline || !replacementReadbackStarted)) {
            replacementReadbackStarted = true;
            await replacementReadbackPending;
            if (replacementReadbackDeadline) {
              await route.fulfill({ status: 401, json: { error: "fixture_late_readback_response" } }).catch(() => {});
              return;
            }
          }
          if (firstRemovalAttempts > 0) appReadsAfterFirstRemoval += 1;
          if (sharedKeyConflict && sharedKeyPlanPhase === "failed") sharedKeyFailedAppReads += 1;
          return viewUnavailable
            ? route.fulfill({ status: 404, json: { error: "fixture_route_not_found" } })
            : route.fulfill({ json: { app: view() } });
        }
        if (path === `${base}/runs`) {
          const all = scene === "policy_blocked" ? [blockedPlan, ...[...olderRuns].reverse()] : [];
          const start = Number(url.searchParams.get("cursor") ?? "0");
          const limit = Number(url.searchParams.get("limit") ?? "50");
          const end = start + limit;
          return route.fulfill({ json: { runs: all.slice(start, end), ...(end < all.length ? { nextCursor: String(end) } : {}) } });
        }
        if (attemptAwaitsInput && path.startsWith("/api/v1/install-plans/gip_00000000005ea7e5")) {
          // The attempt waits for the person: it answers the same way to the
          // app page's reconcile and to the install page's read.
          return route.fulfill({ json: {
            installPlan: {
              id: "gip_00000000005ea7e5", workspaceId: "ws_alpha", createdBy: "sub_portable_e2e", operation: "install", mode: "attempt",
              requestDigest: "sha256:states", source: { name: "state-echo", url: "https://github.com/example/state-echo.git", ref: "v1.4.2", path: "." },
              capsule: { name: "state-echo", environment: "production" }, options: {}, phase: "awaiting_input", awaitingInput: "inputs",
              generation: 4, createdAt: now, updatedAt: now,
            },
            nextAction: "none",
            userAction: {
              kind: "provide_inputs", modulePath: ".", resources: [], connections: [], interfaces: [], variables: [],
              name: { current: "state-echo", proposed: "state-echo", conflict: false }, missing: [],
            },
            links: { self: "/api/v1/install-plans/gip_00000000005ea7e5" },
          } });
        }
        if ((path === installReconcilePath && request.method() === "POST") ||
          (path === installAttemptPath && request.method() === "GET" && installReviewSaved)) {
          installReviewSaved = true;
          return route.fulfill({ json: {
            installPlan: {
              id: "gip_00000000005ea7e5", workspaceId: "ws_alpha", operation: "install", phase: "reviewable", generation: 3,
              capsuleId: ID, planRunId: installPlan.id, createdAt: now, updatedAt: now,
            },
            nextAction: "review_run",
            userAction: { kind: "review_run", planRunId: installPlan.id, capsuleId: ID },
            links: { self: "/api/v1/install-plans/gip_00000000005ea7e5", run: `/api/v1/runs/${installPlan.id}` },
          } });
        }
        if ((path === revisionReconcilePath && request.method() === "POST") ||
          (path === revisionAttemptPath && request.method() === "GET" && revisionReviewSaved)) {
          revisionReviewSaved = true;
          return route.fulfill({ json: {
            revisionPlan: { id: "grp_states_e", operation: "revision", phase: "reviewable", generation: 4, capsuleId: ID, planRunId: revisionPlanRun.id },
            nextAction: "review_run",
            links: { self: "/api/v1/revision-plans/grp_states_e", run: `/api/v1/runs/${revisionPlanRun.id}` },
          } });
        }
        if (path === `${base}/cancel-uninstall-reservation` && request.method() === "POST") {
          scene = "incomplete";
          return route.fulfill({ json: { capsule: capsule() } });
        }
        if (path === `${base}/state-versions`) {
          return route.fulfill({ json: { stateVersions: scene === "installing" || scene === "uninstalled" ? [] : [{ id: "sv_states_e", workspaceId: "ws_alpha", capsuleId: ID, environment: "production", generation: 1, createdByRunId: "run_old_00", createdAt: now }] } });
        }
        if (path === `${base}/provider-bindings` && scene === "uninstall_stale_review") {
          return route.fulfill({ json: { providerBindingSet: {
            id: "pbs_fixture", capsuleId: ID, workspaceId: "ws_alpha", environment: "production",
            bindings: [{ connectionId: reviewDifferentConnection ? "conn_removed" : "conn_old_missing", provider: connectionProblem.provider }],
          } } });
        }
        if (path === `${base}/provider-bindings` && scene === "uninstall_failed") {
          failedUninstallBindingReads += 1;
          return route.fulfill({ json: { providerBindingSet: {
            id: "pbs_fixture", capsuleId: ID, workspaceId: "ws_alpha", environment: "production",
            bindings: [
              { connectionId: "conn_removed", provider: connectionProblem.provider },
              { connectionId: "conn_second", provider: connectionProblem.provider, rootAlias: "secondary" },
              ...(effectiveRequiredNoOption ? [{ connectionId: "conn_aws_required", provider: "registry.opentofu.org/hashicorp/aws" }] : []),
            ],
          } } });
        }
        if (path === `${base}/provider-bindings`) return route.fulfill({ json: { providerBindingSet: null } });
        if (path === `${base}/current-resource-inventory`) return route.fulfill({ json: { inventory: { kind: "takosumi.capsule-current-resource-inventory@v1", capsuleId: ID, workspaceId: "ws_alpha", environment: "production", stateVersionId: "sv_states_e", generation: 1, applyRunId: "run_old_00", planRunId: "run_old_plan", recordedAt: now, availability: "legacy_unavailable" } } });
        if (path === `${base}/usage-summary`) return route.fulfill({ json: { summary: { capsuleId: ID, usdMicros: 0, eventCount: 0, ratedEventCount: 0, unratedEventCount: 0 } } });
        if (path === "/api/v1/capsule-configs/cfg_states_e") {
          return route.fulfill({ json: { installConfig: { id: "cfg_states_e", workspaceId: "ws_alpha", name: NAME, sourceSelector: { url: "https://github.com/example/state-echo.git", path: "." }, modulePath: "deploy/opentofu", policy: {}, variableMapping: {}, variablePresentation: [], outputAllowlist: {}, interfaceBlueprints: [], createdAt: now, updatedAt: now } } });
        }
        if (path === "/api/v1/provider-connections") return route.fulfill({ json: { providerConnections: [] } });
        const runMatch = path.match(/^\/api\/v1\/runs\/([^/]+)(\/[a-z]+)?$/u);
        if ((replacementReserved || firstRemovalReserved) && runMatch?.[1] === reservedPlan.id) {
          const suffix = runMatch[2];
          if (!suffix && request.method() === "GET") {
            reservedReads += 1;
            if (reservedReadback === "missing") return route.fulfill({ status: 404, json: { error: "not_found" } });
            return route.fulfill({ json: { run: {
              ...reservedPlan,
              ...(reservedReadback === "other-workspace" ? { workspaceId: "ws_other" } : {}),
              ...(reservedReadback === "cancelled" ? { status: "cancelled" } : {}),
            } } });
          }
          if (suffix === "/cancel" && request.method() === "POST") {
            reservedReadback = "cancelled";
            return route.fulfill({ json: { run: { ...reservedPlan, status: "cancelled" } } });
          }
          if (suffix === "/cost") return route.fulfill({ json: { cost: { runId: reservedPlan.id, blocked: false, reasons: [] } } });
          if (suffix === "/logs") return route.fulfill({ json: { diagnostics: [], auditEvents: [] } });
          if (suffix === "/stream") return route.fulfill({ status: 200, contentType: "text/event-stream", body: "" });
        }
        if (runMatch && runsById.has(runMatch[1]!)) {
          const [, id, suffix] = runMatch;
          if (suffix === "/cost") return route.fulfill({ json: { cost: { runId: id, billingMode: "disabled", estimatedUsdMicros: 0, ratingStatus: "not_applicable", blocked: false, reasons: [] } } });
          if (suffix === "/logs") return route.fulfill({ json: { diagnostics: [], auditEvents: [] } });
          if (suffix === "/stream") return route.fulfill({ status: 200, contentType: "text/event-stream", body: "" });
          if (reloadsBeforeReplacementResponse && suffix === "/cancel" && id === refusedPlan.id && request.method() === "POST") {
            const cancelled = { ...refusedPlan, status: "cancelled" as const };
            runsById.set(cancelled.id, cancelled);
            return route.fulfill({ json: { run: cancelled } });
          }
          if (startsAwaitingApproval && suffix === "/approve" && id === refusedPlan.id && request.method() === "POST") {
            const approved = { ...refusedPlan, status: "succeeded" as const };
            currentUninstallReview = approved;
            runsById.set(approved.id, approved);
            return route.fulfill({ json: { run: approved } });
          }
          if (suffix === "/apply" && id === refusedPlan.id && request.method() === "POST") {
            if (openReviewFailure) {
              scene = "uninstall_failed";
              return route.fulfill({ status: 201, json: { run: failedRemoval } });
            }
            staleReviewApplyAttempts += 1;
            const refusal = staleReviewSetupRequired
              ? { reason: "provider_connection_setup_required", message: "Connection no longer meets the credential policy." }
              : { reason: "provider_connection_not_ready", message: "connection conn_old_missing is revoked (not verified)" };
            return route.fulfill({ status: 409, json: { error: {
              code: "failed_precondition",
              message: staleReviewApplyAttempts === 1 ? "An unrelated conflict." : refusal.message,
              details: { reason: staleReviewApplyAttempts === 1 ? "unrelated_conflict" : refusal.reason },
            } } });
          }
          if (!suffix) {
            if (sharedKeyConflict && id === sharedKeyFailedPlan.id) sharedKeyFailedRunReads += 1;
            return route.fulfill({ json: { run: runsById.get(id!) } });
          }
        }
        return route.fallback();
      });

      await page.setViewportSize({ width: 1440, height: 900 });
      const app = page.getByTestId("app-page");
      const header = page.getByTestId("app-header");
      const problems = page.getByTestId("app-problems");

      if (noReplacement) {
        await page.goto(`/apps/${ID}`, { waitUntil: "domcontentloaded" });
        await openAppPane(page, "danger");
        const danger = page.getByTestId("app-uninstall");
        const choose = danger.getByRole("button", { name: "Choose connection for uninstall" });
        const reviewRemoval = danger.getByRole("button", { name: "Review removal" });
        await choose.click();
        await expect(danger.getByText("No verified connection is available to select.")).toBeVisible();
        await expect(reviewRemoval).toHaveCount(0);
        if (refreshInitialReplacement) {
          const refreshConnections = danger.getByRole("button", { name: "Refresh connection list", exact: true });
          await expect(refreshConnections).toBeVisible({ timeout: 3_000 });

          // The owner added and verified a key in another tab.
          replacementAvailable = true;
          replacementVerified = true;
          const refreshed = page.waitForResponse((response) =>
            new URL(response.url()).pathname === "/api/v1/connections");
          const currentUrl = page.url();
          await refreshConnections.click();
          expect((await refreshed).status()).toBe(200);
          await expect(page).toHaveURL(currentUrl);
          const choices = danger.getByRole("combobox", { name: "Cloudflare" });
          await expect(choices).toHaveValue("");
          await expect(reviewRemoval).toBeDisabled();
          expect(seenMutations).toEqual([]);
          await choices.selectOption("conn_saved");
          await reviewRemoval.click();
          await expect(page.getByTestId("app-review").getByRole("heading", { name: "What uninstalling removes" })).toBeVisible();
          expect(replacementPlanBodies).toEqual([{
            destroyProviderConnectionReplacements: [{ connectionId: "conn_removed", replacementConnectionId: "conn_saved" }],
          }]);
          expect(seenMutations).toEqual([`POST /api/v1/capsules/${ID}/destroy-plan`]);
          expect(errors).toEqual([]);
          traffic.assertNoFailures();
          return;
        }
        const viewConnections = danger.getByRole("link", { name: "View cloud connections" });
        await expect(viewConnections).toHaveAttribute("href", `/connections?uninstallApp=${ID}`);
        await viewConnections.click();
        await expect(page).toHaveURL(new RegExp(`/connections\\?uninstallApp=${ID}$`, "u"));
        const backToUninstall = page.getByRole("link", { name: "Back to uninstall", exact: true });
        const backToApp = page.getByRole("link", { name: "Back to app", exact: true });
        await expect(backToUninstall).toHaveCount(0);
        await expect(backToApp).toHaveAttribute("href", `/apps/${ID}`);
        // This explicit uninstall intent opens the ordinary connection form.
        // Saving does not make its still-unverified connection a return choice.
        expect(seenMutations).toEqual([]);
        const verificationPath = "POST /api/v1/connections/conn_saved/test";
        const setupMutations = reverifyReplacement ? [verificationPath] : ["POST /api/v1/connections", verificationPath];
        try {
          if (reverifyReplacement) {
            const row = page.getByRole("listitem").filter({ hasText: "Existing Cloudflare connection" });
            await row.locator("summary").click();
            await row.getByRole("button", { name: "Test connection", exact: true }).click();
          } else {
            await page.locator("#connection-provider").selectOption({ label: "Cloudflare — API token" });
            await expect(page.locator("#connection-field-CLOUDFLARE_API_TOKEN")).toBeVisible();
            await page.locator("#connection-display-name").fill("Existing Cloudflare connection");
            await page.locator("#connection-field-CLOUDFLARE_API_TOKEN").fill("fixture-only-token");
            await page.locator("#connection-field-CLOUDFLARE_ACCOUNT_ID").fill("fixture-account");
            await page.getByRole("button", { name: "Save connection", exact: true }).click();
          }
          await expect.poll(() => replacementTesting).toBe(true);
          await expect(backToUninstall).toHaveCount(0);
          await expect(page).toHaveURL(new RegExp(`/connections\\?uninstallApp=${ID}$`, "u"));
          expect(replacementPlanBodies).toEqual([]);
          expect(seenMutations).toEqual(setupMutations);
        } finally {
          releaseReplacementVerification();
        }
        if (unconfirmedNewReplacement) {
          const row = page.getByRole("listitem").filter({ hasText: "Existing Cloudflare connection" });
          await expect(row.getByText("Verified", { exact: true }).first()).toBeVisible();
          await expect(page.getByText("Couldn't confirm the result. Check the status in Connections.")).toBeVisible();
          await expect(backToUninstall).toHaveCount(0);
          expect(seenMutations).toEqual(setupMutations);
          await row.locator("summary").click();
          const verify = row.getByRole("button", { name: "Test connection", exact: true });
          const refused = page.waitForResponse(response =>
            new URL(response.url()).pathname === "/api/v1/connections/conn_saved/test" && response.status() === 403);
          await verify.click();
          await refused;
          await expect(verify).toBeEnabled();
          await expect(backToUninstall).toHaveCount(0);
          setupMutations.push(verificationPath);
          await verify.click();
          setupMutations.push(verificationPath);
        }
        await expect(backToUninstall).toHaveAttribute("href", `/apps/${ID}`);
        if (reverifyReplacement) {
          const row = page.getByRole("listitem").filter({ hasText: "Second Cloudflare connection" });
          await row.locator("summary").click();
          const testConnection = row.getByRole("button", { name: "Test connection", exact: true });
          await testConnection.click();
          await expect(row.getByText("Verified", { exact: true })).toBeVisible();
          await expect(testConnection).toBeEnabled();
          await expect(backToUninstall).toHaveAttribute("href", `/apps/${ID}`);
          setupMutations.push("POST /api/v1/connections/conn_incomplete/test");
        }
        // Verification offers an explicit navigation action; it never returns
        // or chooses the replacement on the person's behalf.
        await expect(page).toHaveURL(new RegExp(`/connections\\?uninstallApp=${ID}$`, "u"));
        await page.getByRole("link", { name: "Connections", exact: true }).click();
        await expect(page).toHaveURL(/\/connections$/u);
        await expect(backToUninstall).toHaveCount(0);
        await expect(backToApp).toHaveCount(0);
        if (reverifyReplacement) {
          // A search-only navigation retains the Connections view. A different
          // app gets its own back link without carrying the prior ready hint.
          await page.evaluate(() => {
            history.pushState(null, "", "/connections?uninstallApp=cap_other");
            window.dispatchEvent(new PopStateEvent("popstate"));
          });
          await expect(backToApp).toHaveAttribute("href", "/apps/cap_other");
          await expect(backToUninstall).toHaveCount(0);
          await page.goBack();
          await expect(page).toHaveURL(/\/connections$/u);
          await expect(backToApp).toHaveCount(0);
        }
        await page.goBack();
        await expect(page).toHaveURL(new RegExp(`/connections\\?uninstallApp=${ID}$`, "u"));
        await expect(backToUninstall).toHaveAttribute("href", `/apps/${ID}`);
        if (reverifyReplacement) {
          await page.reload({ waitUntil: "domcontentloaded" });
          await expect(backToUninstall).toHaveCount(0);
          await expect(backToApp).toHaveAttribute("href", `/apps/${ID}`);
          expect(seenMutations).toEqual(setupMutations);
          await backToApp.click();
        } else {
          await backToUninstall.click();
        }
        await expect(page).toHaveURL(new RegExp(`/apps/${ID}$`, "u"));
        await openAppPane(page, "danger");
        await choose.click();
        const choices = danger.getByRole("combobox", { name: "Cloudflare" });
        await expect(choices).toHaveValue("");
        await expect(reviewRemoval).toBeDisabled();
        if (reverifyReplacement) await expect(choices.locator('option[value="conn_incomplete"]')).toHaveJSProperty("disabled", true);
        await choices.selectOption("conn_saved");
        await reviewRemoval.click();
        await expect(page.getByTestId("app-review").getByRole("heading", { name: "What uninstalling removes" })).toBeVisible();
        expect(replacementPlanBodies).toEqual([{
          destroyProviderConnectionReplacements: [{ connectionId: "conn_removed", replacementConnectionId: "conn_saved" }],
        }]);
        expect(seenMutations).toEqual([
          ...setupMutations,
          `POST /api/v1/capsules/${ID}/destroy-plan`,
        ]);
        expect(errors).toEqual([]);
        if (unconfirmedNewReplacement) {
          expect(traffic.failures.map(({ kind, status, url }) => [kind, status, new URL(url).pathname])).toEqual([
            ["response", 403, "/api/v1/connections/conn_saved/test"],
          ]);
        } else {
          traffic.assertNoFailures();
        }
        return;
      }

      if (unusedOnlyUnavailable) {
        await page.goto(`/apps/${ID}`, { waitUntil: "domcontentloaded" });
        await openAppPane(page, "danger");
        await expect(problems.locator('[data-problem="connection_unavailable"]')).toHaveCount(1);
        await expect(problems.locator('[data-problem="connection_unavailable"]')).toContainText("has expired");
        const danger = page.getByTestId("app-uninstall");
        const uninstall = danger.getByRole("button", { name: "Review removal", exact: true });
        await expect(uninstall).toBeEnabled();
        await uninstall.click();
        await expect(page.getByTestId("app-review").getByRole("heading", { name: "What uninstalling removes" })).toBeVisible();
        expect(replacementPlanBodies).toEqual([]);
        expect(seenMutations).toEqual([`DELETE /api/v1/capsules/${ID}`]);
        expect(errors).toEqual([]);
        traffic.assertNoFailures();
        return;
      }

      if (unusedUnavailable) {
        await page.goto(`/apps/${ID}`, { waitUntil: "domcontentloaded" });
        await openAppPane(page, "danger");
        await expect(problems.locator('[data-problem="connection_unavailable"]')).toHaveCount(2);
        const danger = page.getByTestId("app-uninstall");
        if (canScheduleUninstall) {
          await expect(danger.getByRole("button", { name: "Schedule removal in 7 days", exact: true })).toBeVisible();
        }
        await danger.getByRole("button", { name: "Choose connection for uninstall" }).click();
        const choices = danger.getByRole("combobox", { name: "Cloudflare" });
        await expect(choices).toHaveCount(1);
        await choices.selectOption("conn_saved");
        scheduleOnNextAppRead = scheduleDuringReplacement;
        await danger.getByRole("button", { name: "Review removal" }).click();
        if (scheduleDuringReplacement) {
          try {
            await expect.poll(() => reservationReadStarted).toBe(true);
            expect(seenMutations).toEqual([]);
          } finally {
            releaseReservationRead();
          }
          await expect(problems).toContainText("Uninstall is scheduled.");
          expect(replacementPlanBodies).toEqual([]);
          expect(seenMutations).toEqual([]);
          expect(errors).toEqual([]);
          traffic.assertNoFailures();
          return;
        }
        await expect(page.getByTestId("app-review").getByRole("heading", { name: "What uninstalling removes" })).toBeVisible();
        expect(replacementPlanBodies).toEqual([{
          destroyProviderConnectionReplacements: [{ connectionId: "conn_removed", replacementConnectionId: "conn_saved" }],
        }]);
        expect(seenMutations).toEqual([`POST /api/v1/capsules/${ID}/destroy-plan`]);
        expect(errors).toEqual([]);
        traffic.assertNoFailures();
        return;
      }

      if (firstRemovalRefusal) {
        await page.goto(`/apps/${ID}`, { waitUntil: "domcontentloaded" });
        await openAppPane(page, "danger");
        const danger = page.getByTestId("app-uninstall");
        const uninstall = danger.getByRole("button", { name: "Review removal", exact: true });
        const choose = danger.getByRole("button", { name: "Choose connection for uninstall" });
        await uninstall.click();
        await expect(problems.getByRole("alert")).toContainText("An unrelated conflict.");
        await expect(choose).toHaveCount(0);
        expect(appReadsAfterFirstRemoval).toBe(0);

        await uninstall.click();
        await expect(choose).toBeVisible();
        expect(appReadsAfterFirstRemoval).toBe(1);
        expect(seenMutations).toEqual(Array(2).fill(`DELETE /api/v1/capsules/${ID}`));
        await expect(problems.getByRole("alert")).not.toContainText("conn_removed");
        await choose.click();
        const viewConnections = danger.getByRole("link", { name: "View cloud connections" });
        await expect(viewConnections).toBeVisible();
        await expect(viewConnections).toHaveAttribute("href", `/connections?uninstallApp=${ID}`);
        const choices = danger.getByRole("combobox", { name: "Cloudflare" });
        await expect(choices.getByRole("option", { name: `Existing Cloudflare connection · Cloudflare account ${otherAccountId}`, exact: true })).toHaveCount(1);
        const legacyChoice = choices.getByRole("option", { name: /Older Cloudflare connection/u });
        await expect(legacyChoice).toHaveJSProperty("disabled", true);
        await expect(legacyChoice).toContainText("Confirm account in Cloud connections");
        const unverifiedAccountChoice = choices.getByRole("option", { name: /Cloudflare token without account confirmation/u });
        await expect(unverifiedAccountChoice).toHaveJSProperty("disabled", true);
        await expect(unverifiedAccountChoice).toContainText("Confirm account in Cloud connections");
        await choices.evaluate((element) => {
          (element as HTMLSelectElement).value = "conn_unverified_account";
          element.dispatchEvent(new Event("change", { bubbles: true }));
        });
        await expect(danger.getByRole("button", { name: "Review removal" })).toBeDisabled();
        await choices.selectOption({ label: `Existing Cloudflare connection · Cloudflare account ${replacementAccountId}` });
        await danger.getByRole("button", { name: "Review removal" }).click();
        await expect(page.getByTestId("app-review").getByRole("heading", { name: "What uninstalling removes" })).toBeVisible();
        expect(replacementPlanBodies).toEqual([{
          destroyProviderConnectionReplacements: [{ connectionId: "conn_removed", replacementConnectionId: "conn_saved" }],
        }]);
        expect(seenMutations).toEqual([
          `DELETE /api/v1/capsules/${ID}`, `DELETE /api/v1/capsules/${ID}`, `POST /api/v1/capsules/${ID}/destroy-plan`,
        ]);
        expect(errors).toEqual([]);
        expect(traffic.failures.map(({ kind, url, status }) => ({ kind, path: new URL(url).pathname, status }))).toEqual(
          Array.from({ length: 2 }, () => ({ kind: "response", path: `/api/v1/capsules/${ID}`, status: 409 })),
        );
        return;
      }

      if (partialRecovery) {
        // App issues describe the applied bindings. A different key may
        // have been used for the failed removal of the secondary binding.
        await page.goto(`/apps/${ID}`, { waitUntil: "domcontentloaded" });
        const failed = problems.locator('[data-problem="uninstall"]');
        if (recheckReplacements) {
          await failed.getByRole("button", { name: "Choose connection for uninstall" }).click();
          const original = failed.getByRole("combobox", { name: /Original Cloudflare connection/ });
          const secondary = failed.getByRole("combobox", { name: /Secondary Cloudflare connection/ });
          const reviewRemoval = failed.getByRole("button", { name: "Review removal" });
          await original.selectOption("conn_saved");
          await secondary.selectOption("conn_saved");
          await expect(reviewRemoval).toBeEnabled();

          // Another tab changed this account's available keys after the picker opened.
          replacementInventoryChanged = true;
          if (replacementInventoryChanges) replacementAvailable = false;
          const next = page.waitForResponse((response) => {
            const path = new URL(response.url()).pathname;
            return path === "/api/v1/connections" || path === `/api/v1/capsules/${ID}/destroy-plan`;
          });
          await reviewRemoval.click();
          expect(new URL((await next).url()).pathname).toBe("/api/v1/connections");
          await expect(failed.getByRole("alert")).toHaveText(
            "Cloud connections changed. Choose the connections for this removal again.",
          );
          await expect(original).toHaveValue("");
          await expect(secondary).toHaveValue("");
          await expect(reviewRemoval).toBeDisabled();
          if (replacementInventoryChanges) {
            await expect(original.locator('option[value="conn_saved"]')).toHaveCount(0);
          }
          expect(seenMutations).toEqual([]);
          await original.selectOption("conn_later");
          await secondary.selectOption("conn_later");
          await reviewRemoval.click();
          await expect(page.getByTestId("app-review").getByRole("heading", { name: "What uninstalling removes" })).toBeVisible();
          expect(replacementPlanBodies).toEqual([{
            destroyProviderConnectionReplacements: [
              { connectionId: "conn_removed", replacementConnectionId: "conn_later" },
              { connectionId: "conn_second", replacementConnectionId: "conn_later" },
            ],
          }]);
          expect(seenMutations).toEqual([`POST /api/v1/capsules/${ID}/destroy-plan`]);
          expect(errors).toEqual([]);
          traffic.assertNoFailures();
          return;
        }

        if (replacementRowBecomesRequired) {
          await failed.getByRole("button", { name: "Choose connection for uninstall" }).click();
          const original = failed.getByRole("combobox", { name: /Original Cloudflare connection/ });
          const secondary = failed.getByRole("combobox", { name: /Secondary Cloudflare connection/ });
          const reviewRemoval = failed.getByRole("button", { name: "Review removal" });
          await original.selectOption("conn_saved");
          await expect(reviewRemoval).toBeEnabled();
          requireSecondRecoveryRow = true;
          await reviewRemoval.click();
          await expect(reviewRemoval).toBeDisabled();
          await expect(secondary.locator('option[value=""]')).toHaveText("Choose a connection");
          expect(seenMutations).toEqual([]);
          await secondary.selectOption("conn_saved");
          await reviewRemoval.click();
          await expect(page.getByTestId("app-review").getByRole("heading", { name: "What uninstalling removes" })).toBeVisible();
          expect(replacementPlanBodies).toEqual([{
            destroyProviderConnectionReplacements: [
              { connectionId: "conn_removed", replacementConnectionId: "conn_saved" },
              { connectionId: "conn_second", replacementConnectionId: "conn_saved" },
            ],
          }]);
          expect(seenMutations).toEqual([`POST /api/v1/capsules/${ID}/destroy-plan`]);
          expect(errors).toEqual([]);
          traffic.assertNoFailures();
          return;
        }

        if (replacementExpiresBeforeReview || replacementRowDisappears) {
          await failed.getByRole("button", { name: "Choose connection for uninstall" }).click();
          const original = failed.getByRole("combobox", { name: /Original Cloudflare connection/ });
          const secondary = failed.getByRole("combobox", { name: /Secondary Cloudflare connection/ });
          const reviewRemoval = failed.getByRole("button", { name: "Review removal" });
          await original.selectOption("conn_later");
          await secondary.selectOption("conn_saved");
          await expect(reviewRemoval).toBeEnabled();
          if (replacementExpiresBeforeReview) await page.clock.setFixedTime(new Date(replacementExpiry));
          else omitSecondRecoveryRow = true;
          await reviewRemoval.click();
          if (replacementExpiresBeforeReview) {
            await expect(secondary.locator('option[value="conn_saved"]')).toHaveJSProperty("disabled", true);
          } else {
            await expect(secondary).toHaveCount(0);
          }
          await expect(original).toHaveValue("");
          await expect(reviewRemoval).toBeDisabled();
          expect(replacementPlanBodies).toEqual([]);
          expect(seenMutations).toEqual([]);
          await original.selectOption("conn_later");
          if (replacementExpiresBeforeReview) await secondary.selectOption("conn_later");
          await expect(reviewRemoval).toBeEnabled();
          await reviewRemoval.click();
          await expect(page.getByTestId("app-review").getByRole("heading", { name: "What uninstalling removes" })).toBeVisible();
          expect(replacementPlanBodies).toEqual([{
            destroyProviderConnectionReplacements: [
              { connectionId: "conn_removed", replacementConnectionId: "conn_later" },
              ...(replacementExpiresBeforeReview ? [{ connectionId: "conn_second", replacementConnectionId: "conn_later" }] : []),
            ],
          }]);
          expect(seenMutations).toEqual([`POST /api/v1/capsules/${ID}/destroy-plan`]);
          expect(errors).toEqual([]);
          traffic.assertNoFailures();
          return;
        }
        const submit = async () => {
          await failed.getByRole("button", { name: "Choose connection for uninstall" }).click();
          const original = failed.getByRole("combobox", { name: /Original Cloudflare connection/ });
          const secondary = failed.getByRole("combobox", { name: /Secondary Cloudflare connection/ });
          await expect(secondary).toBeVisible();
          await original.selectOption("conn_saved");
          await secondary.selectOption("conn_saved");
          await failed.getByRole("button", { name: "Review removal" }).click();
        };
        await submit();
        if (firstRemovalReserved) {
          const review = page.getByTestId("app-review");
          const check = app.getByRole("button", { name: "Check submitted removal review", exact: true });
          const unconfirmed = app.getByText("Couldn't confirm the submitted removal review yet.", { exact: true });
          const submitRequest = `POST /api/v1/capsules/${ID}/destroy-plan`;
          const cancelRequest = `POST /api/v1/runs/${reservedPlan.id}/cancel`;
          await expect(check).toBeVisible();
          await expect(review).toHaveCount(0);
          expect(reservedReads).toBe(0);
          await check.click();
          await expect(unconfirmed).toBeVisible();
          expect(reservedReads).toBe(1);
          expect(seenMutations).toEqual([submitRequest]);

          // The app view can start reporting progress before the user reads the Run.
          advertisesQueuedRemoval = true;
          await page.reload({ waitUntil: "domcontentloaded" });
          await expect(app).toHaveAttribute("data-app-state", "uninstalling");
          expect(reservedReads).toBe(1);
          reservedReadback = "other-workspace";
          await check.click();
          await expect(unconfirmed).toBeVisible();
          await expect(page).toHaveURL(new RegExp(`/apps/${ID}$`));
          expect(reservedReads).toBe(2);

          reservedReadback = "saved";
          await check.click();
          await expect(page).toHaveURL(new RegExp(`/runs/${reservedPlan.id}$`));
          const cancel = page.getByRole("button", { name: "Cancel this run", exact: true });
          await expect(cancel).toBeVisible();
          expect(seenMutations).toEqual([submitRequest]);
          await cancel.click();
          await page.getByRole("dialog", { name: "Cancel this run?" })
            .getByRole("button", { name: "Cancel run", exact: true }).click();
          await expect(cancel).toHaveCount(0);
          expect(seenMutations).toEqual([submitRequest, cancelRequest]);

          advertisesQueuedRemoval = false;
          await page.getByRole("link", { name: "Back to the app", exact: true }).first().click();
          await submit();
          await expect(review.getByRole("heading", { name: "What uninstalling removes" })).toBeVisible();
          await expect(check).toHaveCount(0);
          await page.reload({ waitUntil: "domcontentloaded" });
          await expect(failed.getByRole("button", { name: "Choose connection for uninstall" })).toBeVisible();
          await expect(check).toHaveCount(0);
          expect(seenMutations).toEqual([submitRequest, cancelRequest, submitRequest]);
          expect(traffic.failures.map(({ kind, url, status }) => ({ kind, path: new URL(url).pathname, status })))
            .toEqual([
              { kind: "response", path: `/api/v1/capsules/${ID}/destroy-plan`, status: 409 },
              { kind: "response", path: `/api/v1/runs/${reservedPlan.id}`, status: 404 },
            ]);
          expect(errors).toEqual([]);
          return;
        }
        await expect(page.getByTestId("app-review").getByRole("heading", { name: "What uninstalling removes" })).toBeVisible();
        expect(failedUninstallBindingReads).toBe(1);
        expect(seenMutations).toEqual([`POST /api/v1/capsules/${ID}/destroy-plan`]);
        expect(replacementPlanBodies).toEqual([{
          destroyProviderConnectionReplacements: [
            { connectionId: "conn_removed", replacementConnectionId: "conn_saved" },
            { connectionId: "conn_second", replacementConnectionId: "conn_saved" },
          ],
        }]);
        expect(errors).toEqual([]);
        traffic.assertNoFailures();
        return;
      }

      if (sharedKeyConflict) {
        await page.goto(`/apps/${ID}`, { waitUntil: "domcontentloaded" });
        const failed = problems.locator('[data-problem="uninstall"]');
        await failed.getByRole("button", { name: "Choose connection for uninstall" }).click();
        const original = failed.getByRole("combobox", { name: /Original Cloudflare connection/ });
        const secondary = failed.getByRole("combobox", { name: /Secondary Cloudflare connection/ });
        await expect(secondary).toHaveValue("");
        await original.selectOption("conn_saved");
        await failed.getByRole("button", { name: "Review removal" }).click();
        const review = page.getByTestId("app-review");
        await expect(review.locator(".iv-error")).toContainText("keys conflict for a setting shared by this run");
        await expect(review.locator(".iv-error")).toContainText("review the change again");
        expect(sharedKeyFailedRunReads).toBeGreaterThan(0);
        await expect.poll(() => sharedKeyFailedAppReads).toBeGreaterThan(0);
        expect(replacementPlanBodies).toEqual([{
          destroyProviderConnectionReplacements: [{ connectionId: "conn_removed", replacementConnectionId: "conn_saved" }],
        }]);
        const chooseAgain = review.getByRole("button", { name: "Choose connection for uninstall" });
        await expect(chooseAgain).toBeVisible();
        await chooseAgain.click();
        await review.getByRole("combobox", { name: /Original Cloudflare connection/ }).selectOption("conn_saved");
        await review.getByRole("combobox", { name: /Secondary Cloudflare connection/ }).selectOption("conn_saved");
        await review.getByRole("button", { name: "Review removal" }).click();
        await expect(review.getByRole("heading", { name: "What uninstalling removes" })).toBeVisible();
        await expect(review.getByRole("button", { name: "Approve this change", exact: true })).toBeVisible();
        expect(replacementPlanBodies).toEqual([{
          destroyProviderConnectionReplacements: [{ connectionId: "conn_removed", replacementConnectionId: "conn_saved" }],
        }, {
          destroyProviderConnectionReplacements: [
            { connectionId: "conn_removed", replacementConnectionId: "conn_saved" },
            { connectionId: "conn_second", replacementConnectionId: "conn_saved" },
          ],
        }]);
        expect(seenMutations).toEqual(Array(2).fill(`POST /api/v1/capsules/${ID}/destroy-plan`));
        expect(failedUninstallBindingReads).toBe(2);
        expect(errors).toEqual([]);
        traffic.assertNoFailures();
        return;
      }

      if (effectiveRecovery) {
        await page.goto(`/apps/${ID}`, { waitUntil: "domcontentloaded" });
        const failed = problems.locator('[data-problem="uninstall"]');
        await failed.getByRole("button", { name: "Choose connection for uninstall" }).click();
        const recovery = failed.getByRole("button", { name: "Review removal" });
        const original = failed.getByRole("combobox", { name: /Original Cloudflare connection/ });
        const secondary = failed.getByRole("combobox", { name: /Secondary Cloudflare connection/ });
        await expect(recovery).toBeDisabled();
        if (effectiveRequiredNoOption) {
          await expect(failed.getByRole("group", { name: /Required AWS connection/ }))
            .toContainText("No verified connection is available to select.");
          await expect(failed.getByRole("link", { name: "View cloud connections" })).toBeVisible();
          await original.selectOption("conn_saved");
          await expect(recovery).toBeDisabled();
          expect(replacementPlanBodies).toEqual([]);
          expect(seenMutations).toEqual([]);
        } else if (restoreOriginal) {
          await expect(original.getByRole("option", { name: /Original Cloudflare connection · Original connection/ })).toBeEnabled();
          await secondary.selectOption("conn_removed");
          await expect(recovery).toBeDisabled();
          expect(replacementPlanBodies).toEqual([]);
          await original.selectOption("conn_removed");
          await recovery.click();
          await expect(page.getByTestId("app-review").getByRole("heading", { name: "What uninstalling removes" })).toBeVisible();
          expect(replacementPlanBodies).toEqual([{
            destroyProviderConnectionReplacements: [
              { connectionId: "conn_removed", replacementConnectionId: "conn_removed" },
              { connectionId: "conn_second", replacementConnectionId: "conn_removed" },
            ],
          }]);
          expect(seenMutations).toEqual([`POST /api/v1/capsules/${ID}/destroy-plan`]);
        } else if (effectiveRequiredWithOption) {
          await secondary.selectOption("conn_saved");
          await expect(recovery).toBeDisabled();
          expect(replacementPlanBodies).toEqual([]);
          await original.selectOption("conn_saved");
          await expect(recovery).toBeEnabled();
          await recovery.click();
          await expect(page.getByTestId("app-review").getByRole("heading", { name: "What uninstalling removes" })).toBeVisible();
          expect(replacementPlanBodies).toEqual([{
            destroyProviderConnectionReplacements: [
              { connectionId: "conn_removed", replacementConnectionId: "conn_saved" },
              { connectionId: "conn_second", replacementConnectionId: "conn_saved" },
            ],
          }]);
        } else {
          // The server says the prior effective replacement is healthy even
          // though the stored original still appears as revoked in Problems.
          await secondary.selectOption("conn_saved");
          await expect(recovery).toBeEnabled();
          await recovery.click();
          await expect(page.getByTestId("app-review").getByRole("heading", { name: "What uninstalling removes" })).toBeVisible();
          expect(replacementPlanBodies).toEqual([{
            destroyProviderConnectionReplacements: [
              { connectionId: "conn_second", replacementConnectionId: "conn_saved" },
            ],
          }]);
        }
        expect(failedUninstallBindingReads).toBe(1);
        expect(errors).toEqual([]);
        traffic.assertNoFailures();
        return;
      }

      if (openReviewFailure) {
        if (indeterminateOpenReview) await page.clock.install();
        await page.goto(`/apps/${ID}`, { waitUntil: "domcontentloaded" });
        await header.getByRole("button", { name: "Review", exact: true }).click();
        const review = page.getByTestId("app-review");
        const permissionHint = review.getByText(
          "Check that the connection can delete this app's cloud resources. If you switch connections, use the same cloud account.",
          { exact: true },
        );
        await expect(permissionHint).toHaveCount(0);
        await review.getByRole("checkbox").check();
        await review.getByRole("button", { name: "Allow and uninstall" }).click();
        await expect(review.locator(".iv-error")).toBeVisible();
        const choose = review.getByRole("button", { name: "Choose connection for uninstall" });
        expect(failedUninstallBindingReads).toBe(0);
        expect(seenMutations).toEqual([`POST /api/v1/runs/${refusedPlan.id}/apply`]);
        if (indeterminateOpenReview) {
          await Promise.all([
            page.waitForRequest((request) =>
              request.method() === "GET" && new URL(request.url()).pathname === `/api/v1/capsules/${ID}/app`),
            page.clock.fastForward(5_000),
          ]);
          await expect(app).toHaveAttribute("data-app-state", "needs_attention");
          await expect(choose).toHaveCount(0);
          await expect(permissionHint).toHaveCount(0);
          await expect(page.getByRole("button", { name: "Review again", exact: true })).toHaveCount(0);
        } else {
          await expect(choose).toBeVisible();
          await expect(permissionHint).toBeVisible();
          await expect(problems.getByRole("button", { name: "Choose connection for uninstall" })).toHaveCount(1);
          await choose.click();
          await review.getByRole("combobox", { name: /Original Cloudflare connection/ }).selectOption("conn_saved");
          await expect(permissionHint).toBeVisible();
          await review.getByRole("button", { name: "Review removal" }).click();
          await expect(review.getByRole("button", { name: "Approve this change", exact: true })).toBeVisible();
          await expect(permissionHint).toHaveCount(0);
          expect(failedUninstallBindingReads).toBe(1);
          expect(replacementPlanBodies).toEqual([{
            destroyProviderConnectionReplacements: [{ connectionId: "conn_removed", replacementConnectionId: "conn_saved" }],
          }]);
          expect(seenMutations).toEqual([
            `POST /api/v1/runs/${refusedPlan.id}/apply`,
            `POST /api/v1/capsules/${ID}/destroy-plan`,
          ]);
        }
        expect(errors).toEqual([]);
        traffic.assertNoFailures();
        return;
      }

      if (reviewDifferentConnection) {
        if (replacementPreflightDeadline || replacementReadbackDeadline) await page.clock.install();
        await page.goto(`/apps/${ID}`, { waitUntil: "domcontentloaded" });
        await problems.getByRole("button", { name: "Review", exact: true }).click();
        const review = page.getByTestId("app-review");
        await expect(review.getByRole("button", { name: "Approve this change", exact: true })).toBeEnabled();
        const choose = review.getByRole("button", { name: "Choose connection for uninstall" });
        if (reloadsBeforeReplacementResponse || replacementIsRejected) await choose.press("Enter");
        else await choose.click();
        await review.getByRole("combobox", { name: /Cloudflare/ }).selectOption("conn_saved");
        checkInventory = replacementInventoryUnavailable && !replacementPreflightDeadline;
        stallOwnershipPreflight = replacementPreflightDeadline;
        await review.getByRole("button", { name: "Review removal" }).click();
        if (replacementPreflightDeadline) {
          const approve = review.getByRole("button", { name: "Approve this change", exact: true });
          const reviewRemoval = review.getByRole("button", { name: "Review removal", exact: true });
          try {
            await expect.poll(() => ownershipPreflightStarted).toBe(true);
            await expect(approve).toHaveAttribute("aria-disabled", "true");
            await page.clock.runFor(31_000);
            await expect(review.getByText("Cloud connections couldn't be loaded.", { exact: true })).toBeVisible({ timeout: 2_000 });
            await expect(approve).not.toHaveAttribute("aria-disabled", "true");
            expect(seenMutations).toEqual([]);
          } finally {
            stallOwnershipPreflight = false;
            finishOwnershipPreflight();
          }
          await expect(page).toHaveURL(new RegExp(`/apps/${ID}$`));
          checkInventory = true;
          await reviewRemoval.click();
          try {
            await expect.poll(() => inventoryCheckStarted).toBe(true);
            await expect(approve).toHaveAttribute("aria-disabled", "true");
            await page.clock.runFor(31_000);
            await expect(review.getByText("Cloud connections couldn't be loaded.", { exact: true })).toBeVisible({ timeout: 2_000 });
            await expect(approve).not.toHaveAttribute("aria-disabled", "true");
            expect(seenMutations).toEqual([]);
          } finally {
            checkInventory = false;
            finishInventoryCheck();
          }
          await expect(page).toHaveURL(new RegExp(`/apps/${ID}$`));
          stallAppPreflight = true;
          try {
            await reviewRemoval.click();
            await expect.poll(() => appPreflightStarted).toBe(true);
            await expect(approve).toHaveAttribute("aria-disabled", "true");
            await page.clock.runFor(31_000);
            await expect(app.getByRole("alert").filter({ hasText: "The app's applied connection record is unavailable." })).toBeVisible({ timeout: 2_000 });
            await expect(approve).not.toHaveAttribute("aria-disabled", "true");
            expect(seenMutations).toEqual([]);
          } finally {
            stallAppPreflight = false;
            finishAppPreflight();
          }
          await expect(page).toHaveURL(new RegExp(`/apps/${ID}$`));
          await review.getByRole("combobox", { name: /Cloudflare/ }).selectOption("conn_saved");
          await reviewRemoval.click();
        } else if (replacementInventoryUnavailable) {
          const approve = review.getByRole("button", { name: "Approve this change", exact: true });
          try {
            await expect.poll(() => inventoryCheckStarted).toBe(true);
            await expect(approve).toHaveAttribute("aria-disabled", "true");
            await expect(review.getByRole("link", { name: "Technical details", exact: true })).toHaveCount(0);
            expect(seenMutations).toEqual([]);
          } finally {
            finishInventoryCheck();
          }
          await expect(review.getByText("Cloud connections couldn't be loaded.", { exact: true })).toBeVisible();
          await expect(approve).not.toHaveAttribute("aria-disabled", "true");
          await expect(review.getByRole("link", { name: "Technical details", exact: true })).toBeVisible();
          expect(seenMutations).toEqual([]);
          expect(errors).toEqual([]);
          return;
        }
        try {
          await expect.poll(() => replacementPlanBodies.length).toBe(1);
          await expect(review.getByRole("button", { name: "Approve this change", exact: true })).toHaveAttribute("aria-disabled", "true");
          await expect(review.getByText("Technical details", { exact: true })).toHaveAttribute("aria-disabled", "true");
          await expect(review.getByRole("link", { name: "Technical details", exact: true })).toHaveCount(0);
          if (reloadsBeforeReplacementResponse) {
            if (approvedElsewhere) {
              // Another client can approve the old Plan while this tab still holds it.
              const approved = { ...refusedPlan, status: "succeeded" as const };
              runsById.set(approved.id, approved);
              currentUninstallReview = approved;
            }
            await page.reload({ waitUntil: "domcontentloaded" });
            await problems.getByRole("button", { name: "Review", exact: true }).click();
            await expect(review.getByRole("button", {
              name: approvedElsewhere ? "Allow and uninstall" : "Approve this change", exact: true,
            })).toHaveAttribute("aria-disabled", "true");
            await expect(review.getByRole("link", { name: "Technical details", exact: true })).toHaveCount(0);
            await review.getByRole("button", { name: "Technical details", exact: true }).press("Enter");
            await expect(page).toHaveURL(new RegExp(`/runs/${refusedPlan.id}$`));
            await expect(page.getByText("Couldn't confirm the removal review for the new connection. Refresh to check its status.", { exact: true })).toBeVisible();
            await expect(page.getByRole("button", { name: "Approve this change", exact: true })).toHaveCount(0);
            await expect(page.getByRole("button", { name: "Run destructive changes anyway", exact: true })).toHaveCount(0);
            expect(seenMutations).toEqual([`POST /api/v1/capsules/${ID}/destroy-plan`]);
            if (!approvedElsewhere) {
              await page.getByRole("button", { name: "Cancel this run", exact: true }).click();
              await page.getByRole("dialog", { name: "Cancel this run?" })
                .getByRole("button", { name: "Cancel run", exact: true }).click();
            }
            await expect(page.getByRole("button", { name: "Cancel this run", exact: true })).toHaveCount(0);
          }
        } finally {
          finishReplacementPlan();
        }
        if (replacementIsRejected) {
          await expect(review.getByRole("button", { name: "Approve this change", exact: true })).toBeEnabled();
          await page.reload({ waitUntil: "domcontentloaded" });
          await problems.getByRole("button", { name: "Review", exact: true }).click();
          await expect(review.getByRole("button", { name: "Approve this change", exact: true })).toBeEnabled();
          expect(seenMutations).toEqual([`POST /api/v1/capsules/${ID}/destroy-plan`]);
          expect(traffic.failures.map(({ kind, url, status }) => ({ kind, path: new URL(url).pathname, status })))
            .toEqual([{ kind: "response", path: `/api/v1/capsules/${ID}/destroy-plan`, status: replacementRemoved ? 404 : 409 }]);
          if (replacementRemoved) {
            await choose.click();
            const choices = review.getByRole("combobox", { name: /Cloudflare/ });
            await expect(choices.getByRole("option", { name: /Other verified key/ })).toBeEnabled();
            await expect(choices.getByRole("option", { name: /Existing Cloudflare connection/ })).toHaveCount(0);
            await choices.selectOption("conn_later");
            await review.getByRole("button", { name: "Review removal" }).click();
            await expect(review.locator(`a[href="/runs/${recoveryPlan.id}"]`)).toBeVisible();
            expect(replacementPlanBodies).toEqual(["conn_saved", "conn_later"].map((replacementConnectionId) => ({
              destroyProviderConnectionReplacements: [{ connectionId: "conn_removed", replacementConnectionId }],
            })));
            expect(seenMutations).toEqual(Array(2).fill(`POST /api/v1/capsules/${ID}/destroy-plan`));
          }
          expect(errors).toEqual([]);
          return;
        }
        if (reloadsBeforeReplacementResponse) {
          currentUninstallReview = recoveryPlan;
          await page.getByRole("link", { name: "Back to the app", exact: true }).first().click();
          await expect(app).toHaveAttribute("data-app-state", "needs_attention");
          await problems.getByRole("button", { name: "Review", exact: true }).click();
        }
        if (lostResponseBeforeApproval || replacementSaveTimesOut) {
          const oldApproval = review.getByRole("button", { name: "Approve this change", exact: true });
          try {
            await expect.poll(() => replacementReadbackStarted).toBe(true);
            await expect(oldApproval).toHaveAttribute("aria-disabled", "true");
            if (replacementReadbackDeadline) {
              await page.clock.fastForward(31_000);
              await expect(review.getByRole("button", { name: "Refresh", exact: true })).toBeEnabled({ timeout: 2_000 });
              await expect(oldApproval).toHaveAttribute("aria-disabled", "true");
            }
          } finally {
            finishReplacementReadback();
          }
          await expect(review.getByText("Reviewing the changes", { exact: true })).toHaveCount(0);
          await expect(oldApproval).toHaveAttribute("aria-disabled", "true");
          if (replacementReserved) {
            await page.reload({ waitUntil: "domcontentloaded" });
            await problems.getByRole("button", { name: "Review", exact: true }).click();
            await expect(oldApproval).toHaveAttribute("aria-disabled", "true");
            const check = review.getByRole("button", { name: "Check submitted removal review", exact: true });
            const unconfirmed = review.getByText("Couldn't confirm the submitted removal review yet.", { exact: true });
            await expect(check).toBeVisible();
            expect(reservedReads).toBe(0);
            await check.click();
            await expect(unconfirmed).toBeVisible();
            expect(reservedReads).toBe(1);
            await expect(page).toHaveURL(new RegExp(`/apps/${ID}$`));

            // A different latest review doesn't establish the submitted Plan's identity.
            currentUninstallReview = recoveryPlan;
            await review.getByRole("button", { name: "Refresh", exact: true }).click();
            await expect(review.getByRole("button", { name: "Open latest removal review", exact: true })).toBeVisible();
            reservedReadback = "other-workspace";
            await check.click();
            await expect.poll(() => reservedReads).toBe(2);
            await expect(unconfirmed).toBeVisible();
            await expect(page).toHaveURL(new RegExp(`/apps/${ID}$`));
            await expect(oldApproval).toHaveAttribute("aria-disabled", "true");

            reservedReadback = "saved";
            await check.click();
            await expect(page).toHaveURL(new RegExp(`/runs/${reservedPlan.id}$`));
            const cancel = page.getByRole("button", { name: "Cancel this run", exact: true });
            await expect(cancel).toBeVisible();
            expect(seenMutations).toEqual([`POST /api/v1/capsules/${ID}/destroy-plan`]);
            await cancel.click();
            await page.getByRole("dialog", { name: "Cancel this run?" })
              .getByRole("button", { name: "Cancel run", exact: true }).click();
            await expect(cancel).toHaveCount(0);
            expect(seenMutations).toEqual([
              `POST /api/v1/capsules/${ID}/destroy-plan`, `POST /api/v1/runs/${reservedPlan.id}/cancel`,
            ]);
            expect(replacementPlanBodies).toHaveLength(1);
            expect(traffic.failures.map(({ kind, url, status }) => ({ kind, path: new URL(url).pathname, status })))
              .toEqual([
                { kind: "response", path: `/api/v1/capsules/${ID}/destroy-plan`, status: 409 },
                { kind: "response", path: `/api/v1/runs/${reservedPlan.id}`, status: 404 },
              ]);
            expect(errors).toEqual([]);
            return;
          } else if (replacementReadbackDeadline) {
            const refresh = review.getByRole("button", { name: "Refresh", exact: true });
            stallManualReadback = true;
            try {
              await refresh.click();
              await expect.poll(() => manualReadbackStarted).toBe(true);
              await page.clock.fastForward(31_000);
              await expect(refresh).toBeEnabled({ timeout: 2_000 });
              await expect(oldApproval).toHaveAttribute("aria-disabled", "true");
            } finally {
              stallManualReadback = false;
              finishManualReadback();
            }
            await expect(page).toHaveURL(new RegExp(`/apps/${ID}$`));
            currentUninstallReview = recoveryPlan;
            await refresh.click();
            await review.getByRole("button", { name: "Open latest removal review", exact: true }).click();
          } else if (savesReplacementLate) {
            await review.getByRole("button", { name: "Close", exact: true }).click();
            await problems.getByRole("button", { name: "Review", exact: true }).click();
            await expect(oldApproval).toHaveAttribute("aria-disabled", "true");
            const refresh = review.getByRole("button", { name: "Refresh", exact: true });
            await expect(refresh).toBeVisible();
            currentUninstallReview = recoveryPlan;
            await refresh.click();
            await review.getByRole("button", { name: "Open latest removal review", exact: true }).click();
          } else if (replacementSaveTimesOut) {
            await expect(review.getByRole("button", { name: "Check submitted removal review", exact: true })).toHaveCount(0);
            expect(seenMutations).toEqual([`POST /api/v1/capsules/${ID}/destroy-plan`]);
            await review.getByRole("button", { name: "Review removal", exact: true }).click();
          } else {
            await problems.getByRole("button", { name: "Review", exact: true }).click();
          }
        }
        await expect(review.getByRole("link", { name: "Technical details", exact: true })).toHaveAttribute("href", `/runs/${recoveryPlan.id}`);
        await expect(review.getByRole("button", { name: "Approve this change", exact: true })).toBeVisible();
        expect(seenMutations).toEqual([
          ...Array(replacementSaveTimesOut ? 2 : 1).fill(`POST /api/v1/capsules/${ID}/destroy-plan`),
          ...(reloadsBeforeReplacementResponse && !approvedElsewhere ? [`POST /api/v1/runs/${refusedPlan.id}/cancel`] : []),
        ]);
        expect(replacementPlanBodies).toEqual(Array(replacementSaveTimesOut ? 2 : 1).fill({
          destroyProviderConnectionReplacements: [{ connectionId: "conn_removed", replacementConnectionId: "conn_saved" }],
        }));
        expect(errors).toEqual([]);
        if (replacementPreflightDeadline) {
          expect(traffic.failures.map(({ kind, url, detail }) => ({ kind, path: new URL(url).pathname, detail }))).toEqual([
            { kind: "requestfailed", path: "/api/v1/apps", detail: "net::ERR_ABORTED" },
            { kind: "requestfailed", path: "/api/v1/connections", detail: "net::ERR_ABORTED" },
            { kind: "requestfailed", path: `/api/v1/capsules/${ID}/app`, detail: "net::ERR_ABORTED" },
          ]);
        } else if (replacementReadbackDeadline) {
          expect(traffic.failures.map(({ kind, url, status, detail }) => ({ kind, path: new URL(url).pathname, status, detail }))).toEqual([
            { kind: "response", path: `/api/v1/capsules/${ID}/destroy-plan`, status: 502, detail: undefined },
            ...Array(2).fill({ kind: "requestfailed", path: `/api/v1/capsules/${ID}/app`, status: undefined, detail: "net::ERR_ABORTED" }),
          ]);
        } else if (lostResponseBeforeApproval || replacementSaveTimesOut) {
          expect(traffic.failures.map(({ kind, url, status }) => ({ kind, path: new URL(url).pathname, status })))
            .toEqual([{ kind: "response", path: `/api/v1/capsules/${ID}/destroy-plan`, status: replacementSaveTimesOut ? 409 : 502 }]);
        } else if (reloadsBeforeReplacementResponse) {
          expect(traffic.failures.filter(({ kind, url }) =>
            kind !== "requestfailed" || new URL(url).pathname !== `/api/v1/capsules/${ID}/destroy-plan`
          )).toEqual([]);
        } else traffic.assertNoFailures();
        return;
      }

      if (staleUninstallReview) {
        // The reviewed connection is no longer usable when Apply checks it.
        // The server still names the old Plan as the latest review. A new
        // connection can only start a fresh deletion review.
        await page.goto(`/apps/${ID}`, { waitUntil: "domcontentloaded" });
        const reviewEntry = installedUninstallReview ? problems : header;
        await reviewEntry.getByRole("button", { name: "Review", exact: true }).click();
        const rejectedReview = page.getByTestId("app-review");
        const allowUninstall = rejectedReview.getByRole("button", { name: "Allow and uninstall" });
        await expect(rejectedReview.getByRole("button", { name: "Choose connection for uninstall" })).toHaveCount(0);
        const initialMutations: string[] = [];
        if (startsAwaitingApproval) {
          await rejectedReview.getByRole("button", { name: "Approve this change", exact: true }).click();
          await page.getByRole("dialog", { name: "Run this deletion?" }).getByRole("button", { name: "Approve this change", exact: true }).click();
          initialMutations.push(`POST /api/v1/runs/${refusedPlan.id}/approve`);
        }
        await rejectedReview.getByRole("checkbox").check();
        await allowUninstall.click();
        await expect(rejectedReview.getByRole("alert")).toContainText("An unrelated conflict.");
        const chooseAgain = rejectedReview.getByRole("button", { name: "Choose connection for uninstall" });
        await expect(chooseAgain).toHaveCount(0);

        await allowUninstall.click();
        await expect(rejectedReview.getByRole("alert")).toContainText(
          "The connection used for this review is no longer available. Choose a verified connection for the same cloud account to review removal again.",
        );
        await expect(rejectedReview.getByRole("alert")).not.toContainText("conn_old_missing");
        await expect(allowUninstall).toHaveCount(0);
        expect(seenMutations).toEqual([
          ...initialMutations,
          `POST /api/v1/runs/${refusedPlan.id}/apply`, `POST /api/v1/runs/${refusedPlan.id}/apply`,
        ]);
        await expect(chooseAgain).toBeVisible();
        await chooseAgain.click();
        await rejectedReview.getByRole("combobox", { name: /Cloudflare/ }).selectOption("conn_saved");
        await rejectedReview.getByRole("button", { name: "Review removal" }).click();
        if (lostReplacementResponse) {
          // The old review stays open after the uncertain response, while a
          // read-only app refresh sees the server's new waiting Plan.
          const openSavedReview = reviewEntry.getByRole("button", { name: "Review", exact: true });
          await expect(openSavedReview).toBeEnabled();
          await openSavedReview.click();
        }
        await expect(rejectedReview.getByRole("button", { name: "Approve this change", exact: true })).toBeVisible();
        expect(seenMutations).toEqual([
          ...initialMutations,
          `POST /api/v1/runs/${refusedPlan.id}/apply`, `POST /api/v1/runs/${refusedPlan.id}/apply`,
          `POST /api/v1/capsules/${ID}/destroy-plan`,
        ]);
        expect(replacementPlanBodies.at(-1)).toEqual({
          destroyProviderConnectionReplacements: [{ connectionId: "conn_old_missing", replacementConnectionId: "conn_saved" }],
        });

        expect(errors).toEqual([]);
        expect(traffic.failures.map(({ kind, url, status }) => ({ kind, path: new URL(url).pathname, status }))).toEqual([
          { kind: "response", path: `/api/v1/runs/${refusedPlan.id}/apply`, status: 409 },
          { kind: "response", path: `/api/v1/runs/${refusedPlan.id}/apply`, status: 409 },
          ...(lostReplacementResponse ? [{ kind: "response", path: `/api/v1/capsules/${ID}/destroy-plan`, status: 502 }] : []),
        ]);
        return;
      }

      // Uninstall scheduled: its date, the export note, cancel as the one
      // primary action; uninstalling now stays a secondary choice.
      await page.goto(`/apps/${ID}`, { waitUntil: "domcontentloaded" });
      await expect(app).toHaveAttribute("data-app-state", "uninstall_scheduled");
      await expect(page.getByTestId("app-state-sentence")).toHaveText("Uninstall is scheduled.");
      await expect(problems.getByRole("heading", { level: 2 })).toHaveText("Uninstall");
      const scheduled = problems.locator('[data-problem="uninstall"]');
      await expect(scheduled).toContainText(`${NAME} will be uninstalled on`);
      await expect(scheduled).toContainText("This server can't export data");
      await expect(scheduled.getByRole("button", { name: "Uninstall now", exact: true })).toBeVisible();
      // During the grace period the app keeps running and stays openable.
      await expect(header.getByRole("link", { name: "Open", exact: true })).toHaveAttribute("href", "https://apps.example.test/state-echo");
      await expect(app.getByTestId("app-uninstall")).toHaveCount(0);
      await expect(appOverviewRow(page, "danger")).toHaveCount(0);
      await capture(page, "app-page-uninstall-scheduled");
      connectionRemoved = true;
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(scheduled).toContainText(`Uninstalling ${NAME} is on hold.`);
      await expect(scheduled).toContainText("The cloud connection for this uninstall was removed.");
      await expect(scheduled.getByRole("link", { name: "View cloud connections" })).toHaveCount(0);
      await expect(scheduled.getByRole("button", { name: "Uninstall now", exact: true })).toHaveCount(0);
      await expect(problems.locator('[data-problem="connection_unavailable"]')).toHaveCount(0);
      await scheduled.getByRole("button", { name: "Choose connection for uninstall" }).click();
      const choices = scheduled.getByRole("combobox", { name: "Cloudflare" });
      await expect(choices.getByRole("option")).toHaveCount(2);
      const preview = scheduled.getByRole("button", { name: "Review removal" });
      await expect(preview).toBeDisabled();
      await choices.selectOption("conn_saved");
      await preview.click();
      await expect(problems.getByTestId("app-review").getByRole("heading", { name: "What uninstalling removes" })).toBeVisible();
      expect(replacementPlanBodies).toEqual([{ destroyProviderConnectionReplacements: [{ connectionId: "conn_removed", replacementConnectionId: "conn_saved" }] }]);
      expect(seenMutations).toEqual([`POST /api/v1/capsules/${ID}/destroy-plan`]);
      await page.reload({ waitUntil: "domcontentloaded" });
      await header.getByRole("button", { name: "Cancel uninstall", exact: true }).click();
      await expect(app).toHaveAttribute("data-app-state", "installed");

      // An immediate-mode app with a revoked binding can still start a reviewed
      // recovery plan; it does not skip directly to destructive uninstall.
      scene = "uninstall_immediate";
      await page.reload({ waitUntil: "domcontentloaded" });
      await openAppPane(page, "danger");
      const immediate = page.getByTestId("app-uninstall");
      await expect(immediate.getByRole("button", { name: "Choose connection for uninstall" })).toBeVisible();
      await expect(immediate.getByRole("button", { name: "Review removal", exact: true })).toHaveCount(0);
      const immediateChoices = immediate.getByRole("combobox", { name: "Cloudflare" });
      await immediate.getByRole("button", { name: "Choose connection for uninstall" }).click();
      await immediateChoices.selectOption("conn_saved");
      const mutationCountBeforeImmediateRecovery = seenMutations.length;
      await immediate.getByRole("button", { name: "Review removal" }).click();
      await expect(page.getByTestId("app-review").getByRole("heading", { name: "What uninstalling removes" })).toBeVisible();
      expect(seenMutations.slice(mutationCountBeforeImmediateRecovery)).toEqual([`POST /api/v1/capsules/${ID}/destroy-plan`]);

      // A provider-rejected key may still be shown as verified. The
      // chooser lets both bindings use the same verified replacement.
      scene = "uninstall_failed";
      await page.goto(`/apps/${ID}`, { waitUntil: "domcontentloaded" });
      const failed = problems.locator('[data-problem="uninstall"]');
      await expect(failed).toContainText("didn't finish");
      expect(failedUninstallBindingReads).toBe(0);
      const mutationCountBeforeRetry = seenMutations.length;
      await failed.getByRole("button", { name: "Choose connection for uninstall" }).click();
      const original = failed.getByRole("combobox", { name: /Original Cloudflare connection/ });
      const secondary = failed.getByRole("combobox", { name: /Secondary Cloudflare connection/ });
      await expect(secondary).toHaveValue("");
      const recovery = failed.getByRole("button", { name: "Review removal" });
      await expect(recovery).toBeDisabled();
      await expect(original.getByRole("option", { name: "Original Cloudflare connection" })).toHaveCount(0);
      await original.selectOption("conn_saved");
      await secondary.selectOption("conn_saved");
      await recovery.click();
      await expect(page.getByTestId("app-review").getByRole("heading", { name: "What uninstalling removes" })).toBeVisible();
      expect(failedUninstallBindingReads).toBe(1);
      expect(seenMutations.slice(mutationCountBeforeRetry)).toEqual([`POST /api/v1/capsules/${ID}/destroy-plan`]);
      expect(replacementPlanBodies.at(-1)).toEqual({
        destroyProviderConnectionReplacements: [
          { connectionId: "conn_removed", replacementConnectionId: "conn_saved" },
          { connectionId: "conn_second", replacementConnectionId: "conn_saved" },
        ],
      });

      scene = "incomplete";
      await page.reload({ waitUntil: "domcontentloaded" });

      // Parts the server could not read say so instead of showing nothing.
      await expect(header.getByRole("alert")).toHaveText("Couldn't read its screens.");
      await expect(header.getByRole("button", { name: "Reload screens", exact: true })).toBeVisible();
      await openAppPane(page, "version");
      await expect(app.getByTestId("app-version")).toContainText("Couldn't read its version");
      await showAppOverview(page);
      await openAppPane(page, "danger");
      // The option shows the grace period and confirms timing before scheduling.
      await app.getByTestId("app-uninstall").getByRole("button", { name: "Schedule removal in 7 days", exact: true }).click();
      await expect(page.getByRole("dialog")).toContainText("keeps its data for 7 days");
      await expect(page.getByRole("dialog")).toContainText("The cloud connection for this uninstall was removed.");
      await page.getByRole("dialog").getByRole("button", { name: "Cancel", exact: true }).click();
      connectionRemoved = false;

      // An update in progress is followed in place; nothing is applied from here.
      await showAppOverview(page);
      scene = "updating";
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(app).toHaveAttribute("data-app-state", "updating");
      await expect(page.getByTestId("app-state-sentence")).toHaveText("Applying a change.");
      await expect(problems.getByTestId("app-review")).toContainText("Applying");
      await expect(header.getByRole("button")).toHaveCount(0);
      await capture(page, "app-page-updating");
      // Nothing else changes the app while the server applies a change.
      await openAppPane(page, "danger");
      await expect(app.getByTestId("app-uninstall").getByRole("button", { name: "Review removal", exact: true })).toBeDisabled();
      await expect(app.getByTestId("app-uninstall").getByRole("button", { name: "Schedule removal in 7 days", exact: true })).toBeDisabled();
      await showAppOverview(page);
      await openAppPane(page, "version");
      await expect(app.getByTestId("app-version").getByRole("button", { name: "Check for updates", exact: true })).toBeDisabled();
      await showAppOverview(page);

      // A policy block names its structured reasons on the card and in history;
      // Review opens the blocked plan in place.
      scene = "policy_blocked";
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(app).toHaveAttribute("data-app-state", "needs_attention");
      const blocked = problems.locator('[data-problem="policy_blocked"]');
      await expect(blocked).toContainText("A policy stopped the last change");
      await expect(blocked.getByTestId("policy-reasons")).toContainText("This provider isn't allowed by policy.");
      await expect(blocked.getByTestId("policy-reasons")).toContainText("aws_s3_bucket");
      // Every screen stays reachable as a secondary action beside Review.
      await expect(header.getByRole("link", { name: /^Open\b.*State Echo/u })).toHaveAttribute("href", "https://apps.example.test/state-echo");
      await header.getByRole("button", { name: "Other screens" }).click();
      await expect(header.getByRole("menuitem", { name: "Docs" })).toHaveAttribute("href", "https://apps.example.test/state-echo-docs");
      await page.keyboard.press("Escape");
      await header.getByRole("button", { name: "Review", exact: true }).click();
      const review = problems.getByTestId("app-review");
      await expect(review).toContainText("This can't be applied");
      // The card already names the reasons; the review does not repeat them.
      await expect(review.getByTestId("policy-reasons")).toHaveCount(0);
      await expect(blocked.getByTestId("policy-reasons")).toContainText("Why it was stopped");
      await expect(review.getByRole("button", { name: /^(?:Allow and|Install$)/u })).toHaveCount(0);
      await capture(page, "app-page-policy-blocked");
      await openAppPane(page, "history");
      const historyList = app.getByTestId("app-history-list");
      const blockedRow = historyList.locator('[data-history-kind="policy_blocked"]');
      await expect(blockedRow).toContainText("Stopped by a policy");
      await expect(blockedRow).toContainText("This kind of resource isn't allowed by policy.");
      // History reads the server's pages: Show more appends the next one.
      const historyRows = historyList.locator(":scope > li");
      await expect(historyRows).toHaveCount(20);
      await app.getByTestId("app-history").getByRole("button", { name: "Show more", exact: true }).click();
      await expect(historyRows).toHaveCount(33);
      await expect(app.getByTestId("app-history").getByRole("button", { name: "Show more", exact: true })).toHaveCount(0);

      // A first install waiting for review shows its review in place; only
      // the explicit click would apply it.
      await showAppOverview(page);
      scene = "installing";
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(app).toHaveAttribute("data-app-state", "installing");
      await expect(page.getByTestId("app-state-sentence")).toHaveText("The install is waiting for your review.");
      await expect(problems.getByTestId("app-review").getByRole("button", { name: "Install", exact: true })).toBeEnabled();
      await expect(header.getByRole("button", { name: "Review", exact: true })).toHaveCount(0);
      await openAppPane(page, "danger");
      await expect(app.getByTestId("app-uninstall")).toContainText("hasn't created anything in your cloud yet");
      await showAppOverview(page);
      const mutationsBeforeApprovalWindow = [...seenMutations];
      await page.clock.runFor(3_500);
      expect(seenMutations).toEqual(mutationsBeforeApprovalWindow);
      await expect(problems.getByTestId("app-review").getByRole("button", { name: "Install", exact: true })).toBeEnabled();

      // Recover the Plan of this attempt when its reconcile response stalls.
      scene = "install_stalled";
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(app).toHaveAttribute("data-app-state", "needs_attention");
      await page.evaluate((path) => { document.documentElement.dataset.holdProgressPath = path; }, installReconcilePath);
      const stored = page.waitForResponse((response) =>
        response.request().method() === "POST" && new URL(response.url()).pathname === installReconcilePath && response.ok());
      await header.getByRole("button", { name: "Continue installing", exact: true }).click();
      // Let transport finish before advancing the clock. Only decoding is held.
      expect(await (await stored).finished()).toBeNull();
      const recovered = page.waitForResponse((response) =>
        response.request().method() === "GET" && new URL(response.url()).pathname === installAttemptPath && response.ok(),
        { timeout: 7_500 });
      await page.clock.fastForward(30_001);
      expect((await (await recovered).json()).installPlan.planRunId).toBe(installPlan.id);
      await expect(problems.getByTestId("app-review").getByRole("button", { name: "Install", exact: true })).toBeEnabled();

      // An install that waits for the person continues on its own install
      // page, where its sheet asks for what is missing.
      attemptAwaitsInput = true;
      await page.reload({ waitUntil: "domcontentloaded" });
      await header.getByRole("button", { name: "Continue installing", exact: true }).click();
      await expect(page).toHaveURL(/\/new\?installPlan=gip_00000000005ea7e5$/u);
      await expect(page.getByTestId("install-configuration")).toBeVisible();
      attemptAwaitsInput = false;
      await page.goto(`/apps/${ID}`, { waitUntil: "domcontentloaded" });

      // The person who started an install waiting for input continues it on
      // its install page; the notice links there.
      scene = "awaiting_your_input";
      attemptAwaitsInput = true;
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(problems.locator('[data-progress="awaiting-input"]')).toHaveText("This install still needs your input. Continue it from the install page.");
      await expect(header.getByRole("button")).toHaveCount(0);
      await problems.getByRole("link", { name: "Continue installing", exact: true }).click();
      await expect(page).toHaveURL(/\/new\?installPlan=gip_00000000005ea7e5$/u);
      await expect(page.getByTestId("install-configuration")).toBeVisible();
      attemptAwaitsInput = false;
      await page.goto(`/apps/${ID}`, { waitUntil: "domcontentloaded" });

      // Someone else's install waiting for input says whose input it needs,
      // and offers nothing that cannot advance it.
      scene = "awaiting_input";
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(app).toHaveAttribute("data-app-state", "installing");
      await expect(problems.locator('[data-progress="awaiting-input"]')).toHaveText("This install is waiting for input from the person who started it.");
      await expect(header.getByRole("button")).toHaveCount(0);
      await expect(problems.getByRole("link", { name: "Continue installing", exact: true })).toHaveCount(0);

      // A version change whose preparation stopped is continued through its
      // own coordinator and reviewed in place.
      scene = "revision_stalled";
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(app).toHaveAttribute("data-app-state", "installed");
      const stalledRevision = problems.locator('[data-problem="revision-stalled"]');
      await expect(stalledRevision).toContainText("Getting an update ready stopped partway");
      await page.evaluate((path) => { document.documentElement.dataset.holdProgressPath = path; }, revisionReconcilePath);
      const revisionStored = page.waitForResponse((response) =>
        response.request().method() === "POST" && new URL(response.url()).pathname === revisionReconcilePath && response.ok());
      await stalledRevision.getByRole("button", { name: "Continue", exact: true }).click();
      expect(await (await revisionStored).finished()).toBeNull();
      const revisionRecovered = page.waitForResponse((response) =>
        response.request().method() === "GET" && new URL(response.url()).pathname === revisionAttemptPath && response.ok(),
        { timeout: 7_500 });
      await page.clock.fastForward(30_001);
      expect((await (await revisionRecovered).json()).revisionPlan.planRunId).toBe(revisionPlanRun.id);
      await expect(problems.getByTestId("app-review").getByRole("button", { name: "Allow and update", exact: true })).toBeEnabled();

      // A stopped version change waits behind a change under review instead
      // of racing it to a second plan.
      scene = "revision_stalled_behind_review";
      await page.reload({ waitUntil: "domcontentloaded" });
      const behindReview = problems.locator('[data-problem="revision-stalled"]');
      await expect(behindReview).toContainText("Another change is under way or waiting for review.");
      await expect(behindReview.getByRole("button", { name: "Continue", exact: true })).toBeDisabled();

      // While a change waits for its review, no second version change starts.
      scene = "review_pending";
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(problems.locator('[data-problem="review-waiting"]')).toBeVisible();
      await expect(header.getByRole("button", { name: "Update", exact: true })).toHaveCount(0);
      await openAppPane(page, "version");
      await expect(app.getByTestId("app-version").getByRole("button", { name: "Update", exact: true })).toBeDisabled();
      // Settings wait too, and say why.
      await showAppOverview(page);
      await openAppPane(page, "settings");
      await expect(app.getByTestId("app-settings").locator("[data-settings-waits]"))
        .toHaveText("Another change is under way or waiting for review. You can change settings after it finishes.");
      await expect(app.getByTestId("app-settings").getByRole("button", { name: "Review", exact: true })).toBeDisabled();

      // An uninstalled app offers to install it again from its repository.
      await showAppOverview(page);
      scene = "uninstalled";
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(app).toHaveAttribute("data-app-state", "uninstalled");
      await expect(header.getByRole("link", { name: /^Open\b/u })).toHaveCount(0);
      const again = header.getByRole("link", { name: "Install again", exact: true });
      const target = new URL((await again.getAttribute("href"))!, "https://dashboard.test");
      expect(target.pathname).toBe("/new");
      expect(target.searchParams.get("git")).toBe("https://github.com/example/state-echo.git");
      expect(target.searchParams.get("ref")).toBe(PORTABLE_SOURCE_COMMIT);
      expect(target.searchParams.get("sourcePath")).toBe("apps/state");
      expect(target.searchParams.get("path")).toBe("deploy/opentofu");
      expect(target.searchParams.get("name")).toBe("State Echo");
      const removedMenu = app.getByTestId("app-management");
      await expect(removedMenu.locator("[data-app-section-link]")).toHaveCount(1);
      await openAppPane(page, "history");
      await expect(app.getByTestId("app-history")).toBeVisible();
      await expect(app.getByTestId("app-uninstall")).toHaveCount(0);
      await showAppOverview(page);

      expect(seenMutations).toEqual([
        `POST /api/v1/capsules/${ID}/destroy-plan`,
        `POST /api/v1/capsules/${ID}/cancel-uninstall-reservation`,
        `POST /api/v1/capsules/${ID}/destroy-plan`,
        `POST /api/v1/capsules/${ID}/destroy-plan`,
        "POST /api/v1/install-plans/gip_00000000005ea7e5/reconcile",
        "POST /api/v1/install-plans/gip_00000000005ea7e5/reconcile",
        "POST /api/v1/revision-plans/grp_states_e/reconcile",
      ]);
      expect(errors).toEqual([]);
      traffic.assertNoFailures();

      // A server that cannot serve the app view (a skewed deploy) leaves the
      // app unreadable, not missing: only the app's own record says "not found".
      viewUnavailable = true;
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(page.getByRole("heading", { name: "Couldn't load this app" })).toBeVisible();
      await expect(page.getByRole("heading", { name: "App not found" })).toHaveCount(0);
    });

    test("Home preserves app icons and opens only authorized screens", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      const errors = pageErrors(page);
      const traffic = monitorDashboardTraffic(page, mode);
      const ids = ["cap_repository_office", "cap_storage", "cap_blog", "cap_mail", "cap_chat", "cap_old", "cap_failed_preview"] as const;
      let chatDeployed = false;
      const apps = [
        { capsuleId: ids[0], name: PORTABLE_EXPECTATIONS.appName, role: "owner", state: "installed", primaryAction: "open" },
        { capsuleId: ids[1], name: "Object Storage", role: "member", state: "stopped", primaryAction: "view_resources" },
        { capsuleId: ids[2], name: "Team Blog", role: "member", state: "installed", primaryAction: "open" },
        { capsuleId: ids[3], name: "Mail Relay", role: "owner", state: "needs_attention", primaryAction: "retry" },
        { capsuleId: ids[4], name: "Chat", role: "owner", applied: false, state: "installing", primaryAction: "review" },
        { capsuleId: ids[5], name: "Old Wiki", role: "owner", state: "uninstall_scheduled", primaryAction: "open" },
        { capsuleId: ids[6], name: "Failed preview", role: "owner", applied: false, state: "needs_attention", primaryAction: "retry" },
      ];
      await page.route("**/api/v1/**", async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname === "/api/v1/apps") {
          return route.fulfill({ json: { apps: apps.map((app) => app.capsuleId === ids[4] && chatDeployed
            ? { ...app, applied: true, state: "installed", primaryAction: "view_resources", screens: [] } : app) } });
        }
        const appId = ids.find((id) => url.pathname === `/api/v1/capsules/${id}/app`);
        if (appId) {
          const row = apps[ids.indexOf(appId)]!;
          return route.fulfill({ json: { app: appView(appId, row.name, {
            screens: appId === "cap_repository_office" ? [{ interfaceId: "if_launcher", name: "app.launcher", title: PORTABLE_EXPECTATIONS.appName, url: PORTABLE_EXPECTATIONS.appUrl }] : [],
            state: row.state,
            primaryAction: row.primaryAction,
            ...(appId === "cap_blog" ? { version: { updateAvailable: true, stale: true, autoUpdate: false } } : {}),
            uninstall: { mode: "scheduled", graceDays: 7, impact: { usedBy: [] } },
          }) } });
        }
        return route.fallback();
      });
      await page.goto("/", { waitUntil: "domcontentloaded" });
      const tiles = page.getByTestId("home-app");
      await expect(tiles).toHaveCount(5);
      // Deployed but stopped or unhealthy apps remain manageable.
      await expect(tiles.nth(0)).toContainText(PORTABLE_EXPECTATIONS.appName);
      await expect(tiles.nth(0)).toHaveAttribute("data-app-opens", "true");
      await expect(tiles.nth(1)).toHaveAttribute("data-app-state", "update_available");
      await expect(tiles.nth(2)).toHaveAttribute("data-app-state", "needs_attention");
      await expect(tiles.nth(3)).toHaveAttribute("data-app-state", "uninstalling");
      await expect(tiles.nth(4)).toHaveAttribute("data-app-state", "stopped");
      const tile = (name: string) => tiles.filter({ hasText: name });
      await expect(tile("Mail Relay")).toContainText("Needs attention");
      await expect(tile("Team Blog")).toContainText("Update available");
      await expect(tile("Chat")).toHaveCount(0);
      await expect(tile("Failed preview")).toHaveCount(0);
      await expect(tile("Old Wiki")).toContainText("Uninstall scheduled");
      // Only the app with an authorized screen opens; it keeps a link to its page.
      const office = tile(PORTABLE_EXPECTATIONS.appName);
      await expect(office.getByRole("link", { name: `Open ${PORTABLE_EXPECTATIONS.appName} in a new tab` })).toHaveAttribute("href", PORTABLE_EXPECTATIONS.appUrl);
      await expect(office.getByRole("link", { name: `Settings for ${PORTABLE_EXPECTATIONS.appName}` })).toHaveAttribute("href", "/apps/cap_repository_office#settings");
      await expect(office.locator(".av-tile-icon")).toHaveCSS("opacity", "1");
      // Every other tile opens the app page; the state is its description.
      const mail = tile("Mail Relay").getByRole("link", { name: "Mail Relay", exact: true });
      await expect(mail).toHaveAttribute("href", "/apps/cap_mail");
      await expect(mail).toHaveAccessibleDescription("Needs attention");
      // A tile that cannot be used yet is muted; an installed one without a screen is not.
      await expect(tile("Mail Relay").locator(".av-tile-icon")).toHaveCSS("opacity", "0.5");
      await expect(tile("Team Blog").locator(".av-tile-icon")).toHaveCSS("opacity", "1");
      await expect(page.getByTestId("home-apps").getByRole("link", { name: "Find apps", exact: true })).toHaveAttribute("href", "/new");
      await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
      await expect(tile("Object Storage")).toContainText("Stopped");
      await expect(tile("Object Storage").getByRole("link", { name: /^Open\b/u })).toHaveCount(0);
      await expect(tile("Object Storage").getByRole("link", { name: "Object Storage", exact: true })).toHaveAttribute("href", "/apps/cap_storage");
      await expect(tile("Mail Relay").locator(".av-tile-dot")).toBeVisible();
      await page.setViewportSize({ width: 1200, height: 800 });
      const officeIcon = await office.locator(".av-tile-icon").boundingBox();
      const blogIcon = await tile("Team Blog").locator(".av-tile-icon").boundingBox();
      expect(officeIcon!.width).toBeGreaterThan(96);
      expect(officeIcon!.width).toBe(officeIcon!.height);
      expect(officeIcon!.y).toBe(blogIcon!.y);
      expect(officeIcon!.x).toBeLessThan(blogIcon!.x);
      await capture(page, "home-mixed");
      chatDeployed = true;
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(tile("Chat")).toHaveAttribute("data-app-state", "ready");
      expect(errors).toEqual([]);
      traffic.assertNoFailures();
    });

    test("Home scrolls continuously across 300 apps without detail requests", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      const ids = Array.from({ length: 300 }, (_, i) => `cap_library_${String(i).padStart(3, "0")}`);
      const apps = ids.map((capsuleId, i) => ({
        capsuleId, name: i === 299 ? "Aardvark" : `Library app ${String(i).padStart(3, "0")}`, role: "owner", state: "installed", primaryAction: "open",
        screens: [{ interfaceId: `if_${capsuleId}`, name: "app.launcher", title: `Library app ${String(i).padStart(3, "0")}`, url: PORTABLE_EXPECTATIONS.appUrl }],
      }));
      const pages = new Map<string, number[]>();
      const details: string[] = [];
      const writes: string[] = [];
      page.on("request", (request) => {
        const path = new URL(request.url()).pathname;
        if (path.startsWith("/api/v1/") && request.method() !== "GET") writes.push(request.method());
        if (/\/capsules\/[^/]+\/app$/u.test(path)) details.push(path);
      });
      let releaseTail!: () => void;
      const tailReady = new Promise<void>((resolve) => { releaseTail = resolve; });
      await page.route("**/api/v1/apps**", async (route) => {
        const params = new URL(route.request().url()).searchParams;
        const query = params.get("q") ?? "";
        const offset = Number(params.get("cursor") ?? 0);
        pages.set(query, [...(pages.get(query) ?? []), offset]);
        if (!query && offset === 50) await tailReady;
        const matches = query ? apps.filter((app) => app.name.toLowerCase().includes(query)) : apps;
        await route.fulfill({ json: {
          apps: matches.slice(offset, offset + 50),
          ...(query ? { appliedQuery: query } : {}),
          ...(offset + 50 < matches.length ? { nextCursor: String(offset + 50) } : {}),
        } });
      });
      const rows = page.getByTestId("home-app");
      try {
        await page.goto("/", { waitUntil: "domcontentloaded" });
        const first = rows.filter({ hasText: "Library app 000" });
        await expect(first.getByRole("link", { name: "Open Library app 000 in a new tab" })).toHaveAttribute("href", PORTABLE_EXPECTATIONS.appUrl);
        expect(pages.get("")).toEqual([0]);
        await expect(page.getByRole("button", { name: "More apps", exact: true })).toHaveCount(0);
        const before = await first.boundingBox();
        await first.locator("a").first().focus();
        await page.evaluate(() => window.scrollTo({ top: document.body.scrollHeight, behavior: "instant" }));
        await expect.poll(() => pages.get("")).toEqual([0, 50]);
        expect(await rows.count()).toBeLessThan(60);
        await expect(first.locator("a").first()).toBeFocused();
        releaseTail();
        await expect(rows.filter({ hasText: "Library app 050" })).toHaveCount(1);
        await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
        await expect(first).toBeVisible();
        await expect.poll(() => first.boundingBox()).toEqual(before);

        const search = page.getByRole("searchbox", { name: "Search your apps" });
        await search.fill("Aardvark");
        await expect(rows).toHaveCount(1);
        await expect(rows.getByRole("link", { name: "Open Aardvark in a new tab" })).toHaveAttribute("href", PORTABLE_EXPECTATIONS.appUrl);
        expect(pages.get("aardvark")).toEqual([0]);
        expect(pages.get("")).not.toContain(250);
        await page.getByRole("button", { name: "Clear search" }).click();
        await expect(first).toBeVisible();
        expect(await rows.count()).toBeLessThan(60);
        expect(details).toEqual([]);
        expect(writes).toEqual([]);
      } finally { releaseTail(); }
    });

    test("Home retries an incomplete collection without requesting app details", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      let reads = 0;
      const details: string[] = [];
      page.on("request", (request) => { if (/\/capsules\/[^/]+\/app$/u.test(new URL(request.url()).pathname)) details.push(request.url()); });
      await page.route("**/api/v1/apps", (route) => route.fulfill({ json: { apps: [{
        capsuleId: "cap_partial_collection", name: "Fixture", role: "owner", state: "installed", primaryAction: "open",
        screens: ++reads === 1 ? [] : [{ interfaceId: "if_fixture", name: "app.launcher", url: PORTABLE_EXPECTATIONS.appUrl }],
        ...(reads === 1 ? { incomplete: ["screens"] } : {}),
      }] } }));
      await page.goto("/", { waitUntil: "domcontentloaded" });
      await expect(page.getByText("Some launch links couldn't be loaded.")).toBeVisible();
      await page.getByRole("button", { name: "Retry", exact: true }).click();
      await expect(page.getByRole("link", { name: "Open Fixture in a new tab" })).toHaveAttribute("href", PORTABLE_EXPECTATIONS.appUrl);
      await expect(page.getByText("Some launch links couldn't be loaded.")).toHaveCount(0);
      expect(reads).toBe(2);
      expect(details).toEqual([]);
    });

    test("Home keeps long localized names and captions inside their rows", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "ja"));
      const apps = Array.from({ length: 60 }, (_, i) => ({
        capsuleId: `cap_long_${i}`, name: `共有されたアプリのとても長い名前を持つテスト ${i}`, role: "member", ownerDisplayName: "とても長い名前の共有元チームの担当者",
        state: "needs_attention", primaryAction: "retry", screens: [{ interfaceId: `if_long_${i}`, name: "app.launcher", url: PORTABLE_EXPECTATIONS.appUrl }],
      }));
      await page.route("**/api/v1/apps", (route) => route.fulfill({ json: { apps } }));
      await page.goto("/", { waitUntil: "domcontentloaded" });
      for (const size of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
        await page.setViewportSize(size);
        const columns = () => page.locator(".av-home-grid").evaluate((grid) => getComputedStyle(grid).gridTemplateColumns.split(" ").length);
        await expect.poll(columns).toBeGreaterThanOrEqual(3);
        await expect.poll(() => page.getByTestId("home-app").evaluateAll((tiles) => tiles.every((tile) => {
          const row = tile.getBoundingClientRect();
          const content = tile.querySelector(".av-tile-wrap")!.getBoundingClientRect();
          return content.bottom <= row.bottom + 1 && content.top >= row.top - 1;
        }))).toBe(true);
        await expectNoHorizontalOverflow(page, "long Home names");
      }
    });

    test("Home keeps a usable screen during a partial read and retries only that app", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      let inventoryReads = 0;
      let appReads = 0;
      const id = "cap_library_partial";
      await page.route("**/api/v1/apps", (route) => {
        inventoryReads++;
        return route.fulfill({ json: { apps: [
          { capsuleId: id, name: "Fixture app", role: "owner", state: "installed", primaryAction: "open" },
        ] } });
      });
      await page.route(`**/api/v1/capsules/${id}/app`, (route) => {
        appReads++;
        return route.fulfill({ json: { app: appView(id, "Fixture app", {
          incomplete: appReads === 1 ? ["screens"] : ["version"],
          screens: [
            { interfaceId: "if_invalid", name: "invalid", url: "not-a-url" },
            { interfaceId: "if_fixture", name: "app.launcher", title: "Fixture app", url: PORTABLE_EXPECTATIONS.appUrl },
          ],
        }) } });
      });
      await page.goto("/", { waitUntil: "domcontentloaded" });
      const open = page.getByRole("link", { name: "Open Fixture app in a new tab" });
      await expect(open).toHaveAttribute("href", PORTABLE_EXPECTATIONS.appUrl);
      await expect(page.getByText("Some launch links couldn't be loaded.")).toBeVisible();
      await page.getByRole("button", { name: "Retry", exact: true }).click();
      await expect.poll(() => appReads).toBe(2);
      await expect(page.getByText("Some launch links couldn't be loaded.")).toHaveCount(0);
      await expect(open).toHaveAttribute("href", PORTABLE_EXPECTATIONS.appUrl);
      expect(inventoryReads).toBe(1);
    });

    test("Home keeps app icons, searches without app detail reads and goes straight to settings", async ({ page, baseURL }) => {
      await page.addInitScript(() => localStorage.setItem("tg_lang", "ja"));
      const errors = pageErrors(page);
      const reads: string[] = [];
      const mutations: string[] = [];
      page.on("request", (request) => {
        if (!new URL(request.url()).pathname.startsWith("/api/v1/")) return;
        (request.method() === "GET" ? reads : mutations).push(request.url());
      });
      const iconUrl = `${baseURL}/__e2e/home-icon.svg`;
      const brokenIcon = `${baseURL}/__e2e/missing-icon.svg`;
      await page.route(iconUrl, (route) => route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#264b69"/><path d="M18 16h28v32H18z" fill="#ffffff"/></svg>' }));
      await page.route(brokenIcon, (route) => route.fulfill({ status: 404, body: "missing" }));
      await page.route(`**/api/v1/capsules/${CAPSULE_ID}/app`, async (route) => {
        const response = await route.fetch();
        const { app } = await response.json();
        await route.fulfill({ response, json: { app: { ...app, iconUrl } } });
      });
      const appSearches: string[] = [];
      await page.route("**/api/v1/apps**", async (route) => {
        const query = new URL(route.request().url()).searchParams.get("q") ?? "";
        appSearches.push(query);
        const apps = PORTABLE_APPS.map((app) => ({
          ...app,
          ...(app.capsuleId !== CAPSULE_ID ? { iconUrl: brokenIcon } : {}),
          screens: [{
            interfaceId: `if_${app.capsuleId}`, name: "app.launcher", title: app.name, url: PORTABLE_EXPECTATIONS.appUrl,
            icon: app.capsuleId === CAPSULE_ID ? { kind: "image", url: iconUrl } : { kind: "glyph", glyph: "📚" },
          }],
        })).filter((app) => [app.name, app.ownerDisplayName].some((value) => value.toLowerCase().includes(query)));
        await route.fulfill({ json: { apps, ...(query ? { appliedQuery: query } : {}) } });
      });
      await page.goto("/");
      const tiles = page.getByTestId("home-app");
      const office = tiles.filter({ hasText: PORTABLE_EXPECTATIONS.appName });
      const shared = tiles.filter({ hasText: "Beta Office" });
      await expect(office.locator("img")).toHaveAttribute("src", iconUrl);
      await expect(office.locator("img")).toHaveJSProperty("naturalWidth", 64);
      await expect(office.locator("img")).toHaveAttribute("referrerpolicy", "no-referrer");
      const imageFace = office.locator(".av-tile-icon");
      await expect(imageFace).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      await expect(imageFace).toHaveCSS("box-shadow", "none");
      await office.locator(".av-tile").hover();
      await expect(imageFace).toHaveCSS("box-shadow", "none");
      const findApps = page.getByTestId("home-apps").getByRole("link", { name: "アプリを探す" });
      await expect(findApps).toHaveAttribute("href", "/new");
      await expect(page.locator(".av-home-grid").getByRole("link", { name: "アプリを探す" })).toHaveCount(0);
      await expect(shared.locator(".av-tile-emoji")).toHaveText("📚");
      await expect(shared.locator("img")).toHaveCount(0);
      await expect(shared.locator(".av-tile-icon")).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      const search = page.getByRole("searchbox", { name: "アプリを検索" });
      for (const [typed, query, match] of [
        ["  repository  ", "repository", office], ["hanako", "hanako", shared],
      ] as const) {
        const response = page.waitForResponse((candidate) => {
          const url = new URL(candidate.url());
          return url.pathname === "/api/v1/apps" && url.searchParams.get("q") === query;
        });
        await search.fill(typed);
        await response;
        await expect(tiles).toHaveCount(1);
        await expect(match).toBeVisible();
      }
      await search.fill("見つからない名前");
      await expect(tiles).toHaveCount(0);
      await expect(page.getByRole("status")).toContainText("該当するアプリがありません");
      await page.getByRole("button", { name: "検索をクリア" }).click();
      await expect(search).toBeFocused();
      await expect(tiles).toHaveCount(2);
      // Clearing search restores the cached browse page without an extra read.
      expect(appSearches).toEqual(["", "repository", "hanako", "見つからない名前"]);
      expect(reads.filter((request) => /\/capsules\/[^/]+\/app$/u.test(new URL(request).pathname))).toEqual([]);
      await search.blur();
      for (const width of [320, 375, 390, 414, 768, 1440]) {
        await page.setViewportSize({ width, height: 844 });
        await expectNoHorizontalOverflow(page, `Home at ${width}px`);
        const browseBox = await findApps.boundingBox();
        expect(browseBox!.height).toBeGreaterThanOrEqual(44);
        const settings = office.getByRole("link", { name: `${PORTABLE_EXPECTATIONS.appName} の設定` });
        const box = await settings.boundingBox();
        expect(box!.height).toBeGreaterThanOrEqual(44);
        await page.screenshot({ path: test.info().outputPath(`home-clarity-${width}.png`), fullPage: true, animations: "disabled" });
      }
      await page.setViewportSize({ width: 390, height: 844 });
      await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
      await page.screenshot({ path: test.info().outputPath("home-clarity-light-390.png"), fullPage: true, animations: "disabled" });
      await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
      await office.getByRole("link", { name: `${PORTABLE_EXPECTATIONS.appName} の設定` }).click();
      await expect(page).toHaveURL(/#settings$/u);
      await expect(page.locator("#settings")).toBeInViewport();
      const headerFace = page.getByTestId("app-header").locator(".ap-icon");
      await expect(headerFace.locator("img")).toHaveJSProperty("naturalWidth", 64);
      await expect(headerFace).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      await expect(headerFace).toHaveCSS("border-top-color", "rgba(0, 0, 0, 0)");
      await expect(page.getByTestId("app-page")).toHaveAttribute("data-app-section", "settings");
      await expect(page.getByTestId("app-phone")).not.toBeVisible();
      await showAppOverview(page);
      await expect(appOverviewRow(page, "settings")).toBeFocused();
      expect(mutations).toEqual([]);
      expect(errors).toEqual([]);
    });

    test("use on your phone: QR code, share and copy of the screen Open offers, and both phones' steps", async ({ page }) => {
      await page.addInitScript(() => {
        localStorage.setItem("tg_lang", "en");
        // A share sheet and clipboard the test can read, on any host browser.
        const record = window as unknown as { phoneShares: unknown[]; phoneCopies: string[] };
        record.phoneShares = [];
        record.phoneCopies = [];
        Object.defineProperty(Navigator.prototype, "share", {
          configurable: true,
          value: async (data: unknown) => { record.phoneShares.push(data); },
        });
        Object.defineProperty(Navigator.prototype, "canShare", { configurable: true, value: () => true });
        Object.defineProperty(navigator, "clipboard", {
          configurable: true,
          value: { writeText: async (text: string) => { record.phoneCopies.push(text); } },
        });
      });
      // The portable fixture's own app view and screen. The fixture does not
      // answer every per-app read, so this case checks page errors only.
      const errors = pageErrors(page);
      await page.goto(`/apps/${CAPSULE_ID}`, { waitUntil: "domcontentloaded" });
      await openAppPane(page, "phone");
      const phone = page.getByTestId("app-phone");
      await expect(phone.getByRole("heading", { name: "Use on your phone" })).toBeVisible();
      await expect(phone.getByRole("img", { name: `QR code that opens ${PORTABLE_EXPECTATIONS.appName}` })).toBeVisible();
      await expect(phone.getByTestId("app-phone-url")).toHaveText(PORTABLE_EXPECTATIONS.appUrl);
      await expect(phone).toContainText("People who only use this app just need this URL.");
      // Both phones' steps are on screen; nothing waits behind a disclosure.
      await expect(phone.getByText("iPhone and iPad (Safari)", { exact: true })).toBeVisible();
      await expect(phone.getByText("Android (Chrome)", { exact: true })).toBeVisible();
      await expect(phone.locator("details, summary, [aria-expanded]")).toHaveCount(0);
      await expect(phone.locator(".tg-btn-primary")).toHaveCount(0);

      await phone.getByRole("button", { name: "Copy URL", exact: true }).click();
      await expect(phone.getByRole("status")).toHaveText("URL copied.");
      expect(await page.evaluate(() => (window as unknown as { phoneCopies: string[] }).phoneCopies))
        .toEqual([PORTABLE_EXPECTATIONS.appUrl]);
      await phone.getByRole("button", { name: "Share URL", exact: true }).click();
      await expect.poll(() => page.evaluate(() => (window as unknown as { phoneShares: unknown[] }).phoneShares))
        .toEqual([{ title: PORTABLE_EXPECTATIONS.appName, url: PORTABLE_EXPECTATIONS.appUrl }]);

      await phone.scrollIntoViewIfNeeded();
      await capture(page, "app-phone-section");
      expect(errors).toEqual([]);
    });

    registerPhoneOpenCases();
  });
}

// --- how a screen opens on a phone (TASK-0119 step 4) --------------------------------

const ANDROID_UA = "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36";
const IPHONE_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
const PHONE_VIEWPORT = { width: 390, height: 844 };
const APP_ORIGIN_ENCODED = encodeURIComponent(new URL(PORTABLE_EXPECTATIONS.appUrl).origin);
const YURUCOMMU_OPEN = `yurucommu://connect?host_url=${APP_ORIGIN_ENCODED}&product=yurucommu`;
const OPEN_CHOICE_KEY_PREFIX = "takosumi.openChoice.v1";

/** `screens[].clients` as the server returns them for a trusted app. */
const VERIFIED_CLIENTS = {
  preferred: "native",
  ios: {
    verified: true, trustedClientId: "yurucommu-mobile", target: { scheme: "yurucommu" }, name: "Yurucommu",
    appStoreId: "1234567890", bundleId: "com.yurucommu", open: YURUCOMMU_OPEN,
    storeUrl: "https://apps.apple.com/app/id1234567890",
  },
  android: {
    verified: true, trustedClientId: "yurucommu-mobile", target: { package: "com.yurucommu", scheme: "yurucommu" },
    name: "Yurucommu", package: "com.yurucommu", open: YURUCOMMU_OPEN,
    storeUrl: "https://play.google.com/store/apps/details?id=com.yurucommu",
  },
};

/** An app no operator registered: unverified, without a name. */
const UNVERIFIED_CLIENTS = {
  preferred: "web",
  android: {
    verified: false, target: { package: "com.example.notes", scheme: "notes" }, package: "com.example.notes",
    open: `notes://open?u=${APP_ORIGIN_ENCODED}`,
    storeUrl: "https://play.google.com/store/apps/details?id=com.example.notes",
  },
};

/**
 * The portable fixture's own app view of the office app, with `clients` on
 * its launcher screen (read on every request when given as a function, so a
 * test can change it between loads). Resolves to that screen's interface id.
 */
async function withScreenClients(page: Page | BrowserContext, clients: unknown): Promise<() => string> {
  let interfaceId = "";
  await page.route(`**/api/v1/capsules/${CAPSULE_ID}/app`, async (route) => {
    const response = await route.fetch();
    const body = await response.json() as { app: { screens: { interfaceId: string; clients?: unknown }[] } };
    const screen = body.app.screens[0]!;
    interfaceId = screen.interfaceId;
    screen.clients = typeof clients === "function" ? (clients as () => unknown)() : clients;
    await route.fulfill({ response, json: body });
  });
  return () => interfaceId;
}

/** English, the app's web page answered offline, and native links never actually followed. */
async function preparePhone(page: Page): Promise<void> {
  await page.addInitScript(() => {
    localStorage.setItem("tg_lang", "en");
    // Following an intent: or custom-scheme link would leave the test; the
    // click still reaches the page's own handlers.
    window.addEventListener("click", (event) => {
      const link = (event.target as Element | null)?.closest?.("a[href]");
      const href = link?.getAttribute("href") ?? "";
      if (/^(intent|yurucommu|notes):/u.test(href)) event.preventDefault();
    }, true);
  });
  await page.context().route(`${new URL(PORTABLE_EXPECTATIONS.appUrl).origin}/**`, (route) =>
    route.fulfill({ contentType: "text/html", body: "<!doctype html><title>app</title>" }));
}

async function storedChoice(page: Page, interfaceId: string): Promise<unknown> {
  return await page.evaluate((key) => {
    const raw = localStorage.getItem(key);
    return raw === null ? null : JSON.parse(raw);
  }, `${OPEN_CHOICE_KEY_PREFIX}:${CAPSULE_ID}:${interfaceId}`);
}

function registerPhoneOpenCases() {
  test.describe("on an Android phone", () => {
    test.use({ userAgent: ANDROID_UA, viewport: PHONE_VIEWPORT, hasTouch: true });

    test("a verified native app opens from Home and Open through an intent link pinned to its package, back to the chooser when missing", async ({ page, baseURL }) => {
      await preparePhone(page);
      const errors = pageErrors(page);
      const screenId = await withScreenClients(page, VERIFIED_CLIENTS);
      await page.goto("/", { waitUntil: "domcontentloaded" });
      const tile = page.getByTestId("home-app").filter({ hasText: PORTABLE_EXPECTATIONS.appName });
      const tileOpen = tile.getByRole("link", { name: `Open ${PORTABLE_EXPECTATIONS.appName} in Yurucommu` });
      await expect(tileOpen).toHaveAttribute("data-open-route", "native");
      const fallbackPath = `/apps/${CAPSULE_ID}?open=${encodeURIComponent(screenId())}&missing=1#phone`;
      const intent = `intent://connect?host_url=${APP_ORIGIN_ENCODED}&product=yurucommu` +
        `#Intent;scheme=yurucommu;package=com.yurucommu;S.browser_fallback_url=${encodeURIComponent(new URL(fallbackPath, baseURL).href)};end`;
      await expect(tileOpen).toHaveAttribute("href", intent);
      // A link the person taps in place; the web opens in a new tab only.
      expect(await tileOpen.getAttribute("target")).toBeNull();

      // Chrome's fallback when the app is missing: the chooser, saying so.
      await page.goto(fallbackPath, { waitUntil: "domcontentloaded" });
      const phone = page.getByTestId("app-phone");
      await expect(phone.getByRole("heading", { name: "Use on your phone" })).toBeVisible();
      await expect(phone.getByTestId("app-phone-missing")).toHaveText(
        "Yurucommu didn't open. If it isn't installed, get it from the store or open the app in your browser.",
      );
      // The notice stays; the URL no longer claims the app failed to open.
      await expect(page).toHaveURL(new URL(`/apps/${CAPSULE_ID}#phone`, baseURL).href);
      await expect(phone.getByTestId("app-phone-missing")).toBeVisible();
      const native = phone.getByTestId("app-phone-native");
      await expect(native).toHaveAttribute("data-verified", "true");
      await expect(native).toContainText("Notifications: the native app receives them.");
      await expect(native).toContainText(`Connects to: ${new URL(PORTABLE_EXPECTATIONS.appUrl).host}`);
      await expect(native.getByRole("link", { name: "Open in Yurucommu", exact: true })).toHaveAttribute("href", intent);
      await expect(native.getByRole("link", { name: "Get it on Google Play", exact: true }))
        .toHaveAttribute("href", "https://play.google.com/store/apps/details?id=com.yurucommu");
      // The design's order: native app, web, QR and sharing, remember.
      expect(await phone.evaluate((root) =>
        ["app-phone-native", "app-phone-web", "app-phone-share", "app-phone-remember"]
          .map((id) => root.querySelector(`[data-testid="${id}"]`))
          .every((node, index, nodes) => node !== null && (index === 0 || (nodes[index - 1]!.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0)),
      )).toBe(true);
      await expect(phone.locator("details, summary, [aria-expanded]")).toHaveCount(0);
      await expectNoHorizontalOverflow(page, "the Android chooser at 390px");
      await phone.screenshot({ path: test.info().outputPath("app-phone-chooser-android.png") });

      // Remember "Open in browser": Home and Open follow it until it is forgotten.
      await phone.getByRole("checkbox", { name: "Remember on this device" }).check();
      const popup = page.context().waitForEvent("page");
      await phone.getByTestId("app-phone-web").getByRole("link", { name: "Open in browser", exact: true }).click();
      await (await popup).close();
      expect(await storedChoice(page, screenId())).toEqual({ choice: "web" });
      await expect(phone.getByTestId("app-phone-remembered")).toContainText("This device remembers “Open in browser”.");
      const headerOpen = page.getByTestId("app-primary").locator(".ap-open");
      await expect(headerOpen).toHaveAttribute("data-open-route", "web");
      await expect(page.getByTestId("app-open-change")).toBeVisible();
      await phone.getByRole("button", { name: "Forget this choice", exact: true }).click();
      expect(await storedChoice(page, screenId())).toBeNull();
      await expect(headerOpen).toHaveAttribute("data-open-route", "native");
      expect(errors).toEqual([]);
    });

    test("an unverified native app shows where it goes, opens only after confirming, and is never remembered", async ({ page }) => {
      await preparePhone(page);
      const errors = pageErrors(page);
      const screenId = await withScreenClients(page, UNVERIFIED_CLIENTS);
      await page.goto("/", { waitUntil: "domcontentloaded" });
      const tile = page.getByTestId("home-app").filter({ hasText: PORTABLE_EXPECTATIONS.appName });
      const tileOpen = tile.getByRole("link", { name: `Open ${PORTABLE_EXPECTATIONS.appName} in a new tab` });
      await expect(tileOpen).toHaveAttribute("data-open-route", "web");
      await expect(tileOpen).toHaveAttribute("href", PORTABLE_EXPECTATIONS.appUrl);

      await page.goto(`/apps/${CAPSULE_ID}#phone`, { waitUntil: "domcontentloaded" });
      const native = page.getByTestId("app-phone-native");
      await expect(native).toHaveAttribute("data-verified", "false");
      // A neutral label naming where it goes, never the screen's title.
      await expect(native.getByRole("heading")).toContainText("Unverified app (com.example.notes)");
      await expect(native.getByRole("heading")).not.toContainText(PORTABLE_EXPECTATIONS.appName);
      const target = native.getByTestId("app-phone-target");
      await expect(target).toContainText("Android package: com.example.notes");
      await expect(target).toContainText("Link scheme: notes:");
      await expect(target).toContainText("Store link goes to: play.google.com/store/apps/details?id=com.example.notes");
      // No link reaches the app until the person confirms.
      await expect(page.locator('a[href^="intent:"]')).toHaveCount(0);
      await page.getByRole("checkbox", { name: "Remember on this device" }).check();
      await native.getByRole("button", { name: "Open in unverified app (com.example.notes)", exact: true }).click();
      const confirm = native.getByTestId("app-phone-confirm");
      await expect(confirm).toContainText("Open the unverified app (com.example.notes)?");
      const confirmed = confirm.getByRole("link", { name: "Open", exact: true });
      await expect(confirmed).toBeFocused();
      const href = await confirmed.getAttribute("href");
      expect(href?.startsWith(`intent://open?u=${APP_ORIGIN_ENCODED}#Intent;scheme=notes;package=com.example.notes;`)).toBe(true);
      await confirmed.click();
      // Confirming opened it once; nothing was remembered.
      expect(await storedChoice(page, screenId())).toBeNull();
      await expect(page.getByTestId("app-primary").locator(".ap-open")).toHaveAttribute("data-open-route", "web");
      await expectNoHorizontalOverflow(page, "the unverified chooser at 390px");
      expect(errors).toEqual([]);
    });
  });

  test.describe("on an Android phone, more", () => {
    test.use({ userAgent: ANDROID_UA, viewport: PHONE_VIEWPORT, hasTouch: true });

    test("an App Link alone still opens through an intent link pinned to the package, keeping its fragment", async ({ page, baseURL }) => {
      await preparePhone(page);
      const errors = pageErrors(page);
      const appLink = `https://open.yurucommu.example/connect#host_url=${APP_ORIGIN_ENCODED}`;
      const { open: _open, ...android } = VERIFIED_CLIENTS.android;
      const screenId = await withScreenClients(page, {
        preferred: "native",
        android: { ...android, target: { package: "com.yurucommu", host: "open.yurucommu.example" }, appLink },
      });
      await page.goto("/", { waitUntil: "domcontentloaded" });
      const tileOpen = page.getByTestId("home-app").filter({ hasText: PORTABLE_EXPECTATIONS.appName })
        .getByRole("link", { name: `Open ${PORTABLE_EXPECTATIONS.appName} in Yurucommu` });
      await expect(tileOpen).toHaveAttribute("data-open-route", "native");
      const fallback = new URL(`/apps/${CAPSULE_ID}?open=${encodeURIComponent(screenId())}&missing=1#phone`, baseURL).href;
      await expect(tileOpen).toHaveAttribute(
        "href",
        `intent://open.yurucommu.example/connect#host_url=${APP_ORIGIN_ENCODED}` +
          `#Intent;scheme=https;package=com.yurucommu;S.browser_fallback_url=${encodeURIComponent(fallback)};end`,
      );
      expect(errors).toEqual([]);
    });

    test("a remembered native app is ignored once the app is no longer verified, and can be forgotten", async ({ page }) => {
      await preparePhone(page);
      const errors = pageErrors(page);
      let clients: unknown = VERIFIED_CLIENTS;
      const screenId = await withScreenClients(page, () => clients);
      await page.goto(`/apps/${CAPSULE_ID}#phone`, { waitUntil: "domcontentloaded" });
      const phone = page.getByTestId("app-phone");
      await phone.getByRole("checkbox", { name: "Remember on this device" }).check();
      await phone.getByTestId("app-phone-native").getByRole("link", { name: "Open in Yurucommu", exact: true }).click();
      expect(await storedChoice(page, screenId())).toEqual({
        choice: "native", platform: "android", trustedClientId: "yurucommu-mobile",
        target: { package: "com.yurucommu", scheme: "yurucommu" },
      });

      // The operator no longer trusts it: the same declaration comes back unverified.
      clients = {
        preferred: "web",
        android: {
          ...VERIFIED_CLIENTS.android, verified: false, trustedClientId: undefined, name: undefined,
        },
      };
      await page.reload({ waitUntil: "domcontentloaded" });
      const native = phone.getByTestId("app-phone-native");
      await expect(native).toHaveAttribute("data-verified", "false");
      await expect(page.getByTestId("app-primary").locator(".ap-open")).toHaveAttribute("data-open-route", "web");
      await expect(phone.getByTestId("app-phone-remembered"))
        .toContainText("The native app this device remembered no longer matches this screen, so it isn't used.");
      await expect(page.locator('a[href^="intent:"]')).toHaveCount(0);
      await page.goto("/", { waitUntil: "domcontentloaded" });
      await expect(page.getByTestId("home-app").filter({ hasText: PORTABLE_EXPECTATIONS.appName })
        .getByRole("link", { name: `Open ${PORTABLE_EXPECTATIONS.appName} in a new tab` })).toHaveAttribute("data-open-route", "web");
      await page.goto(`/apps/${CAPSULE_ID}#phone`, { waitUntil: "domcontentloaded" });
      await page.getByTestId("app-open-change").click();
      await phone.getByRole("button", { name: "Forget this choice", exact: true }).click();
      expect(await storedChoice(page, screenId())).toBeNull();
      expect(errors).toEqual([]);
    });

    test("two tabs showing the chooser do not wake each other: no probe writes after loading, and a choice reaches the other tab", async ({ context }) => {
      await context.addInitScript(() => {
        const record = window as unknown as { probeWrites: number };
        record.probeWrites = 0;
        const setItem = Storage.prototype.setItem;
        Storage.prototype.setItem = function (key: string, value: string) {
          if (String(key) === "takosumi.openChoice.v1:probe") record.probeWrites += 1;
          return setItem.call(this, key, value);
        };
      });
      const screenId = await withScreenClients(context, VERIFIED_CLIENTS);
      const pages: Page[] = [];
      for (let index = 0; index < 2; index += 1) {
        const tab = await context.newPage();
        await preparePhone(tab);
        await tab.goto(`/apps/${CAPSULE_ID}#phone`, { waitUntil: "domcontentloaded" });
        await expect(tab.getByTestId("app-phone-remember")).toBeVisible();
        pages.push(tab);
      }
      const probes = () => Promise.all(pages.map((tab) => tab.evaluate(() => (window as unknown as { probeWrites: number }).probeWrites)));
      const settled = await probes();
      expect(settled.every((count) => count <= 1)).toBe(true);
      await pages[0]!.waitForTimeout(1500);
      expect(await probes()).toEqual(settled);

      // A real choice in one tab still reaches the other.
      const [first, second] = pages as [Page, Page];
      await first.getByRole("checkbox", { name: "Remember on this device" }).check();
      await first.getByTestId("app-phone-native").getByRole("link", { name: "Open in Yurucommu", exact: true }).click();
      expect(await storedChoice(first, screenId())).not.toBeNull();
      await expect(second.getByTestId("app-phone-remembered")).toContainText("This device remembers “Open in Yurucommu”.");
      await first.waitForTimeout(500);
      expect(await probes()).toEqual(settled);
    });
  });

  test.describe("on an iPhone", () => {
    test.use({ userAgent: IPHONE_UA, viewport: PHONE_VIEWPORT, hasTouch: true });

    test("a custom scheme opens the chooser until the person chooses and remembers the native app", async ({ page }) => {
      await preparePhone(page);
      const errors = pageErrors(page);
      const screenId = await withScreenClients(page, VERIFIED_CLIENTS);
      await page.goto("/", { waitUntil: "domcontentloaded" });
      const tile = page.getByTestId("home-app").filter({ hasText: PORTABLE_EXPECTATIONS.appName });
      const tileOpen = tile.getByRole("link", { name: `Choose how to open ${PORTABLE_EXPECTATIONS.appName}` });
      await expect(tileOpen).toHaveAttribute("data-open-route", "choose");
      await expect(tileOpen).toHaveAttribute("href", `/apps/${CAPSULE_ID}?open=${encodeURIComponent(screenId())}#phone`);
      await tileOpen.click();
      // The chooser opened for that screen; its query then leaves the URL.
      await expect(page).toHaveURL(new RegExp(`/apps/${CAPSULE_ID}#phone$`, "u"));
      const phone = page.getByTestId("app-phone");
      await expect(phone.getByTestId("app-phone-native")).toBeInViewport();
      await expect(phone.getByTestId("app-phone-missing")).toHaveCount(0);
      const native = phone.getByTestId("app-phone-native");
      await expect(native.getByRole("link", { name: "Open in Yurucommu", exact: true })).toHaveAttribute("href", YURUCOMMU_OPEN);
      await expect(native.getByRole("link", { name: "Get it on the App Store", exact: true }))
        .toHaveAttribute("href", "https://apps.apple.com/app/id1234567890");
      // The header's Open goes to the same chooser while nothing is chosen.
      const headerOpen = page.getByTestId("app-primary").locator(".ap-open");
      await expect(headerOpen).toHaveAttribute("data-open-route", "choose");
      await expectNoHorizontalOverflow(page, "the iPhone chooser at 390px");
      await phone.screenshot({ path: test.info().outputPath("app-phone-chooser-iphone.png") });

      await phone.getByRole("checkbox", { name: "Remember on this device" }).check();
      await native.getByRole("link", { name: "Open in Yurucommu", exact: true }).click();
      expect(await storedChoice(page, screenId()))
        .toEqual({ choice: "native", platform: "ios", trustedClientId: "yurucommu-mobile", target: { scheme: "yurucommu" } });
      await expect(phone.getByTestId("app-phone-remembered")).toContainText("This device remembers “Open in Yurucommu”.");
      // From now on Open and the tile open the app directly.
      await expect(headerOpen).toHaveAttribute("data-open-route", "native");
      await expect(headerOpen.getByRole("link", { name: `Open ${PORTABLE_EXPECTATIONS.appName} in Yurucommu` }))
        .toHaveAttribute("href", YURUCOMMU_OPEN);
      await page.goto("/", { waitUntil: "domcontentloaded" });
      await expect(page.getByTestId("home-app").filter({ hasText: PORTABLE_EXPECTATIONS.appName })
        .getByRole("link", { name: `Open ${PORTABLE_EXPECTATIONS.appName} in Yurucommu` })).toHaveAttribute("href", YURUCOMMU_OPEN);
      expect(errors).toEqual([]);
    });

    test("a universal link opens directly from Home and Open as a plain tapped link", async ({ page }) => {
      await preparePhone(page);
      const errors = pageErrors(page);
      const universalLink = `https://open.yurucommu.example/connect#host_url=${APP_ORIGIN_ENCODED}`;
      await withScreenClients(page, {
        ...VERIFIED_CLIENTS,
        ios: { ...VERIFIED_CLIENTS.ios, target: { scheme: "yurucommu", host: "open.yurucommu.example" }, universalLink },
      });
      await page.goto("/", { waitUntil: "domcontentloaded" });
      const tileOpen = page.getByTestId("home-app").filter({ hasText: PORTABLE_EXPECTATIONS.appName })
        .getByRole("link", { name: `Open ${PORTABLE_EXPECTATIONS.appName} in Yurucommu` });
      await expect(tileOpen).toHaveAttribute("data-open-route", "native");
      await expect(tileOpen).toHaveAttribute("href", universalLink);
      expect(await tileOpen.getAttribute("target")).toBeNull();
      await page.goto(`/apps/${CAPSULE_ID}`, { waitUntil: "domcontentloaded" });
      const headerOpen = page.getByTestId("app-primary").locator(".ap-open");
      await expect(headerOpen).toHaveAttribute("data-open-route", "native");
      await expect(headerOpen.getByRole("link", { name: `Open ${PORTABLE_EXPECTATIONS.appName} in Yurucommu` }))
        .toHaveAttribute("href", universalLink);
      await openAppPane(page, "phone");
      await expect(page.getByTestId("app-phone-native").getByRole("link", { name: "Open in Yurucommu", exact: true }))
        .toHaveAttribute("href", universalLink);
      expect(errors).toEqual([]);
    });

    test("without storage nothing is remembered and each tap uses the default", async ({ page }) => {
      await page.addInitScript(() => {
        const setItem = Storage.prototype.setItem;
        Storage.prototype.setItem = function (key: string, value: string) {
          if (String(key).startsWith("takosumi.openChoice")) throw new DOMException("blocked", "SecurityError");
          return setItem.call(this, key, value);
        };
      });
      await preparePhone(page);
      const errors = pageErrors(page);
      await withScreenClients(page, VERIFIED_CLIENTS);
      await page.goto(`/apps/${CAPSULE_ID}#phone`, { waitUntil: "domcontentloaded" });
      const phone = page.getByTestId("app-phone");
      await expect(phone.getByTestId("app-phone-no-storage"))
        .toHaveText("This browser can't remember how to open apps, so the default is used each time.");
      await expect(phone.getByRole("checkbox")).toHaveCount(0);
      await phone.getByRole("link", { name: "Open in Yurucommu", exact: true }).click();
      await expect(page.getByTestId("app-primary").locator(".ap-open")).toHaveAttribute("data-open-route", "choose");
      expect(errors).toEqual([]);
    });
  });
}
