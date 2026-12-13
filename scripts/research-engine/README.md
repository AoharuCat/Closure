# Closure Unified Research Engine Sidecar

A local-only, zero-zombie standalone sidecar combining three open-source web research primitives:

| Component | Role | License |
| --- | --- | --- |
| **SearXNG** | In-process meta-search engine (no Redis/Valkey/limiter/web UI) | AGPL-3.0-only |
| **Trafilatura** | Main-content HTML-to-Markdown + metadata extraction | Apache-2.0 |
| **curl_cffi** | Browser TLS-impersonating HTTP fetch (`impersonate="chrome"`) | MIT |

## Security & Process Lifecycle

- Binds strictly to `127.0.0.1:0` (ephemeral loopback port).
- Generates a fresh 32-byte random hex token at launch and prints a single JSON handshake line to `stdout`:
  `{"port": 54321, "token": "<64-hex>", "pid": 1234, "version": "0.5.0"}`
- Every HTTP endpoint (`/health`, `/search`, `/fetch`, `/extract`, `/shutdown`) requires header `X-Closure-Token`.
- On Windows, attaches the process to a Win32 Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`), mirroring `apps/desktop/client/shell/main/runtime/mineruOwnedJob.py`.
- Watches `stdin` in a background thread on all platforms; closing `stdin` (or parent process exit/crash) triggers immediate shutdown and clean termination within 2 seconds (zero zombie processes).

## Isolated Local Build (Windows / macOS / Linux)

Do **not** install dependencies into the global Python environment or the repository tree. Use an isolated virtual environment outside the repo:

```powershell
# 1. Create isolated venv (Windows example)
C:\ProgramData\anaconda3\python.exe -m venv C:\Users\chillison\.cache\closure-research-engine-venv

# 2. Install dependencies + SearXNG (Windows-safe tarball extraction skipping Linux :socket templates)
C:\Users\chillison\.cache\closure-research-engine-venv\Scripts\python.exe -m pip install -r scripts/research-engine/requirements.txt
# Download https://github.com/searxng/searxng/archive/refs/heads/master.tar.gz, filter out ':' paths, and run:
#   pip install --no-build-isolation --no-deps <extracted-searxng-dir>

# 3. Compile standalone executable via Nuitka
C:\Users\chillison\.cache\closure-research-engine-venv\Scripts\python.exe -u scripts/research-engine/build-research-engine.py
```

Default standalone output directory:
`~/.cache/closure-local-runtimes/research-engine-0.5.0/`

## HTTP API Contract

All endpoints require `X-Closure-Token: <token>`.

- `GET /health` -> `{ ok, version, pid, components: { searxng, trafilatura, curl_cffi } }`
- `POST /search` -> `{ query, engines?, categories?, language?, maxResults?, timeoutMs?, proxyUrl? }`
- `POST /fetch` -> `{ url, timeoutMs?, impersonate?, headers?, proxyUrl?, maxBytes? }`
- `POST /extract` -> `{ html, url, includeTables?, includeLinks?, favorRecall? }`
- `POST /shutdown` -> `{ ok: true, stopping: true }`
