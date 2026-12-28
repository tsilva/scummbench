# Results explorer

Select a poster in **Game Library** to scroll to the game's hero and pause
the slideshow. The link `?slide=<slug>` opens the same hero. Choose the title
or **View runs (N)** for results across benchmark versions. Games with no
runs show a disabled **No runs yet** button. **Browse games** and **Library**
return to the grid with your filters intact.

Select a screenshot to enlarge it, use the left and right arrow
keys to browse, and press Escape to return to the strip. **Recently Played**
shows games from the results feed, ordered by most recent run. Each card
counts runs across versions and shows the latest attempt's progress when known.

The full ScummWEB catalog appears even when a game requires an import in
ScummWEB or has no benchmark data. The filter button opens title search,
genre, sort and activity controls. The count shows how many games match.
Sort by featured order, title, release year, genre or studio. Unknown years
appear last in either direction. Search also matches edition labels such
as **SCI remake**. Press Escape to close the panel or **Reset** to clear it. Choose **With runs** to see only games
with recorded evidence. **Open a replay** opens the recording browser.

Each game has a shareable `?game=<slug>` page. **Runs** lists attempts by
UTC timestamp, newest first. A result uses its finish time when available.
Recordings without a result use their start time. A recording and result with
the same run ID share one row. **Watch live** opens the active viewer.
Selecting a benchmark agent opens its evidence and selects its version.

