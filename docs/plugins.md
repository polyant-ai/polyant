# Plugin System — Serialized Tool Contract

How Polyant loads agent **tools** from independent plugin repos, and how the
engine's own core tools are authored, using one shared contract:
`@polyant-ai/plugin-sdk`.

## Why

Polyant is a **framework-first**, domain-agnostic engine. Domain-specific tools
(a dental CRM's booking flow, an energy CRM's bill check) must NOT live in the
engine. A plugin is an **external git repo** of tools the engine loads, so the
engine stays generic and each deployment composes the tools it needs.

## The contract in one paragraph

A tool file **default-exports** `defineTool({ name, description, parameters, execute })`.
`parameters` is a **static** Zod schema; `defineTool` (in the SDK) serializes it
to **JSON Schema at module load, in the plugin's own realm**. The engine's loader
collects the default export and stores `{ …metadata, inputSchema, execute }` in
its registry. So the only things that cross the tool↔engine boundary are **data**
(a JSON Schema) and a **function** (`execute(input, ctx)`) — never a live Zod
object or a shared stateful singleton. That data boundary is the whole design:
it lets the engine and every plugin resolve their **own** copies of the SDK (and
`zod`, `ai`, …) without breakage — which is what makes out-of-tree dev and
build-time bake-in possible.

## Components

| Unit | Where | Role |
|------|-------|------|
| `@polyant-ai/plugin-sdk` | repo `github.com/polyant-ai/polyant-sdk` | Stateless contract: `defineTool` + types. Consumed as a **public git dependency** by the engine and by every plugin. Ships built (`dist`). |
| Loader | `agents/tools/registry.ts` → `loadAllTools()` | Scans the core tools dir + N plugin roots, imports each `*.tool.ts`, collects `export default`, applies the plugin namespace, owns the registry Map. |
| Discovery | `plugin-system/plugin-roots.ts` + `plugin-manifest.ts` | Resolves plugin roots (`PLUGIN_DIRS` ∪ `src/plugins/*`), reads/validates `plugin.json`, checks the engine version range. |
| `buildTool()` | `registry.ts` | Turns a registered definition into an AI-SDK `Tool`. Serialized path feeds `ai.jsonSchema(inputSchema)` with a recursive missing-key fill (the strict-mode-safe analogue of the old Zod preprocess). |

## Authoring a tool (core or plugin — identical)

```ts
import { defineTool } from "@polyant-ai/plugin-sdk";
import { z } from "zod";

export default defineTool({
  name: "webSearch",
  description: "…",                          // read by the model: one English string
  summary: {                                 // read by people: one text per locale
    "en-US": "Searches the web for up-to-date information.",
    "it-IT": "Cerca sul web informazioni aggiornate.",
  },
  category: "research",
  requiredSecrets: ["tavily_api_key"],
  parameters: z.object({                     // STATIC — must not read ctx
    query: z.string(),
    maxResults: z.number().nullable(),
  }),
  execute: async ({ query, maxResults }, ctx) => {
    const key = ctx.secrets?.tavily_api_key;  // ctx: secrets, audit, state, ai, abortSignal, instanceId…
    // … return a plain result …
  },
});
```

### Asking a model from a tool

A tool that needs a short LLM answer calls `ctx.ai.chat({ system, messages, tier })`,
as a hook does. The engine runs it through its AI gateway on the agent's provider
and keys, as a service call of the turn: it is logged and priced like the turn's
own calls, and `ctx.abortSignal` stops it once nobody waits for the result. The
tool picks a tier (`fast`, `standard`, `heavy`) and the tier picks the model; the
tool never names a provider or a model.
`ctx.apiKeys` is still there for plugins that build their own client, and
`ctx.ai` is absent on engines that predate it, so a plugin that supports older
engines keeps a fallback.

### Writing to an outside system once

