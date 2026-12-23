"""Synthetic portable archives: registration never imports an agent checkout."""
import copy
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'python'))
from scummbench.registry import register
from scummbench.archive_benchmarks import benchmark_mcp
from scummbench.archive_verify import verify_run, verify_progress_curve


class ArchiveRegistryTests(unittest.TestCase):
    def test_gameplay_namespaces_preserve_provenance_and_deduplicate_inventory(self):
        stats = {"git": {"agentscumm_runtime": [{"mcp_version": "1.2.3"}]},
                 "local_mcp_action_sequences": 1, "mcp_tool_calls": {"other.act": 1}}
        self.assertEqual(benchmark_mcp(stats), ("Unknown", "Unknown"))
        for server in ("scummbench", "agentscumm"):
            stats["mcp_tool_calls"] = {f"{server}.act": 1, "other.status": 1}
            self.assertEqual(benchmark_mcp(stats), ("1.2.3", "Startup unknown. Observed act"))
        stats["agent_context"] = {"tools": {"inventory_complete": True, "available_at_start": [
            {"name": "mcp.scummbench.act"}, {"name": "mcp.agentscumm.act"},
            {"name": "mcp.scummbench.observe"}, {"name": "mcp.other.status"}]}}
        self.assertEqual(benchmark_mcp(stats), ("1.2.3", "Chat startup · act, observe"))

        stats["git"]["agentscumm_gameplay_runtime"] = [{"repository": "scummweb", "commit_id": "a" * 40,
            "gateway": {"commit_id": "b" * 40, "mcp_version": "0.1.0", "mcp_tools": ["session", "act", "list_games"]}}]
        self.assertEqual(benchmark_mcp(stats), ("0.1.0 @ bbbbbbb", "Server · act, list_games, session"))

    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix='scummbench-registry-')
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name).resolve()
        subprocess.run(['git', 'init', '-q', str(self.root)], check=True)
        (self.root / '.gitignore').write_text('/runs/\n/.local/\n')
        self.archive = self.root / 'runs' / 'fixture'
        (self.archive / 'screenshots').mkdir(parents=True)
        trajectory = b'{"type":"session_meta","payload":{"id":"fixture"}}\n'
        (self.archive / 'trajectory.jsonl').write_bytes(trajectory)
        (self.archive / 'screenshots/index.json').write_text('{"screenshots":[]}')
        self.stats = {
            'schema_version': 1, 'status': 'in_progress', 'game_id': 'synthetic-game',
            'trajectory': {'sha256': hashlib.sha256(trajectory).hexdigest(), 'records': 1},
            'source': {'records': 1}, 'screenshots': {'unique_files': 0, 'references_in_trajectory': 0},
            'actions': {}, 'action_sequences': {'count': 0}, 'tokens': {
                'input_tokens': 0, 'cached_input_tokens': 0, 'output_tokens': 0, 'total_tokens': 0},
            'models': ['synthetic'], 'reasoning_levels': [], 'walkthrough_urls': [],
            'recorded_through': '2026-11-11T10:00:00Z', 'wall_clock_seconds': 1,
            'estimated_progress_percent': 0,
        }
        self.write_stats()

    def write_stats(self):
        (self.archive / 'run.json').write_text(json.dumps(self.stats))

    def test_registration_is_portable_and_idempotent(self):
        result = register(self.archive, source_repo=self.root, store=self.root)
        self.assertTrue(result['benchmark_added'])
        self.assertEqual(result['results_owner'], 'scummbench')
        text = (self.root / 'BENCHMARKS.md').read_text()
        self.assertIn('synthetic-game', text)
        self.assertFalse(register(self.archive, source_repo=self.root, store=self.root)['benchmark_added'])
        self.assertEqual((self.root / 'BENCHMARKS.md').read_text(), text)

    def test_archive_wakeup_passes_only_the_explicit_uploader_command(self):
        (self.root / 'local').mkdir()
        (self.root / 'local/results-publication.json').write_text('{}')
        (self.root / 'scripts').mkdir()
        launcher = self.root / 'scripts/results-sync.js'
        launcher.write_text(
            'const keys = ["SCUMMBENCH_RESULTS_UPLOADER_COMMAND", "BLOB_READ_WRITE_TOKEN",'
            ' "HTTPS_PROXY", "INFISICAL_AGENT_VAULT_URL", "UNRELATED_TOKEN"];'
            'require("node:fs").writeFileSync("wake.json",'
            ' JSON.stringify(keys.filter(key => process.env[key] !== undefined)));'
        )
        child_processes = []
        real_popen = subprocess.Popen

        def capture_launcher(argv, *args, **kwargs):
            child = real_popen(argv, *args, **kwargs)
            if argv[:2] == ['node', str(launcher)]:
                child_processes.append(child)
            return child

        ambient = {
            'PATH': os.environ['PATH'],
            'BLOB_READ_WRITE_TOKEN': 'fake-blob',
            'HTTPS_PROXY': 'http://synthetic-proxy.invalid',
            'INFISICAL_AGENT_VAULT_URL': 'https://app.infisical.com',
            'UNRELATED_TOKEN': 'fake-other',
        }
        cases = [
            ({**ambient, 'SCUMMBENCH_RESULTS_UPLOADER_COMMAND': '["/synthetic/worker"]'},
             ['SCUMMBENCH_RESULTS_UPLOADER_COMMAND']),
            (ambient, []),
        ]
        for environment, expected in cases:
            with patch.dict(os.environ, environment, clear=True), patch.object(subprocess, 'Popen', capture_launcher):
                register(self.archive, source_repo=self.root, store=self.root)
            self.assertEqual(len(child_processes), 1)
            child = child_processes.pop()
            self.assertEqual(child.wait(timeout=5), 0)
            self.assertEqual(json.loads((self.root / 'wake.json').read_text()), expected)

    def test_corrupt_trajectory_and_unproven_completion_are_rejected(self):
        trajectory = (self.archive / 'trajectory.jsonl').read_bytes()
        (self.archive / 'trajectory.jsonl').write_text('{}\n')
        with self.assertRaisesRegex(ValueError, 'Trajectory checksum mismatch'):
            verify_run(self.archive)
        (self.archive / 'trajectory.jsonl').write_bytes(trajectory)
        self.stats['status'] = 'completed'
        self.stats['estimated_progress_percent'] = 100
        self.write_stats()
        with self.assertRaisesRegex(ValueError, 'Missing ending evidence'):
            register(self.archive, source_repo=self.root, store=self.root)

    def test_progress_and_action_counts_remain_independently_verified(self):
        stats = copy.deepcopy(self.stats)
        stats.update(started_at='2026-11-11T09:00:00Z', total_action_sequences=1,
            timed_action_sequences=[{'submitted_at': '2026-11-11T09:01:00Z', 'types': ['click']}],
            actions={'click': 1}, action_sequences={'count': 1, 'min': 1, 'max': 1, 'mean': 1})
        # Use the format's exact sequence summary rather than duplicating it.
        from scummbench.archive_verify import sequence_stats
        stats['action_sequences'] = sequence_stats([1])
        verify_progress_curve(stats)
        stats['timed_action_sequences'][0]['types'].append('key')
        with self.assertRaisesRegex(ValueError, 'totals'):
            verify_progress_curve(stats)

    def test_agent_version_survives_canonical_copy_and_tampering_fails(self):
        identity = {'name': 'agentscumm', 'version': '1.2.3', 'commit_id': 'a' * 40,
                    'dirty': False, 'source': 'clean_play_preflight'}
        data = json.dumps(identity).encode()
        (self.archive / 'agent-provenance.json').write_bytes(data)
        self.stats['agent'] = {**identity, 'evidence': {'path': 'agent-provenance.json',
            'sha256': hashlib.sha256(data).hexdigest()}}
        self.write_stats()
        result = register(self.archive, source_repo=self.root, store=self.root)
        receipt = json.loads(Path(result['receipt']).read_text())
        canonical = Path(receipt['archive'])
        self.assertNotEqual(canonical, self.archive)
        self.assertEqual(verify_run(canonical)['agent']['version'], '1.2.3')
        self.assertIn('1.2.3 @ aaaaaaa', (self.root / 'BENCHMARKS.md').read_text())
        self.assertTrue(self.archive.exists())
        identity['resume_checkpoints'] = [{**identity, 'version': '1.2.4', 'commit_id': 'b' * 40}]
        data = json.dumps(identity).encode()
        (self.archive / 'agent-provenance.json').write_bytes(data)
        self.stats['agent'] = {**identity, 'evidence': {'path': 'agent-provenance.json',
            'sha256': hashlib.sha256(data).hexdigest()}}
        self.write_stats()
        register(self.archive, source_repo=self.root, store=self.root)
        self.assertIn('1.2.3 @ aaaaaaa, 1.2.4 @ bbbbbbb', (self.root / 'BENCHMARKS.md').read_text())
        self.stats['agent']['version'] = '9.9.9'
        self.write_stats()
        with self.assertRaisesRegex(ValueError, 'checksum or identity'):
            register(self.archive, source_repo=self.root, store=self.root)

    def test_canonical_collision_never_overwrites_or_deletes_source(self):
        register(self.archive, source_repo=self.root, store=self.root)
        trajectory = b'{"type":"session_meta","payload":{"id":"different"}}\n'
        (self.archive / 'trajectory.jsonl').write_bytes(trajectory)
        self.stats['trajectory']['sha256'] = hashlib.sha256(trajectory).hexdigest()
        self.write_stats()
        with self.assertRaisesRegex(ValueError, 'Different archive'):
            register(self.archive, source_repo=self.root, store=self.root)
        self.assertTrue(self.archive.exists())

    def test_verified_reexport_retains_both_evidence_revisions(self):
        first = register(self.archive, source_repo=self.root, store=self.root)
        prior = Path(json.loads(Path(first['receipt']).read_text())['archive'])
        self.stats['estimated_progress_percent'] = 5
        self.write_stats()
        second = register(self.archive, source_repo=self.root, store=self.root)
        current = Path(json.loads(Path(second['receipt']).read_text())['archive'])
        self.assertNotEqual(prior, current)
        self.assertEqual(verify_run(prior)['estimated_progress_percent'], 0)
        self.assertEqual(verify_run(current)['estimated_progress_percent'], 5)


if __name__ == '__main__':
    unittest.main()
