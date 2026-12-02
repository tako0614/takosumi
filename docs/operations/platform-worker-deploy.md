# Takosumi platform worker deployment

This runbook covers the OSS Takosumi platform worker, including the official
Takosumi service. The official composition runs this repository's ordinary
worker and connects optional commercial products through the public
`PlatformExtensionRoute` plus private service bindings. It does not use a
Takosumi hosted service wrapper.

The official Worker entry is `deploy/platform/entry-worker.ts`. A release is
not ready merely because Wrangler uploaded bytes: the owner reads the immutable
Version back and requires the exact expected binding closure.

This page documents the commands the platform worker deploy actually runs.
A self-hoster applying them against infrastructure they own is exercising their
own authority. The official operator uses the same owner entrypoint with
realized config held outside this repository.

The shared deploy rules are in `takos-control/engineering.policy.json` →
`deploy`. This surface publishes code, assets, bindings, and the configured
runner image; Control-ledger schema changes belong to the separate
[Control D1 schema owner surface](control-d1-schema-predeploy.md).

Platform restore is an explicit code/image operation, not a database restore.
A predecessor Version is a usable rollback only while that runtime remains
compatible with the current database contract. After a schema compatibility
cutoff, retain the schema-owner maintenance fence and repair forward; do not
infer rollback safety from the predecessor ID or platform `ready` evidence.
Coordinate a schema transition before executing either surface and complete
authenticated Control verification after the schema-owner releases its fence.

## Composition

The OSS HTTP implementation is `deploy/platform/worker.ts`; the deployable
module entry is `deploy/platform/entry-worker.ts`. One operator-managed platform
worker composes Accounts, the Git/OpenTofu control plane, dashboard assets,
runner dispatch, and the Interface/InterfaceBinding API. Canonical resources
include the Accounts/control databases, source/artifact/state/backup stores,
Run queue, coordination/run-owner Durable Objects, and an OpenTofu runner.

`deploy/platform/wrangler.toml` is a placeholder reference. Realized bindings,
origins, IDs, and secrets belong to operator state outside the repository.

## Exact Plan lockfile rollout boundary

The reviewed provider lockfile optimization has a private DO-to-runner protocol.
The main integration candidate is rollout stage A: before dispatch, the DO
validates the Plan/artifact identity and reads the exact encrypted-R2 lock bytes,
but does not PUT them to the runner or send a restore marker. The compatible
runner therefore keeps the historical `tofu init` path for this stage and
compares the resulting `.terraform.lock.hcl` SHA-256 with the Plan's recorded
digest **before** provider apply. A mismatch fails
closed; once dispatch has been recorded, the Run is indeterminate and must not
be automatically retried. A digest-only historical Plan uses the same post-init
check; an explicitly provider-free Plan has no lock digest to check.

The later stage B protocol adds the runner restore endpoint and marker. For
Apply/Destroy with a lock artifact, the stage B DO PUTs exact encrypted-R2 bytes
to the runner, checks the returned digest and size, and only then sends
`x-takosumi-provider-lock-restore-digest` on dispatch. The runner accepts that
marker only when it equals the Plan digest and the restored bytes match; it then
runs `tofu init -lockfile=readonly`. Missing restored bytes never authorize
legacy mode when the marker is present. Stage B is not activated by this
integration candidate; it must follow the image-convergence sequence below.

