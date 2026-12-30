/**
 * ai-crew — AI Software Development Team
 *
 * Entry point. Loads config, loads + validates the operator-provisioned
 * agent tokens, starts the polling loop. The crew holds only scoped
 * tokens; it never logs in as the captain user and never mints tokens.
 */

// Load .env file automatically so you can just run `npm start` without
// any shell setup. Variables already in the environment take precedence.
import 'dotenv/config'

import { loadConfig } from './config/loader'
import { ActorStore } from './identity/actor-store'
import { ApiClient } from './client/api-client'
import { WorkspaceManager } from './git/workspace-manager'
import { SoftwareTeamProcess } from './process/state-machine'
import { Role, ALL_ROLES } from './config/types'

async function main(): Promise<void> {
  console.log('=== ai-crew: AI Software Development Team ===')

  // ── Step 1: Load configuration ─────────────────────────────────────────────
  console.log('\n[startup] Loading configuration...')
  const config = loadConfig()
  console.log(`[startup] Server: ${config.server.baseUrl}`)
  console.log(`[startup] Work container: ${config.workDir}`)
  console.log(`[startup] Poll interval: ${config.pollIntervalMs}ms`)
  console.log(`[startup] Endpoints: ${config.endpoints.map(e => e.name).join(', ')}`)

  // ── Step 2: Load + validate agent tokens ───────────────────────────────────
  // Tokens are minted by the operator (scripts/bootstrap-actors.mjs) and
  // provisioned onto this machine. Absent/invalid = clean startup failure.
  console.log('\n[startup] Loading agent tokens...')
  const actorStore = new ActorStore(config.tokensFile)
  const tokenStore = actorStore.load()
  await actorStore.validateAll(config.server.baseUrl, tokenStore)
  console.log(`[startup] Team: ${tokenStore.teamName} (crew ${tokenStore.crewId})`)
  console.log(`[startup] All agent tokens valid:`)
  for (const role of ALL_ROLES) {
    const record = tokenStore.actors[role]
    const expiry = record.tokenExpiresAt ? `, expires ${record.tokenExpiresAt}` : ''
    console.log(`  ${role}: ${record.displayName} (${record.actorId}${expiry})`)
  }

  // Inject team identity into config so agents can use their names in prompts.
  config.teamIdentity = {
    teamName: tokenStore.teamName,
    agentPersonalNames: Object.fromEntries(
      ALL_ROLES.map(role => [tokenStore.actors[role].actorId, tokenStore.actors[role].personalName])
    ),
  }

  // ── Step 3: Build per-role API clients ─────────────────────────────────────
  // Mid-run token expiry/revocation (401) is a clean fatal with a clear
  // log, not a retry loop of task failures. The remedy is an operator
  // re-mint; the crew cannot fix it without user creds it must not hold.
  console.log('\n[startup] Building API clients...')
  const clientByRole: Record<Role, ApiClient> = {} as Record<Role, ApiClient>
  for (const role of ALL_ROLES) {
    clientByRole[role] = actorStore.getClient(role, config.server.baseUrl, tokenStore, () => {
      console.error(
        `\n[fatal] Captain rejected the ${role} agent token (401 — expired or revoked). ` +
        'Exiting cleanly. Operator: re-run scripts/bootstrap-actors.mjs where the ' +
        'captain user password lives, re-provision the tokens file, and restart ai-crew.',
      )
      process.exit(1)
    })
  }

  // ── Step 4: Build workspace manager ────────────────────────────────────────
  console.log(`\n[startup] Initializing workspace container at: ${config.workDir}`)
  const workspaceManager = new WorkspaceManager(config.workDir, config.gitHost)

  // ── Step 5: Start process ──────────────────────────────────────────────────
  console.log('\n[startup] Starting software team process...\n')
  const process_ = new SoftwareTeamProcess(config, tokenStore, clientByRole, workspaceManager)

  // Top-level error handler: log and restart after 30s
  while (true) {
    try {
      await process_.run()
    } catch (err) {
      console.error('\n[main] Unhandled error — restarting in 30s:', err)
      await sleep(30_000)
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

// Surface any promise rejection that escapes the main loop's try/catch so it
// doesn't silently kill the process without a log entry.
process.on('unhandledRejection', (reason) => {
  console.error('[main] Unhandled promise rejection (process continues):', reason)
})

process.on('uncaughtException', (err) => {
  console.error('[main] Uncaught exception (process continues):', err)
})

main().catch(err => {
  console.error('Fatal startup error:', err instanceof Error ? err.message : err)
  process.exit(1)
})