`ctx.idempotencyKey` names one call of the tool in one run of a turn: derived
from the run, the model step and the call's index in that step, so it stays the
same if that call is made again for the same run, and differs for every other
call, including the same tool called twice with the same input. A tool that
creates or sends something elsewhere passes it as that system's idempotency key
(an `Idempotency-Key` header, a client reference), and a repeated call is then
recognised there instead of acting twice. It is absent when the tool runs
outside a turn and on engines that predate it.

When a `response_generated` hook asks for the reply again, no tool runs in the
new pass: a call the turn already made gets its recorded result back, and any
other call is answered as not run.

### Text people read and text the model reads

A tool has two audiences. The model reads `description`, the `parameters`
schema and `inputExamples`: they are prompt, so they stay one English string
and never change with the reader's language. People read `summary`, the
sentence the agent's Tools section, the tool picker and the marketplace show
for the tool, and the `label` and `description` of each `requiredSecrets`
field. Each of these takes one text per canonical BCP 47 tag (`en-US`,
`it-IT`), or a plain string that stands for every locale; the panel shows the
reader's tag, else the same language, else English, else the first tag
alphabetically. A tool without `summary` is shown with the first line of its
`description`, and its full description stays one click away in the tool's
panel, marked as the text the agent reads. A hook takes the same `summary`.

`category` is an id, not text. The panel names the ids it knows in every
locale (`crm`, `email`, `calendar`, `files`, `support`, `productivity` and the
built-in ones, listed in `tools-tab-helpers.ts`) and shows any other id
capitalized, so reuse a known id when one fits. `select` `choices` are stored
values and are shown as written.

The SDK validates these fields when the module loads, with the same tag
pattern the engine uses. A `summary` or a localized label needs engine 1.3.0
or later; declare `"engine": ">=1.3.0"` when you use one. Every core tool has
a summary and labels in English and Italian, and
`registered-tools.guardrail.test.ts` fails when one does not.

### Declaring parameters people can understand

Every key in `requiredSecrets` is a field someone fills in the agent's Tools
section, in the panel of the tool that asks for it. Declare it as a spec with a
`label` and a `description` rather than a bare string:

```ts
requiredSecrets: [
  { key: "tavily_api_key", type: "text",
    label: { "en-US": "Tavily API key", "it-IT": "Chiave API Tavily" },
    description: {
      "en-US": "Key of the Tavily account the searches are billed to.",
      "it-IT": "Chiave dell'account Tavily a cui sono addebitate le ricerche.",
    } },
],
```

Both are optional, so a bare string keeps working: the panel then shows the key
humanized as the title and says the author gave no description. Several tools of
one plugin may declare the same key; the field is shown once and names every tool
that asks for it.

`sensitive` decides whether the value is a credential. A `text` field is one by
default; a `select`, or a field declared `sensitive: false` such as a base URL,
is readable: the panel shows its current value, and an agent export carries it
so the imported agent does not ask for it again. A credential is never shown and
travels as its key alone. A key that any tool or hook declares sensitive is a
credential for every one of them.

