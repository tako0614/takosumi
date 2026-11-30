# Takosumi Core Spec

Last updated: 2026-11-04

This document is the present Takosumi OSS contract. It supersedes historical
planning notes such as [`final-plan.md`](./final-plan.md); those notes cannot
change the current route, ownership, or release boundary.

## Definition

Takosumi OSS is a Git-based OpenTofu/Terraform control plane. Its one supported
Git/OpenTofu/Terraform deployment flow is a plain Stack through a reviewed Run,
persisted state, Outputs, and audit evidence. A provider is selected by the user's
OpenTofu configuration and explicit host bindings; there is no Takosumi DSL or
second desired-state ledger.

Takoform defines an optional portable Host API; its API contract, Core library,
Form publishers, and Terraform/OpenTofu Provider implementations have separate
owners and release cadences. Each publisher owns its exact Form definitions,
packages, and publication evidence. Each Provider implementation owns its source
address, resource mappings, and software releases. They are ordinary external
Providers alongside other Providers selected by the module, without an official
or privileged execution path.

Takosumi ships no first-party Terraform/OpenTofu provider.
It does not host a Form Registry or Form resource lifecycle.

## Ownership boundary

| Area                                                                                                                                                                                      | Owner                                                    |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| Git sources, OpenTofu/Terraform init/validate/plan/apply/destroy, Runs, state, Outputs, audit, provider connections, credential recipes, provider bindings, Interfaces, InterfaceBindings | Takosumi OSS                                             |
| Host API, identity grammar, package/trust format, and generic conformance                                                                                                                 | Takoform API specification                               |
| Verifier, SDK, and CLI implementation of the pinned API contract                                                                                                                          | Core library implementation                              |
| Exact Form definitions, runtime Interface/Binding semantics, package bytes, signatures, and family conformance                                                                            | Each Form publisher                                      |
| Provider source address, typed resource/state/import mappings, and Provider releases                                                                                                      | Each Terraform/OpenTofu Provider implementation          |
| Managed Form resources, backend execution, provider credentials, capacity, Offerings, and supply lifecycle                                                                                | Takoserver or another independent Host/operator          |
| Retail Marketplace, retail prepaid/Stripe, reseller client, and customer support                                                                                                          | Takosumi Hosted or another retail operator; not OSS Core |

These external specifications, publishers, and Providers do not own Takosumi's
Run, StateVersion, Output, credential, or runtime Interface/InterfaceBinding
ledgers. Conversely, OSS does not acquire portable definition, Provider, or
Host supply authority by retaining migration rows.

Takosumi Core does not own:

```text
invoice / payment integration
rated billing and payment enforcement
operator-provided deployment target capacity
official Takosumi native resource internals
official SLA / support / abuse tooling
```

Protocol-specific data paths may be composed around an existing deployed
service, but they are not a second deployment lifecycle. Official hosted
capacity is not an OSS Core responsibility.

## Supported Stack model

| Concept                          | Meaning                                                                                                                                   |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Workspace                        | Retained internal namespace and compatibility context; its membership is not management authority for an app with ownership records       |
| Project                          | A service or infrastructure grouping                                                                                                      |
| Capsule                          | One app and OpenTofu/Terraform module execution unit, with its own owner/members and concrete environments such as `production` and `preview` |
| AppAccess                        | The account's current owner/member management role for one Capsule, subject to the operation and credential restrictions                   |
| Source                           | Git URL/ref/commit and optional captured repository subtree                                                                               |
| Adopted Source revision          | SourceSnapshot ref/path/commit derived from a Capsule's current StateVersion apply provenance; never a mutable Capsule or Source field    |
| GitInstallPlan / GitRevisionPlan | Durable idempotent coordinator evidence that stops at one reviewable Plan Run                                                             |
| ProviderConnection               | Stored provider credential configuration                                                                                                  |
| CredentialRecipe                 | How a provider credential becomes a temporary env/file/pre-run value                                                                      |
| ProviderBinding                  | Mapping from provider name/alias to a ProviderConnection                                                                                  |
| Run                              | One guarded init/validate/plan/apply/destroy/refresh action                                                                               |
| StateVersion                     | State generation with storage and locking                                                                                                 |
| Output                           | Ordinary root-module output captured after a successful Run                                                                               |
| Interface                        | Provider-neutral connection or runtime declaration                                                                                        |
| InterfaceBinding                 | Authorization of an Interface to an invocation principal                                                                                  |
| AuditEvent                       | Actor/action/target/result evidence                                                                                                       |

### App management and Workspace compatibility

When recording a new approval for an ordinary app-bound Plan, Core compares
the Plan's saved StateVersion and state generation with the current Capsule
inside the approval write. A changed base requires a new Plan and review.
Previously recorded approvals remain readable as historical records.

The normal management unit is an app (a Capsule). An app's owner may add
members who can view it, change settings, update, roll back, select eligible
Connections, and manage Interface links. Uninstall, ownership transfer, and
member management are owner-only actions; a member may leave the app.
People who only use the app follow its own URL and access rules and do not
need a Takosumi management role.