Local [headless runs](replays.md#headless-runs) appear in the same list with
their recording status. Their comparison stays separate from benchmark
curves. Select a standalone public recording with progress data to see its
unverified curve in isolation. The browser reads the sanitized index without
downloading video. A missing replay catalog leaves the local file picker usable
and the recording count unknown.

**Run comparison** shows live attempts and up to three past attempts in the
selected benchmark with measurements for the chosen view. Higher progress
ranks first. Ties favor fewer actions, tokens or dollars on the selected axis.
The table keeps the other attempts visible. Dots match rows to lines.

Choose **Progress vs actions**, **Progress vs tokens** or **Progress vs cost**
for a stepped plot. Each step holds the last observed progress until the next
milestone. **Progress per 1K tokens** and **Progress per $1** show cumulative
progress in percentage points divided by the corresponding budget used so far.
They connect sampled rates at shared budgets, including milestone positions
and endpoints. A flat progress plateau can produce falling efficiency as
spending increases. Zero spending has no rate. Input tokens include cached
input once. Add output tokens to obtain the total.

Try [the four-run sample](https://scummbench.tsilva.eu/?game=beneath-a-steel-sky&demo=1)
to explore all five metrics with illustrative data.

```sh
pnpm dev -- --port auto
```

Open the printed results URL. The page reads the local `/api/results` feed and
refreshes every five seconds while visible. Returning to the page refreshes it
immediately. Requests have a ten-second deadline, do not overlap, and stop when
switching to sample data. An outage keeps the last successful chart visible and
marks it as retrying; an initial outage shows an error. The chart follows the newest playing full-game attempt by default.
Selecting a game limits that behavior to the chosen game. Inspecting a historical attempt keeps that selection when other runs arrive.

The printed `?demo=1` URL uses entirely synthetic sample runs. It never mixes
sample and recorded data. Choose **Sample data** to return to
recorded results. The local feed reads private evidence. The public website
uses the separately published snapshot described below.

## Local sources

The local reader discovers active full-game attempts and finished runs under the repository's ignored `runs/` and,
when configured, `SCUMMBENCH_RUNS_DIR`. It also reads canonical registration
receipts in `.local/archive-registry/`. Alternative source directories can be
selected explicitly:

```sh
pnpm dev -- --port auto --runs /absolute/run-store --registry /absolute/receipt-store
```

`--runs` replaces the default run-store search. The server serves static assets
only from `web/`, plus read-only results, spectator and same-origin replay
download endpoints. Private trajectories, native logs, saved screenshots,
paths and evaluator predicates
are never served. It binds to
loopback, rejects unrelated Host/Origin headers, and needs no service credentials
or third-party dependencies. It is a local results server, not public production
hosting.

- Fixed-task attempts use ScummBench's existing offline verifier. Native progress
  samples in `evaluation.jsonl` are joined to `action_submission` timestamps.
  Task success does not imply full-game completion.
- Full-game runners replace a private `live.json`
  snapshot during play. They refresh it every two seconds, even during long
  actions. The local feed ignores snapshots older than 20 seconds. A missing
  native sample leaves progress unknown. Only final verification can show 100%.
  A live snapshot never triggers publication or enters the public feed.
- Historical interactive archives may contain a private `progress.jsonl`
  projection. Headless MCP sessions use `headless.json` for the local live
  feed and record diagnostic replays. They provide no verified score.
- New archive registrations store a public-safe chart projection in their private
  canonical receipt, after ScummBench verifies the portable archive. This uses
  ScummBench-owned Python code, never an agent checkout. Existing receipts without
  a projection need normal re-registration before they can contribute a curve.

Already-running gameplay processes retain their loaded implementation. They are
not restarted or modified to add capture. Verified portable archives without milestone evidence show submitted action totals
with progress and actions-to-finish explicitly unavailable. They have no chart line.
A declared completed status never supplies a fabricated 100% endpoint. The reader never repairs or rewrites a source run.

About reports how many sources were discovered, charted, still running, missing
progress or invalid. One bad or partially written run does not hide other valid
runs. Native progress changes across map revisions within a run, incompatible
counts, mismatched sessions and unverified endings are withheld. No percentage
is inferred from an agent's completion claim or a conversation ending.

## Playthrough replays

Use **Open a replay** to download a local recording at any point, review a portable
file, or browse explicitly published playthroughs on the public site. Matching
public run details link to the recording. The public **Live** tab shows
[opted-in broadcasts](replays.md#broadcast-a-run) from the replay bucket.
The site reads no private dashboard endpoints. See [recording, export and replay
publication](replays.md) for setup, privacy and limitations.

## Local full-game costs

Run `scummbench dashboard` to serve the read-only explorer on a loopback port.
During play, select **Live** in the header to see all sessions or open a
game and choose **Watch live** beside an active run. Each card shows
the current game, agent, short run ID, elapsed time, latest submitted step,
progress, action count and cumulative API-equivalent USD. Select a card to
watch the larger image and the current action. The game banner shows
the status, elapsed time and totals. **Back to runs** returns to the game's
list of attempts, where **Replay** opens a recording.

Live and replay viewers group up to 80 recent actions by turn. The newest
turn appears first, with its actions in submission order. Each turn starts
expanded. Action rows load as you scroll and are released when far out of
view. Use the chevron to collapse or reopen a turn. Each emoji indicates
the receipt state. Hover over it for the text description. MCP action and
turn numbers count submissions. Failed, skipped and uncertain gestures keep
their numbers. See [action outcomes](agent-protocol.md#action-log-and-recovery)
for the separate execution counts.

The [replay player](replays.md) shows a moving cursor and a small mouse
icon during playback. Pressed buttons turn dark gray. Gesture names stay
in the action list and paths appear during paused inspection.
The local live spectator shows the whole path when a turn arrives.
Amber icons mark submitted actions awaiting confirmation. Each step
stays visible at least until the next step starts or the turn finishes.
In a focused live view, the viewer uses recent gaps between decisions to
spread fast steps across roughly 80% of the expected interval, up to 1.5
seconds per step and eight seconds per turn. New turns appear immediately.
This only affects the live highlights. Game time, recorded timestamps and
replay speed stay unchanged. Without individual step times, several steps
may clear together in a replay.

**Waiting for agent** appears at the top left when the live view has caught up and the
action feed has no pending submissions. It clears when a turn arrives,
when you leave the live edge or when either feed becomes unavailable.

Select a turn header, including the count or time, to pause and highlight
every action in the turn. The chevron only expands or collapses the list.
Select any action during playback or while paused to highlight that step
and the rest of its turn. A brighter stripe marks the chosen step. Only
the highlighted actions appear on the image. Select the header again to
restore the full path. If the selection predates the buffered footage,
the viewer labels the diagram and keeps the current frame in place.

The numbers beside the icons match the action list, which shows the
labels and timings. A green pointer marks a click, a light
pointer marks a move and a hand marks a drag destination. A solid line
connects the endpoints of a drag. Dashed arrows show the order of positions
without claiming the mouse followed that path. Actions without coordinates
and failed or skipped inputs appear along the edge. Coral icons mark issues. Key names and typed
text stay private.
Use the arrows inside the turn to step through individual actions, including
those that share a frame. Resume or scrub to leave the diagram.

Open the gear in the header and find the **CRT mode** switch under
**Display**. It starts on and adds a curved bezel and ScummWEB's scanline
pattern. Turn it off for the normal edge-to-edge image. The browser
remembers your choice for live games and replays when storage is available.
Pointers and diagrams stay sharp in both modes. Neither mode alters the recording.

The list stays in place so you can compare nearby actions. Live jumps are
limited to the footage buffered in this tab. An ≈ marks an estimated time,
including steps mapped onto a compressed headless preview. Several actions
can share a frame.
A turn can span several scenes. Switch to **Milestones**
on full-game runs for progress changes with their action counts and costs.

For games started through the dashboard's MCP endpoint, watch exclusively
in **Live**. Neither HTTP nor stdio opens a native viewer. Dashboard status
reports `scummbench.spectator` as `dashboard` and `viewerOpen` as false.
The headless worker provides frozen frames and short previews during steps.
The grid polls about once per second and the detail view up to eight times
per second. Hidden tabs and offscreen cards pause polling. The feed can
reconnect while metrics continue to update. Live spectators have no audio
or game controls. A missing feed never blocks play.

Select the pause icon or drag the slider below the picture to review earlier frames.
The action list, pointer and banner totals follow the selected
frame while new frames continue to arrive. The play icon resumes from that point.
Drag the slider all the way to the right to resume live playback, even while paused.
The slider covers frames received in this tab since opening the focused
view, up to 4,800 samples or 48 MiB of compressed images. The oldest samples
expire first. Reloading clears the buffer. For earlier footage, use a
recording when available.

Above the **Runs** list, **Run comparison** shows each local attempt as a stepped
line. Hover to compare progress at the same game time. Select a run in the
legend to isolate it and select it again to restore the other lines.
When a live or older run lacks milestone times, the whole plot uses engine
ticks. Attempts without milestone readings remain in the legend and table.
Use **Actions** or **Turns** to compare totals even without a progress trace.
Local attempts remain separate from scored benchmark versions.

Headless runs also appear in **Live** and have a **Watch live** link in
**Runs**. The spectator shows progress, turns, action count and recent actions.
ScummWEB checks its milestone map when native telemetry changes. At each
confirmed gesture or observation the dashboard receives any new highs.
**Milestones** lists the percentage and engine tick for each increase.
Unavailable telemetry or a missing map leaves progress unknown.
The picture holds while the agent thinks because virtual time is frozen.
With a viewer connected, ScummWEB can sample up to six intermediate frames
per action batch. Viewers share a short buffer that gives priority to the
latest turn. Fast play can skip frames. The feed never waits for a browser,
starts a verifier or encodes video. Closing the run replaces the live link
with an on-demand replay when a trace is available. The **Recording** column
shows checkpoint counts and distinguishes saving, automatic reconstruction,
recovery and failure. Saving and rebuilding are excluded from the live count.
The dashboard exposes only status codes and counts from the private recording
metadata. The private heartbeat
refreshes every two seconds and expires after 15 seconds of silence.

The dashboard accepts only active IDs from local results or its private
headless catalog at
`/api/live/<run-id>/frame` and `/api/live/<run-id>/actions`. Each running
gateway or runner answers through a private local socket. Only the current
JPEG or headless PNG and a bounded list of action types, mouse buttons, click variants, numeric arguments, timestamps
and receipt states cross that socket. The browser never receives a viewer
capability or typed keys. No additional MCP observations, agent calls or
frame recordings are made by opening a spectator. The independent local recorder samples existing frames. Older runners can show metrics without a stream.
Treat the loopback dashboard as private. It has no remote authentication.

The selected game's Runs table lists recorded attempts
with progress evidence, actions, tokens, total API cost, outcome and UTC date.
Token counts use k for thousands and M for millions, rounded to one decimal
place. Hover for exact counts. The breakdown shows input, cached input and
output. Cached input is a subset of input and is counted once in the total.
Select an agent to switch the chart to its version and open that attempt.
The table is a history of individual attempts. It never aggregates across versions.

**Live** marks active attempts. The table shows submitted actions
and cost reported so far, including spending since the last progress milestone.
An outstanding model response is counted when its usage reaches ScummBench.
Closing the session replaces the live row with the verified result for the
same run ID. Incomplete final usage can leave the final total unknown.

For MCP and `--game` attempts, the loopback explorer can plot progress against
cumulative API-equivalent USD. It uses reported model tokens and a saved rate
sheet. The dashboard rounds API cost amounts to three decimal places in USD.
The Runs table trims trailing fractional zeros and displays positive costs
below $0.0005 as `<$0.001`. Missing costs stay **Unknown**.
Chart positions and recorded totals retain their original precision.
The chart defaults to actions and disables metrics with no aligned series. Inspect a run for the total, including any spending
after the last milestone. Automatic results publication excludes costs and
token counts. An explicitly shared replay can include usage on its timeline.
For metered headless streams, the chart follows the complete timeline of
usage and milestones even after older video chunks leave the live window.
A rolled index without a zero baseline or with missing deltas leaves
cumulative token counts unknown.

External MCP attempts can report usage batches during play. Only legacy or
manual reports with unknown totals can use a verified archive as a fallback. The local reader
checks the canonical manifest digest, game, native session, agent name,
version and clean commit before linking the price. The conversation and
benchmark have independent run IDs. The archive price covers the conversation,
which can include setup or multiple sessions. A registered archive can appear
while the game is still open. Missing milestone prices stay unknown and the
chart uses the actions axis when only a final total is available.

## Benchmark identity

Each version has a content-derived identity over the applicable task and budgets,
starting state, track, observation/control contract, ScummBench and mechanics
revisions, declared runtime and verified edition, progress-map revision and action
and completion definitions. Component changes stay separate. Player labels and
model configuration are not used to merge incompatible benchmark conditions.

Missing edition/runtime provenance, unknown starting conditions or a dirty/unknown
implementation produces a **Legacy** version isolated to that run. Matching HEAD
commits or progress-map hashes alone do not establish comparability. Legacy
archives are also isolated. Version IDs are stable for the recorded evidence;
there is no sequential version number to renumber when a late result arrives.

Only the selected game and version contribute progress curves. Selecting an
attempt from another version replaces the lines, labels and details. New
versions appear in the list without changing the version being inspected. No cross-version
trend, compatibility inference or retrospective rescoring of benchmark
results is performed. Local unscored headless attempts support separate
[progress recomputation](replays.md#recompute-headless-progress).

## Metric semantics

Actions count submitted records, including waits and explicit screenshots under
the recorded action definition. Entire batches are charged at their submission
timestamp. These timestamps are not exact low-level input-delivery times.

100% requires a native win flag. A completed short task or a rounded 100%
checklist cannot establish that the game ended. **Actions to finish** uses the
submission count at the first verified native ending, so later inputs do not
inflate it. The recorded total actions and original outcome remain available in
run details. Unfinished attempts have no actions-to-finish value. Archive curves
without a timestamped native ending cannot supply a completion cost.

Calendar dates identify runs. The default chart measures actions on the horizontal axis.
Individual trajectories do not establish completion reliability, statistical
improvement or official benchmark eligibility. A smaller completion cost applies
to that successful attempt; it is not a success-rate estimate.

## Display schema and interaction

The API uses display schema version 1 with `games`, each containing `benchmarks`
and their individual `runs`. Benchmark contracts expose the game edition, start,
track, progress revision, action definition, completion rule and toolset revision.
Available component commit IDs appear in run details. The response also includes
safe diagnostic counts and a deterministic `revision`; unchanged responses do not
rebuild the chart or disturb interaction.

Each run has an ID, label, date, total `actions`, `outcome`, `completion_verified`
and ordered `points` of `{ actions, progress }`. Optional `completion_actions`
records the native ending boundary separately from total actions. `finished_at`
retains the UTC cutoff for ordering attempts on the same day. Optional
`recorded_outcome` preserves the source result independently of native game win.

Samples must have nondecreasing action counts and verified high-water progress,
within the attempt's totals and time window. No zero baseline is invented if one
was not recorded. An unfinished curve extends its last verified high-water plateau
to its known action total. Completed curves stop at their native ending.

Hover over the chart or focus it and use the arrow keys to compare all lines
at the same budget. Home and End go to the first and last readings. Escape
dismisses the tooltip. Click a line or select an agent in the table for details.
Open **Verified milestones** in a run’s details for the plotted samples.
The page supports narrow viewports and reduced motion. Native records and local
checksums support auditing; they are not cryptographic attestation against a
hostile same-user process.

Historical archives are retained in ignored `runs/archives/` by canonical
registration, with their verified projections in private registry receipts. Each
is isolated as a legacy benchmark version because frozen comparison conditions
are missing. Agent package version and commit appear in run details when recorded;
they do not determine the benchmark version. Re-registering the same unchanged
archive is idempotent.

Summary-only legacy records can expose a native progress snapshot and action total
independently. Unknown totals display as Unavailable; snapshot percentages are
labelled separately from action-aligned trajectories. Run details disclose missing
image references, missing native progress and unavailable action alignment.


## Public website

The browser at [scummbench.tsilva.eu](https://scummbench.tsilva.eu) reads the public
R2 results document directly. The bucket allows cross-origin reads from that
production origin. The previous `/api/results` URL redirects to the same
document. Local development keeps its loopback results endpoint. Other hosted
origins display the packaged snapshot. Finished
benchmark runs and canonical archive registrations wake the
publisher after their local evidence is finalized. A per-user retry job catches
missed wakeups, offline failures and already-running sessions once per minute
while the machine is awake. No source commit or page deployment is required for
new results. The page polls every five seconds. The mutable results document
uses `Cache-Control: no-store`.

Publication uses the same verified display projection as the local explorer.
Archive manifest hashes are checked again. Private trajectories, screenshots,
paths, narratives and evaluator state never enter the outbox. Updates merge by
game, benchmark identity and run ID. Conflicting contracts cannot share a version.
Conditional R2 writes use the latest ETag from the authenticated object read
and retry conflicts, preventing a concurrent
publisher from silently deleting another publisher's results. Unknown metrics
stay null and legacy versions remain isolated.

The browser reads without a publisher credential. During an outage it retains
its last successful data. A missing initial object uses
the labelled bootstrap snapshot. About reports the last publication time.

### Publisher setup and operation

`local/results-publication.json` is owner-only, ignored metadata with this shape:

```json
{
  "version": 1,
  "enabled": true,
  "provider": "r2",
  "url": "https://scummbench-results.tsilva.eu/results/current.json"
}
```

The publisher requires the reviewed R2 uploader.
Publication wakeups pass the command without inheriting credentials or proxy settings.
The uploader uses a public placeholder and a short-lived Runvault session.
The broker signs reads and conditional writes exclusively for
`scummbench-results/results/current.json`. Source renewal stays separate
from application startup.

After testing the route, set `SCUMMBENCH_RESULTS_UPLOADER_COMMAND` to the reviewed
uploader's nonsecret JSON argument array and install retries.

```sh
python3 scripts/install-results-publisher.py --install --uploader-command "$SCUMMBENCH_RESULTS_UPLOADER_COMMAND"
```

To retry immediately, run `node scripts/results-sync.js --once`. Private outbox,
success receipts and pending status are in `.internal/publication/`. Failed
publication cannot alter an outcome or discard the outbox. Unchanged inputs do
not upload again. Inspect `status.json` and `receipt.json` for delivery state.

The checked-in `web/results.json` remains a bootstrap snapshot. `pnpm results:export`
can regenerate it explicitly, and `pnpm build` validates it while copying only
public assets into `dist/`. Runtime public data is independent of these assets.
The [Production deployment guide](deployment.md) governs code deployment;
it is separate from automatic result publication.
