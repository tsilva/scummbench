# Playthrough replays

## Record and review

Install FFmpeg with the libx264 encoder on the game host and make it available
on the worker's PATH. Check with `ffmpeg -hide_banner -encoders`. New ScummBench
interactive MCP and standalone full-game runs record automatically when the
ScummWEB viewer feed is available. The dashboard tab can stay closed.
Existing workers retain their loaded code. Old runs with only sparse agent
observations cannot be converted into continuous recordings.

1. Select a game and open **Replays** in the local dashboard. Select a recording
   to watch it directly or use **Download** beside
   the run ID to take a snapshot during play or save a finished recording.
2. Select **Open replay file** to review a `.scummreplay` package locally in
   your browser. This works on the public viewer too. Selecting a file never
   sends it to the server.
3. Select an action to pause at its time. The list and image highlight that
   action and every subsequent action in the same turn. Select a
   turn header to pause and restore its full [action diagram](results-page.md).
   During playback, a white mouse icon follows the arrow. Pressed buttons
   turn dark gray, including the wheel for middle clicks. A white ring
   expands and fades at the press location, twice for a double-click.
   With reduced motion the ring fades in place. Holds and drags keep
   the button dark until release.
   New headless recordings use the mouse movements and button changes
   dispatched by the engine, including during drags. Older recordings without
   this data estimate press timing. The action list identifies menu holds and
   drags even when the button is unknown. Motion between positions
   is inferred. The cursor follows video time on seeks and speed changes. With
   reduced motion enabled, it steps directly to each target. The list shows
   when receipts arrived, which can be later than the action itself.
   You can also scrub, change speed or select a milestone. Previous and
   next move between submission times.
   Select **∞** on the VHS deck to play at 1× and skip the middle of
   recorded idle scenes longer than five seconds. When the recording has
   no idle markers, this behaves like 1×.
   An idle scene can still contain action or usage events.

For a run outside the dashboard stores, use the same exporter from the CLI.
Choose a new output name for each snapshot.

```sh
scummbench replay --run runs/interactive/RUN_ID --out runs/first.scummreplay
scummbench replay --run runs/interactive/RUN_ID --out runs/later.scummreplay
```

Set `SCUMMBENCH_RECORD=0` before starting the dashboard or standalone process
to disable recording. Capture failure never changes the grade. If export
fails, check for `recording-error.txt`, FFmpeg support, a working spectator
feed, a writable destination, and free space for the video and the package.
Wait for the first complete video frames before exporting. A partial recording
can trail gameplay by a few frames. A finished recording means the session
closed, including stopped and unsuccessful attempts. Only independent
verification can supply the 100% milestone.

## Headless runs

