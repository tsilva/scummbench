"""ScummBench rendering of verified conversation archives, including legacy tables."""
from datetime import timezone
import hashlib
import html
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
from . import archive_verify as EXPORT

require = EXPORT.require

LEGACY_BENCHMARK_HEADER = "| Status | Game | Date (UTC) | Model / effort | Walkthrough assistance | Completion time | Tokens | Total actions | Action sequences |"

LEGACY_BENCHMARK_SEPARATOR = "| --- | --- | --- | --- | --- | ---: | ---: | ---: | ---: |"

PREVIOUS_BENCHMARK_HEADER = "| Status | Game | Date (UTC) | Model / effort | Walkthrough assistance | Completion time | Tokens | Input tokens | Output tokens | Cached input tokens | Total API price (USD) | Total actions | Action sequences |"

ANNOTATED_BENCHMARK_HEADER = "| Status | Game | Date (UTC) | Model / effort | Walkthrough assistance | Completion time | Tokens | Input tokens | Output tokens | Cached input tokens (% of input) | Total API cost (USD) | Total actions | Action sequences |"

PREVIOUS_BENCHMARK_SEPARATOR = "| --- | --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |"

SEPARATE_CACHE_BENCHMARK_HEADER = "| Status | Game | Total API cost (USD) | Model / effort | Walkthrough assistance | Completion time | Total actions | Action sequences | Tokens | Input tokens | Output tokens | Cached input tokens (% of input) | Date (UTC) |"

SEPARATE_CACHE_BENCHMARK_SEPARATOR = "| --- | --- | ---: | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |"

INLINE_CACHE_BENCHMARK_HEADER = "| Status | Game | Total API cost (USD) | Model / effort | Walkthrough assistance | Completion time | Total actions | Action sequences | Tokens | Input tokens | Output tokens | Date (UTC) |"

PERCENTAGE_BENCHMARK_HEADER = INLINE_CACHE_BENCHMARK_HEADER.replace("| Input tokens |", "| Input tokens (% cached) |")

FLAT_BENCHMARK_HEADER = PERCENTAGE_BENCHMARK_HEADER.replace("| Tokens |", "| Total tokens |")

FLAT_BENCHMARK_SEPARATOR = "| --- | --- | ---: | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |"

PRE_AGENT_BENCHMARK_HEADER = FLAT_BENCHMARK_HEADER.replace(" Game |", "").rstrip() + " MCP version | MCP tools |"

PRE_AGENT_BENCHMARK_SEPARATOR = FLAT_BENCHMARK_SEPARATOR.replace("--- | --- |", "--- |", 1) + " --- | --- |"
BENCHMARK_HEADER = PRE_AGENT_BENCHMARK_HEADER + " AgentSCUMM version |"
BENCHMARK_SEPARATOR = PRE_AGENT_BENCHMARK_SEPARATOR + " --- |"

GAME_SECTION = re.compile(r"## (.+)\n<!-- agentscumm:game:([a-z0-9-]+) -->\n")

BENCHMARK_TIME = re.compile(r"<!-- agentscumm:recorded-through:([0-9T:.+-]+) -->")

BENCHMARK_NOTES = ("✅ marks a completed archive. Unfinished runs show the verified milestone count and latest milestone when available. "
                   "Otherwise they show a declared estimate or Unknown. "
                   "Time is elapsed conversation time (HH:MM:SS), including pauses and resumes, or elapsed so far for unfinished runs. "
                   "Tokens include cached/repeated input plus output; actions count submitted inputs, including waits. "
                   "Missing walkthrough declarations mean unspecified assistance, not unaided play.\n")

PREVIOUS_BENCHMARK_PRICING_NOTES = (
    "Input tokens include cached input; output includes reasoning. "
    "API price is API-equivalent model-token cost in USD, excluding separately billed tools and taxes. "
    "Standard assumed marks missing recorded processing tiers; Unknown means no verified archived price.\n"
)

PREVIOUS_RATE_NOTE = (
    "The rates date is when those prices were verified for the archive and can differ from the run date. "
    "Standard assumed marks missing processing tiers. "
)

