"""Run the old Python server's unit tests and record what chosen functions were given and returned.

Second batch (2026-12-04): packages/server/test/fixtures/python-parity-2.json, checked by test/python-parity-2.test.ts.
Run over: test_agent_ids test_agent_limits test_ask_continuation test_claude_session test_corrections test_entity_canon
test_git_suggest_message test_guard_service test_title_healing test_subagent_linking test_workspace_extraction
test_project_placement test_ingest_project test_message_store test_project_exclusion test_risk_alerts test_session_compactor
test_updates test_permission_mode test_dreaming_service test_readable_memory test_profile_targets. The Python server was removed in 05e94ed6; to record again:

  git archive 05e94ed6^ server | tar -x -C /tmp/pyold && (cd /tmp/pyold/server && uv sync --frozen && uv pip install fakeredis)
  cd /tmp/pyold/server && .venv/bin/python <repo>/scripts/python-parity/record_batch2.py <the test modules above>

then turn /tmp/pyrec/records2.json into the fixture (keyed by function name, deduplicated, rows over 40 KB left out).
"""
import dataclasses, datetime, importlib, json, sys, unittest, uuid
sys.path.insert(0, "/tmp/pyold/server")

TARGETS = [
    ("server.services.agent_ids", "clean_session_id"),
    ("server.services.agent_ids", "device_os"),
    ("server.services.agent_ids", "reported_session_id"),
    ("server.services.agent_limits", "usage_limit_message"),
    ("server.services.ask_prompt", "classify_continuation"),
    ("server.services.claude_session", "resume_cost"),
    ("server.services.claude_session", "session_activity"),
    ("server.services.correction_service", "add_profile_line"),
    ("server.services.correction_service", "fingerprint"),
    ("server.services.correction_service", "over_limit"),
    ("server.services.correction_service", "profile_covers"),
    ("server.services.correction_service", "topic_heading"),
    ("server.services.entity_canon", "summary_update"),
    ("server.api.git_review", "commit_rules_from_guidance"),
    ("server.api.git_review", "diff_for_prompt"),
    ("server.api.git_review", "parse_suggestion"),
    ("server.api.git_review", "strip_agent_trailers"),
    ("server.services.guard_service", "guard_tools"),
    ("server.services.ingest_service", "_extract_custom_title"),
    ("server.services.ingest_service", "_extract_latest_ai_title"),
    ("server.services.ingest_service", "_parent_session_id_from_content"),
    ("server.services.ingest_service", "_title_from_user_messages"),
    ("server.services.ingest_service", "safe_decode_pbtxt_string"),
    ("server.services.ingest_service", "_clean_source_path"),
    ("server.services.ingest_service", "_is_invalid_project_name"),
    ("server.services.ingest_service", "_prettify_project_name"),
    ("server.services.project_placement", "is_junk_project"),
    ("server.services.conversation_parser", "reply_key"),
    ("server.services.conversation_parser", "row_key"),
    ("server.services.project_exclusion", "exclusion_key"),
    ("server.services.project_exclusion", "memory_project"),
    ("server.services.risk_policy", "classify_tool_use"),
    ("server.services.session_compactor", "estimate_tokens"),
    ("server.api.updates", "_compare_semver"),
    ("server.api.updates", "_match_github_asset"),
    ("server.services.ask_stream", "normalize_permission_mode"),
    ("server.services.dreaming_service", "sanitize_transient_text"),
    ("server.services.dreaming_service", "readable_memory"),
    ("server.services.profile_targets", "targets_off"),
]
TESTS = sys.argv[1:]
records = {f"{m}.{f}": [] for m, f in TARGETS}

def plain(v, depth=0):
    if depth > 8: return repr(v)
    if dataclasses.is_dataclass(v) and not isinstance(v, type): return {k: plain(x, depth+1) for k, x in dataclasses.asdict(v).items()}
    if isinstance(v, dict): return {str(k): plain(x, depth+1) for k, x in v.items()}
    if isinstance(v, (list, tuple, set)): return [plain(x, depth+1) for x in v]
    if isinstance(v, (datetime.datetime, datetime.date)): return v.isoformat()
    if isinstance(v, uuid.UUID): return str(v)
    if isinstance(v, (str, int, float, bool)) or v is None: return v
    if hasattr(v, "__dict__"): return {k: plain(x, depth+1) for k, x in vars(v).items() if not k.startswith("_")}
    return repr(v)

for mod, fn in TARGETS:
    m = importlib.import_module(mod)
    orig = getattr(m, fn)
    def wrap(orig=orig, key=f"{mod}.{fn}"):
        def inner(*a, **k):
            out = orig(*a, **k)
            if len(records[key]) < 400:
                records[key].append({"args": plain(list(a)), "kwargs": plain(k), "result": plain(out)})
            return out
        return inner
    setattr(m, fn, wrap())

suite = unittest.TestSuite()
for t in TESTS:
    suite.addTests(unittest.defaultTestLoader.loadTestsFromName(f"tests.{t}"))
res = unittest.TextTestRunner(verbosity=0, stream=open("/tmp/pyrec/run2.log", "w")).run(suite)
print("ran", res.testsRun, "failures", len(res.failures), "errors", len(res.errors), "skipped", len(res.skipped))
json.dump({k: v for k, v in records.items() if v}, open("/tmp/pyrec/records2.json", "w"), ensure_ascii=False, indent=1)
print({k: len(v) for k, v in records.items() if v})