This protocol requires **two dependent source commits and two release stages**.
The owner release plan pins the current remote default-branch tip, so an image
built from a combined runner-plus-new-DO commit cannot be paired with a
predecessor Worker commit in a production plan. Commit A must contain the
compatibility runner but retain the old DO dispatch behavior (no lock restore
PUT or marker). Commit B, descended from A, adds the verified DO restore and
marker sender only after A's image has converged. Cloudflare [activates Worker and DO code before starting a
Container image rollout](https://developers.cloudflare.com/containers/configuration/rollouts/);
even `immediate` only shortens the mixed window. Do not release new DO code and
the new image in one full deploy and call it atomic.

1. Review and publish commit A to the required remote branch, set the realized
   source pin to A, and publish A's compatibility image through
   `takosumi-runner-image build`. Replace only the realized image literal with
   A's immutable digest, then use the owner full platform plan/execute with
   source pin **A**. Its Worker/DO still has the old behavior while the image
   rolls out; do not pin the older predecessor after A becomes the remote tip.
   If replacing
   instances would interrupt active provider mutations, first stop only new
   Apply/Destroy admissions and let those in-flight Runs settle; do not freeze
   the database or all read-only Runs.
2. Require authoritative Container readback showing that the new immutable
   image is effective, healthy, and fully converged with no active rollout.
   If the image release or readback is incomplete, do not activate B.
3. Review and publish descendant commit B to the required remote branch, move
   the realized source pin to B, and activate B's Worker code against the
   **unchanged A image digest**. Staging may use the existing Worker-only code
   lane; production uses the owner full platform plan/execute with no effective
   Container configuration change. The runner build proof belongs to A; the
   release contract permits its image and the Worker source to be different
   commits of the same owning repository. Reconfirm the image and serving
   Worker Version after activation before reopening any scoped admission hold.

The four combinations have distinct outcomes: old DO/old image retains the
predecessor path; old DO/new image uses post-init digest verification; new
DO/old image gets a 404 from the lock restore PUT and stops before provider
dispatch; new DO/new image uses exact restore plus readonly init. The third
combination is a fail-closed safety net, not an intended release phase.

## The realized config names a source identity, not a path

A realized config declares no `main` and no `[assets] directory`. It declares
what it *is* — account, Worker name, database ids, vars, bindings — and the
source it deploys is named by identity in a sibling file:

```json
// <realized config>.source.json, e.g. platform/wrangler.staging.source.json
{
  "kind": "takosumi.platform-release-source@v1",
  "repository": "https://github.com/tako0614/takosumi.git",
  "commit": "<40 hex>"
}
```

Release artifacts do not reduce that pin to its commit. The canonical
`sourceAuthoritySha256` is the SHA-256 of the UTF-8 JSON serialization of
this object in the exact member order shown:

```text
{"kind":"takosumi.platform-release-source-authority@v1","pin":{"kind":"takosumi.platform-release-source@v1","repository":"<exact repository>","commit":"<exact commit>"}}
```

Platform plan v6 and ready evidence v3 carry both the readable
repository/commit and this digest. The plan confirmation covers all three
fields, so changing only the repository changes the reviewed release authority
even when commit and realized config bytes are unchanged. Older plan and ready
envelopes fail closed and must be recreated.

`plan` refuses a config that states either source path
(`platform_worker_release_config_declares_source_path`), and refuses to run at
all from a checkout that is not exactly that repository at that commit
(`platform_worker_release_source_pin_mismatch`). It then injects both paths
itself: into the immutable `git archive` snapshot for the bytes that get
uploaded, and into a transient private projection for read-only provider
queries.

The runner image release consumes this same source-pin authority and pathless
config. It derives its entry-worker and dashboard paths from the same exact
pinned checkout without adding them to the realized bytes. A runner build's
expected image-only config SHA can therefore be the exact config identity later
sealed by platform plan/execute and consumed by runner verify; operators do not
maintain a runner-only config variant.

Why: a path names a directory on one machine. The production realized config
carried `main = "../../.release/TASK-0041-takosumi-production/..."` — a second
clone, absent from `git worktree list`, named after a task id the ledger has
never contained — while staging pointed at a different tree entirely, so the two
environments could no longer be released from one checkout, and neither config
could say **which commit** it meant.

Materialize the pinned production/default-branch source when the current checkout is not it:

```bash
bun run deploy -- takosumi-platform-staging materialize-source \
  --config <realized config> --into <empty directory>
```

That is a fresh, disposable, depth-1 tracking checkout of the remote default
branch. Materialization refuses unless that branch's current remote tip is the
pinned commit; it does not detach HEAD or create a synthetic release branch.
Install the toolchain and the locked dependencies below there, then run `plan`
from it. For an official staging feature-branch release, use a clean attached
checkout of the already-pushed branch at its exact remote tip instead. Plan, execute, recover, and restore
recheck that the local tracking ref and a fresh remote branch read still equal
the checkout commit. Production additionally requires the attached branch to
remain the freshly advertised remote default. The recovery path is the same
materialization command against the commit the stored plan recorded, so a
restore no longer depends on one directory continuing to exist.

Advancing the pin is part of cutting a release: set `commit` to the reviewed
source commit, then plan and execute.
Operators may wrap this composition through the documented generic extension
and port seams; the OSS config must not name a closed handler as a dependency.
The worker does not install or host a Form Registry, FormActivation, or hosted
Form. Any such closed Cloud Host is deployed and operated by its owning
repository; the old package procedure is a superseded migration note.

### Prepare locked release dependencies

Before starting an official staging/production `plan` or the routine staging
code `apply`, prepare dependencies in the selected source checkout:

```bash
bun install --frozen-lockfile
(cd dashboard && bun install --frozen-lockfile)
npm ci --prefix docs --include=dev --no-audit --no-fund
test -x docs/node_modules/.bin/vitepress
```

`docs/package-lock.json` is the canonical docs lockfile; use `npm ci` rather
than generating a Bun lockfile or resolving unpinned docs dependencies.
`--include=dev` installs VitePress even when the release environment sets
`NODE_ENV=production`. Repeat preparation for a newly materialized checkout.

Both release lanes refuse missing or non-executable VitePress with
`platform_worker_release_docs_dependencies_missing` before the first dashboard
build or provider mutation. `scripts/build-app-docs.sh` likewise refuses and
prints the preparation command; it never installs dependencies during a build.
Read-only `status` and execution of an already sealed plan do not rebuild docs.

The official plan still rebuilds and seals the dashboard plus `/docs/` overlay
twice for both staging and production. Docs output remains independent of Git
history depth, so full-history and depth-1 source checkouts retain the same
deterministic asset contract. The routine staging lane still builds and seals
the same overlay once before uploading assets.

The official staging composition binds the independently deployed private
`takosumi-hosted-staging` Worker under `HOSTED`. It exposes the route-less
sponsorship credential exchange at `/api/v1/account/subscription` and the
authenticated AI data plane at `/api/v1/ai`; Marketplace, cloud Resource,
wallet, migration, and object-storage APIs remain Takoserver-owned and are not
exposed as separate Takosumi APIs. Takosumi authenticates the Principal and
Workspace before forwarding. The route-less Hosted target receives only
verified context, never a browser cookie, the original bearer, an account id, a
legal Organization id, or an unverified Workspace context.

### Read-only status

Read the realized target without planning or mutating it:

```bash
bun run deploy -- takosumi-platform-staging status \
  --config /absolute/operator-private/wrangler.staging.toml
```

Status stably reads the pathless config, projects it into a disposable
Wrangler-only config, and reads the exact 100%-serving Version, its immutable
binding/`fetch` closure, and the runner Container. It requires the configured
immutable runner image to match an active/ready Container with no active rollout
or unhealthy instances. The JSON result is bounded to IDs, required binding
names/types, image and config/source digests, health readiness, and the
observed sibling source pin. The pin is metadata only for this command: a
stale checkout does not become a Git or clean/pushed release requirement.
Production uses `takosumi-platform` with its realized production config. This
command does not build the dashboard, create a plan, or upload/route a Worker.

### Routine staging code publication

Use the staging-only routine lane when bindings, secrets, runtime settings,
routes, schedules, custom domains, and the runner Container must stay fixed:

```bash
bun run deploy -- takosumi-platform-staging-code apply \
  --config /absolute/operator-private/wrangler.staging.toml
```

The sibling source pin must name the selected checkout's exact `HEAD`. This is
an integration lane: the commit need not be pushed to `main` and a dirty
candidate is allowed; the uploaded entry digest is the byte identity. Read-only
status remains `takosumi-platform-staging status` above.

If Cloudflare Access protects the staging origin, provide
`TAKOSUMI_STAGING_ACCESS_CLIENT_ID` and `TAKOSUMI_STAGING_ACCESS_CLIENT_SECRET`
together through the operator environment. The release readback sends the
service credentials only to the fixed staging origin and checks the same
serving Version and discovery response. Login-start readback checks the
redirect without sending the credentials to the issuer.

Before building, the lane compares the 100%-serving immutable Version and
secret-name set with the config and reads Cloudflare's exact routes, domains,
schedules, workers.dev/preview state, observability, and healthy runner
Container. Script-associated routes are a live preservation baseline: every
route id, pattern, target script, and request-limit fail-open value must remain
unchanged through the immediate pre-upload and final snapshots. The lane does
not write those routes or silently adopt them into config. A malformed route,
a route for another script, an unknown shape, or drift refuses; config-owned
custom domains, schedules, and settings must still match the realized config.

When the pinned runner Container is already starting or scheduling instances
at the first read, routine `apply` waits up to two minutes before building.
This applies only to the same Container and application version with no active
rollout, instance failures, or provider errors. Once it is healthy, the lane
reads the serving Version, bindings, secret names, topology, and Container
again and checks them against the original selection. Runner or authority
drift, failure, and startup timeout stop the command before build or upload.
Read-only status, upload resume, and configuration transitions keep their
existing readiness checks.

Cloudflare's script listing carries `containers` only for a Container-bearing
Worker: one `{ class_name }` entry per Durable Object class with a Container
attached. An absent key or `null` means no attachment. The lane accepts that
key as a passive readback, never as new authority. The listed classes must equal the configured `[[containers]]`
classes in every snapshot, and an extra entry field, a missing or extra class,
or drift refuses. The upload projection keeps the `[[containers]]` declaration
unchanged, so the new Version carries the same attachment; the Container
application itself (image, instances, rollout) is read separately and must stay
identical from baseline to final readback.

The lane runs `check:cloudflare-worker-build` once, builds the dashboard and
its hosted-docs overlay once, and performs two `versions upload`
dry-runs. The first derives the sealed entry digest; the second injects the
three execution-evidence digest variables and must produce the same entry.
Migration declarations are omitted only from the transient upload projection,
after live readback proved the configured migration tag, so routine code cannot
replay a Durable Object migration.

`wrangler versions upload` synchronizes assets and uploads one tagged Version
without applying triggers or a Container rollout. If Cloudflare returns
Version-not-found (100146) immediately after acknowledging the upload, the lane
retries the same immutable Version read with at most 120 seconds of retry
delays. It validates the acknowledged Version and rechecks the active
predecessor and authority before activating after a retry. If the Version
remains unavailable, it reports the acknowledged candidate for recovery.
After immutable Version readback, `wrangler versions deploy` routes it at 100% using a transient config
with only the exact account and Worker name, so activation cannot patch
observability, logpush, or tail consumers. After activation is acknowledged,
deployment status is read again while it reports only the exact predecessor
at 100%, with at most 180 seconds of retry delays. An unexpected Version,
split deployment, read error, or unchanged predecessor at the retry limit
stops the release. When status shows the candidate at 100%, final readback
checks the same immutable Version. If that Version read returns 100146, it
retries only the read with at most 120 seconds of retry delays. After validating
the Version, topology, secret names, and Container, it confirms the same
Version is still serving at 100% if the Version read was retried. Public-header
and discovery checks still apply.

The ready result from a fresh apply includes `sourceProvenance` when the
sibling pin matches the same clean Git commit and tree before the build,
immediately before upload, and after serving readback. It carries that commit,
tree, source-authority digest, and the frozen config digest beside the
immutable serving Version ID, release tag, and artifact digests. Dirty,
unqualifiable, and resumed releases retain the existing byte-level evidence.
Runner activation verification continues to use reviewed platform release
evidence.

Asset synchronization is the first possible mutation. A lost acknowledgement
from upload or activation is `incomplete`. The JSON result includes the
predecessor, unique Version tag, mutation phase, and sealed entry and dashboard
digests. `candidateVersionId` is present after parsing the upload
acknowledgement or verifying the exact resume candidate. A successful
post-activation authority read also supplies `observedServingVersionId`.
If the authority comparison fails, `authorityDrift` lists the changed sections
without disclosure of the compared values. Container drift also lists the changed
identity, readiness, or health field names in `containerDriftFields`.

The lane never retries a mutation. Read immutable Version and deployment
history before recovery. Use the original upload acknowledgement to identify
the candidate. Historical rollback remains owned by
`takosumi-platform-staging`; this lane creates no plan, journal, archive, or
parallel restore mechanism.

For an acknowledged candidate that is already serving, use the values from
the original upload and the same realized config.

```sh
bun run deploy -- takosumi-platform-staging-code confirm \
  --config /absolute/operator-private/wrangler.staging.toml \
  --version <candidateVersionId> --tag <releaseTag> --entry-digest <entryDigest>
```

This verifies that the expected Version is the sole serving Version, matches
the tag and entry digest in immutable Version metadata and the execution pins,
and has the configured bindings, topology, and healthy Runner. It checks the
public endpoints and then reads the serving Version again. The result is a
`takosumi.platform-worker-staging-code-confirmation@v1` observation of current
serving state. Keep it beside the original release receipt to preserve the
source and mutation history. The Runner verifier still requires its own ready
release evidence.

### Add the missing shared-login admission bindings in staging

Shared-account login requires both `HOSTED_OIDC_LOGIN_GLOBAL_RATE_LIMITER`
and `HOSTED_OIDC_LOGIN_IP_RATE_LIMITER`. Normal staging code publication checks
this composition before building, verifies both exact typed bindings against
the serving Version, and performs one fresh anonymous login-start GET after
activation. The GET follows no redirect and accepts only the expected Version
redirecting to the staging issuer's authorization endpoint. It does not prove
SSO completion. On failure, the incomplete receipt includes `loginStartFailure`
with a fixed reason and, when the request returned a response, its HTTP status
and whether the serving Version matched. The receipt never retains a response
body, raw Version header, cookie, redirect URL, or transport exception.

If the existing staging Version has neither binding, the operator selects two
unused, distinct positive-integer namespace strings in its private config.
Cloudflare counters are shared by namespace and key across Workers within a
location and are approximate, rather than a strict worldwide cap. Keep the
existing config and source pin, then add only the two `[[ratelimits]]` entries:
global `limit=60, period=60`, and IP `limit=10, period=60`. Namespace IDs in the
reference template are examples; the operator chooses the real IDs.

After independent review of the source and that exact config delta, use:

```sh
bun run deploy -- takosumi-platform-staging-login-admission apply \
  --config /absolute/operator-private/wrangler.staging.toml
```

This dedicated integration surface reuses the staging publication pipeline.
Only its predecessor comparison removes exactly these two entries; every other
TOML value must remain equal, and either existing admission binding refuses the
transition. The new Version and final readback require the complete config,
including both exact namespaces and limits. Secrets, databases, Runner,
topology and non-Version settings retain the existing preservation guards.
After adoption, use the ordinary staging-code surface, which preserves both
bindings exactly. Keep the predecessor Version for the existing historical
rollback owner; restoring it also restores its former fail-closed login503.
Any upload, activation or final-smoke ambiguity remains incomplete; no mutation
is retried. Production and other targets are outside this surface.

### Enable Hosted auth maintenance in shared staging

The five-minute staging schedule can complete Hosted session revocations after
a browser logs out or replaces an interrupted session. The Hosted binding must
already serve a version that supports private revocation and has been qualified
with the configured Accounts issuer. The schedule, target and binding already
exist in the realized config.

After independent review and approval, add only
`TAKOSUMI_HOSTED_AUTH_MAINTENANCE_ENABLED = "1"` to the private config. Use a clean
selected checkout. Obtain the Platform predecessor Version, entry digest and
full Dashboard digest from its ready deployment receipt, and obtain the Hosted
Version from its separate owning readback.

```sh
bun run deploy -- takosumi-platform-staging-hosted-auth-maintenance apply \
  --config /absolute/operator-private/wrangler.staging.toml \
  --predecessor <platform-version> --hosted-version <hosted-version> \
  --entry-digest <sha256:entry> --dashboard-digest <sha256:dashboard>
```

The command requires the serving Platform and Hosted Versions at 100 percent,
the existing five-minute schedule, and matching entry and Dashboard bytes
(including the docs overlay). The predecessor must lack the maintenance flag.
If the currently serving source predates the deployment tool, the selected
checkout can add just the tool files to that source. The pinned artifact digests
verify that its built Worker and Dashboard still match the predecessor. The
publication checks the private binding, other vars and bindings, secret-name
set, routes, schedules, and healthy Runner. It uploads and activates one
immutable Worker Version and checks the serving Version again. The existing
anonymous smoke verifies the deployment. The next scheduled invocation has
its own runtime verification.

Keep the predecessor Version to stop future scheduled revocations if needed.
Already-revoked issuer grants remain revoked. On an incomplete release, verify
the tagged Version and serving deployment before deciding how to recover.

### Optional private Run file machine ingress

The source supports an optional `TAKOSUMI_PRIVATE_RUN_FILES` nonsecret JSON
variable with exactly `endpoint`, `prefix`, and `maxBytes`. Absence keeps this
machine-only route off. `endpoint` is a canonical absolute HTTPS URL ending in
`/internal/private-run-files/v1`, with no userinfo, query or fragment;
`maxBytes` is exactly 16777216. The isolated prefix is at most 240 ASCII
characters, with nonempty `[A-Za-z0-9._-]+` slash-separated segments excluding
`.` and `..`. The whole JSON value is at most 4096 UTF-8 bytes. Unknown keys
and invalid configuration refuse initialization.

The host composes one immutable configuration into both the request service
and RunOwner service, including Core's existing grant minter. Slot declarations
remain the owning host's canonical InstallConfigs; this variable cannot add
slots or supply credentials. Only exact endpoint operation URLs accept POST,
using Core's sealed per-Run private-file capability. Browser session context,
ordinary user/PAT/operator bearers, and request body scope fields do not grant
access. The current lease, Capsule epoch, encrypted R2 custody and atomic D1
receipt checks remain enforced. The existing shared-auth ingress guard stays
in front of this route; no broad internal-edge opt-in is needed.

This is an optional source composition, not evidence that any deployed host
has enabled or qualified it. Do not add the variable as part of an unrelated
code-only release: adoption requires the actual endpoint and isolated prefix,
existing D1/R2/encryption authority, an authorized slot-bearing InstallConfig,
and the owning Runner/Provider qualification and retention decision. Keep it
absent while those inputs are unavailable. See
[the private Run files contract](../internal/private-run-files.md) for grant
rotation, unknown receipt handling and retained-byte obligations.

### Shared-account browser billing descriptor

The shared-account browser billing bridge serves full documents and dedicated
original-command forms. It does not implement the legacy native
`billing.commercial.v1` API. When either shared-auth profile/origin variable is
present, the merged billing descriptor must retain the route and link constraints
below. The official staging release admits only this exact optional third
`HOSTED` descriptor, including its IDs and labels:

```json
{
  "id": "hosted-workspace-billing",
  "basePath": "/api/v1/billing",
  "handlerKey": "HOSTED",
  "authMode": "platform",
  "authDelivery": "context",
  "ownsPathSubtree": true,
  "workspaceContext": "query-required",
  "contributions": [{
    "id": "hosted-workspace-billing",
    "slot": "workspace.billing",
    "href": "/api/v1/billing",
    "label": "使用量と課金",
    "labels": {
      "en": "Usage and billing",
      "ja": "使用量と課金"
    },
    "presentation": "link"
  }]
}
```

The official recipe requires `TAKOSUMI_SHARED_AUTH_PROFILE=shared-account` and
`TAKOSUMI_SHARED_AUTH_ORIGIN=https://app-staging.takosumi.com` in the staging
config. Production cannot select this third descriptor. The established two
Hosted routes remain required and also work without the optional third route.

For the generic runtime parser, omitted `matchMode` and `authMode` retain their
`subtree` and `platform` defaults. `HOSTED` is the same binding used by the private shared-auth bridge;
an alias handler is not accepted. Contributions may be omitted to add no
Dashboard entries; the descriptor's catalog entry and capability declarations
are unaffected. Each supplied contribution must be an explicit
`workspace.billing` link to `/api/v1/billing`, `/api/v1/billing/subscription`,
or `/api/v1/billing/top-up`. The Dashboard adds the selected `workspaceId` to
the full-document URL. Native presentation, omitted presentation and
inline-frame/embed are unsupported, and `billing.commercial.v1` must not be
advertised by this descriptor. Duplicate descriptors are checked after merge.

The bridge accepts GET on those three documents. It also accepts
`POST /api/v1/billing?workspaceId=<selected>` for a command-free selected
Workspace view: the bounded JSON or form body must contain only `workspaceId`,
equal to the one required query selector. The existing private bridge retains
the original Cookie for Hosted RP authentication, requires the canonical
shared-auth session assertion and exact app-Origin CSRF check, rejects explicit
credentials and authority-shaped headers, and never retries a lost private RPC
response. This view action grants no financial effect authority. The four
existing financial POST actions remain `/api/v1/billing/subscription`,
`/api/v1/billing/subscription/cancel`, `/api/v1/billing/subscription/plan`, and
`/api/v1/billing/top-up`. Legacy
`config`, `summary`, `transactions`, `checkout`, `auto-recharge`, and `portal`
leaves remain 404 in shared composition; there is no retail fallback or DTO
translation. A malformed billing descriptor follows existing optional-config
failure behavior: product discovery omits extension advertisements,
contributions GET fails, and the Dashboard loader displays no extra entries.
The existing contributions HEAD response and unrelated extension/profile-OFF
contracts are unchanged.

The staging shared-account bridge waits at most 120 seconds for the original
base-document GET or command-free base-view POST. Other billing GETs and all
financial POST actions retain the 40-second dispatch deadline. Authentication
and request-body deadlines remain five seconds. There is one dispatch, with no
retry or detached continuation after timeout. A base-view 503 carries a closed
staging failure-phase header and a request-local log join, including for POST;
the join carries no account or Workspace identity and is not financial authority.
An expired wait does not prove that the receiver failed to save the original.
Retain the original reservation and use its supported GET recovery, rather than
resending the view POST. When that dispatch cannot be confirmed, an authenticated
HTML billing GET or base-view form POST receives a localized, private 503 page
with an explicit GET link to the same Workspace and language. Responses received
from Hosted retain their existing handling, including any original recovery
selector. Qualify a fresh-session navigation and successful receiver completion
with margin inside this finite budget before calling the selected live journey
ready. A canceled RPC duration cannot establish completion.

After successful base-view POST capture, the bridge presents a private, no-store
confirmation document with an explicit HTTPS link to the receiver's saved Console
destination. The original document's `form-action 'self'` also restricts a form's
cross-origin 303; keep that policy and use this separate link GET. The document
contains no script or resubmission form, escapes the destination, and uses
`no-referrer`. A malformed, credential-bearing, noncanonical or non-HTTPS redirect
refuses without another dispatch. Hosted's base GET recovery and financial POST
responses retain their original transport. This link grants no new financial
authority and does not create a second original view, consent, or command.

Descriptor admission alone does not activate the live journey. Deployment still
requires the selected Hosted release and its schema, actual RP verification and
same-primary guarded stores, plus the Server's request authorization and
continuation RPC composition. A valid descriptor or a successful synthetic RPC
test supplies no Financial permission. Keep the route inactive until those
owning deployment and binding readbacks are qualified; an unavailable selected
consumer must refuse rather than fall back to another billing path.

### Realized Hosted extension descriptors

`TAKOSUMI_PLATFORM_EXTENSIONS` is operator-realized config outside this
repository, but the release gate pins the official composition's two required
`HOSTED` descriptors and optional staging billing descriptor exactly, key set
included. An unknown key is a refusal, not a
tolerated addition, because a descriptor the OSS parser rejects makes the whole
route unloadable rather than degrade quietly.

- `takosumi-hosted-sponsorship` at `/api/v1/account/subscription`, carrying
  the generic Run credential audience and provider credential broker. It may
  also retain the exact read-only native inventory profile described below.
- `takosumi-ai` at `/api/v1/ai`, the authenticated OpenAI-compatible data
  plane. Its `workspaceContext` is `query-optional`: an OpenAI-compatible client
  is configured with a base URL and sends `POST /chat/completions`, so it cannot
  attach a `workspaceId` query, and `query-required` would answer every such
  request with `invalid_request`. When the query is present it is still bound to
  verified platform access before dispatch.

The minimal sponsorship descriptor has exactly eight top-level keys:
`id`, `basePath`, `handlerKey`, `authDelivery`, `ownsPathSubtree`,
`workspaceContext`, `runCredential`, and `providerCredentialBroker`. It omits
the optional default `authMode` and empty `selfServicePatScopes`,
`requestScopeRules`, `capabilities`, and `contributions`. The one accepted
inventory profile adds all four together with their exact pinned values;
arbitrary extra keys or partial profiles remain a composition mismatch. Takoserver owns actual Resource/backend
readback, while Takosumi owns the Run/StateVersion/Output/Audit lifecycle.

The sponsorship descriptor's `providerCredentialBroker` accepts the existing
exact seven-key credential-only shape, the exact ten-key protocol shape, or
the opt-in exact twelve-key renewable shape. Six are the
broker identity — `connectionId`, `recipeId`,
`providerSource`, `displayName`, `exchangePath`, `envNames` — and
`runCredentialSettings` carries the provider floor for run-issued credentials.
The protocol shape adds these three fields together; partial bundles are refused:

- `publicInputExchangePath` is the non-secret public-input route. Takosumi OSS
  neither allocates nor derives a Capsule's public origin; it asks the host
  composition that publishes the Worker, over this path. A broker without it
  cannot answer, and Capsules that need their own origin fail closed at plan.
- `publicInputCapabilities` is the closed set of public-input questions the
  broker answers. v1 defines one, `http_endpoint_url`.
- `runtimeInputs` is the value-free run-scoped sensitive-input protocol
  descriptor: `contract`, the two provider-block argument names
  (`nonceArgument`, `mapArgument`), and the exact provider version floor at
  which those arguments exist. The v2 contract also specifies
  `target: { argument, moduleOutput }` when a provider needs a child output
  as its target identity. Select a child output known at provider configuration
  time and pin the corresponding provider release line in the selected recipe.
  Without a descriptor a broker Connection is invisible to
  the run-scoped sensitive-input lane, so a Capsule asking for
  binding-delivered values has nowhere to deliver them.

Both seven- and ten-key shapes use the existing fixed Connection's static
credential delivery. Switching the protocol shape changes its installed recipe
mode, so a Plan reviewed under another shape must be re-planned before Apply.
The seven-key shape advertises neither public-origin nor sensitive runtime-input
support. Ordinary Git/OpenTofu BYOC and its existing managed credential exchange
remain available; Capsules requiring those optional capabilities fail closed at
plan. Do not add protocol fields unless the exact Hosted backend supports them.
For this official Hosted broker, renewable delivery requires the exact paired
twelve-key shape: `renewableEnv` with profile
`{"sourceEnvName":"TAKOFORM_TOKEN","fileEnvName":"TAKOFORM_TOKEN_FILE","minimumProviderVersion":"4.1.0"}`
and `renewableConnectionId: "conn_takoserverTakoformRenew01"`. The standalone
eleventh-key shape is refused because it would change the installed auth mode
of the existing `conn_takoserverTakoform01` and invalidate its pinned static
Connections. Generic operator brokers retain the standalone descriptor where
already used; this exact pairing rule belongs to the realized Hosted release
gate. The new fixed Connection is available only for explicit Capsule
ProviderBinding selection, not as an automatic migration. This is an explicit
composition opt-in, not a global provider-floor change.
Before adding it to the realized Hosted descriptor, first verify that the OSS
runtime and released platform runner support renewable credential files, then
publish Takoform provider 4.1.0 or newer to the exact source pinned by the
Hosted Connection. Only after those prerequisites are available should the
operator activate the paired descriptor. Keep `runtimeInputs.minimumProviderVersion`
at its existing value unless a separate protocol change requires otherwise;
do not globally upgrade provider requirements to activate this optional
profile.

A protocol-enabled composition must have exactly one realized route declaring
`publicInputExchangePath`. Zero is allowed only with the exact seven-key Hosted
credential-only broker; it must not advertise a public-origin capability. A Capsule has
one public origin and no rule for splitting it, so the runtime seam throws when
two routes claim to answer, and the release refuses that composition rather than
deciding an authority question by array order. Every realized descriptor's
`handlerKey` must also name a declared `[[services]]` binding; an unbound
handler is an unroutable route that would only fail on the first real request
after the irreversible upload.

An existing credential-only realized config may retain that exact shape and
its currently provided features. Optional protocol activation requires all
three fields and an exact Hosted backend that serves both public-input and
runtime-input contracts before the platform advertises them. The AI descriptor
uses `query-optional` workspace context independently of this broker choice.

The official sponsorship descriptor may retain its native Hosted resource
inventory contribution: exactly the `takosumi.account.subscription.v1` and
`hosted-resource.inventory.v1` capabilities, `resources:read` PAT scope, a
GET-only `/resources` rule, and the `workspace.hosted-resources` native
contribution at `/api/v1/account/subscription/resources`. The existing minimal
broker descriptor remains valid. The runtime parser validates display metadata;
release admission does not drop the inventory feature or widen its verbs,
scopes, destination or provider credential authority.

## Official staging release

The official staging target is a reviewed two-step owner surface. Plan is
read-only: it requires a clean attached checkout at the freshly read tip of its
pushed branch (not necessarily `main`), binds its exact repository/commit
authority into the confirmed plan, and consumes the operator-private runner
build evidence for the configured immutable image. Every matching published v3
record is fully validated. Valid historical records without proof are ignored,
and identical proved records are deduplicated by exact proof kind and image; one
unique closed runtime-input Plan proof for that image must remain. Missing
proof, malformed matching provenance, or evidence only for another image fails
before dashboard build, dry-run, or provider access. Runner build provenance
must name the same owning Git remote as the Worker pin, but their commits are
independent authorities; image identity, not commit lockstep, joins the
releases. Plan then reproduces the environment-specific
dashboard and hosted-docs build twice, seals every physical output
path/size/digest (including `docs/index.html`), validates
that the external config points at that same worktree, seals the metadata-only
secret-name inventory and exact serving predecessor, and seals Wrangler's
strict immediate-rollout dry-run output tree in an external, non-worktree
release closure. Each forward and restore closure derives, uses, and disposes
its own transient private source-path projection from the identity-only realized
config. That projection points only at the closure's immutable `git archive`
source and exact copied dashboard, never at the mutable checkout, so neither an
omitted projection nor checkout ABA changes can alter Wrangler's sealed bundle.
The transient projection itself is read-only and held under a content plus
inode/change-time identity seal. Its owned workspace directory is independently
identity-sealed, with Wrangler's expected scratch parent created before the
seal. The physical parent of `--plan-out` is the declared trusted path-custody
root: it must be an operator-owned `0700` directory outside a Git worktree whose
mapping above that root is protected for the operation. The root itself and
every directory from it through each closure are identity-sealed above the
recursively sealed source, dependency, and dashboard trees. Those path-custody
seals are checked before and after Wrangler and again throughout cleanup, so
changing `main` or the asset directory and restoring the bytes, or renaming and
substituting the config workspace, a closure parent, or the entire closure root
before restoring it, refuses the closure before its dry-run output is retained.
Before Wrangler runs, the closure performs a frozen, production-only,
scripts-disabled Bun install from that archived `package.json` and `bun.lock`
using physical copies and a new empty cache private to that one closure. It does
not read or fall back to the operator's global Bun cache, and an unavailable
registry therefore fails closed rather than reusing unqualified bytes. It
removes workspace/bin links, seals the resulting dependency files, makes the
complete build input read-only, and requires the same content and physical
inode/change-time identity after bundling, including when bytes are changed and
restored. The retained closure records the Bun/platform, private-cache policy,
lockfile, package, and dependency-tree digests in `dependencies.json`, then
removes both the cache and transient `node_modules`; execute still uploads only
the reviewed Wrangler output with `--no-bundle`.
It also reads and seals the exact healthy predecessor
Container application identity, immutable image, version, rollout state, and
instance health. A second sealed closure projects only that image literal back
to the predecessor digest for reviewed restore.

```bash
bun run deploy -- takosumi-platform-staging plan \
  --config /absolute/operator-private/wrangler.staging.toml \
  --runner-build-evidence /absolute/non-worktree-release-state/runner-build.jsonl \
  --plan-out /absolute/non-worktree-release-state/release-plan.json

bun run deploy -- takosumi-platform-staging execute \
  --plan /absolute/non-worktree-release-state/release-plan.json \
  --confirm sha256:<reviewed-plan-digest> \
  --review operator:<reviewer> \
  --evidence /absolute/non-worktree-release-state/release-evidence.json
```

Execute rechecks the confirmed source, runner-image proof, config, secret names,
complete dashboard tree, and dry-run tree. It requires the configured image to
remain the proof-bound immutable image before upload. Execute, recover, and restore re-read the config's sibling
source pin and require its exact repository, commit, and authority digest to
match the plan. The checkout's origin must identify the same repository; a
matching commit alone is insufficient. These checks also run immediately before
provider mutation and before successful evidence is written. It copies that closure with stable no-follow reads into
fresh external single-link upload custody, then deploys the custody dry-run
entry with `--no-bundle` and its exact projected config. Custody is re-sealed
immediately before and after upload, so upload does not re-read the retained
plan tree, live checkout, or ignored dashboard bytes. If no plan-derived
external checkpoint exists, it rechecks the
predecessor and fsyncs an `unknown` checkpoint immediately before the sole
`wrangler deploy --containers-rollout immediate --strict` command. The
checkpoint is derived from the physical plan and confirmation, not the chosen
evidence path, so an alternate output path cannot upload twice.

The final Container check may take up to three additional observations,
with five seconds of pause before each, when only the starting or scheduling
instance counts differ from the reviewed predecessor. Each retry confirms
the exact serving Worker predecessor and the upload custody before reading
the Container again. Upload still requires the Container to match the reviewed
state, including zero starting and scheduling instances. Changes to the
application identity, image, version, state or rollout, reported failures,
and provider read errors stop without another attempt. The existing
checkpoint governs recovery if this check stops after it has been written.

Execute parses exactly one `Current Version ID: <uuid>` from Wrangler's output,
records that accepted UUID in the checkpoint, and requires deployment status to
contain only that UUID at 100 percent. It reads the exact immutable Version back
and requires its nonce-bound plan-unique tag, message, required binding types,
configured Hosted service, and fetch handler. The public root and discovery
document must then emit that same UUID as `x-takosumi-version-id`; a cache hit,
50/50 split, unchanged predecessor, or concurrent Version cannot satisfy ready
evidence. Ready evidence repeats the plan's readable source repository/commit
and canonical source-authority digest. It also requires the unique Container
list row and authoritative detail to agree on the exact application id and name.
Normally their version and immutable configured image also agree. Cloudflare
can instead expose the completed rollout's base version/image in its list and
the effective target version/image in exact application detail. That mismatch
is accepted only with a native, exact linked rollout proving the list/raw
application tuple is its current tuple and detail/configuration is its target
tuple: completed status, one completed 100-percent step, a positive complete
target-instance count, no old-version instances, and zero unhealthy counts or
errors. The reader repeats the application, rollout, and detail reads before
accepting the unchanged completed bridge or fully converged target projections.
Missing links, malformed counts, changed identities, a new rollout or partial
completion remain refusal, not permission to trust detail alone. Evidence
records the verified effective target, not the stale base tuple.

Wrangler's list row supplies the synthesized application state; raw detail may
omit that field, but must agree when present. The effective result must have no
active rollout and no failed, starting, scheduling, or error entries. Native
healthy-instance counts are not required to equal historical rollout totals
or each other across observations; lifecycle changes after a completed rollout
do not change its completed current-to-target proof. A present healthy count
must still be well-formed. Native
fallback reads use only the fixed provider origin and in-memory credentials;
Wrangler authentication output and its disk logging are never retained.

On execute and recover, a reviewed change to a different immutable Runner
image allows deployment readback to poll for up to 16 minutes, reflecting
Cloudflare's instance drain and startup. Readback starts at five-second
intervals and slows to 15 seconds after the normal window. A read already
in flight keeps its existing command deadline. Another Container application
or image, or reported failed instances or errors, stops the check. Once the
exact target image is healthy, the command rechecks the candidate's 100-percent
Worker deployment and the public entry before recording ready. Releases that
keep the same image retain the normal polling budget.

If provider acknowledgement is lost, recovery lists the bounded recent Version
set and accepts exactly one post-plan Version carrying that unique plan tag.
Zero or multiple matches remain incomplete. The exact predecessor stays in the
plan and ready evidence for rollback.

Keep the original plan's source pin unchanged during recovery or restore. A
later recovery-tool commit is allowed only in the same repository and must
descend from the planned commit, with Git replacement disabled. Normal execute
still requires the exact planned commit. Recovery and restore evidence retain
the original source authority and separately record the tool's repository,
commit, and source-authority digest. Changing the pin requires a new plan; it
does not re-authorize an existing plan.

Rollback is also owned by this surface; do not copy a printed Wrangler command
or bypass its checkpoint/readback boundary:

```bash
bun run deploy -- takosumi-platform-staging restore \
  --plan /absolute/non-worktree-release-state/release-plan.json \
  --confirm sha256:<reviewed-plan-digest> \
  --review operator:<reviewer> \
  --evidence /absolute/non-worktree-release-state/restore-evidence.json
```

Use `takosumi-platform` for production. Restore first consumes the sealed
image-only predecessor closure through a strict full deploy with immediate
Container rollout. Before that mutation it requires the live Container
application id and name to equal the reviewed plan and its image to be either
the reviewed forward image or predecessor image. An interrupted forward rollout
may be active or unhealthy at this pre-restore boundary; a changed application
identity or third image fails before the restore checkpoint and deploy. It
recovers a lost acknowledgement only from exactly one plan-tagged Version,
verifies that Version and the predecessor Container identity, image, settled
rollout, and zero-error health, then routes the exact predecessor Worker Version
alone at 100 percent. Separate fsynced `unknown` stages fence the Container
upload and Worker routing command. Ready restore evidence requires the public
predecessor Version plus the same exact healthy predecessor Container readback.
Those checks prove predecessor identity and health only. The forward image proof
sealed into the plan does not prove the predecessor image's runtime-input
behavior, and forward build evidence cannot be reused for that claim. Require
separate valid proof for the exact predecessor image or an appropriately
authorized functional readback before relying on restored installation
behavior. Independently, the current Control v68 compatibility cutoff requires
forward repair for a pre-v68 runtime even when restore identity and health
succeed.
Failure evidence is derived from those stages: no restore checkpoint is
pre-mutation, an `unknown` or malformed checkpoint is post-mutation ambiguity,
and an accepted stage is post-mutation readback.

The whole restore state machine runs under one inter-process lock derived from
the checkpoint and confirmation, including every staged checkpoint transition,
provider command, and authoritative readback. The owner record is fsynced under
a private pending name and published with an atomic no-overwrite hard link; it
binds the machine, PID namespace, boot, PID, and process start identity. A live
owner excludes an alternate evidence-path invocation. Restore also rejects
canonical-path or inode aliases involving its plan, evidence, closures,
checkpoints, lock, or reserved pending-lock namespace before opening the lock.
After a crashed local owner is proven dead, the next invocation removes only
that exact lock inode, re-reads the canonical staged checkpoint, and follows its
existing lost-acknowledgement recovery path instead of starting another
restore.

The standard-provider E2E is a separate post-condition after publication. It
must exercise the normal Source/Plan/Apply/Destroy path, prove the resulting
Takosumi Run, StateVersion, Output, and Audit records, and read the real Host's
backend resource through its owning endpoint. Provider execution uses the
route-less Run-credential broker; the retired Hosted inventory child read is
not an E2E probe. AI E2E continues against Takoserver's owning endpoint.

## Self-host build and deployment

Build and verify the OSS target from the product root. The dashboard and the
docs site are not root workspaces, so their dependencies install separately
before the gate and the docs build read them:

```bash
bun install
bun run build:dashboard
npm ci --prefix docs --include=dev --no-audit --no-fund
bun run check
bun run docs:build
```

The dashboard build resolves the Store tab's default store from
`VITE_TAKOSUMI_TCS_STORE_URL`. Unset or empty means no default store for OSS
and self-hosted builds. An operator may set its own TCS server explicitly. The
official owner release path injects `https://store.takosumi.com` for production
and the isolated `https://store-staging.takosumi.com` for staging. Users can
still add store servers themselves.

Before deploying code that requires a newer control-ledger D1 shape, run the
[Control D1 schema predeploy](control-d1-schema-predeploy.md) gate against the
same exact source commit. Back up, apply, and read-only verify staging before
production. A platform Worker deployment must not depend on its first request
to create or repair the required schema. The TASK-0118 v75 -> v79 transition is
the one Worker-first exception: its release accepts heads 71 through 79 and
serves on v75 before the schema changes
([rollout order](app-ownership-backfill.md#rollout-order)). The temporary production owner surface
`takosumi-control-d1-schema-production-v66-v69` is a fixed, target-v69,
continuously-fenced direct cutover for the exact v66 ledger lineage; its local
synthetic proof is not live or full-HTTP evidence. It does not change the
hosted v68 pre-bridge retirement rule below, and it does not authorize serving
v68/v69 from the retired bridge.

Accounts D1 v4 uses a separate one-time owner lane. First deploy the feature
bridge, which accepts only exact legacy v3 or exact checksummed v4 and performs
no request-time DDL in `predeployed` mode. Privately retain the current backup /
Time Travel bookmark, pass only its opaque evidence digest to
`accounts migrate-d1 apply`, confirm the backup-bound configuration digest,
complete its deterministic 100-row pre-ledger backfill, and read-only verify the
atomic v4 result. The v4 batch first re-fences the exact v3 ledger/schema
closure plus zero-missing. After
the observation window, deploy the separate exact-v4 tightening artifact. Once v4 commits, do
not roll code back to a v3-only artifact; the bridge is the compatible rollback
floor. Restore is a separate incident action and the migration CLI never invokes
it.

For a self-host/operator-owned Cloudflare reference deployment only, the
operator may use its own Wrangler config:

```bash
bun run wrangler -- deploy --dry-run --latest=false \
  --config "$TAKOSUMI_WRANGLER_CONFIG"
bun run wrangler -- deploy --latest=false \
  --config "$TAKOSUMI_WRANGLER_CONFIG"
```

Do not use this block to deploy the official hosted service. Its credentials,
target binding, lease, idempotency, and authoritative readback belong to whoever runs the deploy, on the machine that
holds the credential.

Container image reuse, capacity, keepalive, cache, egress, and timeout settings
are explicit operator policy. A class or binding rename requires a durable
migration; never assume production state can be discarded.

For the Cloudflare reference runner, this repository owns both
`runner/Dockerfile` and the
[`takosumi-runner-image`](./runner-image-release.md) build/verification surface.
The platform surface remains the sole full Worker/Container mutation authority.
The official realized digest pin and operator-only evidence remain in
`takosumi-private`; they are not source-controlled here.

The platform worker does not advertise or dispatch the retired Resource Shape,
TargetPool, SpacePolicy, Form Host, or FormActivation HTTP families. Their
`/v1` paths are unconditional JSON `404`/reserved responses, including with a
bearer; no drain flag, observation cron, or CLI caller restores them. Retained
rows and schemas remain migration data for typed operations or an owning
external Host.

## Authentication configuration

Upstream sign-in providers are configured by the generic non-secret descriptor
array `TAKOSUMI_ACCOUNTS_UPSTREAM_PROVIDERS`. Each descriptor contains its
issuer/endpoints/client id/redirect URI/scopes and names the runtime secret via
`clientSecretEnv`. `label` and `protocol` are the non-secret presentation and
protocol fields published by `GET /api/v1/auth/providers`; current workers also
provide safe `Single sign-on` / `oidc` defaults for older descriptor config.
Malformed descriptors fail the public discovery request closed with a generic
`503` and never expose endpoints or credential references. There is no
canonical provider-specific env family.

```json
[
  {
    "providerId": "company-oidc",
    "label": "Company SSO",
    "protocol": "oidc",
    "issuer": "https://issuer.example",
    "authorizationEndpoint": "https://issuer.example/authorize",
    "tokenEndpoint": "https://issuer.example/token",
    "userInfoEndpoint": "https://issuer.example/userinfo",
    "clientId": "takosumi",
    "clientSecretEnv": "OPERATOR_OIDC_CLIENT_SECRET",
    "redirectUri": "https://takosumi.example/sign-in/callback",
    "scopes": ["openid", "profile", "email"]
  }
]
```

ProviderConnection credentials remain vault-backed Run material. Do not turn
them into ambient Worker env. Interface invocation credentials are issued only
for an exact Ready InterfaceBinding and are never derived from Capsule names or
OpenTofu Outputs.

Downstream OIDC clients are separate from upstream identity providers. Use the
non-secret `TAKOSUMI_ACCOUNTS_CLIENTS` JSON array when the platform serves more
than one relying party.

The Takosumi native shell is a public PKCE client with the exact
`takosumi://oauth/callback` redirect URI. Register it in that same array:

```json
[
  {
    "clientId": "takosumi-mobile-operator-example",
    "redirectUris": ["takosumi://oauth/callback"],
    "tokenEndpointAuthMethod": "none",
    "allowedScopes": [
      "openid",
      "profile",
      "offline_access",
      "capsules:read",
      "capsules:write"
    ]
  }
]
```

You do not have to register this client yourself. Every instance includes the
built-in public client `takosumi-mobile` with that redirect and those scopes,
and `/.well-known/takosumi` publishes it as `oidcClientId`, so Takosumi Mobile
can sign in to any instance. Each authorization for a Takosumi Mobile client
shows a consent screen (client name, scopes, and that it can approve and cancel
Runs): a custom-scheme redirect can be claimed by another app on the phone, so
PKCE alone does not prove which app started the flow (RFC 8252 §8.6).

- `TAKOSUMI_MOBILE_OIDC_BUILTIN_CLIENT=false` turns the built-in client off.
  It defaults to on, except under the shared hosted session policy
  (`TAKOSUMI_ACCOUNTS_HOSTED_SESSION_POLICY=true`), where it is off and setting
  `true` is a configuration error: its tokens would be ordinary account-wide
  credentials outside that profile's identity-generation, fence and global
  logout model, and the native credential path for that profile is not settled
  yet.
- `TAKOSUMI_MOBILE_OIDC_CLIENT_ID` selects a client you registered in
  `TAKOSUMI_ACCOUNTS_CLIENTS` instead, as in the example above. The selector is
  not a second client definition: it must name one entry in
  `TAKOSUMI_ACCOUNTS_CLIENTS`, and an unknown or incompatible selected client is
  invalid configuration. With neither the built-in client nor a selector,
  `oidcClientId` is absent and native sign-in is blocked.
- `endpoints.oidc_issuer` in `/.well-known/takosumi` reports
  `TAKOSUMI_ACCOUNTS_ISSUER`, not the request origin.

A Takos native shell connecting to this Accounts issuer is a separate,
host-specific public PKCE client, for example:

```json
[
  {
    "clientId": "takos-mobile-workspace-example",
    "redirectUris": ["takos://oauth/callback"],
    "tokenEndpointAuthMethod": "none",
    "allowedScopes": [
      "openid",
      "profile",
      "offline_access",
      "spaces:read",
      "spaces:write",
      "threads:read",
      "threads:write",
      "runs:read",
      "runs:write",
      "agents:execute",
      "memories:read",
      "memories:write"
    ]
  }
]
```

Configure that exact client id as `OIDC_MOBILE_CLIENT_ID` on the corresponding
Takos Worker. Redirect comparison is exact; do not add a trailing slash, use a
wildcard, reuse a client across unrelated hosts, or ship a client secret in the
native app. If either the configured Accounts issuer or mobile client id is
missing, `/.well-known/takos` deliberately returns 503 and the app cannot start
authorization.

The standalone Takosumi app uses a separate public client because its token is
authorized for the Takosumi Accounts/control API rather than the Takos product
API. Add it to the same `TAKOSUMI_ACCOUNTS_CLIENTS` array:

```json
{
  "clientId": "takosumi-mobile-operator-example",
  "redirectUris": ["takosumi://oauth/callback"],
  "tokenEndpointAuthMethod": "none",
  "allowedScopes": [
    "openid",
    "profile",
    "offline_access",
    "capsules:read",
    "capsules:write"
  ]
}
```

Then set the non-secret selector
`TAKOSUMI_MOBILE_OIDC_CLIENT_ID=takosumi-mobile-operator-example`. The platform
publishes that exact id from `/.well-known/takosumi` only after validating the
public-client method, exact `takosumi://oauth/callback` redirect, and required
scopes. This is optional: without the selector the platform publishes the
built-in `takosumi-mobile` client (unless
`TAKOSUMI_MOBILE_OIDC_BUILTIN_CLIENT=false`). Neither choice changes browser
dashboard sign-in.

## Secret handling

Keep one approved vault as authority. Push values through the deployment
adapter without displaying them, verify remote secret names only, and never
delete unknown remote secrets automatically. Rotation follows
[Secret Rotation](secret-rotation.md).

Payment-provider secrets, enforced billing, official PriceCatalogs, Cloud
capacity credentials, and Cloud-specific smoke commands are not OSS deployment
inputs. A commercial host supplies them through its extension ports.

## Verification

After deploy, verify:

- `/healthz`, `/readyz`, OIDC discovery, and JWKS;
- unauthenticated API requests fail closed;
- a signed-in user can create a scratch Workspace/Project/Capsule, run plan and
  apply, read StateVersion/Output, and destroy;
- the Credential Recipe discovery response exactly matches the
  operator-installed catalog (an intentionally empty catalog stays empty), and
  ProviderConnection material appears only in the intended Run phase;
- one installed `declaredEnv` recipe runs an otherwise unknown provider while
  recipe presence remains unrelated to provider execution admission;
- OAuth setup exposes exactly the helpers selected by the host composition; an
  unconfigured Core exposes none;
- Interface resolution and one exact InterfaceBinding authorization work
  without a reserved Output schema;
- retired Resource/Form, TargetPool, and SpacePolicy paths return JSON `404`
  with or without a bearer; portable Takoform Host checks run against the
  external Host's own endpoint and contract;
- logs, audit events, state, Outputs, and diagnostics contain no credential.

Record these proofs with the OSS
`platform.hardening.oss-baseline.v1` contribution. A host with additional
substrate/provider assertions injects its own checked
`takosumi.platform-hardening-contribution@v1` object and generates the private
manifest with the matching `--contribution` file. The validator emits one
generic `TAKOSUMI_PLATFORM_HARDENING_EVIDENCE` bundle; the worker does not read
per-check env aliases or infer checks from the runner/provider name.

For source-and-run coverage use `bun run smoke:platform-control-plane` with
operator-owned inputs. Its default path is the providerless plain OpenTofu
fixture; a Cloudflare connection, resource preflight, or Worker verification is
enabled only through the corresponding explicit options. A host that needs to
bind the lifecycle to one immutable serving release supplies the generic paired
`--expected-service-identity-header` / `--expected-service-identity` options.
The v3 smoke checks that header before the first lifecycle mutation and after
cleanup, records only its SHA-256 digest, and writes `--out-file` once to a new
owner-private path outside the source checkout. Session-token files follow the
same owner-private boundary. Cloud extension, payment, and Cloud-capacity
evidence belongs to the hosting layer, not this OSS runbook.
