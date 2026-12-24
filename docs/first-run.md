# Running a local game

Use an installed ScummBench CLI and a clean ScummWEB checkout with its
input-enabled local engine. See ScummWEB's `docs/agent-backbone.md`.
Use only a trusted agent on the local host.

## Start from AgentSCUMM

Run `scummbench dashboard`. It serves the local results page and a Streamable
HTTP MCP endpoint. Register once with `codex mcp add scummbench --url http://127.0.0.1:47833/mcp`.
For an existing registration, rename `[mcp_servers.agentscumm]` to
`[mcp_servers.scummbench]` in the Codex configuration and preserve the URL
and other settings. Use a fresh connection after active games finish.
Connect Codex after startup. Keep the process running while playing. Open
the printed dashboard URL and select the game and open **Live**. Dashboard
games never open a native window. Closing the tab leaves the game running.
With FFmpeg and libx264 available, new full-game and interactive sessions
also appear in **Replays**. [Download a snapshot](replays.md) during play
or after closing the session. Sharing a replay requires separate publication.

Use `--port 0` for a disposable port and register
the printed endpoint if you use a different port.

By default the dashboard uses sibling AgentSCUMM and ScummWEB checkouts.
Place extracted editions under `<scummweb>/.local/replay/games/<target>/`.
Set `SCUMMBENCH_HEADLESS_GAMES` to change the games root. Explicit paths in
ScummBench's ignored `.local/dashboard.json` take precedence.

```json
{
  "playerDir": "/absolute/agentscumm",
  "scummweb": "/absolute/installed/scummweb",
  "games": "/absolute/games"
}
```

