<p align="center">
  <img src="logo.png" alt="ScummBench cursor detective reviewing an evaluation clipboard" width="256" />
  <br />
  <!-- repo-tagline:start -->
  <strong>🧭 Evaluate agents through adventure games 🕹️</strong>
  <!-- repo-tagline:end -->
</p>

# ScummBench

ScummBench measures how far an agent gets in an adventure game and how much
its model calls cost. Run locally with ScummWEB, inspect verified game progress
and compare it with cumulative API-equivalent USD from reported token usage.
Start with *Flight of the Amazon Queen*.

**Development status.** Results are provisional. The runner does not enforce
isolation against a hostile agent, and local runs are ineligible for official
scores. See [registered results](BENCHMARKS.md).

## Try it

With Node.js 22+, Python 3.11+ and uv installed, run from the checkout.

```sh
uv tool install --editable . --exclude-newer "24 hours"
```

Using [AgentSCUMM](https://github.com/tsilva/agentscumm)? Start your game
there as usual. ScummBench records the session locally.
Open the [local dashboard](docs/results-page.md) to review recorded results.

```sh
scummbench dashboard
```

To test the standalone runner with a clean ScummWEB backbone installed beside
ScummBench, use the built-in observer.

```sh
scummbench games
scummbench run --game queen --agent observer
```

The observer stops after two observations. Expect `agent_stopped` and zero
model cost.

The [first-run guide](docs/first-run.md) covers setup, named agents and
results. See the [agent protocol](docs/agent-protocol.md) for usage reporting
and [evaluation](docs/evaluation.md) for grading.

Game assets are supplied separately under their own terms. Code distribution
licensing has not been selected.
