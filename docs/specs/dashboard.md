# Dashboard interaction

These controls apply to the [ScummBench dashboard](../../SPECS.md#game-library).
The [results guide](../results-page.md) describes the display data and local setup.

## Library navigation

Selecting a library poster scrolls to that game's paused hero and preserves library
filters. The hero title opens the game's Runs page. View runs shows the game's run
count and opens the same page. With zero runs it is gray, disabled and labeled No
runs yet. Browse games returns to the filtered library. Show screenshots where
available and omit the license link from the hero. Recently Played orders games
by latest recorded run and keeps missing progress unknown.

Show one list of attempts per game, newest timestamp first. Mark live attempts
and link to their viewers in the same list. Include recordings without benchmark
results and merge a matching recording with its run. Place the chart above the
list. Keep progress curves scoped to comparable runs. Access version details
and milestone data through individual runs.

Show live attempts alongside the three highest-progress past attempts with
aligned measurements in the selected version. Break ties by lower use of the
selected resource. Use matching color dots in the table. Include token and
USD totals and keep missing measurements unknown. In the table, abbreviate
thousands and millions with k and M and omit trailing fractional zeros from
costs. Show input, cached input and output alongside the token total. Cached
tokens are part of input. Keep cumulative metered totals and all milestones
available to late viewers as the live video window advances. Leave missing
usage unknown. Offer actions, tokens and
cost as axes and average percentage points per thousand tokens or dollar as
efficiency views. A shared tooltip compares readings at one budget and leaves
out runs outside their observed range. Support pointer and keyboard inspection.
Keep standalone replays separate from ranked comparisons.

Preserve distinct catalog and benchmark identities, including empty games. Replays
and Live views stay scoped to the game. The catalog contains display metadata
and references to ScummWEB artwork only.

Match ScummWEB's background gradient regardless of ScummBench's library size. Match
its image previews while heroes, posters and screenshots load. Preserve the visible
keyboard focus ring and the working CDN thumbnail URLs. Match its carousel, gallery
and sort controls. Keep title search, activity filters and result counts. Label
distinct editions that share a title without changing their links or combining
their evidence.

## Milestone revisions

On the local Runs page, make it easy to find headless attempts that need
progress recomputed. Distinguish stale readings from absent ones and show
when the map or trace is unavailable. Keep earlier progress visible with
its status. Only chart comparable progress. Viewing results must never
start a replay to recompute milestones.

## Live viewing

A focused viewer can scrub buffered frames while live updates continue and return
to the latest frame. Keep the action list and metrics synchronized with playback.
In the local live spectator, show run statistics and a link back to the
game's runs in the banner.

For recordings and public broadcasts, use the game artwork as the backdrop
and keep Back to runs above the player. Preserve the picture's aspect ratio
and align the cursor and action diagrams to the visible video. Place the game
title on the VHS cassette below the screen. Put the scrubber, Play, previous
and next action, and speed selector on the deck in that order. The ∞ mode
plays at 1× and skips recorded idle intervals. Keep the deck counter in sync
with playback and scrub previews. Put live status, time, full-width metrics,
progress bar, actions and milestones in one translucent sidebar. Pulse the
live dot only during an active broadcast and keep it static for reduced motion.

Public Live lists only explicitly published broadcasts with a recent media
timestamp. Refresh discovery while the page is visible. Join near the live
edge, decoding from the previous keyframe. Allow seeking
back to the first recorded frame even for late joins. Load earlier video,
actions and pointer state on demand without waiting for finalization.
Freeze the slider bounds while dragging, preview the selected
time and seek once on release. Keep keyboard seeks immediate. New chunks must not
pull a playing thumb backwards at normal speed. Preserve paused and rewound
positions as new chunks arrive. Start at 1× and let faster broadcasts
move ahead. Preserve the selected speed even if playback catches up naturally.
Only seeking to the maximum follows the live edge at the fastest
supported speed. Keep the thumb at the maximum while following. Restore the
selected speed when rewinding or after finalization. Indicate
sustained waits for playable frames inside the picture. Keep the indicator
hidden during pauses, idle gameplay and buffered background retries.
At the last published frame of an active broadcast, show a small static
“Live · Waiting for next action” indicator. Reserve the central spinner
for waits for already published footage. At 1× behind the live edge,
preserve game speed across turns even if the agent advances faster.
When capture ends, extend the timeline to the full
recording at the same URL. Keep unverified broadcasts out of scored results.

Preload a bounded window of verified chunks in playback order. Adapt the
window to playback speed, restore keyframe dependencies after out-of-order
appends and verify the resulting buffered range. Recover a sustained gap
in published media without skipping time or interrupting playable footage.
Prioritize the new position after seeking and
keep catalog refreshes independent of playback. Reuse content hashes as
cache tokens across live viewing and replay. Keep the mutable catalog fresh.

## Live and replay controls

In live and replay views, group actions by submitted turn, expanded by default,
with elapsed times and accessible receipt emoji. Load action rows as they approach
the visible area and keep rendering work bounded as runs grow.

In the replay player, including public broadcasts, show one cursor during
playback. For new headless recordings, preserve each dispatched mouse move,
press and release on the engine clock. Rewinding into a gesture restores
the recorded button state. Keep estimated cues for older recordings.
Interpolate quick movements between recorded positions, arriving
at the action time. Place a compact white mouse with black outlines
beside the arrow. Darken only the pressed buttons, including the wheel
for middle clicks. Show a brief ripple at the point of each press,
including both presses of a double-click. Keep the ring stationary
with reduced motion. Preserve simultaneous holds and releases. Leave unknown buttons neutral and keep
gesture labels in the action list. Keep paths and numbered pins
for explicit paused inspection. Preserve recorded video and action timings.

Selecting an action pauses playback, seeks within available footage and highlights
that action and all later actions in the same turn. Only highlighted steps appear
on the game screen as numbered icons and connecting arrows. Keep descriptive labels
in the list. In the local live spectator, show the whole path when a turn
arrives, clearing its steps as execution progresses. Use recent decision intervals to extend fast
action highlights into idle time. Never advance ahead of execution, delay the next
turn or change recorded timings. Indicate when the connected live view is waiting
for agent actions.

Selecting a turn header pauses playback, highlights every action in that turn and
shows the complete diagram. Let viewers step through its actions. Distinguish
pending gestures from confirmed ones and drags from inferred links between
positions.

Use a CRT mode switch in the ScummWEB-style settings drawer in the header for live
games and replays. Remember the choice locally when possible and keep it separate
from captured frames. Distinguish estimated times from recorded step times.
