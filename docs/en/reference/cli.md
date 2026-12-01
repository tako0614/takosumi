# CLI

The Takosumi CLI lets you script things you can also do in the dashboard. You
normally add services in the dashboard (from the Store or a Git URL), and use
the CLI afterwards to check on them (`takosumi status`, `takosumi logs`) and to
manage API keys and connections.

```bash
export TAKOSUMI_DEPLOY_CONTROL_URL=https://takosumi.example.com
export TAKOSUMI_DEPLOY_CONTROL_TOKEN=<bearer>

takosumi status <run-id>
takosumi logs   <run-id>
```

Set `TAKOSUMI_DEPLOY_CONTROL_URL` to the origin where you sign in to the dashboard;
for the Takosumi hosted service it is `https://app.takosumi.com`. Create the API
key for `TAKOSUMI_DEPLOY_CONTROL_TOKEN` as described in
[Creating a token](#creating-a-token) below.

`status` and `logs` wait up to 30 seconds for the response, including its body. If the read times out, run the same command to read the same Run again.

The CLI does not run OpenTofu itself. A runner does the plan and apply, and cloud
credentials reach it only while a Run executes (see
[Credentials](../concepts/credentials.md)). The link format that opens the add
screen from a Git URL is in
[Sources and Capsules](../concepts/sources.md#the-screen-and-links-from-outside).
Sending local files with `takosumi deploy` / `takosumi plan` is retired.

Use `apps list` to find the app ID for update, history, and uninstall commands. The CLI waits up to 120 seconds for the full list, including every page and any legacy fallback. Use `--timeout-ms <1..120000>` to shorten the wait. If it times out, the CLI exits with an error and prints no partial list. Run the same command again once the connection recovers.

## Retain the first install attempt key

`apps install --git <url>` is a helper that submits a first install attempt. It does not complete Plan, approval, or Apply.
Before sending, the CLI writes one JSON line to stderr with `kind: "install_attempt_key"` and `idempotencyKey`.
With `--json`, stdout remains the server response as one object. Printing a key does not prove that the server accepted the request.

```bash
export TAKOSUMI_ACCOUNT_TOKEN='<Accounts PAT with read and write>'
takosumi apps install --git https://git.example.com/team/app.git \
  --ref main --idempotency-key initial-app-01 --url https://takosumi.example.com --json
```

Omitting `--idempotency-key` generates a key. Retain the printed key together with the selected target, account, Git URL, ref, path, names, and environment.
The CLI reports acceptance after it receives a valid install attempt ID and phase. If the server redirects, the connection drops, the response fails to confirm an attempt, or the CLI receives HTTP 408, 429, or 5xx, rerun the command with the same account, target, request, and printed `--idempotency-key`.
The CLI waits up to 120 seconds for the response, including its body and any legacy fallback. Use `--timeout-ms <1..120000>` to shorten that wait. The deadline ends the CLI's wait and leaves any accepted server-side attempt in place.
With `--idempotency-key=initial=app=01`, the entire value is the attempt key.
With `--workspace`, a complete, recognized route-missing 404 triggers a POST with the same key and request to the old Workspace route.
Before sending to a legacy Workspace, the CLI writes `kind: "install_attempt_legacy_workspace"` and `workspaceId` to stderr. To recover that attempt, replace `--workspace` with `--resume-legacy-workspace <workspaceId>` and use the same printed `--idempotency-key`. This sends the request directly to that Workspace after a server upgrade as well. If an earlier CLI invocation left the route unclear, inspect the apps and install attempts before rerunning the command.
Omit `--workspace` when retrying an attempt sent to the app route. The same route, key, and request return the saved attempt. Changing the request with the same route and key returns 409.
An expired attempt is not replaced by a new one under the same key. Inspect the original attempt and current state before starting with a new key.

## Review and execute an app Git update

`apps update` prepares the requested Git ref through the existing revision coordinator and displays its saved Plan. It never approves or applies it.
Use a personal Accounts PAT with independent `read` and `write` scopes. Without `--token`, these commands use `TAKOSUMI_ACCOUNT_TOKEN`,
never the operator's `TAKOSUMI_DEPLOY_CONTROL_TOKEN`.
Each invocation retains its selected URL and credential; the server checks current authorization on every route.
The CLI rejects redirects on POST requests for update, rollback, Destroy Plan preparation, approval, and Apply. If the response is uncertain, follow the recovery steps for that operation.

```bash
export TAKOSUMI_ACCOUNT_TOKEN='<Accounts PAT with read and write>'
takosumi apps update cap_example --ref release/v2 --idempotency-key update-example-01 \
  --url https://takosumi.example.com --json
```

`--ref` is required. Use `--idempotency-key` to start an update. If the initial
response is lost, retry with the same identity, target, app, ref, and key.
Inline `--ref=release=v2` retains its complete value.

If you have the existing update's `revisionPlanId`, continue with that ID.
The update ID and its eventual `planRunId` are separate.

```bash
takosumi apps update cap_example --ref release/v2 --revision-plan grp_example \
  --url https://takosumi.example.com --json
```

The CLI first reads the existing update and checks the app and ref. It
advances that coordinator when necessary, using current app update
permission. A prepared Plan can be reviewed with reads alone.
If a reconcile conflicts with another caller or its response cannot be confirmed, the CLI reads the same coordinator again. After a transient failure, it makes up to three attempts per read of that coordinator or its Plan within the original timeout. It displays a prepared Plan when the evidence matches and returns `unconfirmed` with the update ID if preparation is still in progress.
`--revision-plan` and `--idempotency-key` are mutually exclusive. A definite
admission rejection returns `refused`, an uncertain outcome for an accepted
update returns `unconfirmed`, and a saved Plan that can no longer be reviewed
returns `plan_not_reviewable`. These outcomes exit 1.

`review_required` is not update completion. Review the app, `planRunId`, ref, source snapshot, Plan digest, change counts, resource actions and policy.
`reviewUrl` opens that saved Plan. Missing counts are `null`, never zero.

## Prepare a rollback to a saved StateVersion

`apps history` lists one page of saved StateVersions for an app. Compare `generation`, `createdAt`, and `createdByRunId`, then choose the `id` you want to restore. This command requires the Accounts personal access token's `read` scope.

```bash
takosumi apps history cap_example --limit 10 --url https://takosumi.example.com --json
```

If the response includes `nextCursor`, pass it to `--cursor` for the same app to read the next page.
An interrupted read returns `unconfirmed` and exits 1. Run `apps history` again with the same server, Accounts identity, app, and `--cursor` and `--limit` options.

`apps rollback` prepares a Plan for the selected StateVersion ID. It checks that the StateVersion belongs to the app and uses the Accounts personal access token. `review_required` returns the target `stateVersionId` and the saved `planRunId`.

```bash
takosumi apps rollback cap_example --state-version state_example --idempotency-key restore-example-01 \
  --url https://takosumi.example.com --json
```

If reading is interrupted after you receive a `planRunId`, use `--rollback-plan` to read the saved Plan with the same URL, account, app, and StateVersion. The CLI verifies that the Plan belongs to the selected StateVersion. This command only needs an Accounts PAT with `read` scope.

```bash
takosumi apps rollback cap_example --state-version state_example --rollback-plan plan_example \
  --url https://takosumi.example.com --json
```

When reading a saved Plan, the CLI tries the same GET up to three times within the command deadline after a connection interruption or temporary HTTP error. After creation acknowledges a `planRunId`, it also retries only GETs for that same Plan. An access refusal stops the read. If readback remains uncertain, the CLI returns `unconfirmed` and the `planRunId`, which you can pass to the same `--rollback-plan` command.
If the creation response was lost before you received a `planRunId`, retry the creation command with the same URL, account, app, StateVersion, and idempotency key.

## Execute a saved Plan

After reviewing the update or rollback and choosing to execute it, pass the returned Plan ID to a separate command.

```bash
takosumi apps apply cap_example --plan plan_example --yes \
  --url https://takosumi.example.com --json
```

`--yes` confirms this saved Plan. Deletes or unknown counts additionally require `--allow-destroy`.
Pre-execution review is one JSON line on stderr; `--json` writes one final result object on stdout.
The CLI checks the current app, saved Plan and every history page. It observes an existing linked Apply instead of creating another.
Only a parked approval invokes approve, followed by a fresh Plan read before ordinary apply.
The server still checks current identity, app authority, credential kind, epoch, policy, state/Plan guards and apply-once.
A local Plan ID or `--yes` does not grant authority.

A created Apply Run is not completion. Observation lasts up to 120 seconds by default; exit 0 requires that Run to succeed.
`--timeout-ms <1..120000>` selects the observation budget and does not cancel the server Run.
After an uncertain approval or Apply response, separately bounded reads take at most five seconds to inspect the same Plan and linked Apply; no POST is automatically repeated.
If the approval response could not be confirmed and readback confirms the same approved Plan and finds no linked Run, the result includes its `reviewUrl`. Review that Plan and use the same server, account, app and Plan ID with `--yes` when you are ready to execute it. Retain the original `--plan` or `--destroy-plan` option and any other confirmation options.
A state conflict reported by approval or Apply returns `refused` when readback confirms the same Plan, its pre-operation status, and no linked Apply.
Check the app's current state and its history with `apps history` before preparing and reviewing a new Plan.
Ordinary failed, cancelled, and expired Runs exit 1 with `status: failed`.
A saved failed Run with `code: runner_mutation_indeterminate` exits 1 with `status: indeterminate` and `runStatus: failed`.
Inspect the saved Run and reconcile actual state before attempting another operation.
`pending` and `indeterminate` exit 1 and retain the original IDs. Continue with read-only observation (`read` scope):

```bash
takosumi apps apply cap_example --plan plan_example --observe-only \
  --url https://takosumi.example.com --json
```

Observation never approves or creates an Apply. Not finding a linked Apply does not prove the original request had no effect.
`--yes` and `--observe-only` cannot be combined.
Failed, cancelled or expired Runs also need inspection of the saved Run and app state, rather than a blind new Plan.

## Read an uninstall reservation

`apps uninstall <app-id> --yes` sends one reservation request to the selected server. If the connection drops, the server sends a redirect or returns HTTP 408, 429 or 5xx, or the response fails to confirm this app's reservation, use `--status` to read the current reservation with the same server, app and Accounts identity. The read requires an Accounts PAT with `read` access to the app.

```bash
takosumi apps uninstall cap_example --status --url https://takosumi.example.com --json
```

`--status` issues one GET and reports the app state and the saved reservation's ID, phase, request time and scheduled deletion time. `uninstall: null` means there was no visible reservation at the time of the read. The interrupted request's outcome remains unknown.
Both commands wait up to 120 seconds for the response and its body. Use `--timeout-ms <1..120000>` to shorten the wait. The deadline ends the CLI's wait and leaves accepted reservations in place. If the read is interrupted, repeat the same `--status` command.

A blocked reservation appears as `uninstall.blocked: true`. `uninstall.authorizationRejected: true` means the original authorization could not be verified. Review the reservation in the app's management page. If the phase is `scheduled` and cancellation is available, cancel the reservation and schedule it again with current access.

## Review a manual uninstall

When an Apply returns `apply_output_projection_failed`, its saved state is available for manual uninstall. Use `--prepare` when the current connections are usable or the app needs no Provider credentials.

```bash
takosumi apps recover-uninstall cap_example --prepare \
  --url https://takosumi.example.com --json
```

Preparing a manual Destroy Plan requires an Accounts PAT with `read` and `write` for the app. Review the saved Plan before explicitly approving and executing it with the separate `apps apply` command.

### Resume an uninstall with a different Connection

Choose a verified Provider Connection for the original cloud account and pass the original and replacement Connection IDs. To use a new key, register and verify the connection first.
Find the app's assignments on its management page or through `GET /api/v1/capsules/{app-id}/provider-bindings`.
Use an Accounts PAT with `read` and `write` access to the app.

```bash
takosumi apps recover-uninstall cap_example \
  --connections '[{"connectionId":"conn_old","replacementConnectionId":"conn_new"}]' \
  --url https://takosumi.example.com --json
```

The server checks current ownership, the cloud account, and the applied connection settings before preparing a Destroy Plan.
For Cloudflare, you can switch between an API token and OAuth for the same account when the server can preserve how credentials were supplied to the applied run. The selected connection needs permission to read and delete the app's resources.
To restore the original Connection for a binding that used a replacement during a partial Destroy, pass the original ID in both `connectionId` and `replacementConnectionId`.
The server checks the current app owner's verified selection against the saved partial Destroy record.
When a `refused` result includes `connectionRecoveryFailure`, verify the replacement connection for `replacement_unverified`,
check the account and applied connection settings for `bindings_mismatch`, or choose the original authentication method for
`replacement_auth_mode_mismatch`. For `applied_evidence_unavailable`, check the app's applied state and previous Runs.
When the result is `review_required`, inspect what the Plan will remove and its effective `providerConnections`, including replacements carried forward from a previous attempt.
For `plan_pending`, use the returned `planRunId` to read the same Plan again. If `unconfirmed` includes a `reservedPlanRunId`, pass that ID to `--destroy-plan`. A 404 still leaves the save unconfirmed. If no reserved ID is returned, `--current-review` finds the latest manual Destroy Plan if it is pending, reviewable, or failed.
A `failed` result includes the Plan ID and the failure code when available. Whether the earlier request was accepted is still unconfirmed.

After a save timeout, if you can confirm which Plan the timed-out request created and it stays `queued` without starting, the app owner can open its `reviewUrl`. If the Run page offers cancellation, verify the Plan and cancel it. Confirm the cancellation before requesting a new Destroy Plan with `--connections` and reviewing its connections and proposed deletions.

```bash
takosumi apps recover-uninstall cap_example --current-review \
  --url https://takosumi.example.com --json
```

```bash
takosumi apps recover-uninstall cap_example --destroy-plan destroy_plan_example \
  --url https://takosumi.example.com --json
```

Both review commands require the `read` scope. `--destroy-plan` reads a specific Plan.
If the read is temporarily interrupted and returns `unconfirmed`, retry with the same server, account, and app. Pass `--current-review` again or pass the original Plan ID to `--destroy-plan`. These reads never create a Plan, approve it, or execute it.

Execute the exact plan in a separate command after reviewing it.

```bash
takosumi apps apply cap_example --destroy-plan destroy_plan_example --yes \
  --url https://takosumi.example.com --json
```

`--destroy-plan` selects a saved Destroy Plan. When Apply is rejected for connection readiness, credential policy, or one of the replacement checks above,
the CLI returns `refused` with the reason after reading back the same approved Plan and finding no linked Destroy Run.
Replacement checks are reported in `connectionRecoveryFailure`. For a connection issue, select a verified connection for the same cloud account
and use `apps recover-uninstall --connections` to prepare and review a new Destroy Plan.
If the result is uncertain, replace `--yes` with `--observe-only` for the same Plan ID to read its linked Destroy Run.
Use `apps uninstall <app-id> --yes` to schedule a normal uninstall.

## Setting up the CLI

The CLI lives in this repository's `cli/` and runs directly on Bun. It is not yet
distributed through a package manager, so install the dependencies in a checkout and
make `takosumi` callable from there.

```bash
git clone https://github.com/tako0614/takosumi.git
cd takosumi
bun install
alias takosumi="bun $PWD/cli/src/main.ts"
takosumi --help
```

The `takosumi ...` commands on this page and the others assume that alias.
`bun run cli -- <command>` also works, but bun prints the command line it runs, which
leaves any bearer passed to `--token` in your terminal.

## Creating a token

The CLI and the API examples on other pages read their bearer from the
`TAKOSUMI_DEPLOY_CONTROL_TOKEN` environment variable. Normally you put an API
key created in the dashboard in it.

1. In the dashboard, open **Account**, then **CLI & API**.
2. Press **Create key**, choose a name and an expiry (the key stops
   working after it), select both **Read** and **Write** under **Permissions**,
   and press **Create**. The examples on other pages both read and
   change things, and `read` and `write` do not include each other, so with
   **Write** alone the reading examples return `403`. If your environment shows
   a workspace restriction option, leave it unticked for examples that list
   Workspaces or touch other ones.
3. The secret is shown once, when the key is created. Copy it into
   `TAKOSUMI_DEPLOY_CONTROL_TOKEN`.

The server's setting of the same name is the operator's secret, for work that
calls the operator-only API; `takosumi connections` on this page is such work
and needs that secret.

### Creating one from the CLI

If you have an Accounts session bearer (`sess_...`), the CLI can create a key
with the same scopes. It has no Workspace restriction, and it expires only if
you pass `--expires-at`.

```bash
takosumi accounts tokens create \
  --name my-cli \
  --scope read,write \
  --accounts-url "$TAKOSUMI_ACCOUNTS_URL" \
  --token "$TAKOSUMI_ACCOUNTS_SESSION_BEARER"
```

| Option | Meaning |
| --- | --- |
| `--name` | A name for recognizing the token |
| `--scope` | `read` / `write` / `admin` |
| `--expires-at` | Expiration time (ISO 8601) |
| `--accounts-url` | The Accounts URL; the environment variable is `TAKOSUMI_ACCOUNTS_URL` |
| `--token` | **The Accounts session bearer** (`sess_...`). If omitted, `TAKOSUMI_ACCOUNTS_TOKEN` is read, then the legacy `TAKOS_TOKEN`. With none of them, the request is sent without a bearer and Accounts rejects it |
| `--json` | Print JSON |

The `--token` passed to `accounts` commands is an Accounts session bearer, not the
token being issued. This is the one place where the value passed differs from the other
commands.

**The issued token string is returned only once, when it is created.** The list command
shows only metadata such as the name, prefix, scope, and creation time. If you lose the
string, it cannot be recovered; create a new token and revoke the old one.

```bash
takosumi accounts tokens list   --accounts-url "$TAKOSUMI_ACCOUNTS_URL" --token "$SESSION"
takosumi accounts tokens revoke pat_example --accounts-url "$TAKOSUMI_ACCOUNTS_URL" --token "$SESSION"
```

You cannot assign yourself the `admin` scope. Only a token issued by an operator can have it.

## Setting up a self-hosted Accounts plane

These commands are for running Accounts in your own environment. They are unnecessary when
you only need to use an endpoint that is already running. Run a public Accounts plane from
the Cloudflare template or the Bun and PostgreSQL one (see
[Running it yourself](../concepts/self-host.md)).

### Apply the schema

For PostgreSQL:

```bash
takosumi accounts migrate --database-url "$TAKOSUMI_ACCOUNTS_DATABASE_URL"
```

Add `--dry-run` to show what would run without applying it. The database URL can also be
read from `TAKOSUMI_ACCOUNTS_DATABASE_URL`.

Cloudflare D1 schema migration is not a user-facing command: the operator runs it in
the same change window as the release. For your own installation, the procedure is in
[Running it yourself](../self-host/cloudflare.md).

### Seed the initial data

```bash
takosumi accounts seed \
  --issuer https://accounts.example.com \
  --subject tsub_example \
  --client-id example-client \
  --redirect-uri https://app.example.com/callback
```

### Start Accounts for a local check

`takosumi accounts serve` is for checking things locally. It creates a throwaway signing
key every time the process starts, so it cannot serve a public Accounts plane. By default
it listens on `127.0.0.1:8787` and keeps data in memory only.

```bash
takosumi accounts serve --issuer http://localhost:8787
```

With `--database-url`, accounts and sessions are stored in that database; the signing key
still changes on every start.

When using an upstream identity provider or passkeys, also provide options such as
`--upstream-providers` (a JSON array), `--passkey-rp-id`, `--passkey-rp-name`, and
`--passkey-origin`. For a local check that needs only one session, use
`--dev-session-id sess_...`; it works only without `--database-url`. **Do not use this
in production.**

## Platform Readiness Contributions

This is for operators preparing launch-readiness evidence. It adds the extra evidence a hosted
service or another edition requires on top of the OSS baseline. If you only add and use services,
you do not need this section.

::: details Show how contributions are built and validated

`takosumi launch-readiness template` generates the baseline shared by OSS and
Operator. When a hosted service or another edition requires additional
operational evidence, the owner maintains a versioned
`PlatformReadinessContribution` JSON and selects it at template-generation time
with `--contribution-file <path>`.

```bash
takosumi launch-readiness template \
  --contribution-file <owner-controlled-contribution.json> \
  > readiness.private.json

takosumi launch-readiness validate \
  --file readiness.private.json \
  --contribution-file <owner-controlled-contribution.json>
```

The generated `takosumi.platform-readiness@v2` document embeds the
contribution's `id`, `version`, and `capability` plus its additional
requirement/evidence schema. That embedded copy is not authority. `validate`,
`public-summary`, and `public-summary validate` require the owner-controlled
`--contribution-file` again whenever a document selects contributions. The
validator composes the trusted input and fails closed unless the entire embedded
content matches it exactly, without provider-specific code or an external
registry lookup. A different contribution version is never implicitly
treated as the same readiness profile. `validate` never double-interprets a
legacy baseline ID; an explicit `launch-readiness migrate-final-model` updates
it exactly once.

Evidence that can be reused only for a limited time declares its field as
`utc-timestamp` in the evidence schema's `formats` and lists the same field in
`notExpired`. The validator never guesses an expiry from a field name; it compares a
canonical UTC timestamp with the current time only when this schema data is present. An
expired reference is incomplete, and the report's `ready` is false. When several evidence
types across domains and rehearsals must share an identity field, declare the field and
type pairs in `consistentFields` at the top level of the contribution. Each type must
belong to exactly one requirement group in the whole profile, and validation fails if the
values differ. `ready` only means the selected profile's evidence was consistent at
validation time; it grants no GA or open-access decision, deploy or release approval, or
mutation authority.

There is no ad hoc collector DSL. When a contribution assists collection
planning, it may only assign its own evidence types to the existing fixed
classes (`browser-user-e2e`, `external-provider`, `operator-review`,
`live-probe-sync`, `operation-drill`, `release-provenance`) through
`collectionClassHints`. Extension evidence that omits a hint remains valid for
validation but is uncategorized for collection planning.
The `takosumi.platform-readiness-report@v2` validation result also returns the
composed definition's `requiredDomainIds` and `requiredRehearsalStepIds`.
Progress consumers use those arrays instead of OSS-only fixed IDs, so totals and
completed counts remain exact when Operator or hosted-service contributions are present.

:::

## Connections

Provider credential values are read from files and are never printed.

```bash
takosumi connections create \
  --workspace ws_example \
  --provider registry.opentofu.org/example/example \
  --recipe generic-env \
  --auth-mode env \
  --secret-partition provider-credentials \
  --values-file <path-to-credential-env-json>

takosumi connections list --workspace ws_example
takosumi connections test conn_...
takosumi connections revoke conn_...
```

Omitting `--workspace` on creation produces an operator-scoped ProviderConnection, which
by default cannot back a Capsule's provider assignment. A ProviderConnection created from
the CLI names its target provider explicitly with
`--provider`, as a fully-qualified source such as `registry.opentofu.org/example/example`;
the CLI never infers one.

`connections list --workspace <id>` reads all pages of connections in the specified Workspace
using the selected server and deploy-control bearer. Without `--workspace`, `connections list`
shows operator connections. `--timeout-ms <1..120000>` limits the wait for the full list
(default: 120000). The command prints a list only after the read completes.

## Deployment secrets

The selected runtime adapter and operator vault own deployment-secret storage
and application. The Takosumi CLI does not treat Wrangler, one Worker runtime,
or a fixed secret-name manifest as canonical. Register provider credentials as
Provider Connections through `connections`; generate and store platform-service
signing keys and internal bearers outside the repository, then apply them with
the chosen deployment adapter's native secret command.
