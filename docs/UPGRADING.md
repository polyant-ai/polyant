# Upgrading Polyant

This guide covers upgrades that need an operator decision. For the full list of
changes see the [changelog](../CHANGELOG.md).

## Upgrading from 1.4.x to the next release

### The dashboard history is rebuilt after the upgrade

Migration `0152` adds the hourly analytics summaries and `tool_call_events`,
one row per tool call. They are partitioned by month; the nightly cleanup
creates the months ahead and drops the expired ones. After the upgrade the
engine rebuilds the summaries from the existing data, newest day first, in
the background. Until it finishes, the dashboard shows only part of the older
windows. On a history of about 170,000 messages over 90 days the rebuild took
under a minute.

Cost, tokens and response times can be rebuilt only as far back as the raw
analytics data still goes (`analyticsRetentionDays`, 90 days by default).
Conversations, messages and tool calls go back as far as the conversations do.

What the dashboard shows changes slightly:

- A message counts in the hour it was sent, not on the day its conversation
  started.
- A window starts and ends on whole UTC hours.
- Response time percentiles are approximate, within one histogram bucket.
- A tool's timings use the tool name the model sees (`plugin__tool`).
- A tool's timings and success rate come from the tool calls stored in the
  replies, not from the turn traces.
- The comparison between agents counts the conversations started in the
  window, not the conversations with a model call in it.
