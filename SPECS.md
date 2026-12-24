# ScummBench commitments

ScummBench evaluates agents playing adventure games through ScummWEB's backbone. The first game is Flight of the Amazon Queen. AgentBench is excluded.
Any agent harness may participate through the documented interface.

The initial benchmark runs locally and accepts no remote submissions. Publishing
verified display results is independent of collecting local evidence. Keep the run specification, evidence and grading portable so a
future participant can supply the compute and model access without ScummBench
funding either. Local consistency checks alone never establish official eligibility.

An MCP player initiates play. Starting a game creates a benchmark session
automatically. Reusing an active game preserves the session and its accounting.
Resolve omitted game fields against the active session. Changing the game or
run scope requires a close. Only an explicit restart can replace a live attempt.
Starting the local dashboard also serves MCP over loopback HTTP. Each connection
isolates the worker, profile, history and accounting. AgentSCUMM needs no launcher.
ScummBench records the current clean player version and Git commit on every new
game and keeps the original identity on reuse. A local collector binds Codex
usage to the prepared save scope and forwards only model, tier and token counts.
Missing telemetry stays unknown. Standalone stdio remains available. The standalone line-protocol runner
still selects a local player and game by name and accepts manual overrides.

The benchmark compares agents one game at a time. Each attempt
starts fresh and reports the furthest progress verified by ScummWEB and the
total API-equivalent model cost in USD for the entire attempt. Unfinished runs
count, including spending after the last milestone. Only a verified ending
earns 100%. Missing progress or cost stays unknown. Separate puzzle and chapter
suites and a combined score across games are out of scope for now.

All new AgentSCUMM gameplay uses ScummBench exclusively. The dashboard and
standalone clients use the same gateway with no direct backend fallback.
The dependency direction is AgentSCUMM → ScummBench MCP → ScummWEB backbone.
ScummBench never launches or imports AgentSCUMM code, including for archive
registration. ScummWEB owns controls, captures and mechanical telemetry;
ScummBench owns evaluation policy and result verification.
Existing live sessions are preserved; new connections must expose mediation
provenance. ScummBench owns all benchmark registration and its canonical BENCHMARKS.md,
including migrated historical AgentSCUMM records and verified private archive
copies. Original conversation archives remain intact. Every new AgentSCUMM
playthrough records its agent package version and clean starting commit, including
resume revisions, separately from ScummWEB and benchmark contract versions.

