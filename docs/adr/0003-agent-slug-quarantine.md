# ADR-0003: A Deleted Agent's Slug Is Quarantined

- **Status**: Accepted
- **Date**: 2026-12-01

## Context

An agent's slug is unique across the deployment, and much of the engine names an
agent by it: conversation ids, A2A URLs, channel webhooks, caches, scheduled
tasks, and work that is still running when the agent is deleted (a Room cycle
retrying a reply, an A2A turn, an outbound send). Binding each of those to the
agent's UUID instead closes one path at a time and leaves the next. An agent
that takes a freed slug at once can receive, or be credited with, what was meant
for the deleted one.

## Decision

Deleting an agent writes a quarantine row for its slug (`freed_agent_slugs`:
the slug, when it was freed, the previous agent's UUID) in the same
transaction. For 24 hours no create, import or boot seed gives that slug to
another agent; the caller gets a conflict that says when the slug becomes
usable. Every change of who holds a slug takes one advisory lock per slug, so a
create racing a delete sees the quarantine. The daily housekeeping deletes the
quarantines that are over.

The UUID bindings already in the code stay: they cost little and they hold
inside a process for longer than any single request.

## Consequences

- Code that acts on an agent by slug after a wait cannot reach another agent
  within the quarantine, which outlasts every lease, retry and cache.
- An operator who deletes an agent and wants its slug back must wait a day, or
  delete the quarantine row by hand.
- A future slug rename must quarantine the old slug in the same way.
