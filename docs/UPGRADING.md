# Upgrading Polyant

This guide covers upgrades that need an operator decision. For the full list of
changes see the [changelog](../CHANGELOG.md).

## Upgrading from 1.3.x (unreleased)

### Scheduled tasks during a rolling deploy

Scheduled runs now have a claim of their own (see the changelog). The new
columns are all nullable or have a default, so engines of the previous release
keep working against the migrated database, and a rolling deploy needs no
extra step. While engines of both releases run together, one limit applies:

- **An occurrence can be delivered twice.** An engine of the previous release
  can free a run of the new release (its reaper, or a re-enable of the task) and
  start the task again, and it sends a run's message even after its completion
  found the claim lost. Engines of the new release never send without a fenced
  completion.

To avoid it, deploy outside the hours where tasks with an outbound target fire.
Afterwards, look for runs ended with `lost its claim` in the run log and for
deliveries in `unknown`:

```sql
SELECT id, task_id, status, error FROM scheduled_task_runs
WHERE error LIKE '%lost its claim%' AND started_at > now() - interval '1 day';
SELECT id, task_id, channel, state, chunks_attempted, error FROM scheduled_deliveries
WHERE state = 'unknown';
```

Runs the previous release left `running` are closed as `interrupted (unknown)`
once their lease expires, or after the orphan grace
(`schedulerOrphanGraceMs`) when they have no lease, and are not run again: the
task waits for its next occurrence. A one-shot task has none, so a one-shot
interrupted by the upgrade does not run at all. Find them after the rollout and
run them by hand (Run Now) or give them a new time:

```sql
-- A claim of the previous release may have no run row: start from the task.
SELECT t.id, t.name, r.id AS run_id FROM scheduled_tasks t
LEFT JOIN scheduled_task_runs r ON r.task_id = t.id AND r.status = 'interrupted'
  AND r.error LIKE 'interrupted (unknown): claimed by a previous release%'
WHERE t.schedule->>'type' = 'one-shot' AND t.last_run_status = 'interrupted'
  AND t.last_error LIKE 'interrupted (unknown): claimed by a previous release%';
```

Rolling back to the previous release leaves the deliveries table unread: pending
messages are not sent. Rolling forward again sends those still under 30 minutes
old and drops the older ones as `stale`.

### Database connections for more than one engine process

Each engine process opens up to `POSTGRES_POOL_MAX` connections for its main
pool (default 10), up to `POSTGRES_ANALYTICS_POOL_MAX` for dashboards (default
6), and one more that listens for cache and channel changes: 17 by default.
The defaults are unchanged. Size them so that every process fits in Postgres's
`max_connections` at the same time:

```
processes × (POSTGRES_POOL_MAX + POSTGRES_ANALYTICS_POOL_MAX + 1)
  ≤ max_connections − superuser_reserved_connections − other clients
```

Count `processes` at its peak, which is during a rolling deploy: a platform that
starts the new processes before it stops the old ones runs both for a while, up
to twice the usual number when it replaces them all at once. "Other clients"
are the migration run (one connection), a shell or BI tool, and anything else
on the same server. For example, four processes at the defaults need up to 68
connections, and 136 while all four are being replaced. When the sum does not
fit, lower `POSTGRES_ANALYTICS_POOL_MAX` first (dashboards then wait among
themselves), then `POSTGRES_POOL_MAX`, or put a connection pooler in front of
Postgres.

Connections now close after a minute unused (`POSTGRES_IDLE_TIMEOUT_MS`,
default 60000, 0 keeps them open), so a quiet process holds fewer than its
pools' size. The bound above still applies: a burst opens them all again.

The listening connection uses `LISTEN`/`NOTIFY`, which needs a session that
stays the same from one statement to the next. Point `DATABASE_URL` at
Postgres itself or at a pooler in session mode; a pooler in transaction mode
(PgBouncer's `pool_mode = transaction`, the transaction port of a managed
pooler) drops the notifications, so caches are no longer dropped in the other
processes and a cancel answered by one process does not reach an A2A turn
running in another.

### An engine of the previous release restarting during a rolling deploy

The tool catalog records the release whose boot wrote each row (migration
0135), and the tools a release removed from it (migration 0136,
`tool_removals`). From this release on, an engine that boots with an older
release than the one that wrote a row leaves that row alone, instead of
rewriting it with its older definition or deleting a tool it does not know, and
does not put back a tool a newer release removed.

That protection needs both releases to know it, so it does not cover this
upgrade. Engines of the previous release write the catalog without the lock and
without reading the release on each row. If one of them starts, or restarts,
after an engine of this release has synced the catalog, it rewrites the rows
with its own definitions and deletes the rows of tools only this release has,
unless an agent or a skill uses them. The catalog stays that way until an
engine of this release boots again. The tools an agent runs come from each
engine's own code, so the effect is limited to what the panel lists and to
enabling a tool the old engine deleted, which this release repairs on the
first attempt.

When the rollout has finished and no engine of the previous release is left,
restart one engine of this release (or deploy it again): its boot writes the
catalog back. Later upgrades need no such step.

The same protection applies to a deliberate rollback from a later release to
this one: an engine of this release leaves the rows the later release wrote,
so the panel keeps listing the later release's tool definitions, and it does
not put back a tool the later release removed, even when an agent asks for it.
To make the catalog match the release you rolled back to, delete the rows of
`tool_removals` and set `synced_by_release` to NULL on the tool rows, then
restart one engine:

