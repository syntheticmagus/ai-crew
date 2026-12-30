import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { z } from 'zod'
import { ModelEndpoint, ResolvedEndpoint, TeamConfig } from './types'

// ── Zod schema for environments.json ──────────────────────────────────────────

const InferenceParamsSchema = z.object({
  temperature: z.number().min(0).max(2).optional(),
  top_p:       z.number().min(0).max(1).optional(),
  max_tokens:  z.number().positive().int().optional(),
  extra_body:  z.record(z.unknown()).optional(),
}).optional()

const ModelEndpointSchema = z.object({
  name: z.string().min(1),
  base_url: z.string().url(),
  api_key_env: z.string().min(1).optional(),
  role_suitability: z.array(z.string()).min(1),
  token_cost: z.object({
    input: z.number().nonnegative(),
    output: z.number().nonnegative(),
  }),
  max_context: z.number().positive(),
  notes: z.string().optional(),
  model: z.string().optional(),
  inference: InferenceParamsSchema,
})

const EnvironmentsSchema = z.array(ModelEndpointSchema).min(1, 'environments.json must contain at least one endpoint')

// ── Credential diet ────────────────────────────────────────────────────────────
// The crew holds ONLY scoped tokens: captain agent tokens (tokens file),
// HARBOR_AGENT_TOKEN, GIT_HOST_CREW_PASSWORD. Legacy/admin credential
// names are refused outright so an old .env can never silently put an
// outward-facing credential back on the crew VM.

const FORBIDDEN_ENV_VARS: Record<string, string> = {
  SERVER_USER_PASSWORD:
    'the captain user password must never be on the crew VM — mint agent ' +
    'tokens with scripts/bootstrap-actors.mjs (operator step) and provision ' +
    'the tokens file instead',
  HARBOR_AUTH_TOKEN:
    'that was the harbor ADMIN token — mint a scoped agent token ' +
    '(POST /api/agents as admin) and set HARBOR_AGENT_TOKEN instead',
  GIT_HOST_PASSWORD:
    "renamed for role clarity — set GIT_HOST_CREW_PASSWORD to git-host's " +
    'CREW_PASSWORD (never ADMIN_PASSWORD)',
}

export function assertCredentialDiet(env: NodeJS.ProcessEnv): void {
  for (const [name, remedy] of Object.entries(FORBIDDEN_ENV_VARS)) {
    if (env[name]) {
      throw new Error(`Refusing to start: ${name} is set, but ${remedy}.`)
    }
  }
}

// ── Loader ─────────────────────────────────────────────────────────────────────

/**
 * Load and validate all runtime configuration.
 * Throws a descriptive error at startup if anything is missing or malformed.
 * Every other module receives a TeamConfig — nothing reads process.env directly.
 */