ARCHIVED_RATE_NOTE = "The archive records the rate verification date and any pricing tier assumptions. "

BENCHMARK_PRICING_NOTES = (
    "Cache percentage is cached input divided by total input, rounded to two decimal places. "
    "It is N/A when total input is zero. Output includes reasoning tokens.\n\n"
    "Total API cost estimates what the recorded model tokens would cost through each model's default API provider. "
    "Each request uses the archived official rates for its exact model, processing tier and context length. "
    "Multiply uncached input, cached input and output by their respective USD rates per million tokens, "
    "divide by one million, and sum across requests. Apply separate cache-write rates when applicable. "
    + ARCHIVED_RATE_NOTE + "Unknown means no verified archived cost. "
    "The estimate excludes separately billed tools and taxes. [Pricing details](docs/run-archives.md#token-pricing)\n"
)

def private_directory(repo, directory):
    repo = Path(repo).resolve()
    EXPORT.archive_root(repo)
    require("/.local/" in (repo / ".gitignore").read_text().splitlines(), "Missing /.local/ exclusion")
    tracked = subprocess.check_output(["git", "-C", str(repo), "ls-files", "--", ".local"], text=True)
    require(not tracked, "Private run files must not be tracked")
    subprocess.run(["git", "-C", str(repo), "check-ignore", "-q", ".local/finalize-check.json"], check=True)
    directory = Path(os.path.abspath(directory))
    require(directory.is_relative_to(repo / ".local") and directory != repo / ".local",
            "Finalizer working directory must be inside the owning checkout's .local/")
    return EXPORT.safe_directory(directory)

