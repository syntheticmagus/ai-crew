#!/usr/bin/env bash
set -euo pipefail

###############################################################################
# generate-crew-bootstrap.sh — AI Crew Bootstrap Script Generator
#
# Reads .env, environments.json, and the operator-provisioned tokens file,
# and generates a self-contained bash script that, when run as the non-root
# guest user on a fresh Ubuntu 24.04 VM (vm-bootstrap interior network),
# installs Node.js 22 LTS from the signed NodeSource apt repository (no
# curl|bash), clones ai-crew at a pinned ref, builds it, writes config
# files 0600, and wires the crew as a user systemd service.
#
# Credential diet: the generated script embeds ONLY scoped tokens
# (captain agent tokens, HARBOR_AGENT_TOKEN, GIT_HOST_CREW_PASSWORD).
# It refuses a .env containing SERVER_USER_PASSWORD, HARBOR_AUTH_TOKEN
# (harbor admin), or GIT_HOST_PASSWORD — outward-facing credentials
# never go on the crew VM. Mint tokens first (operator step):
#
#   SERVER_BASE_URL=... SERVER_USER_PASSWORD=... CREW_ID=crew-1 \
#     node scripts/bootstrap-actors.mjs
#
# Then:
#   ./scripts/generate-crew-bootstrap.sh --ref <tag-or-sha> > /tmp/crew-bootstrap.sh
#   sudo ./vm-setup.sh --name crew-1 --bootstrap /tmp/crew-bootstrap.sh
#   rm /tmp/crew-bootstrap.sh   # contains scoped tokens — delete after use
#
# The generated script is written to stdout; all logging goes to stderr.
###############################################################################

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CREW_REF="${CREW_REF:-}"
TOKENS_FILE="${TOKENS_FILE:-$HOME/.config/ai-crew/tokens.json}"
NODE_MAJOR=22

# ─── Logging (all to stderr so stdout stays clean for the generated script) ──

RED='\033[0;31m'
YELLOW='\033[1;33m'
GREEN='\033[0;32m'
NC='\033[0m'

info()  { echo -e "${GREEN}[INFO]${NC} $*" >&2; }
warn()  { echo -e "${YELLOW}[WARN]${NC} $*" >&2; }
error() { echo -e "${RED}[ERROR]${NC} $*" >&2; }

usage() {
    cat <<EOF >&2
Usage: $(basename "$0") --ref <tag-or-sha> [--tokens-file <path>] > /tmp/crew-bootstrap.sh

Generate a self-contained bootstrap script for an ai-crew VM deployment.

REQUIRED:
  --ref <tag-or-sha>   Pinned ai-crew version to deploy (or CREW_REF env).
                       Unpinned main is refused.
  .env                 In repo root; must contain SERVER_BASE_URL.
                       Must NOT contain SERVER_USER_PASSWORD,
                       HARBOR_AUTH_TOKEN, or GIT_HOST_PASSWORD.
  environments.json    Model endpoint configuration (named service URLs).
  tokens file          Operator-minted captain agent tokens
                       (default: ~/.config/ai-crew/tokens.json).

OPTIONS:
  --tokens-file <path> Tokens file to embed (or TOKENS_FILE env)
  --help               Show this help message and exit

NOTE: The generated script embeds scoped tokens in plaintext. Delete it
after use. It never contains the captain user password or harbor admin
token — the generator refuses those inputs.
EOF
}

parse_args() {
    while [[ $# -gt 0 ]]; do
        case "$1" in
            --help) usage; exit 0 ;;
            --ref) CREW_REF="${2:?--ref needs a value}"; shift 2 ;;
            --tokens-file) TOKENS_FILE="${2:?--tokens-file needs a value}"; shift 2 ;;
            -*) error "Unrecognized flag: $1"; usage; exit 1 ;;
            *) error "Unrecognized argument: $1"; usage; exit 1 ;;
        esac
    done
}