```sql
DELETE FROM tool_removals;
UPDATE tools SET synced_by_release = NULL;
```

### A Room's halt reply is sent at most once

When a hook halts a Room's turn, the cycle completes the Room's events first
and then sends the canned reply to the Room's outbound channel; it never runs
the hooks or the model again to send it. A send that certainly left nothing
(the channel's adapter is restarting, or on WhatsApp and Telegram a send
refused before its first chunk) is tried again three times in the background,
over about 40 seconds, while the cycle ends and the Room takes its next events.
Three cases lose the reply:

- **The channel stays away past those attempts, or a send fails on Slack (or
  any channel that does not admit each chunk) after the adapter was called.**
  Such a failure is taken as "may have reached the contact" and the reply is
  not sent again, even when it came before anything was posted (opening a
  Slack DM, for example).
- **The process stops between the completion of the events and the send, or
  during the attempts.** The events are completed, so no later cycle sends the
  reply.
- **Another process took the Room before the first attempt.** That attempt is
  refused, and none follows.

A reply suppressed because the contact opted out is not sent either. Look for
`halt reply` in the engine log to find the replies that failed.

### Hooks and a burst of messages on WhatsApp and Telegram

On WhatsApp and Telegram, messages a contact sends in quick succession are
answered together: a message that arrives while the agent is still working on
the previous ones cancels that run and starts a new one with all of them. A run
can no longer be cancelled once it has done something outside the engine,
since running it again would do it twice. A `message_received` hook that comes
from a plugin counts as such a step from this release on, whatever it does: once
it has run, a message that arrives later gets a turn of its own, and the
contact gets two replies where there used to be one. The engine's own hooks
that only write the engine's state (the conversation reset) keep the run
cancellable. If an agent's replies split this way, raise the agent's message
debounce, so the run starts after the contact has finished typing, or move the
hook's work to `response_generated`.

### A2A tasks during a rolling deploy

A2A tasks now live in Postgres (migration 0138), so every engine process
answers for every task and a task survives a restart. Engines of the previous
release keep their tasks in their own memory. During the rollout a task
started on an engine of the previous release is not found when a request for
it (`tasks/get`, `tasks/cancel`, a follow-up message) reaches an engine of this
release, and it is lost when that engine stops. Tasks started on engines of
this release are not visible to engines of the previous one. Callers that
poll or follow up on long A2A tasks may see "task not found" until the rollout
ends; a new message starts a new task.

### The initial admin when several engines start on an empty database

Engines of this release that start together on a database with no users create
one initial admin between them: the seed checks for users and inserts under one
lock. An engine of the previous release does not take that lock. On the very
first start of a new installation that mixes the two releases, both can find no
users: with the same `INITIAL_ADMIN_EMAIL` the previous release's insert fails
and logs an error, and with different values both accounts are created. Start a
new installation with engines of one release; an existing installation already
has users and is not affected.

## Upgrading from 1.1.x to 1.2.0

### Node 24

The engine and the panel now run on Node 24, the active LTS. The published
Docker images carry it, so a deployment that uses them needs nothing. If you
run from source or build your own images, move to Node 24 (`.nvmrc` names it);
Node 22 is no longer tested.

### The images run as a non-root user

The engine and web images now run as the `node` user (uid 1000) and declare a
Docker health check. A deployment that mounts a volume on the engine's
`/app/logs` or `/app/packages/engine/workspaces` must make it writable by that
user, for example with `chown -R 1000:1000` on the volume, or the engine cannot
write its log file or the conversation workspaces.

### Migration 0086 rewrites the conversations table

Conversations now carry their own message counters, which the conversation list
and the analytics read instead of counting messages. Migration 0086 fills them
from history in one pass and adds two indexes, one of them on
`conversation_messages`. Writes to conversations and messages wait while it runs:
on a test database with 2 million messages it took 8 seconds, and it grows with
the size of `conversation_messages`. On a large installation, either schedule the
deploy for a quiet moment or build the index on `conversation_messages`
beforehand without blocking, while 1.1.x is still running — the migration then
skips it:

```sql
CREATE INDEX CONCURRENTLY IF NOT EXISTS "idx_conversation_messages_conversation_created"
  ON "conversation_messages" ("conversation_id", "created_at");
```

The other index, on `conversations`, covers the `last_message_at` column that
the migration itself adds, so it cannot be built ahead on a 1.1.x database. The
migration builds it after the backfill, on the conversations table, which is
far smaller than its messages. If `CREATE INDEX CONCURRENTLY` is interrupted it
leaves an invalid index behind that `IF NOT EXISTS` would still skip: drop it
with `DROP INDEX CONCURRENTLY "idx_conversation_messages_conversation_created"`
and run the statement again.

The counter backfill itself always runs in the migration.