`ctx.artifacts` is a one-shot handoff between tools in the same conversation of
the same agent. The engine keeps the bytes in Postgres, so a handle put in one
turn can be taken in a later turn, also after a restart. Each
artifact is limited to 10 MB and at most 10 minutes; one conversation holds at
most 20 handles or 25 MB that nothing has taken yet, and the whole store at most
100 MB or 1,000 live handles. `put` throws when a limit is reached. Always
`await` both `put` and `take`: they answer asynchronously.
Persist anything longer-lived through a storage tool such as the
[extra plugin](https://github.com/polyant-ai/polyant-extra-plugin)'s
`extra:fileUpload` instead.

### Schema rules (OpenAI strict-mode compatible — enforced by `strict-mode.test.ts`)
- `.nullable()`, **not** `.optional()` / `.default()` (apply defaults in `execute`).
- No `.transform()` / `.refine()` / `.preprocess()` in `parameters` — move that logic to `execute` and return `{ error }` instead of throwing (see `http-request.tool.ts`).
- No `.url()`/`.email()`/`.uuid()`/`.datetime()` formats — validate strings in `execute`.
- `z.record(z.string(), z.string())` OK; `z.record(z.unknown())` not.

## `plugin.json` (plugin repo root)

```json
{
  "name": "acme-tools", "version": "1.0.0", "engine": ">=1.3.0", "toolsDir": "tools", "namespace": "acme",
  "displayName": { "en-US": "Acme", "it-IT": "Acme" },
  "description": {
    "en-US": "Order status and returns from the Acme back office.",
    "it-IT": "Stato degli ordini e resi dal gestionale Acme."
  }
}
```

`namespace` prefixes every tool name → `acme:checkStatus`. Defaults to
`name`. `displayName` and `description` are optional and only change how the
admin panel presents the plugin: its name in the Origin column and in the tool
picker, and its sentence when the picker is browsed by plugin. Without them the
panel humanizes the namespace. Each is either one text per locale, keyed by a
canonical BCP 47 tag (`en-US`, `it-IT`, `pt-BR`), or a plain string that stands
for every locale. The panel shows the reader's tag, else the same language,
else English, else the first tag alphabetically, so write at least `en-US`.
A locale map needs engine 1.3.0 or later: declare `"engine": ">=1.3.0"` when you
use one, because an older engine rejects the manifest and skips the plugin.
Tool descriptions are read by the model and stay one string. Tools are still enabled one by one; the plugin
is never switched as a whole. A plugin whose `engine` range excludes the running engine version is
skipped with a warning (the deployment continues). Duplicate final names fail the
boot loudly.

### `oauthProviders` (optional) — plugin-contributed OAuth providers

A plugin that ships OAuth tools declares the providers they need under
`oauthProviders`; the engine registers them into its OAuth broker at boot, so no
engine change is needed to add a provider.

```json
{
  "name": "acme-tools", "version": "1.0.0", "engine": ">=0.1.0",
  "oauthProviders": [
    {
      "name": "notion",
      "authorizeUrl": "https://api.notion.com/v1/oauth/authorize",
      "tokenUrl": "https://api.notion.com/v1/oauth/token",
      "scope": "",
      "extraAuthorizeParams": { "owner": "user" },
      "pkce": true
    }
  ]
}
```

A tool then references the provider by name via `ctx.oauth.requireToken("notion")`
and declares its per-instance client credentials with
`oauthRequiredSecrets("notion")` (secrets `notion_oauth_client_id` /
`notion_oauth_client_secret`). `name` is a flat, global key (it flows into the
secret keys, the token vault, and the `/oauth/<name>/callback` route), so it is
not namespaced. Two plugins may declare the same provider only if the definitions
are identical; a same-name divergent definition fails the boot — use distinct
names (e.g. `google-gmail`) for divergent scopes. The `OAuthProviderSpec` type is
exported from the SDK as optional typing for manifests.

### `system` (optional) — what the plugin needs from the image

A plugin that shells out to a binary, links against a system library, or needs an
environment variable pointing at one declares it in the manifest:

```json
{
  "name": "acme-tools", "version": "1.0.0", "engine": ">=0.1.0",
  "system": {
    "apk": ["chromium", "nss"],
    "npmGlobal": [],
    "env": { "PUPPETEER_EXECUTABLE_PATH": "/usr/bin/chromium-browser" }
  }
}
```

This is read at BUILD time, not at runtime: the engine cannot install anything
into a running container, and a plugin whose binary is missing must fail on the
tool call rather than refuse to boot and take every other tool down with it.

`Dockerfile.engine` collects the blocks of every plugin in the build and installs
the union in the runtime stage; the entrypoint sources the collected env, because
the variable *names* are not known when the Dockerfile is written. The same env
also applies to the plugin's own build step, or an `npm install` would fetch a
private copy of a binary the image already provides. The engine installs no tool
binaries of its own, so an image built without a plugin does not carry what that
plugin needs.

A declared variable is a default: it applies only when the container
environment does not set it, so a value the operator sets — even an empty one —
always wins over the plugin's. Two plugins declaring the same variable with
different values fail the build rather than letting one win silently. Package names must be plain enough to
survive an argument list; beyond that there is no allowlist — including a plugin
in a build is already the decision to trust it.

## Loading a plugin — dev

The loader resolves roots from two sources (env wins de-dup):
1. `PLUGIN_DIRS` — comma-separated absolute paths (env, `config.plugins.dirs`).
2. Convention dir — every subdir of `packages/engine/src/plugins/*` with a `plugin.json` (gitignored — see `packages/engine/.gitignore`).

**Module-resolution constraint (important):** `tsx`/Node resolve a file's imports
from the file's **real on-disk location**. So a plugin file must be able to
resolve its deps (`@polyant-ai/plugin-sdk`, `zod`, `ai`, …) by walking up from
where it lives. Two working setups:

- **Out-of-tree (point at your repo):** the plugin repo has its **own**
  `node_modules` (`npm install` there, with the SDK as a git dep). Then
  `PLUGIN_DIRS=/abs/path/to/plugin pnpm run dev` loads it. No hot-reload for files
  outside the engine tree → restart after edits.
- **In-tree copy/clone:** put the plugin as a **real dir** under
  `packages/engine/src/plugins/<name>` (it resolves the monorepo's `node_modules`);
  `tsx watch` hot-reloads. Do **not** symlink — `tsx` resolves the symlink's
  realpath (the external repo) and fails to find the monorepo deps.

## Loading a plugin — build-time

Drop each plugin into `packages/engine/src/plugins/<name>` (gitignored) before
building the image. The `plugins` stage of `Dockerfile.engine` installs each
plugin's own dependencies, compiles its TypeScript in place and copies the result
to `dist/plugins/<name>`, where the loader scans it at boot; the plugin keeps its
own `node_modules`, so its imports resolve by walk-up rather than from the
engine's tree. The same stage collects the `system` blocks described above.

## The SDK as a git dependency

Both the engine and every plugin reference the SDK by pinned tag:
```
"@polyant-ai/plugin-sdk": "github:polyant-ai/polyant-sdk#v1.9.0"
```
`npm install` clones it and runs its `prepare` (build) → `dist`. The SDK's version
is the compatibility contract; bump it deliberately and update the ref.

## Converting a legacy tool to the serialized contract

`registerTool({ create: (ctx) => ({ parameters, execute }) })` →
`export default defineTool({ parameters, execute: (input, ctx) })`:
1. Import `defineTool` from `@polyant-ai/plugin-sdk` (drop `registerTool`).
2. Hoist `parameters` out of `create` to a top-level property.
3. Drop the `create` wrapper; `execute` gains `ctx` as its 2nd parameter.
4. Move any live-schema logic (`.transform`/`.preprocess`) into `execute`.
5. In the tool's test: side-effect import → default import; `requiredSecrets`
   assertions become the normalized specs; ex-`inputSchema.parse` tests call
   `execute` directly.

**Legacy path status:** the `registerTool` / `create`-factory shape **no longer
loads**. `importRoot` (`registry.ts`) recognizes only a default export carrying
`inputSchema` — the `defineTool` shape — and skips anything else with a
`console.warn`. A tool left on the old shape is absent from the registry, from the
`tools` table and from the panel, with a boot-log warning as the only symptom: no
build error, no failing test. There is no compatibility path left; convert it with
the steps above.

## Reference
- SDK repo + authoring guide: `github.com/polyant-ai/polyant-sdk` (its `README.md`).
- Authoring skill: `.claude/skills/plugin-authoring/SKILL.md`.