validate_inputs() {
    local ok=1

    if [[ -z "$CREW_REF" ]]; then
        error "No pinned crew version: pass --ref <tag-or-sha> (or set CREW_REF). Unpinned main is refused."
        ok=0
    fi
    if [[ "$CREW_REF" == "main" || "$CREW_REF" == "master" || "$CREW_REF" == "HEAD" ]]; then
        error "--ref $CREW_REF is not a pin. Use a release tag or full commit SHA."
        ok=0
    fi

    for f in ".env" "environments.json"; do
        if [[ ! -s "${REPO_ROOT}/${f}" ]]; then
            error "${f} not found or empty at ${REPO_ROOT}/${f}"
            ok=0
        fi
    done
    if [[ ! -s "$TOKENS_FILE" ]]; then
        error "Tokens file not found at ${TOKENS_FILE}."
        error "Mint agent tokens first (operator step, where the captain user password lives):"
        error "  SERVER_BASE_URL=... SERVER_USER_PASSWORD=... CREW_ID=crew-1 node scripts/bootstrap-actors.mjs"
        ok=0
    fi
    [[ "$ok" -eq 1 ]] || exit 1

    if ! grep -qE '^SERVER_BASE_URL=.+' "${REPO_ROOT}/.env"; then
        error ".env is missing required key: SERVER_BASE_URL"
        ok=0
    fi
    # Credential diet: refuse outward-facing credentials outright.
    local forbidden
    for forbidden in SERVER_USER_PASSWORD HARBOR_AUTH_TOKEN GIT_HOST_PASSWORD; do
        if grep -qE "^${forbidden}=.+" "${REPO_ROOT}/.env"; then
            error ".env contains ${forbidden} — refusing to embed an outward-facing credential in a crew VM bootstrap."
            error "See README \"Credential model\" for the scoped-token replacements."
            ok=0
        fi
    done
    if ! grep -q '"schemaVersion": 3' "$TOKENS_FILE"; then
        error "Tokens file ${TOKENS_FILE} is not schemaVersion 3. Re-run scripts/bootstrap-actors.mjs (it reuses recorded actor IDs)."
        ok=0
    fi
    [[ "$ok" -eq 1 ]] || exit 1
}