- A tool call counts in the hour it started, even if the reply was saved later.
- A conversation counts under the channel it had when its hour was summarized.
- Messages removed later (a conversation deleted, a room's history compacted)
  leave the hours not yet summarized (the current and the previous one); the
  hours already summarized keep counting them.

### LangSmith: region and workspace belong to each agent

Migrations `0153` and `0154` add `instances.langsmith_region`, `us` for every
existing agent, and `instances.langsmith_workspace_id`, empty. Agents whose
traces arrive today need nothing. The panel reads both from the agent's LangSmith
key when the Advanced section is opened or the key is changed; the engine needs
to reach the LangSmith API of every region for that check.

`LANGSMITH_ENDPOINT` and `LANGSMITH_WORKSPACE_ID` were never documented settings,
but the LangSmith library read them when they were present; the engine now
ignores them. If your deployment sets them, remove them, open each agent that
traces and save the region and workspace the panel finds.

### Deepgram transcribes voice notes in the EU

Agents that transcribe voice notes with Deepgram now use its EU endpoint, with
the same API key and price. The endpoint has its own concurrency limits and does
not fall back to another region when it is down. Set `DEEPGRAM_REGION=global` to
stay on Deepgram's default endpoint. In both cases the requests opt out of
Deepgram's model training (`mip_opt_out=true`).

### Two unused columns are dropped

Migration `0155` drops `instance_room.eval_interval_minutes` and migration `0156`
drops `conversations.memory_through`. No value the engine used is lost, and 1.4.x
does not name either column. Engines before 1.4.0 name one or the other: from one of
those, stop every engine before upgrading, or upgrade to 1.4.x first.

## Upgrading from 1.3.6 to 1.4.0

### Migrations 0124 to 0135

The engine applies them at start-up, one transaction each, except `0127`, which
builds its index concurrently, outside a transaction.

| Migration | What it does |
| --- | --- |
| `0124` | Adds `event_backlog.attempts`: a Room event is claimed by at most three cycles, then completed as failed |
| `0125` | Adds the table `inbound_deliveries`, the delivery ids of Telegram, Slack and WhatsApp messages, kept an hour |
| `0126` | Adds `tool_audit_logs.hook_run_id`, the hook run that recorded an audit entry |
| `0127` | Builds the partial index `idx_tool_audit_hook_run` on that column, concurrently |
| `0128` | Adds the table `active_triggers`, the routing of a contact's reply to a webhook trigger |
| `0129` | Adds `tools.synced_by_release`, the release whose boot wrote each catalog row |
| `0130` | Adds the table `tool_artifacts`, the bytes behind `ctx.artifacts` handles |
| `0131` | Adds the table `throttle_buckets`, the sign-in and password-change limits |
| `0132` | Adds the table `freed_agent_slugs`, the slugs of deleted agents held for 24 hours |
| `0133` | Adds the table `oauth_refresh_claims`, one row per account while its OAuth token is refreshed |
| `0134` | Deletes `readFile`, `writeFile` and `listDirectory` from the tools catalog, with their agent enablements and skill links, and removes their names from the skill versions that list them as required |
| `0135` | Adds the table `a2a_tasks`, the A2A tasks |

### Inactive agents stop answering

Before this release an agent set to `inactive` stopped only its scheduled tasks:
its channels, web chat, `/v1/chat/completions`, A2A, inbound events and handoffs
kept answering, and its Room kept running cycles. Now an inactive agent takes
no traffic on any of them and its Room waits, with the events already queued
kept until it is activated; deactivating it stops its running channels. Before upgrading, list the agents
that are inactive but still expected to answer, and activate them; the panel
Playground keeps working on an inactive agent, so testing one before going live
is unchanged. Activating an agent starts its enabled channels from their saved
configuration.

### Removed file tools

The `readFile`, `writeFile` and `listDirectory` tools are gone, with the
per-conversation directory they worked in. Migration `0134` takes them away from
the agents that had them enabled and from the skills that required them. Before
upgrading, find the agents and skills that relied on those files and replace
that workflow. The engine image no longer creates
`/app/packages/engine/workspaces`; a volume mounted there can be removed.

### A deleted agent's slug is held for 24 hours

Creating or importing an agent under the slug of an agent deleted less than 24
hours ago answers 409 with the code `agent_slug_quarantined` and the time the
slug becomes free (`reusableAt`). A script that deletes an agent and recreates
it under the same slug must wait, or use another slug. A deleted seed agent
(`default`, `creative`) comes back at boot only once its slug is free.

### A forced password change is enforced by the engine

A user whose password an administrator reset gets 403 with the code
`password_change_required` on every request made with their session (cookie or
`Bearer` session token) until they change it, except the password change itself
(`POST /api/me/password`) and `GET /api/me`. The change now asks for the
current, temporary password as well as the new one. Management API keys and
agent API keys are not affected.

### The OpenAI `heavy` tier moves to `gpt-6.3-astra`

A hook or a tool that asks `ctx.ai` for the `heavy` tier on an OpenAI agent runs
on `gpt-6.3-astra` instead of `gpt-6-astra`. Check that the OpenAI key reaches
it.

### Room cycles no longer get `compact_room_history`

A Room cycle runs in a conversation of its own, and the tool compacted the
conversation of the cycle before it. Room cycles are no longer offered the tool.

### Skill updates keep what they leave out

`PUT /api/skills/:name` keeps the stored description, `requiredEnv` and
`requiredTools` when the request leaves them out. A client that cleared a list
by omitting it must send `[]`.

### The analytics pool opens up to 6 connections

`POSTGRES_ANALYTICS_POOL_MAX` now defaults to 6 instead of 3, so with the main
pool's 10 the engine may hold up to 16 connections to Postgres. On a server
with a tight `max_connections`, set `POSTGRES_ANALYTICS_POOL_MAX=3`, or set
`POSTGRES_IDLE_TIMEOUT_MS` so the engine closes the connections a burst left
unused (see "State kept in the database" below).

### Debug records are no longer deleted by age

`DEBUG_PAYLOAD_RETENTION_DAYS` is gone; remove it from your environment. What
debug mode records stays with its conversation and is deleted with it. What
1.3.6 already deleted cannot be brought back.

### The release version lives in the root manifest

The engine reads its version, which plugins are checked against, from the
repository root `package.json`; the workspace manifests no longer declare one.
The published image carries the root manifest. An image built another way must
copy it too: without it the engine takes its version as 0.0.0 and skips the
plugins whose engine range excludes it.

### Twilio test origin

`TWILIO_API_BASE_URL` sends every Twilio request of the WhatsApp channel to
another origin, path kept. It exists for the end-to-end suite. Leave it unset in
a real deployment: the configured origin receives the channel's Twilio
credentials.

### State kept in the database

Parts of the engine keep their state in Postgres, so it survives a restart and a
replaced container:

- **A channel change applies where it is saved.** Saving a Telegram, Slack or
  WhatsApp channel restarts its adapter in the engine that made the save, and
  the change is announced through a `ChannelChangeTransport` when one is
  registered (none by default). A channel row changed in the database by other
  means is picked up at the next restart: restart the engine if a channel's
  deliveries fail after such a change.
- **Live views follow the engine's own writes.** Following a conversation live
  and the Playground's activity feed listen to events the engine raises as it
  handles each write.
- **Fragments of one message burst are merged in memory.** WhatsApp and
  Telegram messages that arrive close together are merged into one turn.
- **Rate limits are counted in memory, except on credentials.** The password
  check at sign-in and the change of one's own password are counted in Postgres
  instead (table `throttle_buckets`), so their limit holds across a restart.
- **Cached settings expire.** The engine caches role bindings, the Platform
  Admin flag, an agent's settings, API key, prompts, hooks, file storage and
  embedding settings, contact opt-outs and the platform settings. A save through
  the engine drops the entry at once; a change made to the database by other
  means is seen when the copy expires, between 10 seconds and 5 minutes. The
  Web channel switch is dropped by a save of the channel and by a received
  channel change, otherwise within 30 seconds. The Agent Card served
  over A2A expires within 30 seconds.
- **A2A tasks live in Postgres.** Tasks are kept in table `a2a_tasks`, so
  `tasks/get`, `tasks/cancel` and a follow-up message find a task
  after a restart too. A task read after a restart shows its last state without
  the text streamed so far; one left submitted or working when the engine
  stopped is closed as failed when it is first read.
- **A scheduled task that overruns its deadline can run twice.** Each run is
  claimed in the database, so a task normally runs once. When a run outlasts its
  run deadline, the reaper frees the claim and the task can start again while
  the first run is still going. Give each task a run deadline it does not reach.

Run one engine instance against a database. The engine keeps some state in the
process (the in-memory counters, live views and caches above), and it is built and
tested for a single instance.

A rolling deploy stops an engine in two steps. Behind a load balancer, the
engine first stops receiving new requests for the load balancer's
deregistration delay (connection draining); only then does it receive
`SIGTERM`. From there the engine gives open requests and the channel turns it
has already acknowledged `SHUTDOWN_GRACE_MS` (ten seconds by default) to
finish, then closes. Set the deregistration delay longer than your longest turn,
and the platform's stop timeout above that grace: a turn that outlasts the delay
plus the grace is cut. A stop without draining (a manual stop, a rollback that
replaces the task at once) cuts whatever is still running after the grace, and a
crash or an out-of-memory kill cuts it at once.

The engine keeps every connection its pools opened. To stay within the
server's `max_connections`, set `POSTGRES_IDLE_TIMEOUT_MS` so it closes the
connections a burst left unused.

The tools catalog records the release whose boot wrote each row (migration
0129), and an older release leaves the rows a newer one wrote
alone when it restarts during or after a deploy. A release from before
this change does not know the column: while it still restarts, it rewrites the
catalog with its own definitions as before, and the next boot of the newer
release writes them back.

## Upgrading from 1.1.x to 1.2.0

### Node 24

The engine and the panel now run on Node 24, the active LTS. The published
Docker images carry it, so a deployment that uses them needs nothing. If you
run from source or build your own images, move to Node 24 (`.nvmrc` names it);
Node 22 is no longer tested.

### The images run as a non-root user

The engine and web images now run as the `node` user (uid 1000) and declare a
Docker health check. A deployment that mounts a volume on the engine's
`/app/logs` must make it writable by that user, for example with
`chown -R 1000:1000` on the volume, or the engine cannot write its log file.
Up to 1.3.6 the same held for `/app/packages/engine/workspaces`, the
conversation workspaces of the file tools removed in 1.4.0.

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
Postgres (`POSTGRES_ANALYTICS_POOL_MAX`; 6 since 1.4.0); check your server's `max_connections`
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
`pnpm run db:migrate` does the same.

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
release does not provide, so a rollback or an older release cannot take a tool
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
| `WORKSPACES_ROOT` | Nothing. The per-conversation sandbox stayed under `packages/engine/workspaces`, with the variable kept as a test seam; since 1.4.0 the sandbox and the variable are gone with the file tools |
| `PLATFORM_ADMIN_EMAIL` | Nothing, on an installation that already booted with it: the standing it granted lives in `users.is_platform_admin` and stays. The platform admin is now the account `INITIAL_ADMIN_EMAIL` names, seeded already privileged and made Owner of the default organization on the same boot. The internal `POST /api/auth/credentials/bootstrap-owner` endpoint it needed is gone with it |
| `DEBUG_LLM_PAYLOAD` | Enable debugging on the individual agent instead. The per-agent capture includes the full prompt, messages and tool definitions and stores them for inspection instead of writing sensitive payloads to stdout |
| `LANGSMITH_API_KEY`, `LANGSMITH_PROJECT`, `LANGSMITH_TRACING` | Nothing. They were read by no code at all; tracing is configured per agent |
| `DEBUG_PAYLOAD_RETENTION_DAYS` | Nothing (since 1.4.0). Debug records are no longer deleted by age; they stay with their conversation and are deleted with it |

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
but not across containers running side by side. Two migrations in this release make an overlapping
deploy unsafe:

- **`0071_platform_admin_role_value`** rewrites `users.role` from `superadmin` to
  `platform_admin`. The code that accepts both spellings ships in this release,
  so new code reads old and new data correctly — but an **old** container still
  running alongside knows only `superadmin`, and it classifies every platform
  admin as an ordinary user. While both versions serve traffic, platform admins
  get intermittent 403s depending on which container answers.
- **`0073_instance_mcp_servers`** and **`0074_add_a2a_enabled`** add columns the
  new code reads unconditionally. Starting the new code *before* the migration
  fails every agent read with `42703` (undefined column).
- **`0076_drop_users_role`** reconciles `is_platform_admin` from the role column
  one last time and then **drops `users.role`**. An old engine container names
  `role` in the SELECT and INSERT lists of `listUsers`, `insertUser` and
  `countPlatformAdmins`, so the whole users API fails with `42703` the moment
  the migration lands. An old *web* container is affected too, and less obviously:
  nothing in the panel reads a role any more, but its Auth.js Drizzle mirror of
  the `users` table still declares the column and selects it on **every** query
  the adapter makes — credential sign-in fails there, not just the Admin
  Console.

Deploy with a **stop-then-start** (or single-container) strategy so exactly one
version serves traffic at a time. Do not use blue/green or a rolling update with
overlap. The condition is transient — it clears as soon as the last old container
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
