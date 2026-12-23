# Architecture

ScummBench is the benchmark owner. It does not implement an adventure-game
engine, puzzle solver, or general agent framework.

The dependency direction is **AgentSCUMM → ScummBench MCP → ScummWEB backbone**.
AgentSCUMM supplies gameplay procedures, planning and memory. The local dashboard serves MCP over HTTP.
ScummBench reads the player checkout as data and never imports AgentSCUMM code.
ScummBench's gateway records interactive evidence and mediation provenance.
MCP loads ScummWEB’s local headless engine. The fixed-task runner uses its separate managed backend.

For [MCP players](agent-protocol.md#external-mcp-players), the gateway records
the selected checkout at game start or accepts a standalone declaration. The gateway opens a benchmark session on a game start
and records the ScummWEB session ID independently of the benchmark ID and
conversation ID. The player retains control of when to start and stop.
A repeated start that reuses a game keeps the same run and meter. Restarting,
changing games or explicitly closing a game finalizes the previous record.
A disconnected or interrupted attempt retains its private run directory.
[Session recovery](agent-protocol.md#recovering-a-dashboard-game) can transfer a
live HTTP connection or rebuild the game from disk. A replacement claims the
next owner generation exclusively after checking the prior process has exited.
The supervisor restores accounting separately from game input.
Closing the spectator alone preserves the session.

The [MCP action log](agent-protocol.md#action-log-and-recovery) lives in the
private trajectory. The gateway appends a numbered submission before input,
a synced checkpoint per gesture, then an outcome and observation. It updates the dashboard and action metrics
from these events. Recovery looks up saved turns by byte range and verifies
the records and captures before returning them to the owning session.
Replay projects the same events into sanitized rows. Transport deduplication,
model usage and private grading evidence remain separate.

```mermaid
flowchart LR
  Agent[AgentSCUMM or another agent] -->|MCP or player protocol| Bench[ScummBench]
  Bench -->|controls and observation| Backbone[ScummWEB backbone]
  Backbone -->|input| Engine[ScummWEB engine and game]
  Engine -->|screenshots and telemetry| Backbone
  Backbone -->|private native receipt| Bench
  Bench --> Archive[Run artifacts and aggregate results]
```

## Ownership

| Component | Owns |
| --- | --- |
| ScummWEB | Game runtime, native maps, progress semantics, controls, captures, profiles, spectator and native receipts |
| ScummBench | Tasks, player policy, budgets, MCP mediation, orchestration, grading, portable archive verification and results |
| AgentSCUMM or another agent | Model selection, planning, memory and puzzle solving |

Each attempt launches a fresh ScummWEB backbone with an exclusive profile under
its run directory. The adapter pins the ScummWEB checkout and validates its
reported startup revision. Evaluation flags are set before the game starts.
The player receives no raw engine variables, evaluation condition, receipt,
MCP connection, or runtime file paths through the player protocol.

This is data-flow separation, not an OS security boundary. A process on the same
host can potentially inspect files, processes, network traffic, and source. Do
not run untrusted agents in this development mode or advertise its results as
enforced closed-book evaluation.

## Execution

1. Validate the selected task, backend configuration, and pinned clean source.
2. Create a new exclusive run directory; preserve the exact task bytes and hash.
3. Initialize MCP, validate its source revision, and start the selected game with a fresh profile.
4. Wait for ready and reject a starting state that already satisfies the goal.
5. Send the visible objective and first screenshot to the agent process.
6. Validate decisions, charge budgets before forwarding input, and archive captures.
7. Independently monitor the native result, including while the agent is thinking.
8. Validate success against the expected condition, session, game, and source.
9. Stop the owned agent and backend process groups and write a final manifest.

Each process group belongs to this attempt; unrelated servers and profiles are
never stopped. Fresh profile means no reused browser storage or saves, not a
claim that engine initialization is deterministic.

The local dashboard reads run evidence independently of any reporting service.
Configured installations can publish a verified display projection separately.
The dashboard and publisher both use local evidence. Neither is required to play.

## Local runs and future remote verification

ScummBench currently runs locally. The public explorer displays selected results
from the local registry. It has no submission endpoint. The following design
keeps a future participant-funded runner compatible with local grading.

| Record | Purpose |
| --- | --- |
| Run specification | Identify the game edition, runtime, progress map, start, rules, agent build and configuration by version or digest. Distinguish declared values from measured ones. |
| Private evidence | Tie native progress events, actions, model usage and the final outcome to one attempt. Preserve the rate snapshot and usage source. |
| Derived result | Recompute peak progress and total API-equivalent cost independently. Preserve missing data and record how each measurement was verified. |

For full games, `src/full-game.js` separates the live journal reader from
`gradeGame`, which accepts the recorded task, manifest, events and evidence
without invoking a backend. The local runner and offline verifier share that
grader. A future remote worker can use the same contract. A separate verifier
would establish who produced the evidence. Local hashes can detect a changed
file against a trusted digest, but a participant can regenerate an entire
archive. Replaying a winning action sequence would establish neither who chose
the actions nor how much inference they used.

One future option is a participant-funded confidential VM running an approved
ScummBench and ScummWEB image. Before play, a verifier would register a unique
attempt and bind a one-time challenge, the run specification and a fresh signing
key generated inside the protected runner to its attestation. The runner would
verify game and runtime bytes, isolate the agent from the evaluator and signing
key, and restrict outside communication to a metered model gateway. It would
sign the evidence digest and outcome, including unsuccessful attempts. The
verifier would reject duplicate or mismatched receipts and retain expired
attempts as unresolved. Only a public-safe result would reach the explorer.

This would support claims about the execution environment and observed model
calls. A hard-coded walkthrough in the agent could still produce a valid run.
Any claim about general puzzle solving needs separate evidence. Local runs
cannot acquire remote attestation after the fact.

## Repository layout

- `tasks/`: versioned task contracts; currently one Queen development task.
- `schemas/`: machine-readable task and result contracts.
- `src/backend.js`: ScummWEB backbone adapter and independent receipt validation.
- `src/runner.js`: agent loop, budget enforcement, lifecycle, and artifacts.
- `src/meter.js` and `src/progress.js` provide token pricing and native progress checks.
- `src/aggregate.js`: compatible-group summaries with uncertainty estimates.
- `examples/`: a protocol observer, without gameplay logic or model calls.
- `test/fixtures/`: synthetic agent and MCP backend.

The minimal MCP client supports stdio JSON-RPC and the initialization, tool-list,
and tool-call operations needed here. It offers no sampling, roots, elicitation,
HTTP transport, or general MCP proxy. Unsupported server requests are rejected.