emit_bootstrap() {
    local dot_env env_json tokens_json work_dir
    dot_env=$(<"${REPO_ROOT}/.env")
    env_json=$(<"${REPO_ROOT}/environments.json")
    tokens_json=$(<"$TOKENS_FILE")
    work_dir=$(grep -E '^WORK_DIR=' "${REPO_ROOT}/.env" | cut -d'=' -f2- || true)
    work_dir="${work_dir:-\$HOME/workspace}"

    cat <<SCRIPT
#!/usr/bin/env bash
set -euo pipefail

# Generated by generate-crew-bootstrap.sh — contains scoped tokens, do not commit.
# Pinned ai-crew ref: ${CREW_REF}

info()  { echo "[INFO] \$*"; }
warn()  { echo "[WARN] \$*" >&2; }
error() { echo "[ERROR] \$*" >&2; }

# ── Preconditions: non-root guest user on Ubuntu 24.04 ───────────────────────

if [[ "\$(id -u)" -eq 0 ]]; then
    error "Refusing to run as root. Run as the VM's non-root guest user."
    exit 1
fi
if [[ -r /etc/os-release ]]; then
    # shellcheck disable=SC1091
    . /etc/os-release
    if [[ "\${ID:-}" != "ubuntu" || "\${VERSION_ID:-}" != "24.04" ]]; then
        warn "Expected Ubuntu 24.04, found \${PRETTY_NAME:-unknown} — continuing anyway."
    fi
fi
CREW_HOME="\$HOME/ai-crew"
STATE_DIR="\$HOME/.config/ai-crew"

if [[ -f "\$STATE_DIR/.bootstrapped" ]]; then
    info "Already bootstrapped — skipping setup."
    exit 0
fi

# ── Step 1: Install Node.js ${NODE_MAJOR} LTS (signed apt repo, no curl|bash) ──

if ! command -v node >/dev/null 2>&1 || [[ "\$(node -p 'process.versions.node.split(".")[0]')" != "${NODE_MAJOR}" ]]; then
    info "Installing Node.js ${NODE_MAJOR} LTS from the NodeSource apt repository..."
    sudo apt-get update
    sudo apt-get install -y ca-certificates curl gnupg git
    sudo install -m 0755 -d /etc/apt/keyrings
    curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key \
        | sudo gpg --dearmor --yes -o /etc/apt/keyrings/nodesource.gpg
    echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_${NODE_MAJOR}.x nodistro main" \
        | sudo tee /etc/apt/sources.list.d/nodesource.list >/dev/null
    sudo apt-get update
    sudo apt-get install -y nodejs
fi
node --version
git --version

# ── Step 2: Clone ai-crew at the pinned ref and build ────────────────────────

info "Cloning ai-crew @ ${CREW_REF}..."
if [[ -d "\$CREW_HOME/.git" ]]; then
    git -C "\$CREW_HOME" fetch --tags origin
else
    git clone https://github.com/syntheticmagus/ai-crew.git "\$CREW_HOME"
fi
git -C "\$CREW_HOME" checkout --detach "${CREW_REF}"
info "ai-crew at \$(git -C "\$CREW_HOME" rev-parse HEAD)"

info "Building ai-crew..."
cd "\$CREW_HOME"
npm ci
npm run build

# ── Step 3: Write config + tokens (0600) ─────────────────────────────────────

info "Writing .env, environments.json, and tokens file (0600)..."
umask 077
cat > "\$CREW_HOME/.env" << '__AI_CREW_ENV_EOF__'
${dot_env}
__AI_CREW_ENV_EOF__
cat > "\$CREW_HOME/environments.json" << '__AI_CREW_ENVJSON_EOF__'
${env_json}
__AI_CREW_ENVJSON_EOF__
mkdir -p "\$STATE_DIR"
chmod 700 "\$STATE_DIR"
cat > "\$STATE_DIR/tokens.json" << '__AI_CREW_TOKENS_EOF__'
${tokens_json}
__AI_CREW_TOKENS_EOF__
chmod 600 "\$CREW_HOME/.env" "\$CREW_HOME/environments.json" "\$STATE_DIR/tokens.json"
umask 022

# ── Step 4: Create workspace directory ───────────────────────────────────────

WORK_DIR_VALUE="${work_dir}"
info "Creating workspace at \$WORK_DIR_VALUE..."
mkdir -p "\$WORK_DIR_VALUE"

# ── Step 5: Install ai-crew user systemd service ─────────────────────────────

info "Installing ai-crew user service..."
mkdir -p "\$HOME/.config/systemd/user"
cat > "\$HOME/.config/systemd/user/ai-crew.service" << '__AI_CREW_SVC_EOF__'
[Unit]
Description=AI Crew
After=network.target

[Service]
Type=simple
WorkingDirectory=%h/ai-crew
ExecStart=/usr/bin/node dist/index.js
Restart=on-failure
RestartSec=10
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=default.target
__AI_CREW_SVC_EOF__

# This bootstrap may run from a system service (bootstrap.service)
# with no user session, where systemctl --user has no bus to talk to.
# Enable linger FIRST so the user manager starts, point
# XDG_RUNTIME_DIR at it, and wait for its bus socket.
sudo loginctl enable-linger "\$USER" || warn "enable-linger failed — service may stop at logout"
export XDG_RUNTIME_DIR="/run/user/\$(id -u)"
for _try in \$(seq 1 30); do
    [[ -S "\$XDG_RUNTIME_DIR/bus" ]] && break
    sleep 1
done
systemctl --user daemon-reload
systemctl --user enable ai-crew.service
systemctl --user start ai-crew.service

touch "\$STATE_DIR/.bootstrapped"
info "Done. Check status with: journalctl --user -u ai-crew -f"
SCRIPT
}

main() {
    parse_args "$@"
    validate_inputs
    info "Reading config from ${REPO_ROOT} (pinned ref: ${CREW_REF})..."
    emit_bootstrap
    info "Bootstrap script written to stdout. It embeds scoped tokens — delete after use."
}

main "$@"