Use one local client per game on a trusted machine. The dashboard rejects
browser-originated MCP calls. Each HTTP session owns an isolated worker.
Pass the prepared scope UUID as `run_id` and verify `scummbench.agent` on
the ready response. The game freezes between calls. Retain the returned
`runId` and `sessionId` for [HTTP recovery](agent-protocol.md#recovering-a-dashboard-game).
Keep the dashboard running. An explicit game close is permanent.

The configured ScummWEB checkout is also the default for `scummbench paths`
and standalone headless commands. Use `--scummweb` or `SCUMMWEB_DIR` to
override it outside the dashboard.

Standalone stdio uses the same [seven gestures](agent-protocol.md#player-gestures-v2).

```sh
scummbench mcp --games /absolute/games --player-dir /absolute/agentscumm
```

## Use a ScummWEB library

In [ScummWEB](https://scummweb.tsilva.eu/?connect=scummbench#library), choose
**Manage library → Connect ScummBench** once. Open
[ScummBench](https://scummbench.tsilva.eu/) in the same browser profile.
**My games** shows included games and recognized, saved imports. Adding,
removing or restoring a game in ScummWEB updates the open library. Turn off
**My games** to browse the full catalog. **Disconnect ScummBench** stops sharing.

This requires browser storage and shares only catalog IDs between the two
pages. Temporary imports and titles without a matching catalog ID stay out
of this view. The hosted dashboard does not run games or receive your files.

### Connect a local player

For agent play, keep the original trusted ZIPs and ISOs in one folder or
its subfolders, one game per archive. Install the matching ScummWEB app and
backbone dependencies. The browser and local player need separate access.

1. Set `"library": "/absolute/archives"` in ScummBench's private
   `.local/dashboard.json` or pass the folder when starting the dashboard.
   Use a ScummWEB checkout with automatic archive selection support.

   ```sh
   scummbench dashboard --library /absolute/archives --scummweb /absolute/scummweb
   ```

2. Open the printed `http://127.0.0.1` address, choose **Pair local player**
   in Game Library and copy the code. Keep the same dashboard port across
   restarts. The default is 47833. Use `--port PORT` to choose another.
3. In [ScummWEB](https://scummweb.tsilva.eu/?connect=scummbench#library)
   open **Manage library**, paste the code and choose **Pair local player**
   within five minutes. Allow local network access if prompted. Pairing
   replaces the previous link and selection for this folder.

Add, remove and undo in ScummWEB. Only saved local ZIP and ISO fingerprints
go to the paired dashboard. It updates `scummweb-library.json` in the
archive folder. Keep the drive writable. The first lookup can take time
while the player matches archives. New starts and `list_games` read the
current selection. **Installed** refreshes when the dashboard regains focus.
Removal leaves the original and running sessions alone. A game saved only
in the browser needs a matching archive on disk.

If the dashboard or drive is offline, the last successful selection remains
in effect. ScummWEB retries while the library is visible and on reopening.
**Disconnect paired player** clears the list when the dashboard is reachable.
You can also disconnect from the dashboard's pairing dialog. If the port
changed, choose **Forget offline link** in ScummWEB and pair again. Forgetting
or clearing browser data alone leaves the selection in place. The dashboard keeps a verifier
under its private profile directory. Pair again if that directory changes.

For stdio MCP, set `SCUMMBENCH_LIBRARY` to the same folder. The dashboard
must be running to receive changes through the bridge. As a file-based
alternative, browsers with direct file writing can use **Connect local
player** and save `scummweb-library.json` in that folder. Reconnect if file
access expires. **Disconnect local player** clears the list and forgets the
handle. Use a single connection per folder.

Keep the generated lookup cache `.scummbench-sync.json` private. It contains
relative paths and archive metadata. No game files or browser saves are
copied into the selection. Keep the same archives selected for recovery
and engine replay. Only use folders you trust.

Choose the slug from `list_games`. For example, the full game's usual slug
is `the-secret-of-monkey-island` and its demo has a separate `-demo` slug.
Multiple copies get distinct suffixes. Unrecognized archives use a local
fingerprint ID. ScummVM detects the game at launch. A catalog match alone
cannot verify the edition, engine support or completion criteria.

### Manual fallback

Without either automatic connection, choose **Download local
selection** and refresh the private index after changes.

```sh
scummbench library --games /absolute/archives --manifest /absolute/scummweb-selection.json
```

Alternatively use `--index` in place of `--manifest FILE` to select every ZIP
and ISO under the folder. Both options write `.scummbench-library.json`,
skip hidden entries and symlinks, and report missing and unreadable archives.
An automatic selection takes precedence, even when empty. Omit both flags
to list the effective selection.

## Choose a standalone player

This separate runner requires the managed browser and a deployment serving
the game, runtime and native progress map. Use `scummbench run` only when ScummBench should launch a local line-protocol
player. The `--agent` option and `scummbench agents` list apply to this path.

With ScummWEB installed beside ScummBench, the CLI selects the clean checkout
and the default ScummWEB deployment automatically. The editable CLI works
from any directory.

```sh
scummbench games
scummbench agents
scummbench run --game queen --agent observer
```

`games` asks the selected ScummWEB backbone which games it can launch. Use the
short ID, catalog slug or a spaced version of the slug. For example, `queen`
and `flight-of-the-amazon-queen` start the same game under the same rules.
`scummbench doctor` verifies the connection and source revision without
launching a game. Map and edition compatibility are checked during play.

The built-in observer makes no model calls. It observes twice and stops with
`failure / agent_stopped` and exit code 1. Its cost is zero and progress may
still be 0%. Missing starting telemetry causes an infrastructure error before
the agent receives an observation.

## Read the result

Look for `progress.percent` and `model_usage.api_equivalent_usd` in the output.
Each attempt gets a unique directory under the checkout's ignored `runs/`
directory or the supplied `SCUMMBENCH_RUNS_DIR`. The output includes its
absolute path. For line-protocol runs, use `scummbench verify --run PATH`
with that directory. Verification checks local consistency only.

Run `scummbench dashboard` and open the printed loopback URL. Select a game
to see finished attempts, then select an agent to inspect progress against
cumulative cost or actions. The dashboard reads local evidence.
Stop it with Ctrl+C. For a private experiment use `--out` with a new directory
outside configured result stores. Existing directories are never overwritten.

## Add a named agent

Put a trusted executable named `my-agent` or a [JSON agent profile](agent-protocol.md)
named `my-agent.json` in `local/agents/` under the ScummBench checkout.
Choose one file per name. Names accept letters, digits, hyphens and underscores
and start with a letter or digit. The name `observer` is reserved for the demo.
For AgentSCUMM, start the game in its own Codex thread. The dashboard serves MCP and [reports usage automatically](agent-protocol.md#external-mcp-players).
Watch progress and cumulative API-equivalent cost in
`scummbench dashboard` during play. Close the session to finalize the result. No named executable or price sheet is needed.

An executable takes no command line arguments. Use a profile to supply arguments
or an absolute working directory. Named agents start in the ScummBench checkout
by default. The agent reads observations on stdin and writes one decision per
line on stdout. Bare names never select a program from the shell search path.

For automatic costs, save a matching [price sheet](agent-protocol.md#full-game-model-usage)
as `local/agents/my-agent.prices.json` and report usage in each decision.
Missing usage or rates leave cost unknown.

```sh
scummbench run --game queen --agent my-agent
```

## Overrides

The first applicable ScummWEB selection wins. A broken or stale selection fails
before play. The runner never retries against a different checkout.

1. An explicit `--backend PATH` points to a pinned configuration.
2. `SCUMMWEB_DIR` selects an absolute ScummWEB checkout.
3. ScummBench checks `local/full-game.json`, then `local/backend.json`.
4. The sibling `../scummweb` is the default.

Without a configuration file the CLI pins the clean checkout revision for
that attempt and uses `https://scummweb.tsilva.eu`. To pin a different
deployment across runs, run these commands from the ScummBench checkout.

```sh
mkdir -p local
scummbench init-config --scummweb /absolute/path/to/scummweb \
  --base-url https://your-scummweb-host.example --out local/full-game.json
scummbench doctor
```

The source pin does not verify the deployed runtime or assets. For manual
runs, `--agent PATH.json`, `--prices PATH` and `--out DIR` still work. Omitting
`--game` retains the original short task. All runs are development evidence
with `official_eligible: false`.