The engine runs pending migrations when its container starts, before it answers
its health check. Each migration commits on its own: a container replaced in the
meantime leaves the migrations it finished applied, and the next one continues
from there. The
container health check's start period is one limit on how long they may take;
behind a load balancer the target group's health check, which starts counting
once the service's health check grace period ends, is usually the shorter one.
For an upgrade with heavy migrations, run them as a one-off task first (see
[Running the migrations without starting the engine](#running-the-migrations-without-starting-the-engine)),
then deploy: the new engine finds nothing left to apply.

### A second, smaller database pool for analytics

Dashboards and other analytics reads now use their own connection pool, so a
heavy aggregate can no longer take the connections a conversation turn is
waiting for. Each engine process therefore opens up to 3 more connections to
Postgres (`POSTGRES_ANALYTICS_POOL_MAX`); check your server's `max_connections`
if it is tight. Statements on that pool stop after 15 seconds
(`POSTGRES_ANALYTICS_STATEMENT_TIMEOUT_MS`). The main pool keeps its 10
connections and is now configurable with `POSTGRES_POOL_MAX`.

### Running the migrations without starting the engine

The engine image migrates and starts in one step: its entrypoint runs
`migrate.js` and then boots the engine. Some of the steps below have to happen
after the schema is current and before the new engine serves anything, so run the
migrations on their own first, with the same environment the engine gets:

```bash
docker run --rm --env-file .env --entrypoint node <engine-image> \
  packages/engine/dist/database/migrate.js
```

It prints `Migrations applied successfully.` and exits; starting the engine
afterwards finds nothing left to apply. On ECS, a `RunTask` override can replace
the command but not the entrypoint, so register a task definition revision whose
container sets `entryPoint` to `["node"]` and `command` to
`["packages/engine/dist/database/migrate.js"]`, and run that once. From source,
`npm run db:migrate` does the same.

### New agents start with Web off and require their API key

An agent's public HTTP endpoints (`/v1/chat/completions` and
`/api/instances/:slug/chat/stream`) now belong to a `web` channel with an enabled
state, managed in the Channels section like Telegram and Slack. Migration `0091`
switches it on for every agent that exists when you upgrade, keeping each agent's
`auth_enabled`, so nothing that works today stops. An agent created afterwards has
Web off and answers 404 on those endpoints until someone enables it.

A new agent also requires its API key: migration `0090` makes `auth_enabled`
default to true, so the agent cannot be reached until a key is saved (the panel
generates one). Enabling Web needs that key unless authentication is turned off
after accepting the risk notice. Existing agents and imported bundles keep their
setting. Scripts that create agents and then call them must save the key and
enable Web (`PUT /api/instances/:slug/channels/web` with
`{"config":{},"enabled":true}`). Exported bundles are now format 1.3 and carry
the Web state; importing an older bundle restores the endpoint switched on. A2A
is unchanged and keeps `a2a_enabled`.

The panel's Playground no longer needs the key or Web: it uses your session and
the new permission `agent.playground:use`, which migration `0092` grants to
every built-in role, viewer included.

### The seeded demo-agent is removed when it was never used

Migration `0091` deletes `demo-agent` only if it has no conversations, memories,
knowledge documents, scheduled tasks or secrets and its row was never updated. If
you used it, it stays, with Web on like any existing agent; check its
authentication setting, which the seed left off. A new database starts with no
agent.

### Telegram and Slack need a public address

Telegram and Slack no longer open a connection out of the engine: their messages
arrive as webhooks, like WhatsApp's. Before upgrading a deployment that runs
either channel:

1. Make sure the engine has a public HTTPS address (`BASE_URL`, or the address in
   Settings → General) and that `/webhooks/*` reaches the engine. The CDK stack
   routes it; a hand-built proxy or load balancer needs the rule, without any
   sign-in in front of it — each webhook authenticates the caller itself. Behind
   a proxy, set `TRUST_PROXY` to the number of hops (the CDK stack sets `1`), so
   that webhook rate limits, which now count each bot separately, see the
   sender's address instead of the proxy's.
2. For each Slack app: switch Socket Mode off, and under Event Subscriptions set
   the Request URL to `<public address>/webhooks/slack/<agent slug>`. The signing
   secret the channel already holds verifies the requests; the app-level token is
   no longer used.
3. Telegram needs nothing by hand: the engine registers its webhook after the
   channel starts, and retries when Telegram is briefly unavailable; a failed
   registration no longer disables the channel. The engine registers only an
   HTTPS address. Telegram keeps undelivered updates for 24 hours, so messages
   sent while the address was unreachable arrive once it is.

### Telegram channels get their own webhook secret

Telegram's webhook secret is random and stored with each channel. Nothing is
done by hand: on the first start after the upgrade, or when a channel is next
enabled, the engine mints the secret, stores it and registers the webhook with
Telegram. Telegram keeps undelivered updates for up to 24 hours, so start the
engine on the new version promptly after the deployment, and check each bot's
`getWebhookInfo` if messages do not arrive.

### LangSmith metadata key renamed

Traces sent to LangSmith carry the conversation id under `conversation_id`
instead of `oa_conversation_id`. Update any dashboard, filter or automation that
reads the old key; earlier traces keep it.

### The createSkill tool is opt-in

The new `createSkill` tool lets an agent add a skill to the shared library and
enable it on itself. No agent, new or existing, has it until an operator enables
it in the agent's tools; enable it only on agents whose users may write skills.

### Management keys are rewritten on first use

Management keys are now verified against a SHA-256 digest instead of bcrypt. A
key created before the upgrade keeps working, and its stored hash is rewritten
to the new form the first time it authenticates. 1.1.x cannot verify a
rewritten hash, so after a rollback the keys used on 1.2.0 have to be issued
again.

### Running more than one engine replica

The engine is built to run as one replica. Several parts of it keep their state
in the process, so with two or more replicas behind a load balancer the
following happen. Run one replica, or accept these effects:

- **Live views miss writes made elsewhere.** Following a conversation live and
  the Playground's activity feed listen to events raised in the process that
  handled the write. A turn answered by another replica appears only on reload.
- **A channel change reaches the other replicas through Postgres.** Saving a
  Telegram, Slack or WhatsApp channel restarts its adapter on the replica that
  handled the request, which then notifies the others (`LISTEN`/`NOTIFY`), and
  they restart theirs. A notification sent while a replica is reconnecting to
  the database is lost: that replica keeps the previous adapter, or none for a
  new channel, until it restarts, and its webhooks answer 404 for a new channel
  or refuse a rotated Telegram token's secret. Restart that replica if a
  channel's deliveries keep failing after a change.
- **Fragments of one message burst can be answered separately.** WhatsApp and
  Telegram messages that arrive close together are merged into one turn per
  process. Fragments that land on different replicas each get their own reply.
- **Rate limits apply per replica.** Each replica counts requests on its own, so
  the effective limit is the configured one times the number of replicas. That
  includes the limit on password checks at sign-in.
- **A replica that loses its database connection serves cached settings until
  they expire.** Each replica caches what it read: role bindings, the Platform
  Admin flag, an agent's settings, API key, prompts, hooks, file storage and
  embedding settings, contact opt-outs and the platform settings. A save drops
  the entry where it was made and announces it to the other replicas through
  Postgres (`LISTEN`/`NOTIFY`), which drop theirs. A replica that reconnects
  drops them all, since it may have missed a change; while disconnected it
  serves its copies until they expire, between 10 seconds and 5 minutes. The
  Web channel switch follows the channel change signal and is dropped on
  reconnection too. Two caches are not announced and reach the other replicas
  only when they expire, within 30 seconds: the Agent Card served over A2A and
  a Room's settings.
- **A reply to a webhook-triggered message can go to the Room.** When a webhook
  trigger writes to a contact who is also a Room's outbound target, the replica
  that ran it keeps that contact's replies out of the Room for a day. A reply
  that reaches another replica goes to the Room.
- **A scheduled task that overruns its deadline can run again while the first
  run is still going.** Each run is claimed in the database, so a task normally
  runs once however many replicas there are. When a run outlasts its run
  deadline, the claim is closed and another replica can start the task again.
  From then on the first run can no longer start a tool or hook, save its turn
  or send its message, but a tool or a request it had already started goes on.
  Give each task a run deadline it does not reach.
- **Workspace files stay on one replica.** `writeFile`, `readFile` and
  `listDirectory` keep a conversation's files on the local disk of the replica
  that ran the turn: a later turn served by another replica does not find them,
  and a deploy loses them. These tools are off unless an agent enables them;
  leave them off on an agent served by several replicas.
- **Tool artifacts need `ARTIFACT_STORE=postgres`.** With the default `memory`
  a handle a tool hands over through `ctx.artifacts` is found only on the
  replica that produced it.

A rolling deploy stops an engine in two steps. Behind a load balancer, the
replica first stops receiving new requests for the load balancer's
deregistration delay (connection draining); only then does it receive
`SIGTERM`. From there the engine gives open requests and the channel turns it
has already acknowledged ten seconds to finish, then closes. Set the
deregistration delay longer than your longest turn, and the platform's stop
timeout above those ten seconds: a turn that outlasts the delay plus the ten
seconds is cut. A stop without draining (a manual stop, a rollback that
replaces the task at once) cuts whatever is still running after the ten
seconds, and a crash or an out-of-memory kill cuts it at once.

### Review agents without a pinned model

The default tiers changed for three providers. The OpenAI `fast`, `standard` and
`heavy` tiers now resolve to `gpt-6-luna`, `gpt-6-sol` and `gpt-6-astra`, the
Bedrock `standard` and `heavy` tiers to Amazon Nova Pro and OpenAI gpt-oss 120B,
and the Anthropic `fast` tier to Claude Haiku 5.5.
Agents with an explicit model stay pinned, but unpinned conversations and
background work change model and price. Review their model settings before
deploying.

Each changed default moves to a different model family. Prices are the 1.2.0
catalog's, in USD per million input / output tokens:

| Provider | Tier | 1.1.x | 1.2.0 |
| --- | --- | --- | --- |
| OpenAI | `fast` | `gpt-4o-mini` ($0.15 / $0.60) | `gpt-6-luna` ($0.10 / $0.50) |
| OpenAI | `standard` | `gpt-4o` ($2.50 / $10) | `gpt-6-sol` ($2 / $10) |
| OpenAI | `heavy` | `o3` ($2 / $8) | `gpt-6-astra` ($10 / $50) |
| Bedrock | `standard` | `eu.anthropic.claude-sonnet-4-6` ($3.30 / $16.50) | `eu.amazon.nova-pro-v1:0` ($1.28 / $5.21) |
| Bedrock | `heavy` | `eu.anthropic.claude-opus-4-8` ($5.50 / $27.50) | `openai.gpt-oss-120b-1:0` ($0.20 / $0.79) |
| Anthropic | `fast` | `claude-haiku-4-5-20251001` ($1 / $5) | `claude-haiku-5-5` ($0.10 / $0.50; 5× on a prompt over 100K tokens) |

What each tier reaches decides who is affected. `standard` answers the turn of
every agent with no model of its own, and the `spawnTask` sub-agents of those
agents; a pinned agent's sub-agents run on its pinned model.
`fast` runs the background jobs (history summaries, memory extraction, prompt
section updates, room compaction) of every agent on the provider, pinned or not.
Nothing in the core engine calls `heavy`; it matters only to code of your own
that asks for it.

On Anthropic only `fast` changed, so every Anthropic agent, pinned or not, runs
its background jobs on Haiku 5.5; thinking is off for those calls.

On Bedrock, Nova Pro does not reason: an unpinned agent with thinking enabled
stops reasoning on its turns and in its sub-agents, with no error. gpt-oss 120B
has no vision and no prompt caching, and it is a plain on-demand model id
rather than an `eu.` inference profile, so whether a region serves it has to be
checked per region (the catalog verified it in eu-south-1 only). On OpenAI, the
GPT-6 models do not take a custom temperature, and `gpt-6-astra` always reasons.

To pin an agent to the model it ran on before, set the model in its settings.
This lists the agents that have none, by provider (no provider means OpenAI):

```sql
SELECT coalesce(provider, 'openai') AS provider,
       count(*) AS agents,
       string_agg(slug, ', ' ORDER BY slug) AS slugs
FROM instances
WHERE model IS NULL
GROUP BY 1
ORDER BY 1;
```

### Install the plugins of extracted tools

The GitHub, Render, HubSpot and Markdown-to-PDF tool families no longer ship in
the core image. If an agent uses one of them, add its plugin to the image before
building (see [Loading a plugin — build-time](plugins.md#loading-a-plugin--build-time)),
or use `PLUGIN_DIRS` in development. Two public repositories carry them, both
installed from source at build time (clone the tag into
`packages/engine/src/plugins/<name>` and rebuild the image; each README gives
the exact commands):

- [polyant-hubspot-plugin](https://github.com/polyant-ai/polyant-hubspot-plugin),
  tag `v1.1.1`: the HubSpot tools (`hubspot:`).
- [polyant-extra-plugin](https://github.com/polyant-ai/polyant-extra-plugin),
  tag `v1.1.0`: `extra:markdownToPdf` and `extra:fileUpload`.

The GitHub and Render tools were removed from the core and no plugin replaces
them.

Plugin tools have namespaced names: `ghIssue`, `ghPR` and `gitCloneRepo` are now
`github:issue`, `github:pr` and `github:cloneRepo`; `renderService` is
`render:renderService`; each `hubspotX` tool is `hubspot:x` (`hubspotContact` is
`hubspot:contact`, `hubspotSendEmail` is `hubspot:sendEmail`); and
`markdownToPdf` is `extra:markdownToPdf`; `fileUpload` is `extra:fileUpload`, in
the same extra plugin. Migrations `0087_rename_extracted_tools` and
`0089_rename_extracted_tools_file_upload` rename the catalog rows in place, so
every agent keeps its enablement and every skill its tool links and its list of
required tools. Until the plugin is installed the agent simply does not get the
tool; once it is, the tool works again with nothing to re-enable. An export bundle from an older version that
names a tool by its old name enables the new one on import.

The integration-specific `verifyDocument` tool was removed without a
replacement. Versions up to 1.3.5 removed it at the first boot, together with
every other tool that no loaded tool or plugin provides, from the agents that
had it enabled. Later versions keep the enablement of a tool the running
release does not provide, so a rollback or an older replica cannot take a tool
away from the agents; the agent simply does not get the tool while it is
missing.

An installation that already booted a version without the extracted tools and
without this migration has lost those enablements: the migration finds no old
rows to rename. Re-enable the tools from each affected agent's Tools tab after
installing the plugins, and update any skill that still names an old tool.

### Attachments stored in the platform bucket

Earlier versions stored attachments in the deployment's bucket
(`PLATFORM_S3_BUCKET`); 1.2.0 reads them only from each agent's own bucket. An
installation that had set `PLATFORM_S3_*` keeps those files where they were and
the conversation view can no longer open them. The keys did not change, so
copying an agent's prefix into its bucket, and turning on **Store attachments**
for that agent (see below), makes them readable again:

```bash
aws s3 sync "s3://<platform bucket>/attachments/<agent slug>/" "s3://<agent bucket>/attachments/<agent slug>/"
```

### Storing attachments is a per-agent choice

Keeping the files users send is a switch on each agent, **Store attachments**,
in a card on the agent's Advanced page that also holds the bucket, region and
access keys. Migration `0088_attachment_storage_opt_in` adds the switch turned
off on every agent. Turned on, an agent stores every inbound attachment under
`attachments/<agent slug>/…` in its bucket, so the conversation view can reopen
it. With it off the model still sees each file in the turn; it just is not kept.
`extra:fileUpload` uses the same bucket and keys.

The bucket is reached only with the agent's own `aws_access_key_id` and
`aws_secret_access_key`, never the deployment's runtime identity such as an ECS
task role. Before upgrading, create an access key that may write, read and
delete under `attachments/` in each bucket an agent should use, and set it on
the agent. Pre-release builds of 1.2.0 that used `s3_use_task_role` store no
attachments until the agent has access keys; set them, then delete that secret.

Deleting a conversation or an agent also deletes the files stored for it, by the
keys recorded on its messages. That needs `s3:DeleteObject` on the
`attachments/` prefix for the agent's credentials; a refused delete is logged
and leaves the files in place, and never blocks the database delete.

### Environment variables that are gone

Each of these was configuration of the PRODUCT wearing the clothes of
configuration of the deployment, or a second name for something the code already
had. Remove them from your environment; none of them needs a replacement value.

| Removed | What to do instead |
| --- | --- |
| `AUTH_MODE` | Nothing. `session` was the only value that booted, and gateway mode is deleted — see [ADR-0001](adr/0001-gateway-authenticated-mode.md). A stack whose CDK config sets `auth:` no longer receives this variable; it was already refused at startup |
| `AWS_REGION` | Set the AWS provider region on each agent (Model section, under Conversation or Embeddings; Settings → AI Provider before 1.2). There is no deployment-wide fallback and no `us-east-1` default: a Bedrock agent with no region configured is now refused with a message naming the setting, on chat as well as on embeddings |
| `DEFAULT_INSTANCE_ID` | Nothing. Every caller already names its agent — the OpenAI-compatible route validates `model` and answers 400 without it — so the fallback could not fire |
| `WORKSPACES_ROOT` | Nothing. The per-conversation sandbox stays under `packages/engine/workspaces`; the variable survives only as a test seam and is no longer documented as deployment configuration |
| `PLATFORM_ADMIN_EMAIL` | Nothing, on an installation that already booted with it: the standing it granted lives in `users.is_platform_admin` and stays. The platform admin is now the account `INITIAL_ADMIN_EMAIL` names, seeded already privileged and made Owner of the default organization on the same boot. The internal `POST /api/auth/credentials/bootstrap-owner` endpoint it needed is gone with it |
| `DEBUG_LLM_PAYLOAD` | Enable debugging on the individual agent instead. The per-agent capture includes the full prompt, messages and tool definitions and stores them for inspection instead of writing sensitive payloads to stdout |
| `LANGSMITH_API_KEY`, `LANGSMITH_PROJECT`, `LANGSMITH_TRACING` | Nothing. They were read by no code at all; tracing is configured per agent |

### Bedrock agents need a region of their own

Until 1.1.x a Bedrock agent with no region of its own used `AWS_REGION`, and
then `us-east-1`. Both fallbacks are gone, so after the upgrade such an agent
fails every chat turn, and every embedding if its knowledge or memory runs on
Bedrock, with an error naming the setting. Before upgrading, list the agents
that use Bedrock for chat or embeddings and hold no region, and set the region
in each one's Model section (Settings → AI Provider before 1.2):

```sql
SELECT i.slug, i.provider, i.embedding_provider
FROM instances i
WHERE (i.provider = 'bedrock' OR i.embedding_provider = 'bedrock')
  AND NOT EXISTS (
    SELECT 1 FROM instance_secrets s
    WHERE s.instance_id = i.id AND s.key = 'aws_provider_region'
  )
ORDER BY i.slug;
```

The region is stored encrypted, so the query can only check that one is set. The same field exists in 1.1.x under Settings → AI Provider, so this can be done on the
running installation.

### Environment variables the panel now answers

Each of these set one value for a whole installation, for a question an
administrator now answers where it belongs: on the agent, on the organization, or
on the installation's own settings page. The shipped defaults did not change, so
an installation that set none of them behaves exactly as before. Remove them from
your environment — a value left there is read by nothing.

| Removed | Where the value lives now |
| --- | --- |
| `DATETIME_TIMEZONE`, `DATETIME_LOCALE` | The agent's Advanced → Behaviour overrides. An agent that declares neither formats dates in the runtime's zone and locale, so a deployment-wide zone is now `TZ` |
| `DEDUP_SIMILARITY_THRESHOLD` | The agent's Advanced → Behaviour overrides; the default is 0.90 |
| `MESSAGE_SOFT_DEBOUNCE_MS`, `MESSAGE_TYPING_DELAY_MS`, `MESSAGE_MAX_RESTARTS` | The agent's Advanced → Behaviour overrides; the defaults are 2000 ms, 1500 ms and 3 |
| `KNOWLEDGE_MAX_DOCS_PER_INSTANCE` | The organization's knowledge-document entitlement; the default is 500 per agent |
| `ANALYTICS_RETENTION_DAYS`, `SSE_MAX_CONNECTIONS_PER_USER` | Settings → General, for a platform admin; the defaults are 90 days and 5 connections |
| `PDF_CONCURRENCY` | The Markdown-to-PDF plugin, which reads it itself and documents it in its own README |

If you deploy with the CDK stack, drop `defaultInstanceId` and `locale` from the
`app` block of your `config.yaml`; `timezone` stays and is passed as `TZ`.

### Set a customised analytics retention before upgrading

`ANALYTICS_RETENTION_DAYS` is no longer read from the moment the new engine
starts, and the first housekeeping run comes about 30 seconds after every start
of the engine. It deletes logs, traces, tool audit records, hook executions,
task runs and completed event backlog older than the installation's retention,
which is 90 days until someone sets it. An installation that kept more than 90
days therefore loses the difference on the first boot, before anyone can open
Settings → General.

If you set `ANALYTICS_RETENTION_DAYS` to more than 90, store the same value in
the database before upgrading. On the 1.1.x database, run the following,
replacing `365` with your value. The table is the one migration `0080` creates,
defined the same way, so the migration finds it and keeps the row:

```sql
CREATE TABLE IF NOT EXISTS "platform_settings" (
  "id" boolean PRIMARY KEY DEFAULT true,
  "analytics_retention_days" integer,
  "sse_max_connections_per_user" integer,
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  "updated_by" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  CONSTRAINT "platform_settings_single_row" CHECK ("id"),
  CONSTRAINT "platform_settings_analytics_retention_days_positive"
    CHECK ("analytics_retention_days" IS NULL OR "analytics_retention_days" > 0),
  CONSTRAINT "platform_settings_sse_max_connections_per_user_positive"
    CHECK ("sse_max_connections_per_user" IS NULL OR "sse_max_connections_per_user" > 0)
);
INSERT INTO "platform_settings" ("id", "analytics_retention_days") VALUES (true, 365)
  ON CONFLICT ("id") DO UPDATE SET "analytics_retention_days" = EXCLUDED."analytics_retention_days";
```

The statements are safe to run twice, and safe on a database that is already
migrated. Alternatively, run the migrations on their own (see above), then
`UPDATE platform_settings SET analytics_retention_days = 365;`, then start the
engine. Settings → General shows the stored value afterwards.

### Dates and cron schedules follow the process time zone

`DATETIME_TIMEZONE` and `DATETIME_LOCALE` are no longer read. The date an agent
sees in its prompt now comes from the agent's own setting in Advanced →
Behaviour overrides, or else from the process: the `TZ` zone and the ICU default locale
(`LANG`/`LC_ALL`, else the system's). An installation that set the two variables
and no per-agent value sees its agents' dates in the process zone and locale
until you either set `TZ` (and the locale) on the engine or set them per agent.

Setting `TZ` has a second effect. A cron task with no time zone of its own runs
in the process zone, so on an engine that used to run in UTC, setting
`TZ=Europe/Rome` moves every such task by the zone's offset: `0 9 * * *` runs at
09:00 Rome time instead of 09:00 UTC. The CDK stack now passes `app.timezone` as
`TZ`, so a CDK deployment makes this change on upgrade. The next run already
scheduled keeps its time; the ones after it are computed in the new zone. This
lists the cron tasks that have no zone:

```sql
SELECT instance_id AS agent, name, schedule->>'expression' AS cron, enabled, next_run_at
FROM scheduled_tasks
WHERE schedule->>'type' = 'cron'
  AND coalesce(schedule->>'timezone', '') = ''
ORDER BY 1, 2;
```

To keep a task on UTC, open it in the agent's Automation → Scheduled section and
save it: the form fills in `UTC` for a task that has no zone. A cron task an
agent creates through `scheduleTask` without a zone is now stored with `UTC`,
the default the tool describes. Leaving `TZ` unset
keeps every such task on the container's zone, UTC in the published image.

### Operational limits move to Settings → General

Seven more variables become rows an administrator edits, with the defaults they
had: `SSE_MAX_CONNECTIONS` (50), `THROTTLE_TTL_MS` (60000), `THROTTLE_LIMIT`
(30), `AGENT_CALL_TIMEOUT_MS` (60000), `MCP_CONNECT_TIMEOUT_MS` (10000),
`SCHEDULER_ORPHAN_GRACE_MS` (900000) and `SCHEDULER_DEFAULT_MAX_RUN_MS`
(1800000). If your deployment set any of them to something other than the
default, set the same number in Settings → General: the new engine does not read
the variable, so the default applies from its first start until you do. To have
the values in place from the start, run the migrations on their own, set the
columns of `platform_settings`, then start the engine.

`THROTTLE_ENABLED` stays an environment variable and keeps its meaning.

### The engine's public address

`BASE_URL` is still read, and still the value a fresh installation boots with;
unset still means `http://localhost:<API_PORT>`. What is new is that
Settings → General can hold a public address, and that one wins where it is
set — so an engine that is announcing the wrong webhook URLs is now a form to
correct rather than a redeploy. Nothing to do on upgrade: with no address
stored, `BASE_URL` is what every URL is built from, exactly as before.

## Upgrading from 1.0.0 to 1.1.0

This release changes authorization, the persisted record of platform-admin
standing, and the frontend URL scheme. Read the whole section before starting:
two of the steps have to happen in a specific order, and one of them logs
everybody out.

### 0. Audit `POSTGRES_SSL` first — it decides whether the deploy connects at all

`POSTGRES_SSL` used to be parsed with a coercion that treated **every** non-empty
value as true: `POSTGRES_SSL=false` switched TLS **on**, the opposite of what it
says. That is fixed — only the literal `"true"` enables TLS now — and the fix
changes behaviour for anyone who was relying on the old reading, before any
migration runs:

- **`POSTGRES_SSL=false` on managed Postgres (Aurora/RDS/Cloud SQL): the deploy
  fails to connect.** TLS was silently on and is now off; `pg_hba` rejects the
  connection with *"no encryption"*. Set `POSTGRES_SSL=true`.
- **`POSTGRES_SSL=1`, `TRUE`, `require`, `yes`: the engine exits at boot.** The
  value is validated against `true`/`false` now, with no fallback. Rewrite it.

Unset is still the same as `false`. Check every environment — this is the one
change in the release that bites before the migrations even start.

### 1. This release is NOT a rolling upgrade — stop, then start

The engine applies migrations at container start (`docker-entrypoint.sh` runs
`migrate.js` and then boots), so migration and code are atomic **per container**
but not across replicas. Two migrations in this release make an overlapping
deploy unsafe:

- **`0071_platform_admin_role_value`** rewrites `users.role` from `superadmin` to
  `platform_admin`. The code that accepts both spellings ships in this release,
  so new code reads old and new data correctly — but an **old** replica still
  running alongside knows only `superadmin`, and it classifies every platform
  admin as an ordinary user. While both versions serve traffic, platform admins
  get intermittent 403s depending on which replica answers.
- **`0073_instance_mcp_servers`** and **`0074_add_a2a_enabled`** add columns the
  new code reads unconditionally. Starting the new code *before* the migration
  fails every agent read with `42703` (undefined column).
- **`0076_drop_users_role`** reconciles `is_platform_admin` from the role column
  one last time and then **drops `users.role`**. An old engine replica names
  `role` in the SELECT and INSERT lists of `listUsers`, `insertUser` and
  `countPlatformAdmins`, so the whole users API fails with `42703` the moment
  the migration lands. An old *web* replica is affected too, and less obviously:
  nothing in the panel reads a role any more, but its Auth.js Drizzle mirror of
  the `users` table still declares the column and selects it on **every** query
  the adapter makes — credential sign-in fails there, not just the Admin
  Console.

Deploy with a **stop-then-start** (or single-replica) strategy so exactly one
version serves traffic at a time. Do not use blue/green or a rolling update with
overlap. The condition is transient — it clears as soon as the last old replica
drains — and no data is lost either way.

### 2. There is no rollback past `0071` or `0076`

Neither migration has a down migration, and between them they leave nothing for
an older image to read. `0071` rewrites `users.role` from `superadmin` to
`platform_admin`, which the 1.0.0 image does not recognise; `0076` then drops the
column outright, so the 1.0.0 image fails with `42703` on every read of the users
table. Re-adding the column by hand produces an empty one that no code writes,
and every account reads as an ordinary user.

The only rollback is restoring the database backup. **Take one before you
start**, and treat everything from `0071` onward as forward-only, `0076`
included.

### 3. Force every user to sign in again

`orgId` is stamped into the session JWT **at sign-in only**. Anyone signed in
across the upgrade keeps a token without that claim and is denied on every
organization-scoped management route for the remaining life of the token (up to
24 hours).

Rotate `AUTH_SECRET` as part of the deploy (or clear the `sessions` table). Every
user gets a login prompt once and a correct token thereafter. This is not
optional — without it the panel appears broken for already-signed-in users.

Platform-admin standing is the exception from here on: it is read from the
database on every request instead of being carried on the token, so promoting or
revoking an account takes effect within the five-minute platform-admin cache
window, with no sign-out. Organization membership still travels on the token and
still needs one.

### 4. Check who can reach what, before you announce the upgrade

Three authorization changes take effect immediately:

- **RBAC is enforced unconditionally.** `AUTHZ_ENFORCE` no longer exists; remove
  it from your environment. If your install previously copied the sample `.env`
  with `AUTHZ_ENFORCE=false`, every permission check was a no-op until now —
  expect denials that were previously silent passes, and verify each role can
  still do its job.
- **`AUTH_MODE=alb-oidc` deployments must switch to `AUTH_MODE=session`.** A
  gateway-forwarded identity carries no organization and holds no role bindings,
  so under enforced RBAC it is denied on every management route with no runtime
  remedy. The engine now **refuses to boot** on `alb-oidc` rather than starting a
  panel that 403s on every call — change the variable before you deploy.
- **Member gained `agent.secret:write`** (migration `0072`). Every existing
  Member can now write provider API keys and channel bot tokens, and export an
  agent's full configuration bundle. Secrets stay write-only through the API
  (reads return key names only), but if that is wider than you want, review your
  Member assignments before upgrading — the migration applies to every
  organization with no opt-out, and there is no down migration: narrowing it
  again means editing the role's permissions by hand.

Users created after RBAC first shipped may hold no organization membership at
all (sign-in no longer provisions one). A platform admin grants it with
`PUT /api/organizations/:orgSlug/members/:userId`, or from the Members page.

**After granting it, that user must sign out and back in.** `orgId` is written
into the session token at sign-in and never refreshed, so a membership added (or
moved to a different organization) mid-session is invisible until the token is
replaced — the user keeps getting 403s from a cross-organization scope mismatch,
and reloading the page does not help. Tokens live 24 hours, so the condition
clears on its own within a day, but tell the person to sign out rather than wait.

### 5. Tell users their bookmarks are gone

Frontend URLs are tenant-scoped now, and the legacy flat paths are **not**
redirected: `/instances`, `/conversations/<id>`, `/playground`, `/members` and
friends return a 404 page, as do stale `?tab=` values on the agent detail page.
The canonical form is
`/organizations/<org>/workspaces/<workspace>/…`. Point people at the
organization dashboard and let them re-bookmark.

### 6. If you automate user creation, move off `role`

`POST /api/users` and `PATCH /api/users/:id` take `isPlatformAdmin: boolean` and
no longer return `role`. `role` is still accepted **on input** for one release,
as a deprecated alias for both legacy spellings (`platform_admin` and
`superadmin`), and is never persisted or echoed back. Any script that reads
`role` off a response is already broken by this release; any script that sends it
has one release to switch.
