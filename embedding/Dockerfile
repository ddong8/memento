# Embedding server image (BGE-M3 by default).
#
# Hardened container build:
#   - Pinned Python base image & pinned ML package versions
#   - Pre-baked model cache owned by non-root user (appuser, uid 1000)
#   - Container explicitly binds dual-stack `::` via MEMENTO_EMBEDDING_HOST
#   - Graceful SIGTERM shutdown + optional Bearer auth (MEMENTO_EMBEDDING_AUTH_TOKEN)

FROM python:3.12.16-slim

ARG MODEL_NAME=BAAI/bge-m3
ARG PIP_INDEX_URL=
ENV MODEL_NAME=${MODEL_NAME} \
    PIP_DEFAULT_TIMEOUT=300 \
    PIP_NO_CACHE_DIR=1 \
    HF_HOME=/app/cache/huggingface \
    MODELSCOPE_CACHE=/app/cache/modelscope \
    MEMENTO_EMBEDDING_HOST=::

WORKDIR /app

# Create dedicated unprivileged runtime user and writable cache directories.
RUN groupadd --gid 1000 appuser \
 && useradd --uid 1000 --gid 1000 --home-dir /app --shell /usr/sbin/nologin appuser \
 && mkdir -p /app/cache/huggingface /app/cache/modelscope \
 && chown -R appuser:appuser /app

# curl: container healthcheck via /health.
RUN apt-get update \
 && apt-get install -y --no-install-recommends curl ca-certificates \
 && rm -rf /var/lib/apt/lists/*

# Pin exact vetted versions (torch>=2.6 closes CVE-2025-32434).
RUN pip install ${PIP_INDEX_URL:+--index-url $PIP_INDEX_URL} \
    --extra-index-url https://download.pytorch.org/whl/cpu \
    "torch==2.6.0" "sentence-transformers==3.4.1" "modelscope==1.23.2"

# Multi-source model fetch — mirrors scripts/install/embedding-host.mts
# so users on either side of the GFW get a working source.
# Set ownership in this same RUN layer so subsequent code changes never trigger
# an overlayfs copy-up of ~1.3-2.2 GB of model weights.
RUN python - <<'PY' && chown -R appuser:appuser /app/cache /app/.model_path
import os, sys
model = os.environ['MODEL_NAME']
load_path = None

try:
    from modelscope import snapshot_download
    p = snapshot_download(model)
    from sentence_transformers import SentenceTransformer
    SentenceTransformer(p)
    load_path = p
    print(f"OK: modelscope -> {p}")
except Exception as e:
    print(f"modelscope failed: {e}", file=sys.stderr)

if load_path is None:
    try:
        from sentence_transformers import SentenceTransformer
        SentenceTransformer(model)
        load_path = model
        print("OK: huggingface direct")
    except Exception as e:
        print(f"huggingface direct failed: {e}", file=sys.stderr)

if load_path is None:
    os.environ['HF_ENDPOINT'] = 'https://hf-mirror.com'
    from sentence_transformers import SentenceTransformer
    SentenceTransformer(model)
    load_path = model
    print("OK: hf-mirror.com")

with open('/app/.model_path', 'w') as f:
    f.write(load_path)
PY

# Copied after the model download so a code change doesn't re-download 1.3 GB.
COPY --chown=appuser:appuser embedding_server.py .

USER appuser

HEALTHCHECK --interval=15s --timeout=5s --start-period=60s --retries=4 \
  CMD curl -fsS http://localhost:8002/health || exit 1

EXPOSE 8002

CMD ["sh", "-c", "exec python embedding_server.py --host \"${MEMENTO_EMBEDDING_HOST:-::}\" --port 8002 \
    --model \"${MEMENTO_EMBEDDING_MODEL_NAME:-$(cat /app/.model_path)}\""]
