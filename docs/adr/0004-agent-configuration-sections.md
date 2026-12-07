# ADR-0004: An Agent's Configuration Is a Set of Sections

- **Status**: Accepted
- **Date**: 2026-12-07

## Context

Export and import assembled an agent by hand: one function read every table into
one flat object, and two import paths (new agent, overwrite) wrote it back with
their own lists of deletes and inserts. Each new per-agent table had to be added
in three places, the overwrite path deleted and re-created rows (losing channel
credentials, webhook tokens and task run history on the way), and nothing could
compare two configurations or apply one part of a configuration on its own.

Saving versions of an agent, comparing them and restoring one needs the
configuration in parts that can each be read, written, compared and hashed.

## Decision

An agent's configuration is a set of **sections**, kept in a registry
(`packages/engine/src/instances/config-sections/`). Each section owns one part
of the configuration and declares:

- a stable `name`, its key in a bundle;
- the `version` of its data format, with `upgrades` from each older version;
- a Zod `schema` for its data;
- `export(agent, tx)`: its configuration as plain JSON, credentials excluded,
  arrays without meaningful order sorted by natural key;
- `apply(agent, data, tx)`: make the agent's configuration equal the data by
  upserting each entry on its natural key and deleting entries the data lacks.
  State that is not configuration stays on the rows that remain: stored
  credentials, webhook tokens, connected accounts, run history. A stored
  credential is never deleted by an apply;
- `diff(before, after)`: the changes between two versions of its data, by
  natural key.

The built-in sections, in application order, are `settings`, `prompts`,
`skills`, `tools`, `channels`, `skillEnv`, `hooks`, `room`, `eventSources`,
`scheduledTasks`, `mcpServers` and `secrets`. Another module adds a section with
`registerSection` at boot, without editing these.

Export and import are loops over the registry. Exported data passes through one
canonical JSON form (`canonicalize` / `canonicalJson`: sorted keys, no
`undefined`), so the same configuration always gives the same bytes. Importing a
new agent creates an empty agent (identity, tenancy, embedder) and applies every
section to it; overwriting applies them to the existing agent.

Bundle format **2.0** carries the agent's identity (`instance: { slug, name }`)
and a `sections` object keyed by section name, each entry holding its format
`version` and `data`. Identity is not configuration and no section carries it. A
1.0-1.3 bundle is split into the same sections at version 1 and applied the same
way. On import, a section the deployment does not know is skipped with a
warning, and a known section the bundle does not carry is left as it is.

## Consequences

- A per-agent table is carried by exactly one section, or listed with a reason
  as deliberately not carried; `export-coverage.guardrail.test.ts` derives the
  tables and columns from the schema and fails on one nobody decided about.
- Overwriting an agent keeps the credentials, tokens, connected accounts and run
  history of the entries it keeps, instead of re-creating those rows.
- Deletion follows the data: an entry absent from the bundle is removed, except
  a stored credential, which only an operator removes.
- A change to a section's data format raises its version and adds an upgrade
  step; old bundles and saved data keep loading.
- Builds before this one cannot read a 2.0 bundle.
- Entries without a unique key in the database (hooks, event sources and
  definitions, scheduled tasks) are matched by natural key in order of
  appearance, so two entries with the same key are paired positionally.