ScummBench exposes one [player MCP](docs/agent-protocol.md#external-mcp-players)
with `list_games`, `session`, `act` and `observe`. All player MCP sessions run headlessly.
Input v2 provides complete hover, click, drag, key or chord, text, wait and
capture gestures. ScummWEB handles motion and timing. Validate the entire
batch before dispatch. Never carry held input between gestures. Bindings
are static per edition and reveal no scene information. Users can inspect a
native hold menu, choose by location or cancel with all inputs released.
Return an opening image, intermediate requested captures and one final view
per batch. A duplicate may return an unchanged marker. A lone screenshot
always returns the image. Keep identifiers and receipts out of routine
responses. The engine clock freezes between turns. Closing ends the game.
On compatible engines, keep a rolling minute of player-visible frames at
up to 8 samples per virtual second, subject to a per-session memory limit.
Report the available interval and actual gesture completion times relative
to the opening view. A single read-only observation tool returns timestamped
frames or an on-demand video clip. History reads must preserve the clock,
input state and replay evidence. Never pace the engine to a media clock.
Record decisions, gestures and virtual time separately. One private,
append-only action log supplies the MCP trajectory, live dashboard, replay
timeline, recovery and action metrics. Number each submitted gesture once
within a session. Preserve confirmed execution, known failures, skipped
gestures and uncertain delivery separately, including on partial turns.
Private native trials freeze on the first matching completed tick, including
during startup and timed input. Record a partially executed gesture as stopped
with its elapsed game time. Skip the suffix and replay only the recorded input
through that tick. A terminal worker cannot accept another gesture.
Finalize the recording, clock and metrics before confirming native success.
Retain read-only recovery until close. A failed finalization must preserve
the detected match as incomplete evidence wherever storage permits.
Keep keys and typed text out of spectator and replay data.
Sync the opening frame, submissions and individual gesture checkpoints during
play. An interrupted MCP session survives worker loss, idle eviction and host
reconnection. Rebuild the same attempt from its original start and verify
the runtime, native input, virtual clock, tick and image evidence through
each confirmed gesture. Reject divergence and preserve uncertain and skipped
delivery without reissuing either. Report the restored boundary to the agent.
Preserve pending menus, evidence and accounting. Count restored actions once.
Only one connection controls the game at a time. Recover the latest or a selected
turn and its captures without input. Duplicate requests on the same transport must
never dispatch twice. Recovery cannot start a new attempt.
Discard a late response to a timed-out request once without disturbing the
connection or silently resending input.
AgentSCUMM owns no runtime, native window or spectator.

The opt-in [headless diagnostic](docs/agent-protocol.md#headless-development-batches)
runs independent line-protocol players in parallel through ScummBench. ScummWEB
freezes virtual time between turns. Gameplay saves trajectories without replay
verification by default. When explicitly requested, a separate bounded pool
replays each trajectory in a fresh worker while gameplay continues. Only
matching replays count as verified. In that mode the batch waits for all
verification results.
The local dashboard lists headless attempts automatically, including earlier
batches. The Live tab shows concurrent headless games and recent sanitized
actions during play. Watching must preserve the agent's inputs, observations
and virtual game clock. After play, the same run links to its on-demand replay.
Keep video encoding out of the action path and label observation-only playback.
Diagnostics have no score, cost estimate, benchmark registration or automatic publication.
The batch process format remains available for existing local players.

The global `scummbench` command supports `uv tool install --editable` from this
checkout. It runs the live repository implementation, so subsequent source and
task edits take effect on the next invocation without reinstalling. Already
running workers change only on an explicit reload or recovery after failure.
Interactive MCP connections support routine gateway and backbone updates without
restarting Codex. Reload preserves saved profile data, requires idle sessions and
clean committed source, verifies replacement provenance, and never replays game
inputs. Incompatible tool schemas still require host reconnection. Existing
connections need one refresh to adopt this capability. Node.js 22+ remains required.

- Task definitions version the starting state, visible objective, permitted
  inputs, budgets, and engine-state success condition.
- The evaluator grades independently of player claims. ScummWEB backbone receipts and
  native telemetry establish success; screenshots support auditing.
- Each attempt owns a fresh process and profile. Previous saves and memories are
  not reused. ScummWEB assets and runtime stay outside this repository.
- Closed-book development runs disclose their isolation limitations. Official
  evaluation requires enforced access boundaries, verified runtime/assets and
  resets, and a frozen protocol; these gates cannot be inferred from a clean Git
  revision or successful launch.
- Results preserve every outcome, configuration and source provenance, budget
  use, and available usage telemetry. Unknown values remain null with reasons.
- Identified MCP launchers can supply per-call usage automatically. ScummBench
  must isolate accounting from game controls, replay cumulative costs against
  the saved rates, and leave incomplete totals unknown. A closed session covers
  its own model calls only. Whole-conversation estimates cannot replace them.
- Short tasks and full-game completion are separate evaluation categories.
  Existing assisted playthroughs are development evidence, not controlled scores.
- ScummBench records standalone runs and interactive sessions locally. Its
  dashboard reads this evidence without credentials. Only HTTP clients require
  the dashboard process. Interactive play remains ungraded. The separate results publisher
  can send verified display data on configured installations.

The initial release is a development implementation. Its included task reaches
the opening hotel's laundry room from a fresh launch. Local full-game attempts
use a separate native win rule. Full-game results remain provisional pending
live validation. Checkpoint tasks, deterministic stepping, enforced isolation
and statistically powered model comparisons require later validation.

A separately linked local player reads ScummWEB's current archive selection
on discovery and launch. After one-time pairing, changes in the hosted
ScummWEB library automatically update the local selection, including in
browsers without direct file writing. Send only archive fingerprints as
library data. Read matching originals from the configured folder in place.
Removing a game prevents new launches of that copy
without interrupting play or deleting files. Keep browser permissions, saves
and archive paths private. Use the same headless MCP, live view and replay
path. Distinguish full games from demos and verify the edition for replay.
Library membership alone establishes neither compatibility nor a grading rule.

ScummWEB owns personal library membership. After an explicit connection,
show included and recognized saved titles in My games in the same browser
profile. Reflect additions, removals, undo and disconnection without a
second import. Share only known catalog IDs between the two production
origins. Keep the complete catalog available independently of
playability, local ownership or available results. Selecting a library poster
scrolls to that game's paused hero and preserves library filters. The hero
title opens the game's Runs page. View runs shows the game's run count and
opens the same page. With zero runs it is gray, disabled and labeled No runs yet.
Browse games returns to the filtered library. Where ScummWEB provides them,
show the game's screenshots and a link to its readme or license. Recently
Played orders games by latest recorded run and keeps missing progress unknown.
Preserve distinct catalog and benchmark identities,
including empty games. Replays and local Live views stay scoped to the game.
The catalog contains display metadata and references to ScummWEB artwork only.
Match ScummWEB's background gradient regardless of ScummBench's library size.
Match its image previews while heroes, posters and screenshots load.
Preserve the visible keyboard focus ring and
the working CDN thumbnail URLs. Match its carousel, gallery and sort controls. Keep title search,
activity filters and result counts. Label distinct editions that share a
title without changing their links or combining their evidence.

The results page presents one chart with stepped lines
at verified milestones and dated individual runs. The local explorer supports
cumulative API cost when available and preserves the actions view. Display API
costs in USD rounded to three decimal places. Keep the underlying measurements
at full precision. Results from different games
or benchmark versions stay separate. Verified ending evidence establishes
completion; unfinished attempts have no actions-to-finish value. Sample data is
explicitly labelled and remains separate from recorded results. See
[the results explorer](docs/results-page.md) for the display export and controls.

Local full-game attempts refresh during play by default. Display provisional
native progress, submitted actions and reported cumulative cost under the same
run ID as the final result. Stale snapshots must expire. Keep live data out of
public results and player observations. The loopback dashboard shows concurrent
attempts by run ID and a read-only spectator for each active game. For games
managed by dashboard MCP, **Live** is the only viewing interface. Suppress
native windows on launch, restart and resume. Keep the frame source private
and exclude native window controls from HTTP discovery and execution.
Standalone player MCP also suppresses native windows. Use existing
ScummWEB frames, recent sanitized actions and receipts, milestone progress and
cumulative API-equivalent USD. A focused viewer can scrub buffered frames while
live updates continue and return to the latest frame. Keep the action list and
metrics synchronized with playback. Show the game title and run statistics in
the banner with a link back to the game's runs. In live and replay views,
group actions by submitted turn, expanded by default, with elapsed times and
accessible receipt emoji. Load action rows as they approach the visible area
and keep rendering work bounded as runs grow. Selecting an action pauses
playback, seeks within available footage and highlights that action and
all later actions in the same turn. Only highlighted steps appear on the
game screen as numbered icons and connecting arrows. Keep descriptive labels
in the list. Show the whole path when a turn arrives, clearing
its steps as execution progresses. In live view, use recent decision intervals
to extend fast action highlights into idle time. Never advance ahead of
execution, delay the next turn or change recorded timings. Indicate when
the connected live view is waiting for agent actions.
Selecting a turn header pauses playback,
highlights every action in that turn and shows the complete diagram.
Let viewers step through its actions. Distinguish pending gestures from
confirmed ones and drags from inferred links between positions.
Use a CRT mode switch in the ScummWEB-style settings drawer in the header
for live games and replays. Remember the choice locally when possible and keep it separate
from captured frames. Distinguish estimated times
from recorded step times. Spectators must never generate game input,
additional observations or model usage. A missing spectator cannot block
play or grading. Final results still require independent
evidence checks. Recorded results also refresh from registered archive receipts. Missing progress is reported rather than inferred. Unknown or
dirty comparison provenance isolates a run in a legacy version. Progress samples
stay private to evaluation and results; they are never added to player observations.

Players can record a playthrough locally and export a portable, seekable
snapshot during play or after it ends. Explicitly published snapshots appear
on the public dashboard under a stable run link. Playback synchronizes recorded
game frames, sanitized actions, receipts and available progress and cost totals.
Keep replay publication separate from verified results. Replay availability
confers no official status. Live broadcasting is out of scope. See
[playthrough replays](docs/replays.md).

Verified action and native-progress measurements can be recovered from unfinished
legacy archives even when screenshots are invalid. Image gaps remain explicit;
unknown action totals remain null. Progress snapshots without verified action
alignment have no fabricated chart trajectory or actions-to-finish value.


The public explorer is served at scummbench.tsilva.eu from a verified,
public-safe results feed published exclusively to Cloudflare R2. Finished, verified runs publish automatically without
manual source commits or snapshot deployments. Benchmark identities remain
separate, missing metrics remain explicit, and publication failures retry without
changing local evidence or grades. Its publication timestamp is explicit. The
local feed continues to refresh from finished private runs. Hosting never serves
private artifacts.
