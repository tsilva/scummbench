# Agent process protocols

## Editable installation

From the checkout run `uv tool install --editable .` to install the global
`scummbench` command. It uses the live checkout and requires Node.js 22 or
newer. Refresh connections that predate gateway reload support once to
adopt it. Already running workers keep their code until an explicit reload
or recovery after failure.

## External MCP players

ScummBench exposes one player interface over dashboard HTTP and standalone
stdio. Both use the local headless engine and expose four tools.

- `list_games({})` lists the available editions. Use a launchable slug.
- `session` handles lifecycle. Call `{"operation":"status"}` to verify
  `scummbench.mediated`, source revisions and `runtime`. Start with
  `{"operation":"start","game":"flight-of-the-amazon-queen","run_id":"<prepared UUID>"}`.
  The start response includes the opening image.
  Close before changing games or scopes. Reload requires an idle connection.
  An explicit close ends the game. HTTP and stdio support [reconnection](#recovering-a-dashboard-game).
- `act` accepts only `actions`. The connection manages session and request IDs.
  Use `session(operation="recover")` to [inspect a recorded turn](#action-log-and-recovery).
- `observe` reads [recent gameplay](#recent-gameplay) as PNGs or an MP4 without input.

Repeating `start` on the same game and run returns the current session.
Omitting `game` keeps the active game. Dashboard HTTP still requires the
prepared `run_id`. Close first to switch games or run scopes. For an ordinary
game, `restart: true` starts a fresh attempt in the same scope with a new
session ID and benchmark record. Private trials need fresh output paths.

### Player gestures v2

Use `act(actions=[...])` with 1 to 32 ordered gestures and zero-based screenshot coordinates. Check `inputVersion: 2` before sending input. Every completed gesture releases all buttons and keys. The clock freezes between calls.

| Tuple | Effect |
| --- | --- |
| `["mm",x,y]` | Hover and allow time for feedback |
| `["mc",x,y,mode?]` | Click with left (default), right, middle, double, long or menu |
| `["md",x1,y1,x2,y2,button?]` | Drag from the first point to the second with left (default), right or middle |
| `["kp",key,ms?]` | Tap or hold one key or an array of up to eight simultaneous keys |
| `["kt",text]` | Type up to 256 printable ASCII characters, tabs or newlines. A newline presses Enter |
| `["w",ms]` | Advance game time by up to 10000 ms |
| `["s"]` | Observe without advancing time |

Use named keys such as `Enter`, `Escape`, `Insert` and `NumpadAdd`. Prefix a name from the session's static `controls` list with `@` to use its game binding. For example, where advertised, `["kp",["@run","@forward"],500]` holds both for half a second. For a hold menu (`menu: true`), use `["mc",x,y,"menu"]`, inspect the image, then click the desired icon or press Escape to cancel. The engine handles timing and release.

Every `act` turn ends with a screenshot. ScummBench takes it automatically
unless the last gesture is already `["s"]`. Use `["s"]` for intermediate
screenshots. For example, this turn captures the screen immediately after
the click and automatically captures it again after 400 ms.

```json
{"actions":[["mc",158,186],["s"],["w",400]]}
```

Screenshots arrive in order. If a screenshot matches the previous one,
even within the same turn, you receive `unchanged` in its place.
Send `{"actions":[["s"]]}` to always get an image.

Each turn allows up to eight explicit screenshots and 20000 ms of scheduled
time including gesture overhead. Group predictable steps only. Stop before
a choice that depends on an image.

After a lost reply, check the original session and [recover the turn](#action-log-and-recovery) before sending more input. Never automatically repeat uncertain input.
The MCP client discards one late response per locally timed-out request.
An explicit cancellation can still interrupt execution.

Key names include letters, digits, F1 through F12, arrows, keypad keys,
Control, Shift, Alt, Enter, Escape, Space, Tab, Backspace, Insert, Delete,
Home, End, PageUp and PageDown. A single letter in `kp` selects the physical
key regardless of case. Use `kt` for case-sensitive text. Holds are 1 to
10000 ms. The engine supplies tap timing and interpolates drags. All
durations are virtual milliseconds subject to tick boundaries. The pointer
stays at its destination. The old `m` and `k` tuples are rejected.

Slow engines can take longer than a minute to load or advance. The supervisor
allows 210 seconds for a start, 600 seconds for a batch and one hour for
resume or close because both can reconstruct a full session. The dashboard
and bundled client add a 30-second margin. External clients should allow
at least 240 seconds for starts, 630 seconds for batches and 3,630 seconds
for resume or close. A shorter
client timeout can leave the engine running. Check status and recover the
last result before sending another action. These wall-clock limits leave
the virtual time budget unchanged.

A menu preview uses a disposable copy of the game and leaves the live game
parked. While status shows `menuOpen: true`, only screenshots, a left click
and Escape are valid. The preview shows whatever the game draws at that
point. It does not detect hotspots. A selection performs the full drag with
the edition's native button. A failed preview leaves the live game parked.

Validation checks the complete schedule before input. Runtime failure can
leave a confirmed prefix. Check status and the saved turn before continuing.
Within one transport, an identical retry with the latest action's JSON-RPC
ID shares its result. Conflicting and expired action IDs are rejected. A
new ID is a new action even when its arguments match. Recovery cannot prove
that a lost request reached the server.

### Recent gameplay

Check `history` on start, status or resume. Time zero is the first player
image after warmup and startup. The engine samples the game surface on
virtual ticks at up to 8 FPS. The last 60000 ms are available within a
64 MiB pixel budget per session. Large surfaces can shorten the window.
Use the advertised `earliest_ms` and `now_ms`. Older backbones without
`history` support only the current view.

When history is enabled, successful `act` replies end with a JSON text block.
For example, after a click, a screenshot and a wait, it might read

```json
{"turn_start_ms":4000,"action_end_ms":[4200,4200,9300],"earliest_ms":0,"now_ms":9300,"fps":8}
```

Each end time is the actual parked boundary after that gesture. A screenshot
takes no time. A gesture starts at the preceding end time or the turn start.
On a partial turn only confirmed boundaries are available. Recovery includes
the original `timing` when recorded. A terminal reply puts it in the phase
block. The ordinary screenshot sequence and duplicate handling stay the same.

| Call | Result |
| --- | --- |
| `observe({})` | Exact current view, including an open menu |
| `observe({"at_ms":4650})` | A single past image |
| `observe({"from_ms":4200,"to_ms":9200,"fps":2})` | Ten ordered PNGs |
| `observe({"from_ms":4200,"fps":4,"format":"video"})` | An embedded H.264 MP4 through the current time |

A range includes its start and excludes its end. Omit `to_ms` to use
`now_ms`. The default is `format: "frames"` at 2 FPS. Request 0.5 to 8 FPS.
Samples start at `from_ms` and use the latest retained image at or before
each requested instant. The first JSON block gives the actual `sample_ms`
in media order. Gaps can repeat a sample. The final video frame lasts one
frame period, so a partial period can extend the playback duration.
Past samples exclude disposable menu previews.

A reply can contain up to 64 PNGs or one MP4, with up to 12 MiB of binary
media. Use shorter ranges or lower FPS if needed. Video requires FFmpeg
with libx264 on the host and a client that accepts embedded MCP resources
with `mimeType: "video/mp4"` and a base64 `blob`. PNGs need no encoder install.
The private journal stores a digest for each derived clip.

For Codex clients that can read images but cannot inspect embedded MP4s,
prefer `format: "frames"` for routine play. To evaluate the actual video
path, run `node scripts/codex-video.js PORT` with the local ScummBench
dashboard port. Point a fresh client's ScummBench MCP URL at the printed
loopback endpoint for that session. For example, with the HTTP server
already configured as `scummbench`, substitute the printed URL in
`codex -c 'mcp_servers.scummbench.url="URL"'`. Stop the adapter after closing
its game. Existing connections stay on their original endpoint.

The adapter passes each request to the dashboard once. For successful video
reads it pipes the returned MP4 through local FFmpeg and sends one PNG per
`sample_ms` in order, preserving repeated samples. Metadata includes
`decoded_as` and `mp4_sha256` for comparison with the journal. This tests
video encoding and visual understanding through image inputs. It cannot
establish native MP4 support. Keep requests to 64 samples and 12 MiB of
decoded PNGs or less. A decode failure returns a tool error without a
second observation. Try a shorter interval or request frames directly.

Reading history never changes the current image, advances time, starts a
turn or sends input. Use `["w",ms]` to advance. A successful read counts as
one observation. On resume the engine reconstructs the recent window while
verifying the original actions. Closing discards the buffer. Use replay for
completed games. The separate development batch protocol is unchanged.

### Action log and recovery

Each session numbers turns and actions from 1. A turn contains all gestures
in one submitted batch, including waits and screenshots. Malformed MCP
arguments rejected before dispatch receive no numbers. If the engine rejects
the schedule before execution, every gesture in that turn is skipped.

Check `session(operation="status")` for the latest submitted turn (`lastTurn`),
latest turn containing a gesture other than a screenshot (`lastInputTurn`),
and latest submitted gesture ID (`lastAction`). Zero means none yet. These
are submission numbers. Check the outcome to learn what ran.

Use `session(operation="recover")` for the latest turn or supply a one-based
`turn` to inspect earlier input, even after a fresh screenshot. For example,
if the latest input was turn 7, request it with

```json
{"operation":"recover","turn":7}
```

The first text block contains `turn`, the first gesture ID (`first`), normalized
`actions`, matching `states`, the confirmed prefix length (`completed`) and any
error or terminal phase. Action at zero-based index `i` has ID `first + i`.
Saved images follow in order, including full images for unchanged frames.
A turn with an error retains its error flag. Recovery never dispatches input,
advances time or counts another gameplay observation. Compare the turn number
and actions with the intended submission. A previous result alone cannot
establish that a lost request arrived. Verify the scene with a lone screenshot
when ready.

| State | Meaning |
| --- | --- |
| `executed` | The gesture finished. Puzzle progress requires separate evidence. |
| `stopped` | A terminal tick interrupted this gesture. The outcome's `stopped_ms` gives its elapsed virtual milliseconds. |
| `failed` | A confirmed failure, such as a failed disposable menu preview. |
| `skipped` | The gesture never started. |
| `unknown` | Execution may have started but the engine could not confirm completion. |

ScummBench syncs the opening observation and each numbered submission to
private `trajectory.jsonl` before dispatch. It syncs a checkpoint after each
confirmed gesture and before starting the next one. Each checkpoint binds
the gesture to its tick, image, optional menu preview and native input evidence.
Outcomes contain ordered states and capture references. Rows form a checksum
chain. Only a final unterminated write can be discarded during recovery.
`mcp.jsonl` records transport and usage, never the authoritative action order.

After worker loss, the next call automatically rebuilds the game from the
original start. Use status first if a reply was lost. For example, after
submitting actions 4 through 7, status might include

```json
{"lastTurn":2,"lastAction":7,"recovery":{"reason":"gateway","turn":2,"restoredThrough":4,"tick":53,"lastUnknown":5}}
```

Here the game includes action 4. Action 5 might have started in the lost
worker. Its effects are absent from the replacement. Actions 6 and 7 were
skipped. Use `recover` for the exact states and images. `restoredThrough`
is the most recent fully executed gesture ID at restoration, or zero.
Earlier turns can contain skipped or uncertain IDs. `lastUnknown` is omitted
when none exist. `recovery` describes the last restoration and remains
unchanged as new turns advance. A failed verification blocks continuation.

In `mcp-run.json`, `usage.submitted_turns` and `submitted_actions` include all
logged turns and gestures. `decisions` counts turns with at least one executed
or stopped gesture. `gestures` and recovery's `completed` count only fully
executed gestures in their respective session and turn. `stopped`, `failed`, `skipped` and `unknown`
count the other outcomes. `observations` counts opening views, successful
`observe` calls and action captures before duplicate suppression. `game_ms` comes from the final engine clock
including startup when available. See [local setup](first-run.md#start-from-agentscumm).

### Checking installed editions

For [linked ScummWEB archives](first-run.md#use-a-scummweb-library),
`list_games` and new starts read the current selection. Changes leave active
sessions alone. Use the returned
slug for MCP and the target printed by `scummbench library --games DIR` for
a headless batch with that same directory. Archive selection belongs to
the operator. The player cannot supply a path, archive, URL or engine.

From ScummBench, use fresh private output and the exact extracted editions.

```sh
node scripts/check-player-inputs.js /absolute/scummweb /absolute/games /absolute/new-output
```

Append one or more target IDs for a subset. This local check launches each
edition through isolated stdio MCP, exercises all seven gestures, checks
advertised bindings, menu handling, frame recovery, mapped events and releases,
then verifies the recorded trace and live checkpoints in a fresh worker.
It measures input compatibility at the opening of each edition. It cannot
certify every puzzle, scene, timed challenge or multiplayer configuration.
The output includes private recordings and game images. Keep it out of Git.

### Recovering a dashboard game

Keep the original ready response's `runId` (the prepared scope) and
`sessionId` (the game session) private to the playing thread. The benchmark
record has a separate `scummbench.run_id`.

If a reply goes missing, try `session(operation="status")` on the same
connection first. On a new connection use the original dashboard and thread
or the same stdio launch settings. Call `session` on an idle connection.

```json
{"operation":"resume","run_id":"<original runId>","previous_session_id":"<original sessionId>"}
```

A live HTTP handoff drains accepted calls and invalidates the prior HTTP
session. A cold resume claims the unfinished local run and verifies replay
from disk. Both preserve the session, profile, pending menu and recording. Verify both IDs, the benchmark run,
player identity and mediation. Use [turn recovery](#action-log-and-recovery) to check
the previous submission. Then request `act({"actions":[["s"]]})` to see
the current frame. An interrupted batch may already have executed. Never
resubmit it automatically. If the resume reply is lost, check status first.

An HTTP `DELETE` retires the transport immediately. The dashboard releases
the worker after ten minutes of inactivity and can evict an idle transport
after thirty minutes. A stdio disconnect also frees the worker. The journal
remains resumable across process restarts while the private run directory,
original checkouts, profile, settings and game files remain available.
`session(operation="close")` ends the game. A terminal, closed or incompatible
run cannot resume play. A failed resume never starts another attempt.

Reconstruction takes time proportional to prior gameplay. ScummBench
replans the recorded gestures, checks the native evidence and image at each
confirmed boundary, and resumes only after all checks match. It never sends
an uncertain gesture or its suffix to the replacement. A native stop still
ends the run at its recorded tick. Replay charges no extra decisions, gestures,
observations or model calls. On close, `recording.json` includes the original
and continued native inputs, clock and checks. With input version 2, the
opening proof and advancing checkpoints include any newly completed compressed
blocks. Each journal append is synced before another gesture. A failed
capture or mismatched final trace triggers one reconstruction with the same
engine and profile. The replacement must match the opening, every confirmed
gesture, native prefix, timing and observations. It never submits new actions
or reruns the parent evaluator. A successful reconstruction adds a private
`restored` record with reason `recording`. Storage conflicts never overwrite
evidence. If export ultimately fails, close reports an idle session with
`recording: "failed"` and an incomplete manifest.

Keep this file, the trajectory,
manifest and screenshots together for local reproduction. Checksums detect
divergence but cannot establish the authenticity of a third-party run.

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

For a standalone Codex game, a launcher declaring `SCUMMBENCH_PLAYER`
can opt in with `SCUMMBENCH_CODEX_USAGE=1` and the exact game's
`CODEX_THREAD_ID` in the MCP supervisor environment. When the host strips that
variable, the launcher can instead bind the thread ID to the prepared run UUID
in ScummBench's private `.local/usage-scopes/<run_id>` before start.
Use a fresh, persisted
thread. The collector reads only that thread's rollout and excludes usage
through the start request. Never inherit another session's thread ID.
Without a verifiable rollout, usage remains unknown.

An identified launcher can opt in by attaching this field to the MCP
`tools/call` request parameters on start and each subsequent gateway call.

```json
{"_meta":{"scummbench.dev/usage":{"provider":"openai","sequence":1,"calls":[]}}}
```

The first start establishes a baseline. Increment the sequence by one and
send only new [model calls](#full-game-model-usage) before each action or
observation, including a final delta on close. Use an empty array when
unchanged and null when coverage fails. For an automatically ending private
trial, the call that reaches the terminal tick supplies the final delta.
A repeated start preserves the
meter. On restart the delta finishes the previous run. The gateway strips
the field before dispatch and records private usage batches. Gaps, duplicates,
invalid calls and missing final reports make the total unknown. On resume,
the dashboard collector verifies its saved byte offset and prefix digest
before reading new usage. Missing coverage stays unpriced. The protocol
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
and `--stop-condition JSON`. Use a ScummWEB build with native tick stopping.
The worker freezes at the first matching completed tick, including during
warmup, waits and held input. A match during startup returns an ended session.
During a batch, `act` returns `{"phase":"ended"}`, earlier requested
images and the terminal view. A gesture that finishes on that tick counts
as executed. An interrupted gesture is stopped and later tuples are skipped.
For example, a 9,000 ms wait interrupted after 203 ms retains its requested
duration in `actions` and reports `stopped_ms: 203` in recovery. The game
cannot resume. The private receipt records `terminal_tick`. The audit under
`runs/` counts every submitted tuple.
Keep `variables.jsonl`, `result.json` and the terminal PNG private. Each trial
requires fresh output paths. Missing evidence cannot establish success.

Before returning an ended phase, ScummBench saves the final action outcome
and observation, recording, clock and metrics, then writes the private success
receipt. The manifest records `status: stopped` and `reason: terminal`.
Status and turn recovery remain available until close. Closing or disconnecting
does not rewrite the result. If finalization fails, the call returns an error.
When storage permits, the manifest records `status: incomplete` and the
private failure receipt preserves the native match under `native_match`.
Successful recording and independent replay verification are separate checks.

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
