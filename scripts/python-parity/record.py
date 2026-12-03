"""Run the old Python server's unit tests and record what chosen functions were given and returned.

The fixture packages/server/test/fixtures/python-parity.json (checked by test/python-parity.test.ts) was made
with this. The Python server was removed in 05e94ed6; to record again:

  git archive 05e94ed6^ server | tar -x -C /tmp/pyold && (cd /tmp/pyold/server && uv sync --frozen && uv pip install fakeredis)
  cd /tmp/pyold/server && .venv/bin/python <repo>/scripts/python-parity/record.py test_conversation_parser test_session_compactor ...

then merge /tmp/pyrec/records*.json into the fixture (deduplicated, rows over 40 KB left out).
"""
import dataclasses, datetime, importlib, json, sys, unittest, uuid
sys.path.insert(0, "/tmp/pyold/server")

TARGETS = [
    ("server.services.conversation_parser", "parse_conversation_line"),
    ("server.services.ingest_service", "_is_junk_or_uuid_title"),
    ("server.services.session_compactor", "build_digest"),
    ("server.services.session_compactor", "split_sliding_window"),
    ("server.services.session_compactor", "split_at_latest_summary"),
    ("server.services.session_compactor", "format_injected_context"),
    ("server.services.session_compactor", "prune_message_payloads"),
    ("server.services.session_compactor", "is_dialogue"),
    ("server.services.risk_policy", "classify_shell_command"),
    ("server.services.risk_policy", "classify_file_change"),
    ("server.services.correction_service", "clean_statement"),
    ("server.services.correction_service", "looks_like_pushback"),
    ("server.services.entity_canon", "norm_name"),
    ("server.services.entity_canon", "merge_class"),
    ("server.services.entity_canon", "is_gone"),
    ("server.services.mind_resonance_service", "detect_scenario"),
    ("server.services.mind_resonance_service", "pitfall_terms"),
    ("server.services.mind_resonance_service", "term_specificity"),
    ("server.services.mind_resonance_service", "clean_guardrail_output"),
    ("server.services.ai_provider", "split_thinking"),
    ("server.services.ai_provider", "completion_problem"),
    ("server.services.dreaming_service", "clean_user_voice"),
    ("server.services.dreaming_service", "resolve_canonical_slug"),
    ("server.services.tokenize", "query_terms"),
    ("server.services.tokenize", "tokenize_for_query"),
    ("server.services.project_placement", "pick_project_path"),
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
res = unittest.TextTestRunner(verbosity=0, stream=open("/tmp/pyrec/run.log", "w")).run(suite)
print("ran", res.testsRun, "failures", len(res.failures), "errors", len(res.errors), "skipped", len(res.skipped))
json.dump({k: v for k, v in records.items() if v}, open("/tmp/pyrec/records.json", "w"), ensure_ascii=False, indent=1)
print({k: len(v) for k, v in records.items() if v})