For [linked local games](first-run.md#use-a-scummweb-library), keep
`SCUMMBENCH_LIBRARY` set on the dashboard if the archives live separately.
Without that override, local archives use the replay games root, falling
back to the dashboard configuration when no replay file exists. Reconstruction
requires the same archive fingerprint and verified engine trace. If you
removed the game, restore that edition in ScummWEB first.

The local dashboard discovers active and finished headless attempts under `runs/` and
`SCUMMBENCH_RUNS_DIR`. For another output location, pass its batch or parent
directory to `npm run dev -- --port auto --runs /absolute/store`. Older batches
use the summary timestamp and timing offsets to estimate the start time.
Each game’s **Runs** list includes these local, unscored attempts.
Choose **Watch live** during play. The focused live view offers **Play replay**
when the trace is ready, even if other games in the batch are still running. A failed
attempt without an engine trace stays visible without a Play link.

**Progress** follows ScummWEB's milestone map for the detected game and
edition. Each new high appears at the first engine tick that proves it,
including during a long wait. Seeking restores the latest percentage at or
before the playhead. The replay uses the original readings unless an explicit
[recomputation](#recompute-headless-progress) verified a new timeline for
the current map. **Unknown** means no
supported reading is available, including older captures without milestones.
A tracked game can show **0%**. These local readings carry no benchmark score.

The **Recording** column counts compressed input blocks saved during play.
The final block may be shorter and is included at close. A block holds up to
16,384 clock reads and polls combined. ScummWEB hashes telemetry as it arrives.
The private trajectory retains the compressed blocks and the final recording
contains the complete input, tick checks and digest. A recorder error invalidates
the trace even when the game kept running.

If an MCP worker cannot produce a complete recording, ScummBench rebuilds it
once from the confirmed action journal. **Recovered** means that the rebuilt
trace matched the saved checkpoints. Independent video verification still
runs on playback. **Recovery failed** means the reconstruction or second
capture failed. **Save failed** indicates a storage problem or file conflict.
Preserve the run directory and check space, permissions and the original
ScummWEB revision. Existing files are never overwritten. Closing an older
run does not upgrade the engine that produced its evidence.

For MCP games, the live dashboard and replay timeline use the same
[submitted gesture IDs and outcomes](agent-protocol.md#action-log-and-recovery).
Totals include every submitted gesture. A confirmed gesture appears as
`done` live and `replayed` in playback. A gesture interrupted by a terminal
tick appears as `stopped` in both. Its timing uses the recorded elapsed
duration. A held input ends with the recording, without a synthetic release.
Failed, skipped and uncertain gestures
retain their labels and consume no extra replay time. Only the engine trace
drives video reconstruction. Older decision-based traces remain readable.

For new interactive runs the opening trajectory row includes a private
`fixture` inventory. `version` holds the glue and Wasm hashes, `host` the
replay host and input module hashes, `args` the engine arguments, and `index`
the virtual file paths, sizes and hashes for the plugin, data, configuration
and starting assets. The SHA-256 of the compact JSON array
`[version, host, args, index]` must match `recording.input.identity`. This
inventory identifies the required inputs without redistributing them.
Never load code or choose local paths from a supplied recording.

Use the same trusted input-enabled ScummWEB checkout and extracted game
editions used for gameplay. The defaults are the sibling ScummWEB checkout
and its `.local/replay/games/` directory. Override them on the dashboard
process when using a separate worktree or another games folder. To persist
the choice, put the absolute paths in the optional `.local/headless-replay.json`
keys `scummweb` and `games`. Environment variables take precedence. These
settings are independent of the dashboard MCP driver.

```sh
SCUMMWEB_DIR=/absolute/scummweb SCUMMBENCH_HEADLESS_GAMES=/absolute/games \
  npm run dev -- --port auto
```

**Play** or **Download** starts a single local render with FFmpeg. Concurrent
requests for that attempt share the work. Matching engine playback compares
every saved observation and the final trace while streaming frames at 8 fps.
Playback follows virtual game time and skips agent thinking time. When the
engine, edition or replay checks are unavailable, the dashboard labels the
fallback **Saved observations only**. It holds each saved screenshot until
the next observation. This view cannot show motion between turns.

The dashboard caches completed packages as hidden `.scummreplay` files
beside the trace. Keep the store writable. Deleting a generated package
allows it to be regenerated on demand. Retain the original recording,
trajectory, screenshots and summary. Watching a run never changes its
verification status or publishes it.

## Recompute headless progress

Use `scummbench regrade` to list local headless runs and count candidates
without launching the engine. Use the same ScummWEB checkout, game directory
and library settings as local replay. Restrict discovery with `--runs DIR`
for a custom dashboard store. Filter by game slug or `--run UUID`.

```sh
scummbench regrade --game beneath-a-steel-sky
scummbench regrade --game beneath-a-steel-sky --apply
```

The local **Runs** page counts **Compute progress** (missing readings) and
**Recompute progress** (a different compiled map or tracker revision).
The count is a list of candidates. A matching game installation and successful
verification are still required. An unavailable map, unsupported or absent
recording, or ongoing capture cannot be recomputed. The progress chart uses
only readings on the current map. Actions and turns remain available separately.

With `--apply`, ScummBench checks one candidate at a time using ScummWEB's
headless verifier. It never calls an agent or encodes video. Replay must match
the recorded edition, input, engine checks and observed frames through the
final tick. The returned milestones must match the requested game and map.
A private `.progress-<revision>.json` beside the trace stores the new points,
engine times and a fingerprint of the original recording and trajectory.
Repeated runs reuse valid readings. A changed trace invalidates a derived
reading. Original metadata, usage, scores and published results stay unchanged.

The command reports counts and a status for each run. An apply pass exits
with code 1 if any selected runs failed or remain unavailable or pending.
For a failed check, verify the original runtime, edition and trace before
retrying. An observation video cannot establish native progress.
This command covers local headless diagnostics. It cannot upgrade legacy
videos, regrade archived benchmark scores or make a run official.

## What travels with a replay

The recorder samples ScummWEB's private cropped frame history at up to 8 fps.
It makes no MCP observations. The private run holds a fragmented H.264 video
and a separate display journal. Repeated frames are encoded using inter-frame
compression. New recordings use x264 veryfast at CRF 16 with a maximum
keyframe interval of 96 frames (12 seconds at 8 fps), scene cuts disabled,
and padding to even dimensions for 4:2:0 compatibility. No audio is recorded.
During a short outage the player marks missing footage. A prolonged interruption
can end the recording early, leaving an exportable snapshot.

Export reads a fixed prefix of complete video fragments. It remuxes video
without another lossy encode and includes the matching timeline. The package
starts with ASCII `SCUMMR01`, a four-byte big-endian JSON length, the 32-byte
SHA-256 of that JSON, the UTF-8 JSON index (up to 32 MiB), and a fast-start MP4.
The index includes the media size and SHA-256, run ID, start time, game, agent
identity when available, first-frame offset, duration, gaps, idle spans,
sanitized actions and receipt times, milestones, token counts and estimated
USD. Times are milliseconds from run start. Playback begins at the first
available frame. Unknown metrics stay unknown. Checksums support integrity
checks, not participant attestation.

The optional `pointer` array contains ordered snapshots of dispatched mouse
events. Each has game time `at` in milliseconds on the video timeline,
screenshot coordinates `x` and `y`, and the resulting `buttons` mask
(left 1, right 2, middle 4). Equal times retain dispatch order. An empty
array means no mouse input yet. With this field present the viewer ignores
gesture estimates, even for a turn still in progress. Live indexes include
the preceding state for late joins. Update both the dashboard and the
separately installed publisher before enabling this backbone capability.

The optional click field `variant` identifies `right`, `middle`, `double`,
`long` or `menu`. A plain click defaults to left. Double-clicks and holds
can also carry `button` set to `right` or `middle`. A menu preview can carry
the edition's `left` or `right` button when available. Drags can carry
`button` set to `left`, `right` or `middle`. Drags and menus without an
explicit button leave the mouse neutral. Upgrade the viewer and the separate replay
uploader before publishing recordings with this field. Older validators
reject unknown fields.

Actions in a batch share a submission time. New indexes include a positive
`turn` number and can include `stepMs`, the offset from submission to the
first frame sampled for that action or its scheduled start on the headless
game clock. Neither field changes receipt or submission times. For older
indexes, consecutive actions with identical submission timestamps form one
turn. The viewer estimates missing offsets from nearby samples, requested
waits and batch boundaries and marks estimates with ≈. Fast steps and
recordings with only saved observations can show the same frame for
multiple actions.

The public display schema excludes typed key values, raw messages, prompts,
native variable banks, evaluator predicates, saves, viewer URLs and machine
paths. **Review recorded snapshots before sharing them.** Any text or private
content visible inside the game image will also be visible in the video.
Publish only recordings you are entitled to share. Use packages from your own
trusted recorder. The uploader checks package structure and digests, but it
cannot assess the contents of arbitrary video supplied by someone else.

## Broadcast a run

The public [Live page](https://scummbench.tsilva.eu/replays.html?live=1)
shows opted-in video. Viewers need a browser with H.264 and Media Source
support. They do not need the game or a connection to the player's machine.

1. For headless games, start a new dashboard, standalone MCP or headless batch
   with `SCUMMBENCH_LIVE_CAPTURE=1`. New broadcasts sample the silent game
   surface at 8 fps on the engine clock. At 1× a ten-second in-game wait
   lasts ten seconds. Time spent deciding between turns adds no frames.
   If the engine advances faster than you watch, playback falls behind
   until you return to Live. The local spectator keeps its short previews.
   Capture requires ScummWEB frame history. Missing history or encoder
   overload stops capture without changing gameplay or the engine trace.
   Resumed sessions and runs with `SCUMMBENCH_RECORD=0` skip this extra
   capture. Viewer-backed runs continue to record wall time by default.
2. Run `scummbench broadcast --list` on the same host to find recent captures.
   Check the UUID, the game and your right to share everything on screen.
   **Publishing exposes video from the start of capture and future frames
   immediately, including any text visible in the game.** It also exposes
   the run ID, display identity, sanitized action history and any available
   progress, token counts and API-equivalent costs. Closing the uploader cannot recall public objects.
3. Start a separate publisher for exactly one trusted run. Supply your
   operator's authorized replay launcher as a JSON argument vector. The
   first element must be an absolute executable path. The command appends
   one absolute packet filename and runs without shell expansion. For example

   ```sh
   SCUMMBENCH_LIVE_CAPTURE=1 scummbench dashboard
   # In a second terminal
   scummbench broadcast --list
   scummbench broadcast --run UUID --publisher '["/absolute/path/to/replay-launcher","--file"]'
   ```

   A run directory also works for `--run`. Keep the publisher running until
   capture closes. It prints a stable public link after the first successful
   catalog update. If interrupted, repeat the same command with the original
   directory intact. The private `.pending.live.scummreplay` packet and
   `.broadcast.json` receipt support retry after uncertain network results.
   Only one publisher should operate on a recording at once.

Capture never signs requests. The operator launcher must run the approved
`scripts/replay-upload.js --file FILE` client in the separate environment
described below. The broker reads one packet and has no access to the run
directory. Install the updated client and viewer before the first broadcast.
There is no anonymous write API or automatic publication of all local games.

The publisher groups 24 complete fragmented MP4 pictures per chunk. The last
chunk may be shorter. Live encoding disables B-frames. The uploader checks
the packet, creates immutable hash-named objects, verifies object metadata
and conditionally advances the catalog after the previous index. A viewer
checks digests and decodes from the preceding keyframe. Live indexes retain
the current and previous keyframe groups, their actions and up to 80
preceding actions. Milestones and sanitized usage deltas remain in the
index from the beginning. An automatically metered headless recording starts
with a zero baseline at game time zero when coverage is known. Each delta
contains input, cached input and output counts alongside cumulative USD.
Model prompts, response IDs and private accounting records stay local.
Each entry in `stream.history` is the SHA-256 of the
live index covering one completed 24-second section, in order from the
start and excluding the current section. Seeking loads nearby indexes
and reuses the same video parts. Older broadcasts use the slower chain
of `stream.previous` links. Update the public viewer and the separately
installed publisher before starting a broadcast with history links.
A closed recording gets a full index with the same media and complete sanitized
timeline. A closed video makes no claim about game completion or score.

The player requests up to four video parts in parallel and appends verified
parts in playback order. It looks ahead about 30 seconds at normal speed and
up to 24 chunks at higher speeds. Pausing shortens the lookahead. Seeking
cancels obsolete requests and starts at the preceding keyframe. The browser
can retain some frames of a group after a rewind. When adding more frames
to that group out of order, the player restores the sequence from its
keyframe and checks that the requested time range is playable. If a
published chunk blocks playback for three seconds, the player retries
from the affected keyframe without moving the playhead. The browser
uses the full SHA-256 filename as the cache token for each immutable chunk
and index. Live viewing, replay and seeks reuse identical URLs. Failed video
requests retry with a fresh fetch. The changing catalog bypasses caches.
The public build versions the replay page's player and timeline imports
with the release commit so browsers request compatible modules together.

The player polls the catalog every 2.5 seconds independently of video loading.
Broadcasts open at 1×, up to six seconds behind the latest frame.
Faster gameplay can pull ahead. If you catch up, playback waits for new
frames and resumes at your selected speed.
Drag the scrubber all the way right to follow at 16×.
The thumb stays at the right edge while following. Rewind to return to
your selected speed. Pausing holds your position. A finished replay uses
the selected speed throughout. The scrubber reaches the first recorded
frame even if you join late. You can return there even after the player
has freed older video from memory. Drag to preview the timestamp and release
to seek once. New chunks do not change the timestamp under the pointer.
Keyboard seeks remain immediate.
Pausing or rewinding holds your place as new chunks arrive.
Press **Play** to continue from there or seek to the end to catch up.
**Live · Waiting for next action** appears in the corner when you reach
the last published frame of a live run. The agent may be thinking or
the next chunk may still be uploading. Playback resumes automatically.
The **Buffering video…** spinner appears only while the player waits
for already published footage. Both indicators appear
after 250 ms. A still scene with playable frames, a manual
pause or a retry while buffered video plays keeps the indicator hidden.

Capture, upload and discovery add to the delay. The live label expires
20 seconds after the last media timestamp, so keep host clocks synchronized.
For game-time streams, `stream.clock` is `game` and `stream.updated` records
when the publisher prepared the chunk. A long decision can temporarily
remove a run from Live. The same link keeps polling. The publisher waits
while the local producer heartbeat remains fresh. Older streams keep their
original timing. To review a past headless run at game speed, use its local
engine replay.
If capture fails before the final index, viewers can still seek from the
beginning through the last published chunk.
Budget for about 1,200 media objects, 1,200 indexes and 1,200 catalog updates
per hour of play, plus verification, retries and viewer reads. Monitor shared
R2 limits. Intermediate immutable indexes also consume storage.

## Publish an approved snapshot

Publishing is an explicit owner operation, separate from automatic benchmark
publication. The public website has no write endpoint. The release needs the separate replay storage and signing route below.
The existing results-only grant cannot publish replays.

The uploader entrypoint is `node scripts/replay-upload.js FILE.scummreplay`
inside the approved publishing environment. Its `--check` option probes the
catalog using HEAD only and returns a JSON read-only receipt. This accepts
an empty bucket and does not test write permissions. A successful upload
returns a stable dashboard URL of the form
`https://scummbench.tsilva.eu/replays.html?run=RUN_ID`. A later snapshot of the
same run extends that link. Publishing a finished replay seals it. A duplicate
is safe to retry. Older snapshots and identity changes are rejected.
A failed upload leaves the local package intact. Reuse it for a retry.

The CLI also accepts `--file FILE.scummreplay` for explicitly scoped file
access. For initial setup, use `--init-catalog` in the same publishing
environment to create an empty JSON array only if the catalog is missing.
It validates an existing catalog without replacing it. This lets the public
viewer show an empty listing before the first approved upload.

The publisher checks the timeline and hashes the entire video before writing.
It uploads the MP4 and timeline separately so the viewer can seek without
downloading the entire movie. A new snapshot is a complete new video object.
Unchanged objects are reused. Older objects remain available to existing
viewers and count toward storage. Monitor capacity before publishing frequent
snapshots. No automated deletion is performed.

### Operator setup

1. Provision the dedicated private-write R2 bucket `scummbench-replays` and
   attach the proxied read hostname `scummbench-replays.tsilva.eu`. Allow
   credential-free GET and HEAD from `https://scummbench.tsilva.eu` with
   Range support. Expose Content-Length, Accept-Ranges and Content-Range.
   Disable writes and listing on the public hostname. Keep error responses
   uncached. Serve only immutable hash-named media and indexes with long-lived
   caching. Bypass caching for `replays/catalog.json`. Check shared account
   capacity against [R2 limits](https://developers.cloudflare.com/r2/platform/limits/)
   and [included usage](https://developers.cloudflare.com/r2/pricing/).
2. Use a separate [bucket-scoped Object Read & Write credential](https://developers.cloudflare.com/r2/api/tokens/)
   for publication. Store the access key ID and secret access key in the
   broker's secret manager. The Runvault `scummbench-replays` route expects
   `SCUMMBENCH_REPLAYS_R2_CREDENTIAL` under `/scummbench-replays` in Production
   as a JSON object with `access_key_id` and `secret_access_key`. Keep the
   account provisioning token separate. Run the restricted Node client with
   a scoped loopback session in `HTTP_PROXY` and `HTTPS_PROXY` and the private
   proxy certificate in `NODE_EXTRA_CA_CERTS`. The client sends the public
   `scummbench_replays_placeholder` marker over HTTPS. Only the broker signs
   the request. Limit filesystem reads to the approved package, reviewed
   client and runtime. Verify the registration and read-only probe first.
3. Scope access under `replays/` to catalog GET, HEAD and conditional JSON PUT,
   plus HEAD and create-only PUT for SHA-256-named JSON and MP4 objects.
   Support 16 MiB multipart video transfers and abort of the specific pending
   upload. Preserve content type, cache policy, SHA-256 metadata, ETag and
   [conditional writes](https://developers.cloudflare.com/r2/api/s3/api/).
   Only update the catalog after verifying both objects. Check readback after
   the conditional update.
4. Verify a separately authorized synthetic upload, browser CORS, byte-range
   seeks, a snapshot replacement, playback on the public hostname, and cache
   freshness after the normal site release. Keep private recordings outside
   the site build. Recording and local review need no publisher credentials.