export function loadConfig(): TeamConfig {
  assertCredentialDiet(process.env)

  // ── Required env vars ────────────────────────────────────────────────────
  const serverBaseUrl = requireEnv('SERVER_BASE_URL')

  // ── Optional env vars with defaults ──────────────────────────────────────
  const workDir = process.env['WORK_DIR'] ?? path.join(os.homedir(), 'workspace')

  // Tokens and process state live outside the agent-accessible workspace
  // (and outside the repo cwd) by default.
  const stateDir = path.join(os.homedir(), '.config', 'ai-crew')
  const tokensFile = process.env['TOKENS_FILE'] ?? path.join(stateDir, 'tokens.json')
  const stateFile = process.env['STATE_FILE']
    ?? path.join(path.dirname(tokensFile), 'process-state.json')
  const pollIntervalMs = parseInt(process.env['POLL_INTERVAL_MS'] ?? '60000', 10)
  const environmentsFile = process.env['ENVIRONMENTS_FILE'] ?? path.join(process.cwd(), 'environments.json')

  if (isNaN(pollIntervalMs) || pollIntervalMs < 1000) {
    throw new Error(`POLL_INTERVAL_MS must be a number >= 1000 (got ${process.env['POLL_INTERVAL_MS']})`)
  }

  // ── Load and parse environments.json ──────────────────────────────────────
  if (!fs.existsSync(environmentsFile)) {
    throw new Error(
      `Model endpoints config not found at: ${environmentsFile}\n` +
      `Copy environments.example.json to environments.json and fill in your endpoints.\n` +
      `Or set ENVIRONMENTS_FILE to point to your config file.`,
    )
  }

  let rawEndpoints: unknown
  try {
    rawEndpoints = JSON.parse(fs.readFileSync(environmentsFile, 'utf-8'))
  } catch (err) {
    throw new Error(`Failed to parse ${environmentsFile}: ${String(err)}`)
  }

  const parseResult = EnvironmentsSchema.safeParse(rawEndpoints)
  if (!parseResult.success) {
    throw new Error(
      `Invalid environments.json:\n${parseResult.error.issues.map(i => `  ${i.path.join('.')}: ${i.message}`).join('\n')}`,
    )
  }

  // ── Resolve api_key_env → api_key ──────────────────────────────────────────
  // Endpoints are named service URLs; the crew neither knows nor cares
  // whether the route is local or remote. api_key_env is optional — a
  // route may inject auth itself, in which case no key is held at all.
  const endpoints: ResolvedEndpoint[] = parseResult.data.map((ep: ModelEndpoint & { model?: string }) => {
    const { api_key_env, ...rest } = ep
    if (!api_key_env) return { ...rest, api_key: 'unused' }
    const apiKey = process.env[api_key_env]
    if (!apiKey) {
      throw new Error(
        `Endpoint "${ep.name}" references env var ${api_key_env} which is not set.\n` +
        `Set it in your environment or .env file before starting, or drop ` +
        `api_key_env if the named route handles auth itself.`,
      )
    }
    return { ...rest, api_key: apiKey }
  })

  // ── Validate workDir exists (or warn) ────────────────────────────────────
  if (!fs.existsSync(workDir)) {
    console.warn(`[config] WORK_DIR does not exist: ${workDir} — it should be created before the team runs a project`)
  }

  // ── Optional git-host integration ────────────────────────────────────────
  const gitHostUrl = process.env['GIT_HOST_URL']
  const gitHostCrewPassword = process.env['GIT_HOST_CREW_PASSWORD']
  if ((gitHostUrl && !gitHostCrewPassword) || (!gitHostUrl && gitHostCrewPassword)) {
    throw new Error('GIT_HOST_URL and GIT_HOST_CREW_PASSWORD must both be set, or both omitted.')
  }
  const gitHost = gitHostUrl && gitHostCrewPassword
    ? { url: gitHostUrl, crewPassword: gitHostCrewPassword }
    : undefined

  // ── Optional ai-harbor integration ───────────────────────────────────────
  const harborUrl = process.env['HARBOR_URL']
  const harborAgentToken = process.env['HARBOR_AGENT_TOKEN']
  const harborDeployHost = process.env['HARBOR_DEPLOY_HOST']
  const harborVarsSet = [harborUrl, harborAgentToken, harborDeployHost].filter(Boolean).length
  if (harborVarsSet > 0 && harborVarsSet < 3) {
    throw new Error('HARBOR_URL, HARBOR_AGENT_TOKEN, and HARBOR_DEPLOY_HOST must all be set together, or all omitted.')
  }
  if (harborDeployHost && /^(localhost|127\.|::1$|169\.254\.)/i.test(harborDeployHost)) {
    throw new Error(
      `HARBOR_DEPLOY_HOST=${harborDeployHost} is loopback/link-local — harbor ` +
      `rejects such targets for agent tokens. Set it to this VM's ` +
      `interior-network address as harbor/Caddy dials it.`,
    )
  }
  const harbor = harborUrl && harborAgentToken && harborDeployHost
    ? {
        url: harborUrl,
        agentToken: harborAgentToken,
        deployHost: harborDeployHost,
        publicUrl: process.env['HARBOR_PUBLIC_URL'] || undefined,
      }
    : undefined

  return {
    server: { baseUrl: serverBaseUrl },
    endpoints,
    workDir,
    tokensFile,
    stateFile,
    pollIntervalMs,
    gitHost,
    harbor,
  }
}

// ── Helpers ────────────────────────────────────────────────────────────────────

function requireEnv(name: string): string {
  const value = process.env[name]
  if (!value) {
    throw new Error(`Required environment variable ${name} is not set. See .env.example for details.`)
  }
  return value
}

/**
 * Find the first endpoint that lists the given capability tag as suitable.
 * V1 policy: first match wins.
 */
export function selectEndpoint(endpoints: ResolvedEndpoint[], capability: string): ResolvedEndpoint | null {
  return endpoints.find(ep => ep.role_suitability.includes(capability)) ?? null
}