def atomic_json(path, value):
    require(not path.is_symlink(), "Linked local state file")
    fd, scratch = tempfile.mkstemp(prefix=".state-", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            json.dump(value, stream, indent=2, ensure_ascii=False)
            stream.write("\n")
        os.replace(scratch, path)
    finally:
        if Path(scratch).exists():
            Path(scratch).unlink()

def public_text(value):
    return html.escape(" ".join(str(value).split()), quote=False).replace("|", "\\|").replace("`", "&#96;")

def benchmark_input(total, cached):
    if total is None:
        return "Unknown"
    if total == 0:
        return "0 (N/A)"
    if cached is None:
        return f"{total:,} (Unknown)"
    return f"{total:,} ({cached / total:.2%})"

def benchmark_usage(stats):
    cost = stats.get("api_cost") or {}
    api_price = "Unknown"
    if cost.get("status") == "priced":
        api_price = "$" + format(EXPORT.USAGE.rate(cost["total_api_price_usd"]), ",.2f")
    tokens = stats["tokens"]
    output = tokens.get("output_tokens")
    return [benchmark_input(tokens.get("input_tokens"), tokens.get("cached_input_tokens")),
            f"{output:,}" if output is not None else "Unknown", api_price]

def benchmark_status(stats):
    if stats["status"] == "completed":
        return "✅"
    progress = stats.get("verified_progress")
    if progress:
        label = progress["latest_milestone"] or "No milestones verified"
        return f"{progress['completed']}/{progress['total']} · {label}"
    estimate = stats.get("estimated_progress_percent")
    EXPORT.validate_progress(estimate)
    return f"~{estimate:g}%" if estimate is not None else "Unknown"

def benchmark_actions(stats):
    if stats.get("action_coverage") == "unavailable":
        return ["Unavailable", "Unavailable"]
    return [f"{stats.get('total_actions', sum(stats['actions'].values())):,}",
            f"{stats.get('total_action_sequences', stats['action_sequences']['count']):,}"]

def benchmark_marker(stats):
    digest = stats["trajectory"]["sha256"]
    require(re.fullmatch(r"[0-9a-f]{64}", digest), "Invalid trajectory checksum")
    return f"<!-- agentscumm:benchmark:{digest} -->"

# The Codex server used the player name in older runs.
GAME_SERVERS = ("scummbench", "agentscumm")


def benchmark_revisions(stats):
    git = stats.get("git") or {}
    if "agentscumm_gameplay_runtime" in git:
        return git["agentscumm_gameplay_runtime"]
    if stats.get("local_mcp_action_sequences") and not any(
            stats.get("mcp_tool_calls", {}).get(f"{server}.act") for server in GAME_SERVERS):
        return []
    return git.get("agentscumm_runtime") or []

def benchmark_mcp(stats):
    revisions = benchmark_revisions(stats)
    versions, inventories = [], []
    for revision in revisions:
        if isinstance(revision.get("gateway"), dict):
            revision = revision["gateway"]
        version = revision.get("mcp_version") or ""
        if not isinstance(version, str) or not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+(?:[-+][a-zA-Z0-9.+-]+)?", version):
            version = ""
        commit = revision.get("commit_id") or ""
        if isinstance(commit, str) and re.fullmatch(r"[0-9a-fA-F]{40}|[0-9a-fA-F]{64}", commit):
            version = " @ ".join(filter(None, (version, commit[:7])))
        version = version or "Unknown"
        if revision.get("dirty") is True:
            version += " (dirty)"
        versions.append(version)
        inventory = revision.get("mcp_tools")
        if isinstance(inventory, list) and inventory and all(
                isinstance(name, str) and re.fullmatch(r"[a-zA-Z0-9_.-]+", name) for name in inventory):
            inventories.append((version, ", ".join(sorted(inventory))))
    version_text = ", ".join(dict.fromkeys(versions)) or "Unknown"
    if inventories:
        partial = len(inventories) != len(revisions)
        inventories = list(dict.fromkeys(inventories))
        tools = inventories[0][1] if len({names for _, names in inventories}) == 1 else " / ".join(
            f"{version} · {names}" for version, names in inventories)
        if partial:
            tools += " (inventory unknown for some revisions)"
        return version_text, "Server · " + tools

    context_tools = (stats.get("agent_context") or {}).get("tools", {})
    prefixes = tuple(f"mcp.{server}." for server in GAME_SERVERS)
    startup = sorted({tool["name"].split(".", 2)[2] for tool in context_tools.get("available_at_start", [])
                      if tool["name"].startswith(prefixes)})
    if startup:
        coverage = " (partial)" if not context_tools.get("inventory_complete") else ""
        return version_text, f"Chat startup{coverage} · " + ", ".join(startup)
    prefixes = tuple(f"{server}." for server in GAME_SERVERS)
    observed = sorted({name.split(".", 1)[1] for name in stats.get("mcp_tool_calls", {}) if name.startswith(prefixes)})
    return version_text, "Startup unknown. Observed " + ", ".join(observed) if observed else "Unknown"

def benchmark_agent(stats):
    identity = stats.get("agent")
    if not identity:
        return "Unknown"
    revisions = [identity, *identity.get("resume_checkpoints", [])]
    return ", ".join(dict.fromkeys(revision["version"] + " @ " + revision["commit_id"][:7]
                                  if revision.get("version") else "Unknown start" for revision in revisions))

def benchmark_cells(stats):
    completed = EXPORT.USAGE.timestamp(stats["recorded_through"]).astimezone(timezone.utc)
    seconds = round(stats["wall_clock_seconds"])
    input_tokens, output_tokens, api_cost = benchmark_usage(stats)
    cells = [
        benchmark_status(stats), api_cost,
        ", ".join(stats["models"]) + " / " + (", ".join(stats["reasoning_levels"]) or "Unknown"),
        "Yes" if stats["walkthrough_urls"] else "Unspecified",
        f"{seconds // 3600:02d}:{seconds % 3600 // 60:02d}:{seconds % 60:02d}",
        *benchmark_actions(stats),
        f"{stats['tokens']['total_tokens']:,}",
        input_tokens, output_tokens, completed.date().isoformat(), *benchmark_mcp(stats), benchmark_agent(stats),
    ]
    # Keep the deduplication marker inside the row so Markdown renders one table.
    cells = [public_text(value) for value in cells]
    cells[6] += f" {benchmark_marker(stats)}"
    cells[10] += f" <!-- agentscumm:recorded-through:{completed.isoformat()} -->"
    return cells

def benchmark_row(cells):
    return "| " + " | ".join(cells) + " |\n"

def row_cells(line, count):
    cells = [cell.strip() for cell in re.split(r"(?<!\\)\|", line.strip())[1:-1]]
    require(len(cells) == count, "Invalid benchmark row")
    return cells

def upgrade_benchmark_table(text):
    """Upgrade the previous table without inventing missing archive measurements."""
    lines = text.splitlines(keepends=True)
    headers = [i for i, line in enumerate(lines) if line.strip() in (
        LEGACY_BENCHMARK_HEADER, PREVIOUS_BENCHMARK_HEADER, ANNOTATED_BENCHMARK_HEADER,
        SEPARATE_CACHE_BENCHMARK_HEADER, INLINE_CACHE_BENCHMARK_HEADER, PERCENTAGE_BENCHMARK_HEADER,
        FLAT_BENCHMARK_HEADER)]
    require(len(headers) <= 1, "Multiple benchmark comparison tables; resolve before registration")
    if headers and lines[headers[0]].strip() == PERCENTAGE_BENCHMARK_HEADER:
        lines[headers[0]] = FLAT_BENCHMARK_HEADER + "\n"
    elif headers and lines[headers[0]].strip() != FLAT_BENCHMARK_HEADER:
        position = headers[0]
        header = lines[position].strip()
        legacy = header == LEGACY_BENCHMARK_HEADER
        separator = {
            LEGACY_BENCHMARK_HEADER: LEGACY_BENCHMARK_SEPARATOR,
            SEPARATE_CACHE_BENCHMARK_HEADER: SEPARATE_CACHE_BENCHMARK_SEPARATOR,
            INLINE_CACHE_BENCHMARK_HEADER: FLAT_BENCHMARK_SEPARATOR,
        }.get(header, PREVIOUS_BENCHMARK_SEPARATOR)
        require(position + 1 < len(lines) and lines[position + 1].strip() == separator,
                "Invalid previous benchmark comparison table separator")
        lines[position:position + 2] = [FLAT_BENCHMARK_HEADER + "\n", FLAT_BENCHMARK_SEPARATOR + "\n"]
        position += 2
        while position < len(lines) and lines[position].lstrip().startswith("|"):
            cells = [cell.strip() for cell in re.split(r"(?<!\\)\|", lines[position].strip())[1:-1]]
            if header == INLINE_CACHE_BENCHMARK_HEADER:
                require(len(cells) == 12, "Invalid previous benchmark row")
                cells[9] = cells[9].replace("% cached)", "%)")
            else:
                require(len(cells) == (9 if legacy else 13), "Invalid previous benchmark row")
                if legacy:
                    cells[7:7] = ["Unknown"] * 4
                if header != SEPARATE_CACHE_BENCHMARK_HEADER:
                    cost = re.sub(r" · rates [0-9]{4}-[0-9]{2}-[0-9]{2}$", "", cells[10]).removesuffix(" (Standard assumed)")
                    cells = [*cells[:2], cost, *cells[3:6], *cells[11:13], *cells[6:10], cells[2]]
                total = cells[9].replace(",", "")
                cached = cells[11].partition(" ")[0].replace(",", "")
                if total.isdecimal():
                    cells[9] = benchmark_input(int(total), int(cached) if cached.isdecimal() else None)
                del cells[11]
            lines[position] = "| " + " | ".join(cells) + " |\n"
            position += 1
    text = "".join(lines)
    text = text.replace(PREVIOUS_RATE_NOTE, ARCHIVED_RATE_NOTE, 1)
    text = text.replace(PREVIOUS_BENCHMARK_PRICING_NOTES.strip(), BENCHMARK_PRICING_NOTES.strip(), 1)
    if BENCHMARK_PRICING_NOTES.strip() not in text:
        text = text.rstrip() + "\n\n" + BENCHMARK_PRICING_NOTES
    return text

def benchmark_sort_key(row):
    cutoff = BENCHMARK_TIME.search(row[10])
    return cutoff[1] if cutoff else row[10]

def game_table(title, game_id, rows):
    return (f"## {title}\n<!-- agentscumm:game:{game_id} -->\n\n"
            + BENCHMARK_HEADER + "\n" + BENCHMARK_SEPARATOR + "\n"
            + "".join(map(benchmark_row, sorted(rows, key=benchmark_sort_key, reverse=True))))

def read_table(lines, start, separator, columns):
    require(start + 1 < len(lines) and lines[start + 1].strip() == separator,
            "Invalid benchmark comparison table separator")
    end = start + 2
    while end < len(lines) and lines[end].lstrip().startswith("|"):
        end += 1
    return end, [row_cells(line, columns) for line in lines[start + 2:end]]

def migrate_flat_table(text):
    lines = text.splitlines(keepends=True)
    for start, line in enumerate(lines):
        if line.strip() == FLAT_BENCHMARK_HEADER:
            end, rows = read_table(lines, start, FLAT_BENCHMARK_SEPARATOR, 12)
            games = {}
            for row in rows:
                title = row.pop(1)
                games.setdefault(title, []).append(row + ["Unknown", "Unknown", "Unknown"])
            tables = []
            for title, rows in games.items():
                game_id = re.sub(r"[^a-z0-9]+", "-", html.unescape(title).lower()).strip("-")
                tables.append(game_table(title, game_id, rows))
            lines[start:end] = ["\n".join(tables)]
            break
    return "".join(lines)

def update_benchmark(text, stats, title):
    text = migrate_flat_table(upgrade_benchmark_table(text))
    # An old backend MCP version does not establish the agent procedure version.
    old_lines = text.splitlines(keepends=True)
    for index, line in enumerate(old_lines):
        if line.strip() == PRE_AGENT_BENCHMARK_HEADER:
            end, rows = read_table(old_lines, index, PRE_AGENT_BENCHMARK_SEPARATOR, 13)
            old_lines[index] = BENCHMARK_HEADER + "\n"
            old_lines[index + 1] = BENCHMARK_SEPARATOR + "\n"
            for offset, row in enumerate(rows, index + 2):
                old_lines[offset] = benchmark_row(row + ["Unknown"])
    text = "".join(old_lines)
    marker = benchmark_marker(stats)
    matches = text.count(marker)
    require(matches <= 1, "Duplicate benchmark identity; resolve before registration")
    new_row = benchmark_cells(stats)
    lines = text.splitlines(keepends=True)
    game_id = stats["game_id"]
    title = public_text(title or game_id.replace("-", " ").title())
    require(re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", game_id), "Invalid benchmark game ID")
    last_table_end = None
    for heading, line in enumerate(lines[:-1]):
        section = GAME_SECTION.fullmatch(line + lines[heading + 1])
        if not section:
            continue
        start = heading + 3
        require(start < len(lines) and lines[start].strip() == BENCHMARK_HEADER,
                "Missing game benchmark table")
        end, rows = read_table(lines, start, BENCHMARK_SEPARATOR, len(new_row))
        last_table_end = end
        for row in rows:
            if marker in row[6]:
                if stats.get("verified_progress") and row[0] != "✅":
                    row[0] = new_row[0]
                for index in (1, 5, 6, 8, 9, 10):
                    row[index] = new_row[index]
                # Older manifests may omit provenance already verified from the trajectory.
                for index in (11, 12, 13):
                    if (row[index] == "Unknown" or (index == 13 and new_row[13] != "Unknown")
                            or (index in (11, 12) and new_row[12].startswith("Server · ") and not row[12].startswith("Server · "))):
                        row[index] = new_row[index]
                lines[heading:end] = [game_table(section[1], game_id, rows)]
                return "".join(lines), False
        if not matches and section[2] == game_id:
            lines[heading:end] = [game_table(section[1], game_id, rows + [new_row])]
            return "".join(lines), True

    require(not matches, "Benchmark identity is outside a game table")
    table = game_table(title, game_id, [new_row])
    if last_table_end is None:
        position = 1 if lines and lines[0].strip() == "# Benchmarks" else 0
        lines[position:position] = ["\n", table] if position else [table, "\n"]
    else:
        lines[last_table_end:last_table_end] = ["\n", table]
    return "".join(lines), True