For app-scoped public API decisions, once an app has a persisted ownership
record, its current owner/member role is the management authority. Workspace
membership neither grants nor is required for that access. Credential scopes,
PAT app/Workspace restrictions, installed-app token restrictions, and the
operation's other guards still apply; a role does not bypass them. A
shared-account composition that requires current membership retains the
intersection of the app role and its Workspace decision. The
[public API reference](../reference/api.md#アプリ管理の権限) defines the actions,
credential intersections, and ownership-change refusals.

While expansion/backfill is incomplete, routes that permit compatibility
fallback retain the existing Workspace decision when the ownership port is
absent, the schema predates D1 v77 / Postgres v123, or the app has no ownership
record. App-only reads can refuse without fallback. Other ownership-read
failures are not permission to fall back. The
[ownership rollout](../operations/app-ownership-backfill.md) is a separate
operator procedure; source availability does not prove that a target has
completed it.

Workspace remains an internal namespace and a context for legacy routes,
shared-account/billing compatibility, and retained Core management fences.
Its `handle` remains a stable, globally unique identifier for those APIs.
Normal app management does not require choosing a Workspace or creating its
membership. Concrete environments remain Capsule-scoped. Existing storage
roots and the frozen `scopeRef` used by credential derivation and encryption
retain their recorded values; app ownership does not move stored objects or
rename cryptographic scope. See [app storage roots](../operations/app-storage-roots.md).

StateVersion storage and locking are part of the canonical Run lifecycle; they
are not a separate Resource/Form ledger.

New Git install attempts assign an `app-<UUID>` technical name when no name is
provided. The name is allocated once per attempt and retained on replay.
Store display names and Git repository labels are presentation only, and do not
supply a technical name. An explicit technical name still uses the regular
uniqueness check before creation.

New Git installs allocate a dedicated Source with a deterministic install-plan-derived id,
an immutable `ownerCapsuleId`, and private `createdByInstallPlanId` provenance in existing JSON.
Initial Capsule authority claims or verifies the Source in the same store commit; another
Capsule's owner or reference is refused. An unowned preflight Source is claimed once. Existing
historically shared Sources are split by the operator migration before normal owner-only reconciliation; no new install discovers Sources by name
or borrows another plan's sync. Install and revision coordinators distinguish requested snapshot
allocation from the canonical same-lane snapshot returned after deduplication.

Per-Capsule Git tracking uses existing apply provenance:
`Capsule.currentStateVersionId -> StateVersion.createdByRunId -> ApplyRun ->
PlanRun.sourceSnapshotId`. Restore StateVersions follow their exact
`restoredFromStateVersionId` edge. Normal plans and source observation use the
derived SourceSnapshot ref/path lane after the first apply; only the initial
source sync uses its reviewed Git pin or Source default coordinate. Every plan
uses a module path selected from the immutable snapshot scan; `Source.defaultPath`
is never a module fallback. `Source.defaultRef` / `defaultPath` are the owning app's tracking lane. An owner-and-state
CAS converges them from the adopted snapshot after Apply, Restore and recovery, at revision
creation, and before reconciliation. A revision target becomes adopted only after Apply.
Public PATCH cannot change an owned Source lane (`source_lane_owned_by_app`); revision
bases pin Source authentication, not these derived defaults. Reconciliation creates one
observation sync, and settlement reads and updates only the owning Capsule. Scheduler-only
`lastAutoSyncAttemptAt` is excluded from the settlement read fence.

Discard, successful Destroy and abandonment retire the app's Source. Retirement disables
sync admission and polling, defers while a sync is queued/running, deletes owned archives
through storage custody, then atomically removes snapshots and the Source with `source.retired`.
Snapshot/Run rows remain the deletion work list until object deletion succeeds. Foreign archive
references prevent retirement until the operator migration has copied and repointed them.
A daily sweep recovers interrupted retirement and expired unclaimed preflight Sources.
Destroyed Capsules remain readable without adopted Source revision. Backups use the adopted
snapshot, and update availability compares both ref and source subtree.

Source sync checks the selected worktree's expanded file bytes before publishing
or reusing an archive. Its limit is the lower of the Runner profile's
`maxSourceDecompressedBytes` and the fixed restore ceiling; `.git` metadata is
excluded consistently with the archive format. Newly produced archives also pass
the restore validator before publication, and a failed validation removes the
archive and its intermediate tar. A reused legacy archive still receives the
normal byte/digest and extraction validation at restore; the fresh worktree
budget check does not certify stored legacy bytes.

Source archives have a fixed 50,000-entry ceiling, including directories and
the archive root. The fresh-tree walk and restore validation enforce the same
ceiling; Git tree metadata also rejects a file count that already exceeds it.
Git tree and tar listing commands share a 32 MiB stdout/stderr budget, enforced
while reading their pipes. Exceeding it stops the command group. Profiles cannot
raise these ceilings. Compressed archives are size-checked before reading and
remain subject to the 50 MiB streaming cap during reads, relay uploads and restore.

Compatibility analysis resolves named HCL block ranges with one forward brace
scan instead of rescanning each block body. This range scan has a fixed
256-level block/object nesting ceiling outside quoted templates; comments and
heredoc data do not contribute braces. Exceeding the ceiling returns an
`unsupported` finding with code `hcl_block_scan_budget_exceeded`, preserving
existing configuration diagnostics and returning no partial declaration metadata.
Standalone root declaration readers also refuse over-budget input. This bound
does not replace the configuration reader's 1 MiB/file and 4 MiB/total byte limits
or qualify the whole HCL parser's runtime cost.

Plan, Apply, Destroy, and Refresh are guarded Run operations, not separate
ledgers. OpenTofu Outputs remain ordinary module values; an Interface may
explicitly reference a Capsule output, but no reserved output name becomes a
runtime registry or credential channel.

Current PlanRun creation accepts only a pinned Git source. The historical
`operator_module` payload is not a create/update compatibility surface; it is
decoded only behind a controller-owned marker for exact pre-v1 source-less
destroy/recovery of already-persisted state. That drain cannot create or update
infrastructure and must be removed after operator inventory reaches zero.

Creating a PlanRun publishes the public Run and its private `PlanRunInputs` as
one store operation. The Run carries the exact `executionInputsDigest`;
credentials and runner dispatch are forbidden until the store has durably
accepted that complete preparation. Redelivery may adopt only byte-equivalent
preparation, may re-enqueue only a still-`queued` Run, and rejects an occupied
Run id or any changed input evidence. A Plan that is terminally rejected by
create-time policy persists the public failure but omits the private input
sidecar. Historical Plan rows without `executionInputsDigest` remain readable
evidence but cannot be dispatched or applied; operators must create a fresh
Plan rather than synthesizing or backfilling private preparation. Plans that
pin a retired `DependencySnapshot` are refused with `dependency_retired` and
must be replaced with a fresh Plan after the legacy Dependency records are
removed.

Public hostname, DNS, and application endpoint ownership stays inside the Git
module and its provider. Takosumi does not synthesize or reserve Capsule
hostnames. The optional `.well-known/takosumi.json` owns only install-input
assistance and reviewed requests and exact module-variable delivery targets for
Takosumi-provided generic APIs/capabilities. It does not select a source,
provider, resource, deployment, or lifecycle, and its absence does not prevent
an ordinary Git/OpenTofu install.

An ordinary Git/OpenTofu install without an accepted repository manifest still
requires one successful compatibility Run for the exact SourceSnapshot and
scanner-selected module. That Run must return the complete canonical
`rootModuleVariableDeclarations` array; an explicit empty array is the valid
contract for a module with no root variables. A failed Run or a missing,
malformed, or duplicate declaration fails the install coordinator before it
creates an InstallConfig, Capsule, or Plan. Takosumi stores only a value-free
digest of the exact declaration contract and its SourceSnapshot provenance in
the derived InstallConfig. It does not infer declarations from existing
values, and generic declarations do not grant repository-manifest authority.

The first install crosses deployment authority only through the create-only
initial-authority coordinator. Its request pins the exact Source,
SourceSnapshot, successful CompatibilityCheckRun, ready CompatibilityReport,
selected InstallConfig, provider requirement tuples, and private reviewed
variables. Memory, PostgreSQL, and D1 create the InstallConfig, Capsule,
complete ProviderBindingSet, and execution-authority epoch 1 atomically; a
partial collision fails without repairing or adopting an existing row. The
coordinator then produces one review-only Plan. Dashboard and smoke callers do
not assemble this state with public Capsule create plus later binding writes.

The operator `PATCH /internal/v1/install-configs/{id}` is only for a shared
pre-install template. The exact store CAS requires `workspaceId` absent, no
generic/repository/re-adoption provenance, and no reverse Capsule reference in
any status, including `destroyed`; otherwise it returns
`install_config_in_use`. It is not a generic InstallConfig update seam.

The app-owned Git/OpenTofu configuration remains the infrastructure and
lifecycle authority. Takosumi owns the implementation of each generic
API/capability it accepts. The repository manifest can only request that
capability and map its delivered values to the app-owned module; it cannot
declare provider or product internals.

An accepted repository `identity.oidc` request compiles into the existing
`oidc_client` and paired `public_endpoint` InstallConfig projections; it creates
no second public or private descriptor. Exactly one of each projection is
required and is usable only with immutable accepted repository provenance.
Manual/operator presentation projections do not opt a Capsule into dynamic
registration. The OIDC projection names exactly the four non-secret string
variables `accountsUrl`, `issuerUrl`, `clientId`, and `redirectUri`; the endpoint
projection names one distinct public-origin variable. A v2.6 manifest may explicitly add
`ownerSubject` as a fifth module-variable slot. Its compiler-owned accepted marker
records `apiVersion: "takosumi.com/v2.6"`, retained through adoption and checked
against the pinned initial SourceSnapshot. The materializer derives this pairwise
subject for the current installing Principal and exact client, checks current
registration metadata, and pins subject, source identity, and exact five values
through Plan/Apply. No raw Principal, Workspace ID, first-claim fallback, or
caller-provided subject is accepted. The old four-slot shape and digest remain
unchanged; runtime binding delivery remains its separate four-slot profile. Scopes must include
`openid` and remain within an explicit operator allowlist.

Takosumi does not infer or auto-register an Accounts OIDC client from a product
name, provider, ProviderBinding, hostname convention, Git metadata, or provider
output. Read-only Plan must receive a Plan-known canonical HTTPS origin from the
exact endpoint variable; there is no fallback. It derives the redirect URI from
that origin and the reviewed callback, derives the Capsule-bound client
identity, and pins the value-free authority digest and exact declared delivered
variables in the private Plan sidecar. Plan and `apply_check` never write
Accounts. Final Apply alone may idempotently register the client after re-reading
the current Capsule, InstallConfig, projections, scope policy, execution epoch,
and digest. Missing Accounts capability and any origin, callback, scope,
variable, provenance, or digest drift fail before runner execution.

Destroy Plan and destroy admission remain read-only. Only after provider
destroy and the atomic Capsule `destroyed` transition have committed may Core
ask the Host to idempotently delete that exact client. Accounts live-grant
validation already denies a terminal Capsule, so a cleanup outage cannot make a
successful infrastructure destroy retryable or recreate the client. The port
never carries provider credentials, passwords, generated encryption keys, or
the runtime-binding entrypoint. There is no private hosted-profile descriptor or
provider-specific fallback for this capability.

A two-stage uninstall moves an applied `active`, `stale`, or `error` Capsule to
`uninstalled` and records one `uninstall` request on the Capsule row with
`scheduledDestroyAt = requestedAt + TAKOSUMI_UNINSTALL_GRACE_DAYS` (OSS default
7). Nothing is torn down during the grace period; provider resources, data, and
metering continue. Accounts live-grant validation treats `uninstalled` as not
runtime-ready, so sign-in through a Takosumi OIDC client pauses without
revoking the client and resumes after a cancel. While `uninstalled`, Plan
creation, drift checks, Apply admission and pre-dispatch, Restore admission and
pre-dispatch, configuration planning, and InstallConfig rebinding refuse every
operation except `destroy` (`capsule_uninstalled`), and a Workspace update
leaves uninstalled consumers out of its group. A takeover of an Apply attempt
that already reached the provider is exempt, and commit paths after provider
execution are unchanged, so whatever the provider did is still recorded. A
bare status write can neither enter nor leave `uninstalled`. Scheduling is
refused while a destroy Apply is queued or running. The owner may cancel back
to the recorded previous status while the request is `scheduled`, or while it
is `destroying` but blocked with no destroy reaching the provider; a cancel
also cancels the finalizer's still-unapproved teardown Plan.

The public uninstall route first applies the app-management decision above
and captures that decision in private requester provenance. A new app-authorized
reservation pins the app ownership epoch and requires its requester to remain
the current app owner with active app management. A shared-account reservation
that requires current membership additionally requires a current active
Workspace owner/admin membership; namespace ownership does not replace that
membership. The Workspace management fence remains independent of caller roles.
Before parking the app, the captured management decision is rechecked inside
ordered lifecycle admission, after any awaited PAT deadline validation. A
stale owner/epoch cannot create a reservation or its Activity event.
The reservation CAS also compares the app owner, ownership epoch, and active
management in the same write; the shared-account mode additionally requires
its current membership in that write. A transfer or membership loss after the
read therefore cannot commit a stale reservation. This new-admission guard
does not prevent recording finalizer refusals or cancelling an existing intent.
The scheduled finalizer is the only automatic destroy approval. It reads due,
unblocked requests in Workspaces that accept management work. Each request pins
the authenticated Accounts subject and, for PAT/OAuth callers, a nonsecret
reference to the scheduling grant. Browser session lifetime is not the lifetime
of the user's scheduling intent. Before export/Plan, approval, Apply admission
and provider dispatch, the captured management authority and the Accounts
account/grant are re-read. Accounts validation precedes the current management
reads, so authority revoked during that await is refused. New app-authorized
reservations never fall back to Workspace roles if ownership reads fail, the
row disappears, or the owner/epoch changes. Requests without management
provenance, or explicitly recorded as Workspace-authorized, retain the existing
Workspace namespace-owner or active owner/admin decision. Replaying a reservation
does not change its original requester, authority, or epoch. Delegated grants must
still have the exact subject, Workspace restriction, write scope and valid
lifetime, and must not be revoked. Legacy requests without a requester, missing
authorization ports and unavailable authority fail closed. A refusal records
`blockedReason`, durable `authorizationRejectedAt`, and an Activity attempt with
the system actor, requester, time and reason. Restored authority does not revive
the reservation; the owner must cancel/reschedule before external mutation.
If a pre-destroy lifecycle action already ran, retain its evidence and require
authorized forward repair; that action does not authorize a new provider destroy
after requester revocation. Requester/grant references
are excluded from public Capsule reads. No DDL/backfill is needed for the
additive JSON fields or existing indexed credential keys. New authority modes
require a compatible reader; see the [uninstall authority transition](../operations/app-uninstall-authority.md)
before rollout or runtime rollback. The finalizer advances each
through revision-fenced steps on the Capsule row: one Capsule-scoped export through the backups lane whose outcome
(`exported`, `failed`, or `skipped`) is recorded and never blocks teardown. The
export attempt is claimed before artifacts are created. A claim without a
recorded result for 15 minutes blocks automatic teardown with
`pre_destroy_export_incomplete`; it never causes a second export attempt. An
export may finish after cancellation or that timeout: its Backup record remains
discoverable by Capsule and time, and the finalizer attempts an Activity event
with the original uninstall ID. Activity writes are best effort. Late evidence
never clears a block or starts teardown. Waiting requests persist a strictly advancing
`lastFinalizeAttemptAt` and rotate behind untouched due work, including when
ticks share a clock value. The finalizer then creates a
destroy Plan with an exact id derived from the request and attempt,
recorded before creation and waited for before another attempt; and
verification that the completed Plan is this Capsule's policy-passed destroy at
the current execution epoch with known, delete-only changes. Only then does it move the request to
`destroying` (after which cancel is refused), record an approval naming the
request, and create the Apply with an exact id. Apply admission revalidates the
state cursor, execution epoch, Workspace management, and policy as for any
Apply. A finalizer-created Plan additionally requires its matching live
uninstall request at preparation, atomic admission, and pre-dispatch; a cancel
or replacement request permanently invalidates the old system approval.
A person using an account session or personal access token may explicitly select
replacement Connections for a new manual `POST /api/v1/capsules/{id}/destroy-plan`:
`{"destroyProviderConnectionReplacements":[{"connectionId":"old-id","replacementConnectionId":"new-id"}]}`.
This never changes the app's ProviderBindingSet, InstallConfig, applied module,
variables, state, or scheduled uninstall request. The current StateVersion must
identify an applied Plan with exact provider rows and a pinned resolved-binding
digest. The old Connection may be absent or still registered, including when an
API token was rotated. This recovery does not replace operator Connections.
Current scope, ownership, provider, credential policy, readiness and expiry are
checked for the selected replacement.
The trusted credential driver must explicitly prove its verified account scope;
the reference Cloudflare driver requires its exact-account verification capability
and matching account metadata. The complete binding digest must match the applied
Plan after substituting the old ID **only in the comparison preimage**. A host
driver may also preserve the applied credential delivery for a verified
replacement. This comparison uses the saved effective Connection's recipe,
materialization and declared environment names. All other fields in the applied
digest still match exactly. The new Destroy Plan records the derived delivery
with the effective replacement. Apply revalidates it, and the Vault and Runner
manifest use the same environment names. The reference Cloudflare driver
supports verified OAuth and API token replacements for the same account. When
the applied credential delivery also included an account ID, the replacement
retains both environment names. The Vault checks any missing account ID against
the replacement's verifier-owned setting and preserves the minted token exactly.
An explicit Zone ID changes credential delivery and cannot use this path. If the original Cloudflare
Connection was revoked, Core can verify a replacement against the applied
credential layout using the Run that produced the current StateVersion. This
can be a successful Apply or an owner-approved manual Destroy with an exact
receipt for a persisted provider failure. It requires the Run's matching
resolution and mint audit for the effective Connection ID, the current app
owner and ownership epoch, and equality of the complete applied binding
digest. Only the verified replacement can supply credentials. Without this
evidence a changed credential shape requires the prior Connection record. When the
current StateVersion was produced by a prior recovery Plan, a new manual recovery
starts with the replacements and delivery recorded by that exact Plan. The new explicit
selection overrides only the named logical bindings. The new Plan records the
complete effective selection, which is revalidated at Apply. The comparison
uses the prior Plan's recorded effective IDs against the pinned digest.
All remaining applied bindings, aliases, settings and verification remain exact.
Recovery resolves and mints only for the applied provider identities. A
Connection referenced solely by unused bindings cannot be selected for replacement.
Minting uses the effective IDs of the new Plan. Each original Connection can have
one replacement. Several original Connections may use the same replacement when
the account and configuration match for every affected binding. Missing or
legacy evidence, changed metadata and ambiguous selections
are refused. This option is not available to
create/update, source-less legacy teardown, or automatic scheduled retries.
After a previous manual recovery saved a partial Destroy, the app owner can start the
ordinary immediate removal review with the original bindings, including when the
previously selected replacement is no longer usable.
Accounts supplies the current app owner and epoch for this review. Core requires the exact
failed Destroy receipt and current StateVersion, verifies the original connections against
the applied account and binding digest, and records the effective original IDs in the new Plan.
The owner can also explicitly choose the original ID for an individual logical binding
that used a different connection in the partial Destroy. Other selections still require
distinct IDs. The owner-facing app view offers those original IDs only while the saved partial
Destroy evidence matches the current state. Plan creation verifies the same receipt and
ownership epoch before resolving the selected connections.
Keep a compatible Core reader for unfinished Plans or retained partial state whose provenance
records the original ID as the selected ID. An older reader refuses this evidence.
The new destroy Plan still needs explicit approval and Apply, which recheck the
same evidence and current authority. A blocked reservation can coexist with this
manual recovery; it is not rewritten or automatically resumed. Existing no-body
destroy requests retain their usual behavior. The Web selection form is separate
from this API contract.

Approval writes `approvedBy` and `approvedAt` together with the `plan.approved`
audit event in the Plan transition; Activity exposes the same actor and approval
time. An unverifiable or non-delete Plan, a Plan the owner cancelled, repeated
Plan failure, a permanent refusal of Plan creation, approval, or Apply
admission, an Apply that ended before the provider, or a spent budget of
unexpected errors records `blockedReason` and leaves the Capsule `uninstalled`
for the owner. A teardown Apply that fails after provider dispatch follows the
ordinary failed-destroy semantics (status `error`); the request keeps
`destroying` as evidence. The ordinary automatic Apply continuation still never
applies a destroy Plan. Public Accounts `DELETE /api/v1/capsules/{id}` shares
the authenticated `uninstall` admission and returns `202 {capsule, graceDays}`;
only `DELETE ?immediate=true` or `POST destroy-plan` selects the immediate,
owner-approved Plan/Apply path. Never-applied Capsules use abandonment and
destroyed replays return the terminal Capsule. Invalid or duplicate `immediate`
parameters are rejected. The internal Core token seam has no authenticated
account/grant requester, so default applied DELETE fails before scheduling with
`capsule_uninstall_requester_unavailable`; callers use the Accounts public API.
The in-process authenticated Accounts composition may supply an explicit
`credential: "session"` after browser-session authentication. That session binds
the uninstall requester to its authenticated subject, including for the shared RP;
HTTP fields and a trusted subject without that credential cannot supply it.
Shared-account current membership and the later Accounts account/grant validation
remain independent requirements; this provenance does not replace either check.
Public Workspace access refusals and internal Workspace-scope refusals do not
write target Workspace Activity, so an unauthorized caller cannot fill another
Workspace's Activity by repeatedly addressing its Capsule ID. Internal
operation/runner-scope refusals after successful Workspace authorization emit
`capsule.deletion_rejected` with the trusted actor, action and reason (no secret
values). Successful reservation/cancel and Plan approval/Apply keep their
existing Activity/Run audit events. Authentication/write-scope rejection before
Capsule dispatch does not resolve a target or emit a Workspace Activity event.

A stateful Capsule Destroy Plan pins the current StateVersion's exact applied
PlanRun provenance: its SourceSnapshot, module source coordinate (including
`modulePath`), and required provider identities are copied into the destroy
PlanRun, and current ProviderBindings are resolved again before runner
dispatch. Exact `requiredProviderRequirements` are reused when present; pre-v1
rows without them use only the conservative provider-type local-name mapping
from `requiredProviders`, with ambiguous bindings failing closed. The
Capsule/StateVersion/ApplyRun/PlanRun lineage is scope- and backlink-validated,
and the Plan request is fenced against the same current StateVersion cursor. A
missing or changed provenance fails closed. Destroy never stores or reads a
`CompatibilityReport` id, because compatibility reports are create/update
admission evidence and never a teardown lock.

For a state-only recovery of a failed initial create, the StateVersion creator
is instead a successful `state_recovery` Run. Its value-free provenance must
resolve through the exact failed `create` ApplyRun to its successful pinned
PlanRun and SourceSnapshot, with Workspace, Capsule, environment, generation,
digest, and backlinks checked. The failed ApplyRun remains failed; recovery
does not relabel it as a successful Apply or fabricate a runner receipt. This
lineage supports subsequent source observation and a new reviewed Destroy Plan.
The current inventory reports `recovery_unknown`: it does not infer resource
identities or assert that a provider operation succeeded.

A reviewed Destroy may settle the original failed create's `unknown` runtime
safety only through that exact current recovered StateVersion and its failed
Apply lineage; ordinary Apply/update remains blocked by the unknown outcome.
For an unknown outcome from a failed Destroy, a new manual Destroy is admitted
only when the exact provider-dispatched, provider-failed persisted-state audit
receipt and execution receipt match the failed ApplyRun, current StateVersion,
and both the applied and newly reviewed recovery Plans. Indeterminate or
unpersisted failures remain fenced; ordinary Apply/update eligibility is not
broadened.
Paired `pre_destroy` cleanup for an unexecuted `post_apply` may be recorded as
not applicable only when the recovery lineage is exact, no Output exists, and
no lifecycle-start/dispatch or positive provider-success evidence contradicts
it. Its marker names the recovery Run as the StateVersion creator and the
original failed Apply separately. This is not a claim that the provider failed
or that cleanup ran.
Current Capsule lifecycle code does not release historical public-host
reservation rows or perform unrelated bulk OIDC-client cleanup; physical
retirement of those historical rows waits for operator inventory.

When an initial create reaches dispatch but returns the typed
`runner_mutation_indeterminate` failure, the original failed Apply and consumed
Plan can commit with an unchanged, generation-0 `pending` Capsule becoming
`error`. This uses the existing Run-lease and Capsule cursor/status ledger
fences after current authority checks. It creates no StateVersion, Output,
execution receipt or assertion of provider success or failure; runtime safety
remains `unknown`. Reopening the consumed Plan returns the same failed Apply.
Read-only planning can still run, but normal mutation admission remains fenced
by runtime safety. Pre-provider retryable refusals keep the initial Capsule
pending, and an update's existing generation and Output remain unchanged.
None of these status projections supplies recovery approval or a staged state
artifact.

If the exact Apply receipt confirms a committed provider mutation but output
projection fails, the controller records `apply_output_projection_failed` on
the original failed Run. The same fenced commit consumes the Plan, attaches
the original StateVersion and marks the Capsule `error`. It publishes no
Output and does not start post-apply actions. The same handling applies
when the receipt is confirmed through RunOwner recovery. A new, explicitly
approved manual Destroy can use that state only when the failed Apply,
receipt, consumed Plan and current StateVersion match. Runtime safety stays
`unknown` for other mutations, and existing pre-destroy checks still apply.

The state-only recovery Core primitive is operator-only and has no public route
or default service mount. The explicit [local Bun/Postgres command](../operations/local-state-recovery.md)
uses a protected, purpose-specific single-case approval matched to the actual
Unix OS account, selected target label, fixed command timestamp and exact
already-staged artifact digests. It calls the existing local verifier and ledger
primitive without staging or runner dispatch. A shared/root UID is account
privilege, not personal identity; the target label is not a cross-host proof.
Its separate `--stage-case` mode requires a different private approval purpose
for one fixed failed Apply, Capsule/Workspace/environment, pinned SourceSnapshot,
recovery identity, original captured-state digest and operator-confirmed custody
evidence digest. It reads a protected, bounded raw capture and stages through the
same encrypted local adapter. An immutable private receipt contains the verified
handle/digests for a separately issued commit approval; it is not that approval.
Stage admission reads the current initial failure and rejects known stale scope,
generation, authority or later work. These reads are not an atomic ledger fence;
the unchanged commit primitive checks full provenance, history and CAS authority.
Neither mode supplies missing capture provenance or performs provider execution.
The default Worker/R2 authorization entrypoint remains dormant. An explicit
owner alternate module may export the named-only class from
`composePrivateStateRecoveryWorker` with a same-realm
`createPrivateR2StateRecoveryOperator` composition. Fetch returns 404. Its
purpose-specific qualified approval port authenticates a private proof's
holder/channel and current effect; named RPC access, a public case lookup,
session/admin/deploy credentials and Accounts identity-merge review do not
authorize this operation. The independent signing helper and public-key reader
use a Worker recovery-specific ES256 domain, a private 32-byte holder proof and
fresh current lookup of its digest. Stage and commit are explicitly signed
separately; a stage receipt is never promoted automatically. The reader accepts
only canonical exact signed payload bytes, the fixed issuer/key/target/purpose,
current non-revoked evidence and current expiry. It has no signing key or cached
decision. Real key/holder/current-store custody and default binding are not
provided. The selected target and storage profile are operator configuration;
target-label equality is a misselection fence, not physical custody proof.
Invalid approval is rejected before opening keys/storage. Stage and commit use
separate closed records, fixed command identity and expiry, rechecked around
I/O. Stage's receipt is not commit approval. The lazy concrete composition
requires real encryption key fields, an explicit storage profile and an already
deployed, verified D1 ledger schema; it cannot bootstrap or migrate that schema.
The external approval and D1 CAS are not one atomic transaction. Refusal after a
commit may hide an already committed effect; only the same explicitly authorized
command can reconcile it. See the [private Worker composition](../operations/local-state-recovery.md#private-worker-composition-unmounted).
Its Worker R2 adapter can
stage operator-selected, bounded OpenTofu state bytes and verify an opaque
handle against an immutable encrypted generation-1 object. It does not accept
an arbitrary URL or object key, overwrite an occupied coordinate, or infer
provider success from state contents. A lost PUT acknowledgement is resolved
only by bounded exact-object readback. The adapter requires scope components
that round-trip the canonical object-key allocator and the runner reader;
unsupported punctuation and `..` are rejected before storage I/O.
The primitive accepts only a verifier-supplied immutable,
adapter-allocated, encrypted state artifact descriptor scoped to the failed
initial create. Memory, PostgreSQL, and D1 commit one generation-1
StateVersion, a `state_recovery` Run, Capsule pointer and execution-authority
epoch advancement, and value-free Activity evidence atomically against the
exact prior records. The Capsule remains `error`, has no current Output, and
gets no invented runner execution evidence. Reusing the primitive in an
operator workflow still requires an authorization gate with separate proof
before activation; a passing ledger or adapter test alone is not permission to
recover live state. The Worker runner can consume this exact recovered state
for Plan, Destroy Plan and Restore. Core Restore validates the recovery lineage
before dispatch and provides a source-read callback that revalidates it. The
local runner uses that callback; the Worker runner instead validates D1 lineage
before claiming the operation, then validates the R2 artifact under its claim.
The Worker adapter checks the canonical state identity, ledger backlinks,
encrypted-byte digest and custody metadata; it does not perform a second D1
lineage read at the local runner's source-read fence.

The Bun/Postgres substrate has a separate local recovery artifact adapter. It
uses the same canonical generation-1 Capsule reference, but stores a resultless
v3 encrypted file envelope with its own authenticated metadata. Its exact
failed Apply, recovery Run, scope, plaintext digest and custody-evidence digest
are bound to the actual ciphertext readback. Atomic no-replace publication and
exact retry preserve an occupied coordinate; normal v2 mutation artifacts still
require their runner result. Recovery-only readback enforces a 32 MiB physical
envelope cap before allocation regardless of an occupied file's prefix; the
historical v2 reader retains its uncapped, trusted-local-filesystem contract.
Recovery is a prior-state source, never a runner
execution action or an inferred successful Apply. Core validates the recovery
lineage before Plan/Destroy Plan dispatch; local Restore additionally uses the
source-read authority callback. The local adapter does not add a second Core
lineage read to the Plan dispatch contract.
Portable tests exercise local encrypted staging, the actual Core recovery
commit and byte-identical state delivery to a captured runner transport. This
does not qualify a live runner, a complete resource inventory, or an operator
recovery entrypoint or genuine artifact provenance. The local command is a
separate OS-account/case authorization boundary; neither artifact adapter alone
authorizes recovery, mounts a route, or repairs an existing environment.

## Capsule InstallConfig re-adoption

An authenticated app owner or member with `change_settings` authority and the
required credential scope may request the explicit re-adoption operation.
An app without ownership records retains the legacy Workspace owner/admin
decision on this compatibility path. For an operator-designated delegate app,
changing its deployed code or adopted configuration is owner-only: re-adoption
requires the app owner, or the Workspace namespace owner while ownership
records are absent. Workspace admin membership alone is insufficient for that
delegate-app exception.

```http
POST /api/v1/capsules/{capsuleId}/install-config-re-adoptions
Idempotency-Key: <opaque-key>
```

The caller first reads the Capsule and uses the returned opaque
`installConfigReAdoption.authorityGuard`. The guard is usable as-is; it does
not require the caller to know or submit the private InstallConfig digest. The
closed request body is `baseInstallConfigId`, `sourceSnapshotId`, bounded
non-secret `reason`, optional `reviewedUserVariables`, and
`expected.authorityGuard`. When present, `reviewedUserVariables` is the exact
complete replacement set for non-secret inputs declared by that pinned
repository module with `source.kind=user`. Every required input must be present.
Omitting an optional input unsets it; an unchanged optional value must be
repeated to preserve it. Unknown, secret, derived, module-default,
host-delivered, and generic-host-policy-colliding inputs are rejected. Recursive
secret-like keys or values are rejected before digest or source scanning. JSON
is bounded before digest to 32 levels, 4,096 nodes, 256 UTF-8 bytes per key, and
32,768 UTF-8 bytes per string. Omitting the field preserves the original
mapping-based re-adoption behavior. The exact set is part of the request digest
and same-key replay identity. The operation is not an InstallConfig patch and
does not apply infrastructure.

The operation creates one immutable, derived InstallConfig target and then
performs one authority-fenced Capsule rebind. The memory, PostgreSQL, and D1
stores compare the exact current and target InstallConfig records (including
their canonical JSON/digests) together with Capsule status,
`currentStateGeneration`, `currentStateVersionId`, and
`executionAuthorityEpoch` before the pointer and epoch update. Normally,
re-adoption is allowed only when `runtimeSafety` is `safe` or absent (there is
no decisive candidate). Unsafe or ambiguous Apply/Destroy/Restore Runs and
queued/running Plan or Apply work for the Capsule block the rebind; a
reviewable Plan is superseded by the epoch transition, and a consumed Plan or
otherwise non-decisive terminal history does not block it.

The sole exception is a receipt-fenced committed `post_apply` recovery while
`runtimeSafety=unknown`. It requires the decisive failed `create`/`update`
ApplyRun to have exactly one ordered `apply.completed` → `apply.failed` receipt,
with `providerDispatched=true`, `providerApplySucceeded=true`, and terminal
`post_apply` lifecycle failure on the failed receipt. The completed receipt must
identify the exact current `StateVersion` and `Output`; those rows must match
the current Capsule pointers, generation, workspace/capsule ownership,
environment, and failed-Apply provenance. The GET-issued guard and immutable
target's private receipt hold only opaque, value-free evidence; receipt values
are never returned in public Capsule, InstallConfig, or response projections.

In that exception, the same CAS re-reads the latest decisive Run, exact
StateVersion/Output rows, whole current/target InstallConfig JSON, whole
Capsule JSON, and execution authority epoch, and requires no blocking
queued/running Plan or Apply. Missing or drifted
receipt/Run/StateVersion/Output/config/Capsule/epoch, provider uncertainty or
persisted `providerApplySucceeded=false` partial state, destroy/restore, a
newer safety candidate, or queued/running Plan or Apply returns 409. A
successful rebind changes only `installConfigId`, `updatedAt`, and epoch + 1;
`status=error`, state/output pointers, generation, and
`runtimeSafety=unknown` remain unchanged. The rebind does not dispatch
provider work. A fresh reviewed Plan and Apply is required, and only its
successful Apply may restore the Capsule to `active` / `safe`.

A successful rebind increments `executionAuthorityEpoch`. That epoch is part
of the Accounts OIDC activation authority, so an old or orphaned Apply
activation cannot authorize the newly adopted configuration; only a final
Apply that revalidates the current configuration can save its current
activation digest. A missing legacy Plan epoch is accepted only when the
current Capsule epoch is still 1; after an authority change it fails closed.

The `Idempotency-Key` and request digest make retries value-free and replayable.
The same request returns the canonical target and does not append another
activity event; a stale guard, changed current record, target mutation, or
different request under the same key is rejected. The response contains only
Capsule and target identifiers/digests plus the SourceSnapshot identifier.
Plan remains a separate reviewable Run boundary.

## Capsule configuration Plan

An owner/operator may submit a closed configuration transition:

```http
POST /api/v1/capsules/{capsuleId}/configuration-plans
Idempotency-Key: <opaque-key>
```

The body is exactly `{variablePatch:{set,remove},providerBindings,interfaceBlueprints,expected:{authorityGuard}}`.
`variablePatch` is applied only to the private current InstallConfig; omitted
values are preserved and the route never accepts values from a public redacted
projection. Existing source/snapshot, module, policy, runner, lifecycle,
output, required-interface, runtime, and provenance material is copied into a
sealed immutable successor. Provider bindings and Interface blueprints remain
value-free. The successor insert, ProviderBindingSet replacement, unresolved
Interface-intent retirement, Capsule pointer, and execution-authority epoch
advance share one exact CAS before one review-only Plan is prepared.

Repository-manifest successors accept only exact user-input declarations from
the pinned manifest. Generic OpenTofu successors instead revalidate the stored
variable-contract digest against the successful compatibility declaration for
the exact SourceSnapshot/module and accept only those declared names, basic
types, and default requirements. Neither path infers a latest Snapshot or
silently promotes the other provenance model.

The target InstallConfig id, compatibility evidence ids, and PlanRun id are
deterministic from the authenticated actor, Capsule, idempotency key, request,
and sealed authority evidence. A successor insert and the authority CAS are
preparation, not operation completion: if either committed but its
acknowledgement was lost before the canonical Plan became durable, the retry
finishes the remaining work and returns `201` with `replayed:false`. Once the
canonical Plan exists, a same-key identical retry (including recovery from a
lost Plan acknowledgement) observes that operation and returns `200` with
`replayed:true` and the same durable `planRunId`; it never creates a second Plan
row. A different request conflicts with `409`.

When the worker stops after the authority CAS and before the Plan is saved,
the submitting account can resume the current review from a new session.
`GET /api/v1/capsules/{id}` sets
`installConfigReAdoption.configurationPlanResumable` for that account when
the current sealed successor still matches the execution authority and the
canonical Plan is absent. The same `configuration-plans` POST accepts the
closed body `{resume:{installConfigId,authorityGuard}}`. This operation requires
a current account session and the ordinary app connection-choice authority.
It uses the sealed receipt's identity, verifies current state and original
Workspace management authority, and creates or reads the same review-only
Plan. The resume request needs no original patch or idempotency key.

Lost acknowledgements after successor insertion, CAS, Plan persistence, or
queue dispatch converge on those same identities. At the in-flight-work fence,
only `queued`/`running` Plan or Apply rows block. An already-computed reviewable
Plan is superseded by the execution-authority epoch advance; separate unsafe or
ambiguous runtime evidence still fails closed. Destroyed/disabled Capsules,
in-flight revisions, stale guards, invalid set/remove patches, required/type
violations, and redaction sentinels also fail closed. Public
`PATCH /api/v1/capsule-configs/{id}` and direct
`PUT /api/v1/capsules/{id}/provider-bindings` are retired for every row. They
authenticate and authorize before returning `405` with `Allow: GET`; an
unmarked legacy row grants no compatibility exception. Subsequent
deployment-intent changes must use this Configuration Plan authority or the
dedicated re-adoption operation.

Self-host migration restores configuration through the operator-only
`POST /internal/v1/capsule-configuration-restores`. The closed
request binds the immutable encrypted bundle digest, migration/idempotency key,
target Workspace and Source, exact SourceSnapshot, exact successful/ready
compatibility declaration, complete configuration, and an explicitly empty
ProviderBinding list. It uses the same create-only atomic initial-authority
commit and creates one deterministic review-only Plan. A lost acknowledgement
before the authority/Plan is complete returns the canonical `201` /
`replayed:false` successor result; an ordinary same-key observation returns
`200` / `replayed:true`. Different content under the key or any durable-row
drift fails closed. Public configuration PATCH/ProviderBinding PUT are never
used for restore.

## Operator runtime-secret file capability

An operator-supplied, DB-owned per-Capsule runtime-binding profile may declare
one opaque runtime-secret file. The stock hosted Worker composes no
application-specific InstallConfig or runtime-secret profile. The declaration
is value-free and product-neutral: it names the exact random values or RSA key
pairs, environment variable, file name, and `0600` mode. It is not a bulk secret
registry, a repository-manifest capability, or authority to select a provider,
resource, deployment, or lifecycle.

Generated material is sealed in the host secret boundary, keyed to the Capsule
and exact profile, and is absent from `ProviderConnection`, public InstallConfig
projections, state, Outputs, Run/audit records, diagnostics, and logs. The same
Capsule and unchanged profile reopen the same sealed material across
InstallConfig replacement; a profile-digest change is a fence, not an implicit
rotation.

Only a successful `post_apply` runner activation may receive the material. The
runner writes the exactly declared JSON file, exports only its declared path
environment variable, and uses a temporary directory with mode `0700` and file
mode `0600`. The file is removed with fail-closed cleanup; a truncate, fsync,
unlink, or directory-removal failure fails cleanup rather than silently
retaining an active runner file.

Provider destroy commits first. The terminal Capsule transition then records a
value-free `runtime_secret.retirement.pending` intent and attempts sealed-blob
retirement. Success appends `runtime_secret.retirement.completed`; a failed
attempt remains durable and never replays provider destroy. Scheduled repair
scans this retirement outbox independently of the active Workspace catalog,
so archived Workspaces and rows beyond the active prefix are included. Deferred
attempt timestamps are rotated into oldest-attempt-first bounded scans on later
sweeps, providing eventual coverage without a second lifecycle ledger.

## Run-scoped provider sensitive inputs

An installed CredentialRecipe auth mode may declare that its provider reads
run-scoped sensitive inputs: a plan-stable nonce plus an Apply-only sensitive
`map(string)`, named by two provider-block arguments. The installed recipe is
the authority for this protocol. It carries no sensitive material and cannot
change the manifest-gated input names.

`takosumi.provider-runtime-inputs/v2` adds a `target` with the provider
`argument` and the child `moduleOutput` that supplies its target identity.
The generated root renders a direct child-module output reference. The output
must be known when OpenTofu configures the provider, including on Destroy, so
it can depend on module inputs and pure computations. Provider-created URLs
and other outputs that depend on the same provider cannot serve as the target.
Apply uses the reviewed root. Destroy uses the same target reference and omits
the private map.

The declaration also carries the lowest exact version in the provider major that
accepts the declared arguments. A different major may remove the protocol entirely.
The wiring is attached only when the Capsule's resolved requirement for that
provider instance pins an exact version in the declared major, at or above the
floor. An older version, a different major, a range, or no declared version leaves
the path inert and records a value-free plan warning naming the release line. It never
fails a Capsule, because a Capsule that needs no run-scoped sensitive inputs must
still plan.

For a stable major, the declaration covers exact stable releases at or above the
floor in that major. Major-zero and prerelease APIs have no inferred compatible
successor here: only the declared exact release is accepted. Build metadata is
ignored; malformed SemVer is unproven, and numeric identifiers are compared
without floating-point rounding.

The deliverable name set is the Capsule's manifest-gated runtime binding
profile: every binding-delivered sensitive value the manifest requests for the
Worker. That is its `generatedSecrets[].binding` entries, plus the four
`oidcClient` binding names whenever the profile also delivers `identity.oidc` by
bindings. Both the Worker's Host and the provider require the delivered map to
equal the Worker Version's declared sensitive names exactly, so a partial map is
refused before any Host mutation — a name set that carried only the generated
secrets would make an OIDC-requesting Capsule unappliable rather than
under-configured.

Which lane mints the generated-secret values depends on the host. Without a host
derivation they are fresh randomness sealed once per Capsule in the host secret
boundary, under an AAD that pins the owner and the value-free profile digest,
and reopened for every later Run. A host that ALSO materializes the same profile
through its private runtime-binding lane injects that derivation instead; nothing
is then sealed, because the values are a pure function of the host key and the
profile and both lanes necessarily mint the same bytes. Sealing one lane's first
generation would let the other drift away from it with no drift signal. A
derived value depends only on the host key and that binding's own derivation
parts (Workspace, Capsule and binding name, plus the InstallConfig id under the
v1 profile contract), so adding or removing another binding moves no derived
value and there is nothing to carry. A change of those parts themselves — a v1
profile recompiled as v2, a new InstallConfig id under v1, or a change of the
Capsule's Workspace identity — does move every derived value.

The OIDC values have no such lane and are never sealed or minted here. An OIDC
client is one registration under the Capsule's Accounts authority — the same
public client the private runtime-binding lane registers, derived from the same
host key — so the host injects that authority as a port and Core carries only
what it returns: the issuer origin, the derived client id, the pairwise owner
subject, and the redirect URI. Minting a second client, or sealing a copy of the
first, would put two identities under one Capsule. The port also answers a
value-free generation identity, which is folded into the nonce so a moved
registration rotates it exactly like re-sealed material. A profile that declares
OIDC bindings and a host with no such port fail closed.

A profile change — the Capsule's manifest adds, removes or renames a generated
secret, changes its profile contract, or changes its OIDC grant — seals a new
generation that carries the previous one's values forward, and no value is
discarded by it. A binding whose name and shape (`bytes` and `encoding`) are
unchanged keeps its exact value. A binding the profile no longer declares (or
declares in another shape) is retained: it stays in the sealed generation, is
never delivered, and comes back unchanged when a later profile declares the same
binding in the same shape again. Only a binding the row has never held in that
shape receives fresh randomness, so renaming a binding gives the new name a new
value — renaming `ENCRYPTION_KEY` is a rotation of that key — while the old
name's value stays retained. Renaming is the only way to rotate one generated
value until an explicit operator rotation exists. Retained values leave the row
only when the Capsule's runtime-input material is retired after destroy
(including the destroy an uninstall schedules), or oldest first once more than
16 are retained. A profile that declares no generated secret at
all (an OIDC-only profile) leaves the row untouched, which retains every value
in it the same way. A workload has usually encrypted data under these values, so
minting over them would be silent data loss; retaining them also means a profile
that moves and moves back — at Plan alone, or between Plan and Apply — never
leaves the workload holding a value the row has lost.

The previous generation is opened under its own stored AAD, and only after the
same owner fence (owner reference, Workspace, partition, scheme) passes and that
AAD is byte-for-byte the canonical AAD for the same owner and Capsule; the new
generation is sealed under the current AAD. It replaces the previous row by an
atomic compare-and-replace on the exact row that was opened, so no moment exists
with neither generation stored, a failure before the replace commits leaves the
previous generation intact, and a concurrent re-seal adopts the winner's row
instead of overwriting it. The same path carries values across a later change of
the AAD's own shape. Re-sealing rotates the nonce, which is exactly the
replacement semantics a provider expects from rotated material. Each committed
re-seal emits the value-free operator event
`deploy_control.runtime_input_generation_resealed`, naming the bindings that
were carried, restored, minted, newly retained and evicted. A generation that
retains nothing and holds only 32-byte hex values keeps the original bare
`binding -> value` document; one that retains a value uses a versioned envelope
that an earlier release cannot read. A rollback past this behavior fails that
Capsule's Apply closed only while its profile is unchanged. An earlier release
treats any AAD mismatch by deleting the row and regenerating every value, so on
the next profile change it discards the carried and retained values alike. The
same happens if an earlier release handles that Plan during a mixed-version
rollout. Neither a rollback nor a mixed-version deployment may run while a
profile change is pending.

A previous generation that cannot be carried forward — it does not open (a
changed or missing key, a damaged row), its stored AAD is not the canonical one
for this owner and Capsule, or its document is not one this lane wrote — is
refused, not replaced. Plan and Apply of the live Capsule fail with
`failed_precondition` / `runtime_inputs_previous_generation_unreadable`; the
message names the Capsule and the failure class, never a value or anything about
the key. Whether the row was sealed under the active key version is recorded
only in the operator event
`deploy_control.runtime_input_previous_generation_unreadable`. Teardown is
unaffected: a destroy plan calls no runtime-input materializer (below), and
retirement after destroy deletes the row without opening it. Recovery is an
explicit operator decision, never an automatic retry: restore the key or the
sealed row and re-plan, or deliberately retire the row and accept fresh values
(see [Run-scoped generated secrets](../operations/secret-rotation.md#run-scoped-generated-secrets)).

The nonce is deterministic per (Workspace, Capsule, profile digest, material
generation, provider instance). It is never random per Run: a provider derives
its apply-idempotency identity from the nonce and that identity forces
replacement, so a per-Run nonce would propose a replacement on every plan and
could deadlock a rename-free resource. `installConfigId` is deliberately not part
of the preimage — a repository re-sync can repoint a Capsule at a
content-identical InstallConfig under a new id, and rotating there would force a
replacement of resources whose content never changed. The material generation is
a digest of the sealed ciphertext (or, on the derived lane, of the derivation
parts), so it moves when and only when the values move.

Exactly one resolved Provider Connection may declare the protocol for a Capsule.
Two declaring instances fail closed, because one manifest-gated value set has no
rule for splitting itself. A Capsule without a generated root also fails closed:
Takosumi owns no provider block there, so it can declare neither the ephemeral
variable nor the two arguments.

A destroy plan wires only a deterministic, value-free nonce literal into the
exact declaring provider instance. Provider teardown reads no sensitive map,
but providers may still validate the nonce during planning before Delete, so
omitting it can make teardown impossible. The destroy nonce is a dedicated-domain
SHA-256 derivation over the immutable Workspace, Capsule, provider instance, and
captured current StateVersion id/null plus generation. It therefore stays stable
from Plan through Apply and across retries against the same state without opening
or creating runtime material. Destroy declares no ephemeral variable, pins no
runtime-input dispatch descriptor, and calls no profile/nonce/value materializer,
which preserves teardown as the recovery path when the Capsule's profile has
drifted. A lifecycle release command likewise mints none: its dispatch has no
generated root and no ephemeral variable, so nothing there could consume a map.

The generated root renders the nonce as a literal and the map as a bare
reference to an ephemeral, sensitive, defaultless `map(string)` root variable in
the reserved `takosumi_runtime_inputs__` namespace. No value enters the generated
root, the plan file, the `tfplan.json` artifact, `runs_inputs`, planned or
committed Outputs, state, Run or audit records, credential-mint evidence, or the
Durable Object's mutation record, which projects only the variable name, the
declared binding names, and one-way value digests.

Plan pins a value-free descriptor — variable, provider instance, nonce, names,
profile digest — into the private run-inputs sidecar. Apply re-derives the nonce
and the name set and fails closed with `runtime_inputs_nonce_changed`,
`runtime_inputs_name_set_changed`, `runtime_inputs_variable_changed`, or
`runtime_inputs_wiring_missing`, so a rotated generation, a moved variable, or a
resolution that no longer declares the protocol forces a re-plan instead of
applying a reviewed root against different material. Every failure is a
precondition on Capsule material and reports its own reason.

The credential broker also checks the saved Plan's exact provider-instance
version against the resolved recipe's release line before opening material.
Saved roots, nonces and descriptors are never rewritten. A retained descriptor
whose provider pin is absent, ambiguous or outside that line fails with
`runtime_inputs_provider_version_unproven` and requires a re-plan.

The runner binds each map to its declared variable and supplies it to OpenTofu
through `-var-file=<pipe>`, at plan (empty) and again at apply (exact). The pipe
is a 0600 FIFO inside a 0700 directory created beside the run workspace: the
runner opens the write end only once OpenTofu holds the read end, writes the body
once, closes, and removes the pipe and its directory immediately. Standard input
is deliberately never used — OpenTofu launches every provider plugin with the
runner's own fd 0, so a var-file body on standard input would be readable by
every plugin in the root, including third-party providers that are not the
declaring instance. `-var` and `TF_VAR_*` are never used either, so no value
reaches the process argv or environment, and no plaintext is ever stored at rest.
The variable has no default, so OpenTofu enforces that a map SET at plan is set
again at apply; it does not enforce the contents, so the provider's own exact
name-set check is the fence on the values themselves. Every value, and its
escaped HCL form, joins the runner's stdout/stderr redaction list, and a value
below that redaction floor is refused at the Core boundary.

The path is completely inert for a Capsule whose resolved Provider Connections
declare nothing: no variable file, no dispatch field, and a byte-identical
generated root.

Known gaps. Takosumi does not extract the module's own `required_sensitive_vars`
from HCL — the compatibility scan reads root variables, outputs, and provider
requirements only — so a Capsule can be wired with a name set the module does not
declare, and the mismatch is caught by the provider at apply rather than at plan.
Rollout is also opt-in per Connection: the protocol descriptor is resolved only
when a Provider Connection is registered, so existing Connections stay completely
inert until they are re-registered.

## Repository-manifest Accounts OIDC capability

Provider runtime-binding remains read-only and has no registration authority.
The Takosumi-owned generic Accounts capability implementation owns final Apply
activation; repository projections select its input/output contract without
adding a second lifecycle owner.

A manifest may attach an explicit generic `identity.oidc` request to a module
already selected from the SourceSnapshot tree scan, only when the same module
declares exactly one paired
`http.endpoint`. Compilation requires exactly one OIDC projection, exactly one
endpoint projection, exact and distinct string-variable targets, a non-empty
unique scope set containing `openid`, and an explicit operator scope allowlist.
The generic default policy bounds that allowlist to `openid`, `profile`,
`email`, `offline_access`, `capsules:read`, and `capsules:write`; a reviewed app
may request a subset. `callbackPath` is a bounded root-relative path and its
exact reviewed value is retained in the projection.

At Plan, the endpoint variable must be the only source value consumed by the
OIDC materializer and must already equal its canonical HTTPS origin. A missing,
empty, non-HTTPS, credential-bearing, path-bearing, query-bearing, fragment-bearing,
or non-canonical value is rejected; neither Cloudflare metadata nor another
provider or hostname supplies a fallback. The materializer derives the public
Capsule-bound client and returns only `accountsUrl`, `issuerUrl`, `clientId`, and
`redirectUri`. Plan and `apply_check` are read-only. Final Apply is the only
registration path; it is idempotent and saves the exact current value-free
`activationDigest`. The digest binds contract
`takosumi.accounts-oidc-activation/v1`, Workspace and Capsule identity,
`executionAuthorityEpoch`, and the full InstallConfig digest. Live-grant
validation requires an exact current match; a legacy null or mismatched digest
is stale/denied without deleting the Apply-repairable client. `updatedAt` is
ordinary audit time only, not activation authority. The registration carries
no client secret in InstallConfig, state, Outputs, or the Run sidecar.

For Capsule authorization-code grants, a validated explicit `workspace_id`
request is saved as the Workspace restriction on the code and inherited by
access tokens and every refresh rotation. Without that request, an independently
resolved legacy Workspace role may still appear in current ID token, UserInfo
and introspection claims; it does not become a stored runtime restriction.
The app-bound runtime therefore uses its current app Link and individual
Principal Binding witness. Existing saved Workspace values remain restrictions:
no old record is reclassified by guessing how it was issued. Workspace-only
clients retain their existing explicit fence. Public claims remain live-grant
projections; they are not substitutes for the authenticated request's saved
constraint or its current app-data authority checks.
For retained control routes, an unconstrained OAuth token enters the existing
Workspace membership intersection only after a current owned-app role/epoch/action
decision and exact token-app/Capsule-partition match. It cannot open an ownership
fallback, a Workspace-wide request or another app, and does not replace membership.

The Accounts schema change is additive and protected, but its promotion order
is substrate-specific. For PostgreSQL, apply migration 043, then migration 044,
before promoting the feature Worker: 043 adds the nullable `activation_digest`
column and its not-yet-validated shape check, while 044 validates that check.
For Cloudflare D1, first verify the exact-v3 ledger/schema closure, then deploy
the v3/v4 feature bridge. The bridge accepts only exact legacy v3 or exact
checksummed v4 and performs no request-time DDL. Retain owner-private backup
and status evidence, complete the bounded pre-ledger backfill, perform the
atomic v4 apply and read-only verify. After the observation window, deploy the
exact-v4-only Worker. A v3-only Worker must never remain live after v4 commits;
the bridge is the compatible rollback floor. Both lanes are forward-only. A
legacy null remains stored for migration compatibility but cannot authorize a
live grant until Apply saves the exact current digest.

No second materialization descriptor or private compatibility branch remains.
Accepted repository provenance and the existing `oidc_client` plus
`public_endpoint` projections are the only materialization authority. This
capability does not change ownership of bulk/operator secrets, generic
ProviderConnections, app infrastructure, or lifecycle.

Apply and Destroy are at-most-once provider dispatches. Before either request
can reach the runner container, the runner Durable Object durably records the
stable semantics of the exact Run/action and immutable source, plan, state,
module, and provider-binding inputs. Signed Run credentials are reverified on
each delivery; their stable authority claims and delivery coordinates are
bound while token bytes, issuance/expiry times, and JTI remain secret and do
not change identity. Opaque credential material is bound by a one-way digest
and is never stored. A matching durable `preparing` record may therefore resume
with a freshly issued equivalent credential, but `dispatched`, `indeterminate`,
or any semantic mismatch never grants another provider dispatch. Completed
state/output readback and adoption through the mutation entry point also
require a freshly verified credential and an exact semantic match against that
pre-existing post-dispatch record. RunOwner can additionally settle a running
Apply or eligible Git Destroy through a private, read-only runner
receipt under the current Run and Capsule lease. It rechecks the retained Plan,
current management and execution admission, and the exact state generation.
The Runner DO records the admitted controller, runner and executor artifact
digests with the dispatch fence before sending the mutation to the Container. Receipt
observation compares the completion evidence with those recorded digests and
the original Run, action, receipt version and fence. A Worker code update can
therefore settle a completed mutation under its original artifacts. Older
dispatch records without the admitted digests still require the completion to
match the current configured artifact digests. Destroy reads only the
committed state and execution evidence. An approved manual replacement also
rechecks the selected Connection against the applied provider account and the
reviewed binding digest before settling. A scheduled Destroy must name the
current uninstall reservation, have its owner's approval, and still pass
requester authorization. Legacy schedule markers without an origin and runs
with lifecycle actions or private files continue through the ordinary mutation
entry point. An R2 target cannot mint its own adoption
authority. A transport failure after
dispatch returns the typed `runner_mutation_indeterminate` outcome. Redelivery
may complete only by adopting the exact immutable state/output target already
written for that Run; without that authoritative readback, it remains
indeterminate. Plan and read-only work may retry without granting mutation
authority. When an Apply or Destroy fails while the Durable Object still holds
only `preparing` authority, the object durably records those semantics as
`not_dispatched` and returns the typed `runner_mutation_not_dispatched`
outcome. They are never dispatched afterwards: every later delivery of the
same mutation, including one from a caller that lost its lease, receives the
same outcome. Only a retryable ambiguous artifact acknowledgement, or a
caller that aborted its own request, releases the preparation so that a
redelivery or a takeover of the same ApplyRun may claim it again. Core records
the typed code as a pre-provider failure, so the Run does not make Capsule runtime
safety `unknown` unless a lifecycle action such as `pre_destroy` already ran.
Core forwards its already-held active Run lease in private
`RunExecutionControl.runLease` to both `post_apply` and `pre_destroy` release
activations. The parent is the current ApplyRun, including the current destroy
ApplyRun for `pre_destroy`; a derived release dispatch ID does not create a claim.
Existing renewal, cancellation, final revalidation and terminal commit ordering
remain unchanged. In the existing qualified stored-service composition, the
Cloudflare release adapter snapshots this original lease into its private
Worker-to-Runner-DO header; neither the Container nor public JSON receives it.
The DO compares the original claim with the actual D1 Apply/destroy-Apply row,
including its Workspace and Capsule, before writing or reusing preparation
authority. It retains its transient reservation across that read. Each check
uses a new first-primary session when D1 sessions are available; bindings without
sessions retain their existing read semantics. The second read follows the
durable dispatched fence's put/sync and precedes the command POST. After that
read, the DO rechecks cancellation and the remaining original absolute deadline,
then reconstructs the request's relative budget without another external await.
A refusal there retains the fence and returns an indeterminate outcome.
Existing terminal replay requires no new active lease;
ordinary composition keeps its previous release wire behavior.
These reads do not atomically couple D1 ownership to DO/Container dispatch:
lease loss after the last read remains possible. The release input carries no
independent environment authority. This does not establish atomic accepted-parent
CAS, durable cleanup/source custody, Financial acceptance or source authorization,
complete commercial measurement, or B2 metering/image activation.
A dispatcher whose host invocation has a hard wall-time limit passes its
deadline through `RunExecutionControl.deadlineAt`; Core forwards it without
interpreting it to Plan, Apply, Destroy, and their release activations. The
Cloudflare runner Durable Object treats it as transport metadata outside
mutation identity. A dispatch left with less than its minimum budget reaches no
container: the object releases any `preparing` authority and answers a
retryable `runner_run_deadline_exceeded`, which Core redelivers as the safe
infrastructure retry `run_deadline_exceeded`. Otherwise every runner command
of the Run stops before the deadline, so a timed-out Apply takes the ordinary
provider-failure path that persists partial state and its completion receipt.
Independently of any deadline, a Plan whose plan JSON cannot be read fails, a
Plan with unknown resource changes (no change list, or one with unreadable
rows; an empty list is known) is never applied automatically, and a Capsule
Plan with unknown resource changes fails when a resource-type, scope, or quota
policy is configured. A deadline stop keeps an Apply's or Destroy's own
failure class as the error of record and adds `run_deadline_exceeded` only as a
warning, so a pre-provider failure stays pre-provider.
A durable `dispatched` record, a failure after dispatch, or container output
never yields this outcome. Mutation-authority,
relay, and container-lifecycle failure logs use only finite classifications and
never include raw messages, stacks, request bodies, or credential material.

The local HTTP runner has a separate private dispatch fence for Apply/Destroy
under a trusted, single-operator local deployment. The operator must set
`TAKOSUMI_RUNNER_MUTATION_CUSTODY_MODE=local-http` on the runner process;
the shared image otherwise uses `cloudflare-do` mode, in which the existing
runner Durable Object owns mutation identity and this private filesystem fence
is neither consulted nor exposed. Unknown modes fail closed. The local adapter
checks the runner's reported mode before any Apply/Destroy workspace preparation;
HTTP callers cannot switch it with a header. Before invoking OpenTofu it
durably claims the exact Run, action, dispatched request digest, and restored
provider-lock marker outside the mutable run workspace. A completed provider
failure records a bounded, value-free typed result and the digest of any
runner-local partial state before the HTTP reply. Before any preparation that
can replace the run workspace, the local adapter reads this exact completion
and durably reserves an absent Run. A concurrent reservation cannot prepare
that workspace; a lost reservation reply stays indeterminate. The first failed
reply uses the same receipt. It checks the state
bytes against the receipt before the existing failed-provider state commit.
Neither a second POST nor a bare state file grants completion authority. A
missing, malformed, unfinished, or mismatched completion remains indeterminate.
For v1, completed success is fenced against re-dispatch but this private
readback does not publish success Outputs. The narrow in-flight v2 exception
below does not repair an already terminal Core Run. The private
HTTP route has no application authentication; isolation of the runner transport
and trust in same-UID source/provider code are operator assumptions, not a
hostile or multi-tenant at-most-once guarantee. The exact request digest also
includes credential bytes: refreshed equivalent credentials can make an
otherwise recoverable failure indeterminate rather than authorizing adoption.

Node startup can also adopt an already authenticated encrypted Apply result
without contacting the Runner or issuing credentials. Its host-only opaque
command binds the exact adapter, Run and state coordinate. Current pinned input,
provider-binding, management and execution-evidence checks precede the normal
lease claim and ledger CAS; missing or mismatched proof cannot fall through to
execution or a new failed Run. Successful results retain local raw-output
confirmation. A typed provider-failed result requires persisted state and the
state-only execution commit, then uses the existing partial-state failure CAS:
same Run failed, next state generation, Capsule error and no new Output.
Neither a heartbeat timeout nor a missing Runner is a failure receipt.

Node startup can settle a stale running Git-backed Capsule Destroy from the
same adapter's authenticated encrypted result. It uses the receipt observer
with settlement-only authority: missing, changed, or ineligible evidence
cannot reach ordinary dispatch. Core allocates the exact state coordinate
and checks the current execution artifacts, Plan, approval, authority,
and leases. Destroy recovers only state and execution evidence, with no new
Output. This path holds when the configured execution artifacts differ
from the saved receipt; it does not infer past dispatch authority from that
receipt. Lifecycle and private-file effects remain outside startup recovery.

The Worker RunOwner uses an explicitly composed, host-only receipt observer for
stale Apply and Git-backed Destroy Runs without lifecycle or private-file effects. Core
allocates the state and raw-output coordinates; the selected Runner object's
completed receipt must authenticate the exact R2 content/length, evidence
reference/digest, outcome, raw-output range and immutable execution
version/fence/operation ID. This private read retains StoredService owner
resolution, does not write the current-state cache or contact a container, and
settles through the same current admission, no-mint environment checks and
lease/CAS as Node receipt adoption.
New completed success receipts also retain the raw Output plaintext digest and
the ciphertext length actually accepted at its immutable reference. Both the
private reader and ordinary completed re-entry require that pair to match the
read bytes. A conditional-write acknowledgement can adopt an older encryption
format for the same digest, so its actual stored length is retained. Historical
receipts without the pair keep their existing guards. No fingerprint is inferred
or backfilled from their current object metadata. An unreadable/malformed authority, changed
admission, elapsed dispatch deadline or invalid completed artifact holds the
original Run without a new failure, credential or mutation. A noncompleted
valid phase (or absent authority) does not grant dispatch: the unchanged normal
DO preparation fence still owns pre-dispatch admission and legacy R2 replay.
Fresh or queued Runs, operator-module Destroy, lifecycle/private-file work
and other configured executors keep their existing paths.

A manual replacement Destroy keeps private digests of its verified bindings,
connection records and credential policy with the prepared Plan inputs. If
the selected replacement Connection was deleted after the Runner committed
the result, Core can settle that exact approved Run using the recorded
digests and the current ownership, policy, bindings and state. Any remaining
connection must match its captured record. A plan without that proof keeps
the live binding check. The digests supply no credentials or dispatch
authority.

The private local HTTP preparation-v2 candidate is opt-in and is not yet the
default advertised runner protocol. It permits an exact byte-identical
Apply/Destroy request to reprepare before the POST dispatch marker only within
the same serving runner process. The process-local gate holds through each
workspace writer (including source extraction); a new attempt cannot take over
until that writer has finished, and the old attempt cannot write after transfer.
The claim binds a random process instance, so an unfinished claim from a
restarted or overlapping runner process remains indeterminate. This is not
cross-process restart recovery, and neither an elapsed TTL, missing state file,
nor changed credential bytes proves a safe takeover. Post-dispatch remains
read-only and never authorizes a second provider POST. The existing exact
failed-provider receipt is still adoptable. In addition, only a still
nonterminal, same in-flight Core Apply/Destroy invocation may recover its own
lost successful POST acknowledgement: its private v2 completion GET must carry
the original reservation attempt and epoch, and the serving Runner must match
the exact Run, action, dispatched request bytes (including credential bytes),
restored provider-lock marker, process instance, current attempt and epoch
against durable claim, dispatch and completion records. The successful
completion persists only digests of a minimal successful result projection,
runner state bytes and Outputs, never raw Outputs or credentials. The same
serving Runner keeps that projection only in a bounded in-memory cache, and
serves it only after durable completion and independent comparison of the
cached projection and current state/output bytes with those digests. The adapter
verifies the returned response, state and Output digests before using its
existing encrypted state artifact and normal Core State/Output commit path
exactly once. A cache miss, torn or mismatched record, missing or mismatched
state, changed credential bytes, restarted Runner or no longer in-flight Core
call remains indeterminate; neither terminal Core repair nor re-dispatch is
permitted. This does not make preparation-v2 the default, change
cloudflare-do custody, or add a public Host API or Form contract.
The Runner cannot independently observe Core terminality: the adapter calls
this success readback only from the catch path of its original POST in the
same invocation, while Core owns the nonterminal guard. The private attempt
header is a custody match, not application authentication.

## Provider-neutral execution

Plain Stack execution accepts any runner-installable OpenTofu/Terraform
provider. The source address, version/checksum, provider configuration, and
module inputs remain in the user's Stack and the explicit `Provider Connection`
/ `CredentialRecipe` / `ProviderBinding` records. The runner receives only the
run-scoped material it is authorized to use.

Generic environment/file declarations are an escape hatch for arbitrary
providers. A guided recipe catalog is descriptive metadata, not an execution
allowlist. Core does not branch on a provider name and does not silently inject
provider credentials.

An installed run-issued CredentialRecipe may opt one declared env value into
renewable delivery by naming its source env and the provider's file-path env.
The descriptor is value-free and pinned with the Provider Connection and Run
credential manifest. Plan/Apply/Destroy obtain each short-lived value through
the same canonical Run, policy, binding, and issuer checks. A renewable recipe
also pins a minimum exact provider version; an older or unproven selected
version fails before runner dispatch. A renewable issuer request must exceed
120 seconds, and actual issued material must have at least 120 seconds left;
an issuer-selected shorter lifetime fails closed rather than starting a Run.
For a platform-extension broker with an existing fixed static Connection, an
optional distinct `renewableConnectionId` pairs with `renewableEnv` to install a
second `broker-renewable` auth mode and fixed Connection. The original `broker`
mode, Connection ID, and its pinned descriptor remain unchanged. A Capsule opts
in only by explicitly selecting the new Connection through its ProviderBinding;
recipe installation alone does not migrate existing bindings. A generic broker
that already declares `renewableEnv` without the second ID retains its existing
single-mode behavior.
Before dispatch, Takosumi requires a
runner image that advertises the refresh capability. While the Run remains
fenced and active, the broker reissues only that binding ahead of expiry and
the runner atomically replaces one private `0600` file; the provider rereads
that path on each request. Plan and Apply have distinct runner refresh owners.

The reference recipe catalog may separately describe a provider's renewable
credential capability for release composition. That descriptive metadata is
not part of an installed CredentialRecipe and does not opt any auth mode into
renewable delivery; only an installed run-issued recipe's explicit descriptor
does so.

The controller checks the same running Run and held Capsule lease immediately
before and after each mint, discarding a value if either check loses; the
runner also requires an active matching claim. The runner never receives
signing authority or a durable refresh token, and renewal never replays an
accepted OpenTofu mutation. A known lost Run fence, expired credential, failed
renewal, or cancel stops delivery and terminates the child under normal
failed/indeterminate state reconciliation. Already-issued bearers retain their
normal short expiry; cross-store checks do not promise instantaneous revocation.
Static credentials and providers without file support retain their existing
env/file behavior.

The existing Workspace-authorized Run logs response includes only typed,
value-free provider mint evidence for that exact Run: connection/provider,
mint time, temporary/TTL-enforced flags, optional expiry/TTL, and issuer. A
`credential.refresh.accepted` Run audit event records the refresh sequence,
connection/provider, prior/new expiry, and acknowledgement time only after the
runner accepts the replacement. Its append is fenced to the active Run owner;
heartbeat and terminal writes preserve the append-only audit trail. Neither
projection carries token/env values, file paths, or the credential manifest
digest.

Secrets are write-only at the control-object boundary. Secret values never
enter Resource specs, Interface documents, Outputs, state, Run logs, audit
payloads, or public discovery. Sensitive OpenTofu values remain in encrypted
provider state and cannot become Interface inputs.

## Interfaces and InterfaceBindings

Every exposed Interface management API requires a configured operator bearer
or a scoped Interface bearer authorizer, including local/development/test and
unspecified environments. Core refuses API-role startup without either port.
The lower-level route composition also returns `503` / `unavailable` before
service access when both are absent, including when a token supplier later
returns no token. Request metadata or an actor header cannot replace this
authentication. Non-API roles that do not mount these routes need no such port.
Hosts may explicitly reject all Interface bearers when the HTTP family is
unused; there is no unauthenticated development fallback. Configured operator
and scoped-actor paths retain their existing Workspace, app and Binding fences.

Interface JSON request limits count incoming bytes, including a UTF-8 BOM,
before decoding or parsing. An oversized declared Content-Length is rejected
before reading; absent or understated lengths still use the endpoint's existing
byte ceiling. The reader cancels at the first chunk that exceeds that ceiling,
does not read later chunks, and returns `413` / `payload_too_large` before the
protected operation. Cancellation failure cannot delay or replace this refusal.
Within the ceiling, ordinary JSON and streaming UTF-8 decoding are preserved.

Interfaces are provider-neutral declarations owned by a Workspace or Capsule.
They use a closed `apiVersion`/`kind`/`metadata`/`spec`/`status` envelope and
carry endpoint and input-resolution metadata, not provider account IDs,
credentials, or native resource IDs. Resource-owned Interface rows are legacy
migration records only.

An InterfaceBinding authorizes one exact Interface revision for a principal and
may issue invocation-scoped credentials through the host's credential
brokerage. The binding does not infer a provider or
schedule a Workspace-wide reconciliation. Runtime handlers fail closed when
the Interface, revision, Workspace, or binding evidence does not match.

### Explicit app-shared data delegation

`oauth2.app-data.v1` is a separate, opt-in Principal Binding delivery. It is
selected by the consumer requirement and an approved active InterfaceLink.
Provider authority must be proven for automatic approval; sharing an internal
Workspace alone cannot auto-approve this delivery. Both creation and provider
review require the approver's current AppAccess to match an explicit provider
ownership row. Approval records a source-owned `appDataAuthority` marker with
exact contract and `providerOwnershipEpoch`, rechecked before persistence.
Existing unmarked approvals never acquire this authority from a new handler. A hand-written Binding or
legacy row without its exact materialized required-Interface Link is insufficient.
The consumer asks for `{ "permission": "object.read", "dataScope": "app-shared.v1" }`.
Ordinary permission-only requests select ordinary `oauth2` and never gain this authority.
`SubjectRef Capsule` and ServiceAccount workload identity are not used by this flow.

The host resolves the exact authenticated request's canonical account, app-bound
client, scopes and pairwise subject. These private values are not HTTP input or
public ActorContext fields. Core reuses its AppAccess resolver and ownership
store, requiring a current owner/member and an explicit active ownership row
(epoch zero is valid). It checks the selected Link, individual Principal Binding,
permission, Interface revision and owner-authoritative resource before and after
the asynchronous issuer. The Accounts composition also validates the source OIDC
client/activation/grant and account existence. Missing ports or authority deny issuance.

The existing opaque, hashed, access-only token lasts at most 60 seconds. Each
UserInfo/introspection call repeats source-grant and mandatory canonical Core
checks, including membership, role, ownership epoch, current Link and Binding,
resource audience and permission. A host extension can narrow this app-data
check but cannot replace it. The personal pairwise `sub` remains distinct from
the shared namespace and from other members' Binding IDs. The private canonical
account is retained for revalidation and never emitted in public claims.

The response identifies `token_use: "interface_app_data"`. Authenticated UserInfo
and introspection include `takosumi.app_data` with the closed contract below:

| Field | Meaning |
| --- | --- |
| `contract` | Exact `takosumi.interface-app-data/v1` |
| `namespace_id` | `appd_` plus a domain-separated SHA-256 of consumer Capsule and provider Interface identity |
| `consumer_capsule_id` | Verified consuming app identity |
| `provider_capsule_id` | Current Interface owner; must match the outer `takosumi.capsule_id` |
| `ownership_epoch` | Current consumer ownership epoch, a non-negative integer |
| `provider_ownership_epoch` | Provider epoch fixed by its app-data approval, checked against the current ownership row |
| `app_role` | Current `owner` or `member` |
| `interface_link_id`, `interface_link_generation` | Exact selected active Link and positive generation |
| `interface_binding_generation` | Positive generation of this person's separate Binding |
| `interface_generation` | Positive generation of the current Interface |

Outer `sub`, exact `aud` and single `scope`, `interface_id`, individual
`interface_binding_id`, and `interface_resolved_revision` remain mandatory.
A receiver obtains current evidence from its pinned trusted issuer over HTTPS,
checks token use, contract, provider/audience/permission and app/namespace pins,
and confines all keys to that verified namespace. An arbitrary JSON object,
namespace digest, Capsule ID, Workspace ID or owner metadata is not authority.
The new profile omits the legacy public Workspace claim. An ordinary Interface
token cannot be upgraded by interpreting its metadata as this contract.

Provider ownership transfer invalidates the approval marker and old tokens.
The provider must give fresh consent through normal Link revocation, selection
and approval before new app-data tokens can be issued. Same provider Interface
identity retains the namespace after that consent.

Namespace identity is stable across consumer ownership transfer: the new owner
inherits the app's existing data; the old epoch's tokens are invalid. A different
provider Interface identity selects a different namespace and needs explicit
data migration/cutover if existing content must move. No existing storage root
or Binding-scoped objects are renamed or migrated by token issuance. Legacy
receivers, including a Binding-isolated storage contract, must reject the new
token use until their owner explicitly adopts this separate data authority.
This producer contract does not itself qualify a Storage/Office receiver or a
live issuer, client registration, provider or deployment.

### Private provenance of an app-bound invocation

The Node composition captures source evidence from the exact Request's successful
Accounts OAuth authentication. M2 currently supports an app-bound OAuth access
token and an exact materialized required-Interface Link. It does not infer a
canonical person from public `sub`, Actor fields, owner metadata or caller JSON.
The internal `takosumi.interface-invocation-source/v1` record binds the canonical
account, credential kind, existing access-token hash, client-local subject,
source app/client/scope/expiry/activation and any existing Workspace/role
restriction. Core adds the current Interface/Binding generations and Link identity
and generation. The hash references the existing Accounts ledger; the parent
bearer is never copied into the child record, public claims or audit.

An M2 access record uses the private `interface-runtime-source-v1` discriminator
and stores its canonical account only inside the private provenance. Its public
profile remains `interface_oauth`, with the same individual `sub`, audience,
permission and Interface/Binding evidence. Missing or malformed private evidence
cannot downgrade this record into a legacy invocation or an account/control
bearer. Stores enforce access-only, unmixed evidence using existing JSON/JSONB
storage; no new schema or refresh token is introduced.

Before and after asynchronous issuance, Accounts rereads the parent by its exact
hash and validates the captured fields, current canonical account and authentication
fence, registered client/activation, and the source's current OIDC grant. The
child lifetime is the shorter of 60 seconds and the parent's remaining whole
seconds; less than one second is refused. UserInfo/introspection repeat the source
and mandatory Core Link/Binding/Interface checks. Custom hooks can narrow these
checks only. The source's existing sign-in policy remains authoritative: M2
does not add a management-role requirement to an A app that permits ordinary
user sign-in. Office B shared-data membership is a separate downstream condition.

Calls without the private capture capability and old records keep their legacy
profile and acquire no M2 proof. In the configured Node producer, failure to
validate an authenticated app-bound source or its required Link refuses issuance;
it never retries as a legacy token. Partial persistence also fails closed.

M2 proves source provenance only. It does not authenticate Office B as a service,
authorize an Agent-to-Office-to-Storage exchange, satisfy Office tool policy, or
change Storage's closed eleven-field app-data profile. A future explicit private
exchange still needs independently authenticated Office service custody and both
current grants; that M1 producer and exchange remain unimplemented here.

## Takoform and external Form Hosts

The Takoform API specification owns the Host API contract and exact identity
grammar. Each Form publisher owns its Form/package definitions and publication
status; each Provider implementation owns its Provider address and releases.
Takosumi uses the Provider sources, versions, and lock checksums selected by the
OpenTofu module. Multiple Providers and aliases use the same Run and credential
mechanisms. Takosumi does not duplicate a Form registry, treat a publisher's
Provider as the API itself, or declare an unpublished contract stable.

For retained historical rows, the old Resource wire-to-FormRef mapping remains
migration data. A historical package example may therefore contain:

```json
{
  "apiVersion": "forms.takoform.com/v1alpha1",
  "kind": "ObjectBucket",
  "definitionVersion": "0.0.0-legacy.1",
  "schemaDigest": "sha256:<exact-schema-digest>",
  "packageDigest": "sha256:<exact-package-digest>"
}
```

Historical package evidence alone does not approve a Form, activate it, create
an Offering, or make a backend available. An external Host must own its own
registry, executable implementation, activation/audience policy, and backend
lifecycle. OSS retains only the bytes and metadata needed to observe, delete,
or migrate old rows safely.

## Retired Resource/Form HTTP surfaces

The old `Resource Shape`, TargetPool, SpacePolicy, Form Registry, and
FormActivation HTTP families are retired. Their authoring writes are retired;
Core does not mount their `/v1` paths, CLI commands, or public
capability/OpenAPI descriptors. Those paths remain unconditional `404` even
when a bearer and retained rows are present.

The forward schema migrations physically retire this embedded Host schema only
when every retired table is empty: PostgreSQL v110 and D1 v66 fail closed when
they find populated rows. Current Takosumi serves no typed Host migration API,
in-process operation, configuration binding, or portable-protocol compatibility
alias. Before crossing that migration, an operator with retained rows must use
the immediate predecessor release or out-of-band database tooling to inventory
and export the rows, record an explicit disposition, and only then retry the
forward migration. The portable Takoform protocol remains an external Host
contract; it does not grant current Takosumi authority over those rows.

## Migration custody

Retained Resource, TargetPool, SpacePolicy, FormRef, package, and other embedded
Host rows are predecessor/out-of-band migration inputs, not current application
records. Their inventory and export must use exact immutable identities,
bounded pages, idempotent evidence, and an isolated backup/restore drill. Any
transition or deletion requires an explicit operator disposition; it must not
infer an identity from `latest`, caller-selected Space, or kind alone. Current
Run, state, and audit records remain part of the supported Stack model and are
not retired by Host-schema migrations v110/v66.

Migration runbooks are historical procedures, not current authoring or release
authority. A passing compatibility test or retained route does not make
Resource Shape, Form Registry, FormActivation, TargetPool, or SpacePolicy a
supported OSS surface.

## Deployment and release

The owning repository/operator deploys each production surface. A task, branch
name, green check, or this document never authorizes production mutation. A
release must bind the reviewed commit and artifact, prove post-conditions,
state reversal/forward-repair, and record failure handling. Takosumi Hosted
deployment and retail readiness are separate from OSS release readiness.
Takoserver or another independent Host/operator owns its own execution,
capacity, provider credentials, deployment, and supply readiness; a Hosted
reseller client does not acquire that authority.

## Conformance reading order

Use this document for the present contract, public reference docs for stable
user behavior, and `docs/operations/` for operator procedures. Treat
`final-plan.md` and other historical notes as superseded records; if they
conflict with this document, Core Spec wins and the conflict is a conformance
gap to be corrected.
