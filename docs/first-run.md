# Running a local game

Requires an installed ScummBench CLI and a clean ScummWEB checkout with its optional
agent backbone and managed browser installed. Follow the backbone setup in
ScummWEB's `docs/agent-backbone.md`. The chosen deployment must serve the game,
runtime and native progress map. Use only a trusted agent on the local host.

## Start from AgentSCUMM

Start the game in AgentSCUMM as usual. Its launcher supplies agent metadata
automatically. ScummBench records the game when the player starts it through
MCP. You can inspect the benchmark ID in `status.scummbench.run_id` and
the local results with `scummbench dashboard`.

Open the printed URL at any time. The local dashboard follows the newest
playing attempt and refreshes every five seconds while visible. Select a
specific version to keep inspecting it. Recording continues while the
dashboard is closed. Follow AgentSCUMM's usual
clean-revision checks before starting a new game.

## Choose a standalone player

Use `scummbench run` only when ScummBench should launch a local line-protocol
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
For AgentSCUMM, start the game in its own Codex thread. Its launcher opens
ScummBench MCP and [reports usage automatically](agent-protocol.md#external-mcp-players).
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
