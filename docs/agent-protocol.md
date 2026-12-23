# Agent process protocol v1

## External MCP players

ScummBench exposes one player interface over dashboard HTTP and standalone
stdio. Both use the local headless engine and expose exactly three tools.

- `list_games({})` lists the available editions. Use a launchable slug.
- `session` handles lifecycle. Call `{"operation":"status"}` to verify
  `scummbench.mediated`, source revisions and `runtime`. Start with
  `{"operation":"start","game":"flight-of-the-amazon-queen","run_id":"<prepared UUID>"}`.
  The start response includes the opening image.
  Close before changing games or scopes. Reload requires an idle connection.
  An explicit close ends the game. Dashboard HTTP supports [reconnection](#recovering-a-dashboard-game).
- `act` accepts only `actions`, an ordered array of 1 to 32 tuples. The
  connection owns session and request IDs. It validates the whole batch
  before dispatch. Held buttons and keys persist across calls.

| Tuple | Effect |
| --- | --- |
| `["m",x,y,mask]` | Move with the previous buttons held, then set the mask. Omit both coordinates to stay in place. Omit the mask for zero. Left 1, right 2 and middle 4 combine by addition. |
| `["k",...keys]` | Set up to eight distinct held keys. Use letters, digits, F1 through F12, arrows, Shift, Enter, Escape, Space, Tab, Backspace, Delete, Home, End, PageUp or PageDown. `["k"]` releases all. |
| `["w",ms]` | Wait 0 to 10000 milliseconds, at most 20000 per batch. |
| `["s"]` | Read a frame at this point, at most eight per batch. |

A left click followed by two observations can use one call.

```json
{"actions":[["m",158,186,1],["m"],["w",400],["s"],["w",1000],["s"]]}
```

For a drag use `[["m",30,40,1],["m",80,90]]`. For a key tap use
`[["k","Enter"],["k"]]`. Coordinates are zero-based relative to the screenshot.
Only requested images return, in order. An identical consecutive frame can
return the text `unchanged`. A lone `["s"]` always returns an image. No
screenshot means an empty success response. End a batch before a choice
that depends on a frame. If delivery is uncertain, check session status and
capture a single frame before further input. Never retry input automatically.

ScummWEB parks the engine between
batches, advances during input delivery and waits, and reads an explicit
screenshot without advancing time. A wait of 4200 lets 4.2 seconds of game
time pass, subject to engine tick boundaries. No browser or native window opens.
See [local setup](first-run.md#start-from-agentscumm).

### Recovering a dashboard game

Keep the original ready response's `runId` (the prepared scope) and
`sessionId` (the game session) private to the playing thread. The benchmark
record has a separate `scummbench.run_id`.

If an HTTP reply goes missing, try `session(operation="status")` on the same
connection first. If the host created a new connection, use the same dashboard
and thread, and call `session` on the idle connection with these arguments.

```json
{"operation":"resume","run_id":"<original runId>","previous_session_id":"<original sessionId>"}
```

Resume waits for previously accepted calls and returns the live status. It
invalidates the prior HTTP session and keeps the original worker, profile,
held inputs, recording and usage cursor. Verify both IDs, the benchmark run,
player identity and mediation. Then request `act({"actions":[["s"]]})` to see
the current frame. An interrupted batch may already have executed. Never
resubmit it automatically. If the resume reply is lost, check status first.

An HTTP `DELETE` retires the transport immediately and reserves the live game
for ten minutes. A dropped socket alone leaves the HTTP session valid.
`session(operation="close")` ends the game immediately. Recovery cannot
restore an expired game, a lost worker, a stopped dashboard or a standalone
stdio process that has exited. A failed resume never starts a new game.

### Player identity and usage

The [dashboard](first-run.md#start-from-agentscumm) selects a local checkout.
The gateway reads its package name, version and clean Git revision at each
new start. The supervisor uses the prepared `run_id` to resolve the exact
thread under the player's ignored `.local/usage-scopes/`. It reads only
that thread's Codex rollout, takes a baseline on start, checks response
identities and cumulative counts, and sends new model usage with each call.
Keep one thread per game. Close the session to finalize the meter.
HTTP clients cannot supply accounting metadata or select a checkout path.
The game receives neither identity nor usage. The standalone command supports
`--player-dir` for this mode, or a `SCUMMBENCH_PLAYER` JSON declaration with
`name`, `version`, `commit_id` and `dirty` for other launchers. Anonymous
standalone clients retain interactive tracking.

An identified launcher can opt in by attaching this field to the MCP
`tools/call` request parameters on start and each subsequent gateway call.

```json
{"_meta":{"scummbench.dev/usage":{"provider":"openai","sequence":1,"calls":[]}}}
```

The first start establishes a baseline. Increment the sequence by one and
send only new [model calls](#full-game-model-usage) before each action or
observation, including a final delta on close. Use an empty array when
unchanged and null when coverage fails. A repeated start preserves the
meter. On restart the delta finishes the previous run. The gateway strips
the field before dispatch and records private usage batches. Gaps, duplicates,
invalid calls and disconnects that end the worker without a final report make
the total unknown. The protocol
assumes a trusted local launcher and does not attest to provider billing.

The gateway snapshots [OpenAI rates](https://developers.openai.com/api/docs/pricing)
from `src/openai-prices.js` (2026-12-17) unless a matching local price file
overrides them. Optional `service_tier` is `standard` by default, `priority`
uses a model's nested priority rates, and `unknown` leaves cost unavailable.
Each tier may specify `long_context` rates above 272,000 input tokens per call.
Missing models or tiers remain unpriced. The estimate excludes tools and taxes.

Use the metadata above for identified standalone launchers. Usage collection
and evaluator files are private. The gateway stores `mcp-run.json` and
`mcp.jsonl` alongside a diagnostic trajectory and recording. A recording alone proves neither
replay verification nor benchmark success. The following sections describe
the separate batch process format for existing local players.

For private trials only, the stdio host can pass `--data-dir /absolute/trial`
and `--stop-condition JSON`. A compatible ScummWEB build supplies native
samples at the opening and after each input or wait. A match ends delivery
before the next tuple and returns only `{"phase":"ended"}` and any requested
images already captured. The audit under `runs/` counts every submitted tuple.
Keep `variables.jsonl`, `result.json` and the terminal PNG private. Each trial
requires fresh output paths. Missing evidence cannot establish success.

## Local line-protocol players

An agent is a long-running process. For `--agent NAME`, use an executable
under `local/agents/NAME` or save a profile as `local/agents/NAME.json`.
The [first-run guide](first-run.md#add-a-named-agent) describes discovery.
A profile can specify arguments as in this observer example.

```json
{
  "command": "node",
  "args": ["examples/observe-agent.js"],
  "label": "protocol-observer-v1"
}
```

Named agents start in the checkout root. An explicit `--agent PATH.json`
preserves the caller's working directory. An optional absolute `cwd` changes the agent's
working directory. There is no shell interpolation. Do not put credentials in
configuration, command arguments, stdout, or stderr. No secret environment
variables are inherited: only a small operating-system environment allowlist
is passed. Configure a separately reviewed credential broker if your agent
needs a provider; ScummBench does not retrieve keys or call model APIs.

## Input

Every input message occupies one UTF-8 JSON line on stdin. The first contains:

```json
{
  "schema_version": 1,
  "type": "start",
  "task": {
    "schema_version": 1,
    "task_id": "queen.hotel-laundry.v1",
    "game": "flight-of-the-amazon-queen",
    "objective": "Reach the laundry room downstairs in the opening hotel in Flight of the Amazon Queen.",
    "track": "closed-book",
    "observation": { "width": 651, "height": 490 },
    "actions": ["click", "move", "key", "drag", "wait", "wait_ticks", "screenshot"],
    "budgets": {},
    "rules": "Use only supplied screenshots and actions."
  },
  "content": [{ "type": "image", "mimeType": "image/jpeg", "data": "BASE64_IMAGE_BYTES" }],
  "remaining": { "decisions": 600, "primitive_actions": 3000 }
}
```

This abbreviated example omits the real budget fields and full rules. Subsequent
messages have `type: "observation"`, content, and remaining budgets. Images are
inline base64 MCP image blocks; text blocks contain visual-frame metadata.
The runner archives image bytes separately and uses relative hash references in
the saved trajectory. The agent receives neither archive paths nor grading data.

## Output

Return exactly one JSON line for each input message:

```json
{"type":"act","actions":[{"type":"click","x":100,"y":100}]}
```

```json
{"type":"observe"}
```

```json
{"type":"finish"}
```

`finish` means the agent elects to stop. Only an independent native success
receipt can turn an attempt into success. Do not print logs or model reasoning
on stdout. Stdout is capped at 1 MiB per buffered line; extra queued decisions
are a protocol violation. Child stderr is drained but not archived, to avoid
accidentally storing provider credentials.

## Full-game model usage

For a `--game` attempt, the task ID ends in `.full.v1`. Every decision type can
carry a `usage` array with one record per model call since the last response.
Include planning, retries, auxiliary models and any calls before stopping.
Report deltas once, never running totals. Include cached tokens in input tokens.
The runner strips usage before action validation and dispatch.

```json
{"type":"act","actions":[{"type":"click","x":100,"y":100}],"usage":[{"model":"example","input_tokens":100,"cached_input_tokens":30,"output_tokens":2}]}
```

Named agents use `local/agents/NAME.prices.json` when present.
An explicit `--prices local/prices.json` takes precedence. These rates are
fictional USD per million tokens. Supply nonnegative numbers with up to six
decimal places. Use distinct model keys for different tiers or context bands.

```json
{
  "date": "2026-01-01",
  "usd_per_million": {
    "example": { "input": 2, "cached_input": 0.5, "output": 10 }
  }
}
```

This decision costs (70 × 2 + 30 × 0.5 + 2 × 10) / 1,000,000 = $0.000175.
Use `"usage":[]` to declare no calls for a decision. If usage is omitted, a
response is interrupted or a model lacks a price, the run total is unknown.
The calculation uses reported usage and operator-supplied rates. It excludes
other tools, machine costs and taxes. Keep credentials out of both files.
Short-task decisions retain the original protocol without a usage field.

## Actions

Coordinates are CSS pixels in the 651×490 cropped game screenshot, captured
inside a 960×720 engine viewport. The runner checks the actual screenshot
dimensions against the task before starting the agent. Batches
contain 1–32 ordered action records and must fit the ScummWEB backbone's 20-second
input-hold/wait limit. The ScummWEB backbone validates field types, coordinate bounds,
allowed keys, and hold limits before delivering inputs.

| Type | Fields |
| --- | --- |
| `click` | `x`, `y`; optional `button` (left/right/middle), `count` (1–2), `hold_ms` |
| `move` | `x`, `y` |
| `key` | `key`; optional `hold_ms`; one gameplay key, no shortcut combinations |
| `drag` | `from_x`, `from_y`, `x`, `y`; optional `button`, `steps`, `hold_ms` |
| `wait` | `ms` (0–10000) |
| `wait_ticks` | `ticks` (1–120), when supported by the game runtime |
| `screenshot` | No additional fields |

Save, load, pause, resume, session restart, file access, browser access, and raw
telemetry queries are not player actions in this track. `wait_ticks` advances
and holds native game time under ScummWEB backbone semantics. The development runner
does not automatically freeze time during inference, so it is not a fully
stepped environment and latency may affect gameplay.

After an act batch the runner captures a fresh observation. Explicit screenshots
inside a batch are preserved in the trajectory; the v1 player gets the fresh
post-batch observation, not intermediate batch images. A rejected or failed
batch ends the attempt; uncertain inputs are never automatically retried.

## Outcomes and exits

For a full game, only a native ending establishes success. Runner exit 0 means native success, 1 means an unsuccessful agent attempt, and 2
means infrastructure or command failure. Details are in `result.json`.
Agents should handle stdin closing and SIGTERM. On completion the runner closes
only the process groups it owns and escalates to SIGKILL after two seconds.
SIGINT or SIGTERM to the runner records `failure / operator_interrupted` and
cleans up the attempt's children.

## Headless development batches

Use this opt-in diagnostic with a trusted line-protocol player and an absolute
ScummWEB checkout containing the headless backbone and input-enabled runtime.
Prepare a dedicated directory of extracted editions as described in ScummWEB's
`docs/engine-replay.md`. Each subdirectory is named for the exact engine target.
Use Node.js 22.15+ or a newer supported major. For headless batches only,
the CLI starts Node with V8's baseline Wasm compiler (`--liftoff-only`).
This avoids background plugin optimization delaying process exit after the
summary is written. To skip the launcher process, pass the flag directly
before `src/cli.js`. The player command receives no extra flags.

```sh
node src/cli.js headless --scummweb /absolute/scummweb --games /absolute/games \
  --game queen --game sky --agent local/agents/player.json --jobs 2 --turns 10
```

Repeat `--game` for independent attempts, up to 256. Each gameplay slot
starts a fresh player and game worker. After closing them and saving the
recording, the slot immediately takes the next game. By default
(`--replay-jobs 0`), no replay queue or verification worker is created.
A successful attempt counts toward `completed` and retains `verified: false`.

Use `--replay-jobs 1` to opt into independent verification. A separate FIFO
queue feeds fresh replay workers. Queued recordings stay on disk and are
checked against their original hashes before replay. In this mode, the batch
waits for verification and requires each replay to match for success.

Start with two gameplay slots (`--jobs`, 1 to 8). Allow memory for the sum
of gameplay and replay workers (`--replay-jobs`, 0 to 8).

The default is ten decisions per game (1 to 500). `--response-ms` defaults to
120000 (1 to 600000) and `--warmup-ms` to 3000 virtual milliseconds (0 to 30000).
Games can open on a blank frame or intro. Change warmup or submit a wait.
Startup, each engine request and replay each have a 60-second wall limit.

The first line gives the exploration objective and native PNG dimensions.
Use pixel coordinates within that image. Return `act` with click, move, key or
wait actions under the v1 batch limits. Keys support letters, digits, F1 through
F12, arrows, Enter, Escape, Tab, Space, Backspace, Home, End, Delete, PageUp and
PageDown. Use a wait after input to let animations run. Time stays frozen during
player inference and `observe` repeats the current frame. The runner also records
the final frame after the last action. A trace without delivered input cannot
pass optional replay verification. Use the regular MCP gateway for AgentSCUMM.

Each batch gets a new private directory under `runs/`, the configured
`SCUMMBENCH_RUNS_DIR`, or a fresh explicit `--out DIR`.
Inspect `summary.json` and each attempt's `trajectory.jsonl`, screenshots and
engine `recording.json`. Treat all as private. A failure records the phase and
leaves other slots running. Failed or cancelled attempts fail the batch, including mismatches when verification is enabled.
Each attempt updates a private `headless.json` with its ID, start time and
display metadata. The local dashboard discovers the run while it is playing.
Select **Watch live** in the game's Runs table or use the [Live tab](results-page.md)
to see multiple games. The agent sees the same turn boundaries and screenshots
with or without spectators. Gameplay requires no
dashboard, video encoder or verification worker. See [on-demand playback](replays.md#headless-runs).
No scores, usage estimates, benchmark registration or publication are produced.

- `agent_ms` includes the player process, transport and model wait. `step_ms`
  includes input, game advance, PNG capture and worker transfer. Capture time
  is a subset. Archive time includes the initial observation in startup.
- `steady_agent_fraction` uses successfully completed runs only. It divides total player wait
  after the first response by the same wait plus all gaps from a response to
  the next request. It excludes initial startup, the first reply, terminal
  work and replay. It is null without a complete cycle.
- Batch `gameplay_ms` includes pool setup through the end of the last gameplay
  slot. `drain_ms` measures the additional wait for verification. It is zero with verification off. Their sum
  is batch `wall_ms`. `peak_replays` and `peak_queued` give the maximum active
  and waiting replay counts respectively.
- With verification enabled, per-game `start_ms` and `replay_start_ms` are relative to the batch start.
  `gameplay_ms`, `queue_ms` and `replay_ms` split that attempt's `wall_ms`.
  These intervals overlap across games. Compare identical action streams at
  different job counts and check failures before interpreting throughput.

Verification checks local repeatability of engine input, clocks, checkpoints,
telemetry digest and observation hashes. It cannot prove who chose the actions,
attest an agent commit, establish puzzle success or guarantee browser parity.
