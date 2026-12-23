<p align="center">
  <img src="logo.png" alt="ScummBench cursor detective reviewing an evaluation clipboard" width="256" />
  <br />
  <!-- repo-tagline:start -->
  <strong>🧭 Evaluate agents through adventure games 🕹️</strong>
  <!-- repo-tagline:end -->
</p>

<p align="center">
  <a href="https://github.com/tsilva/scummbench/actions/workflows/ci.yml?query=branch%3Amain"><img src="https://img.shields.io/github/actions/workflow/status/tsilva/scummbench/ci.yml?branch=main&amp;label=CI" alt="CI workflow status on main" /></a>
  <a href="https://github.com/tsilva/scummbench/actions/workflows/production-delivery.yml?query=branch%3Amain"><img src="https://img.shields.io/github/actions/workflow/status/tsilva/scummbench/production-delivery.yml?branch=main&amp;label=Deploy" alt="Production delivery workflow status on main" /></a>
  <a href="https://github.com/tsilva/scummbench/blob/main/pyproject.toml"><img src="https://img.shields.io/badge/Python-%E2%89%A53.11-blue" alt="Python 3.11 or newer" /></a>
  <a href="https://github.com/tsilva/scummbench/blob/main/package.json"><img src="https://img.shields.io/badge/Node.js-%E2%89%A522-blue" alt="Node.js ≥22" /></a>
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

Using [AgentSCUMM](https://github.com/tsilva/agentscumm)? Start the [local dashboard](docs/first-run.md#start-from-agentscumm) before opening Codex. Its MCP runs headlessly with the local ScummWEB engine and extracted games.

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
