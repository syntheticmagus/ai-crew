# ai-crew

An AI software development team that polls an ai-captain orchestration
server for projects and builds them with seven specialized agents
(architect, executive, PM, developer, reviewer, tester, sysadmin).
It runs in a disposable VM on an interior network with public-only
egress plus named service routes (captain, git-host, harbor, model
endpoint) — see vm-bootstrap-utils.

> **Personal project — no license granted. Public for deployment convenience only.**

## Credential model

**Never put outward-facing credentials on the crew VM.** The crew
holds only scoped tokens:

| Credential | Scope |
|---|---|
| Captain agent tokens (tokens file) | One per role; 90-day expiry, revocable; roster/own-proposal scoped |
| `HARBOR_AGENT_TOKEN` | Harbor apps owned by this crew only |
| `GIT_HOST_CREW_PASSWORD` | git-host `CREW_PASSWORD`: clone/fetch/push/create; cannot list/delete |

The captain user password, harbor admin token, and git-host admin
password never reach the VM. The crew refuses to start if legacy
credential names (`SERVER_USER_PASSWORD`, `HARBOR_AUTH_TOKEN`,
`GIT_HOST_PASSWORD`) are present in its environment. Agent shells get
an allowlisted environment — no crew secrets — and the tokens file
lives outside the workspace at `~/.config/ai-crew/tokens.json` (0600).
Inside the VM the workspace is otherwise unrestricted.

### Operator minting procedure (Justin)

Minting is an operator step, run where the captain user password
legitimately lives:

```sh
npm ci && npm run build
SERVER_BASE_URL=http://captain.internal \
SERVER_USER_PASSWORD='...' \
CREW_ID=crew-1 \
node scripts/bootstrap-actors.mjs
```

- `CREW_ID` is the crew's stable identity (pick once, reuse forever).
  Actor display names carry it as a marker, so re-running always
  reuses the same seven actors — it never mints duplicates. Losing
  the tokens file is recoverable by re-running with the same
  `CREW_ID`.
- Re-running mints fresh 90-day tokens (`TOKEN_EXPIRY_DAYS` to
  override, 1–365) and revokes all predecessors.
- Provision the resulting `~/.config/ai-crew/tokens.json` onto the
  crew VM at the same path, mode 0600 (the bootstrap generator below
  embeds it for fresh VMs).
- Harbor agent token: mint as admin, once per crew —
  `POST /api/agents {"name": "crew-1"}` with the harbor admin token;
  put the returned token in the crew `.env` as `HARBOR_AGENT_TOKEN`.
  Revoke with `DELETE /api/agents/crew-1`.
- Git-host: put git-host's `CREW_PASSWORD` in the crew `.env` as
  `GIT_HOST_CREW_PASSWORD`.

Token lifecycle: the crew validates all seven tokens at startup and
fails clearly if any is absent/expired/revoked. Mid-run expiry is a
clean fatal exit with a log naming the remedy (operator re-mint);
there is no auto-remint, by design.

## Configuration

Copy `.env.example` to `.env` and `environments.example.json` to
`environments.json`. Model endpoints are named service URLs
(OpenAI-compatible); the crew neither knows nor cares whether a route
is local or remote. `api_key_env` is optional when the route handles
auth itself.

| Variable | Required | Meaning |
|---|---|---|
| `SERVER_BASE_URL` | yes | ai-captain base URL (named route / interior address) |
| `WORK_DIR` | no | Project workspace container (default `~/workspace`) |
| `TOKENS_FILE` | no | Tokens file (default `~/.config/ai-crew/tokens.json`) |
| `STATE_FILE` | no | Process-state file (default next to tokens file) |
| `POLL_INTERVAL_MS` | no | Poll interval (default 60000) |
| `ENVIRONMENTS_FILE` | no | Model endpoints file (default `./environments.json`) |
| `GIT_HOST_URL` + `GIT_HOST_CREW_PASSWORD` | together | Push finished work to git-host |
| `HARBOR_URL` + `HARBOR_AGENT_TOKEN` + `HARBOR_DEPLOY_HOST` | together | Deploy web apps via harbor/Caddy; deploy host is this VM's interior address (loopback rejected by harbor for agents) |
| `HARBOR_PUBLIC_URL` | no | Base URL apps are served under, for sysadmin smoke tests |

Sysadmin deployments request their port from harbor
(`POST /api/ports {"name"}`, identity from the agent token); harbor
assigns a collision-free port, records ownership, and releases it on
deregister. Flow: request → bind → register.

## Running

Requires Node.js 22 LTS.

```sh
npm ci
npm run build
npm start
```

Tests: `npm test` (builds, then `node --test`).

## VM bootstrap

For a fresh Ubuntu 24.04 interior-network VM, generate a bootstrap
script (embeds only scoped tokens; delete after use). The crew
version must be pinned:

```sh
./scripts/generate-crew-bootstrap.sh --ref <tag-or-sha> > /tmp/crew-bootstrap.sh
sudo ./vm-setup.sh --name crew-1 --bootstrap /tmp/crew-bootstrap.sh
rm /tmp/crew-bootstrap.sh
```

The generated script runs as the non-root guest user, installs Node
22 from the signed NodeSource apt repository, checks out the pinned
ref, writes config/tokens 0600, and installs a user systemd service.

## Known limitations

- No per-role tool restrictions: role separation is prompt-shaped;
  the VM boundary + scoped tokens + shell env allowlist are the
  enforcement. Destroyed VM = spin up another.
- Service reachability (interior-network pinholes to captain,
  git-host, harbor, model route, and harbor→VM return path) is
  vm-bootstrap/harbor-side configuration, not crew code.
