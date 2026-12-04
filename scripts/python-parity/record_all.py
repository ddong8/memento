"""Record every sync function of the Python server that the TS server has under the same (camelCase) name.

Third batch (2026-12-04): packages/server/test/fixtures/python-parity-3.json, checked by test/python-parity-3.test.ts.
  git archive 05e94ed6^ server | tar -x -C /tmp/pyold && (cd /tmp/pyold/server && uv sync --frozen && uv pip install fakeredis pytest pytest-asyncio)
  node -e '<collect the export names of packages/server/src and packages/core/src into /tmp/pyrec/ts_exports.json>'
  cd /tmp/pyold/server && .venv/bin/python <repo>/scripts/python-parity/record_all.py test_<module> ...   (the test files not in batches 1-2)
Calls over 20 KB are left out, 40 kept per function; functions whose answers differ for a known reason go to
python-parity-3-skips.json with the reason.
"""
import dataclasses, datetime, importlib, inspect, json, pkgutil, re, sys, unittest, uuid, decimal, enum
sys.path.insert(0, "/tmp/pyold/server")
ts_names = set(json.load(open("/tmp/pyrec/ts_exports.json")))
def camel(n):
    p = n.lstrip("_").split("_"); return p[0] + "".join(x[:1].upper() + x[1:] for x in p[1:])
import server
targets = {}
for pkg in ("server.services", "server.api", "server.middleware", "server.db", "server.tasks"):
    try:
        mod = importlib.import_module(pkg)
    except Exception:
        continue
    for info in pkgutil.iter_modules(mod.__path__):
        name = f"{pkg}.{info.name}"
        try:
            m = importlib.import_module(name)
        except Exception as e:
            continue
        for fn, obj in list(vars(m).items()):
            if not inspect.isfunction(obj) or obj.__module__ != name: continue
            if inspect.iscoroutinefunction(obj) or inspect.isgeneratorfunction(obj) or inspect.isasyncgenfunction(obj): continue
            c = camel(fn)
            if c in ts_names and len(c) > 3:
                targets[(name, fn)] = c
records = {}
def plain(v, depth=0):
    if depth > 8: return repr(v)
    if dataclasses.is_dataclass(v) and not isinstance(v, type): return {k: plain(x, depth+1) for k, x in dataclasses.asdict(v).items()}
    if isinstance(v, enum.Enum): return plain(v.value, depth+1)
    if isinstance(v, dict): return {str(k): plain(x, depth+1) for k, x in v.items()}
    if isinstance(v, (list, tuple, set, frozenset)): return [plain(x, depth+1) for x in v]
    if isinstance(v, (datetime.datetime, datetime.date)): return v.isoformat()
    if isinstance(v, uuid.UUID): return str(v)
    if isinstance(v, decimal.Decimal): return float(v)
    if isinstance(v, bytes): return {"__bytes__": len(v)}
    if isinstance(v, float) and v != v: return None
    if isinstance(v, (str, int, float, bool)) or v is None: return v
    if hasattr(v, "__dict__"): return {"__obj__": type(v).__name__, **{k: plain(x, depth+1) for k, x in vars(v).items() if not k.startswith("_")}}
    return {"__repr__": repr(v)[:200]}
for (mod, fn), c in targets.items():
    m = importlib.import_module(mod)
    orig = getattr(m, fn)
    key = f"{mod}.{fn}"
    records[key] = {"ts": c, "calls": []}
    def wrap(orig=orig, key=key):
        def inner(*a, **k):
            out = orig(*a, **k)
            r = records[key]["calls"]
            if len(r) < 80:
                try:
                    r.append({"args": plain(list(a)), "kwargs": plain(k), "result": plain(out)})
                except Exception:
                    pass
            return out
        inner.__wrapped__ = orig
        return inner
    setattr(m, fn, wrap())
    # modules that did "from x import fn" before patching
    for other in list(sys.modules.values()):
        if getattr(other, "__name__", "").startswith("server.") and other is not m and getattr(other, fn, None) is orig:
            setattr(other, fn, getattr(m, fn))
import pytest
files = [f"tests/{t}.py" for t in sys.argv[1:]]
rc = pytest.main(["-q", "-p", "no:cacheprovider", "-x" if False else "-q", *files], plugins=[])
print("pytest rc", rc, "targets", len(targets))
json.dump({k: v for k, v in records.items() if v["calls"]}, open("/tmp/pyrec/records3.json", "w"), ensure_ascii=False)
print(sum(1 for v in records.values() if v["calls"]), "functions with calls", sum(len(v["calls"]) for v in records.values()))
