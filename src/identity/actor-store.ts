import * as fs from 'fs'
import * as path from 'path'
import { ApiClient } from '../client/api-client'
import { Role, ALL_ROLES } from '../config/types'

// ── Token store shape ──────────────────────────────────────────────────────────
// Written ONLY by the operator bootstrap (scripts/bootstrap-actors.mjs,
// run by Justin where the captain user password legitimately lives) and
// provisioned onto the crew VM. The crew runtime reads it; it never
// mints tokens, never logs in as the user, never re-bootstraps itself.

export type ActorRecord = {
  actorId: string
  token: string
  displayName: string
  personalName: string
  /** ISO expiry of this token, when the minting response reported it. */
  tokenExpiresAt?: string
}

export type TokenStore = {
  schemaVersion: 3
  /** Stable crew identity, e.g. "crew-1". Actor display names carry it
   *  as a marker so re-bootstrap reuses the same actors (see
   *  operator-bootstrap.ts — the actor-bloat fix). */
  crewId: string
  teamName: string
  /** Captain user actor ID, recorded by the operator at minting time.
   *  The scheduler uses it to skip user-assigned tasks; it is data,
   *  not a credential. */
  userActorId: string
  actors: Record<Role, ActorRecord>
}

const OPERATOR_REMEDY =
  'Run the operator bootstrap where the captain user password lives ' +
  '(never on the crew VM):\n' +
  '  SERVER_BASE_URL=... SERVER_USER_PASSWORD=... CREW_ID=<crew-id> \\\n' +
  '    node scripts/bootstrap-actors.mjs\n' +
  'then provision the resulting tokens file onto this machine (0600). ' +
  'See README "Credential model".'

// ── ActorStore (crew runtime: load + validate only) ───────────────────────────

export class ActorStore {
  constructor(private readonly tokensFile: string) {}

  /**
   * Load the operator-provisioned token store. Throws a clear,
   * actionable error if it is absent, malformed, or a legacy schema —
   * the crew never silently re-bootstraps (that path minted duplicate
   * actors and required the user password on the VM).
   */
  load(): TokenStore {
    if (!fs.existsSync(this.tokensFile)) {
      throw new Error(
        `Captain agent tokens not found at ${this.tokensFile}.\n${OPERATOR_REMEDY}`,
      )
    }
    let raw: unknown
    try {
      raw = JSON.parse(fs.readFileSync(this.tokensFile, 'utf-8'))
    } catch (err) {
      throw new Error(`Tokens file ${this.tokensFile} is not valid JSON: ${String(err)}\n${OPERATOR_REMEDY}`)
    }
    const problem = validateTokenStoreShape(raw)
    if (problem) {
      throw new Error(`Tokens file ${this.tokensFile} is invalid: ${problem}\n${OPERATOR_REMEDY}`)
    }
    return raw as TokenStore
  }

  /**
   * Validate ALL seven agent tokens against captain (not just the
   * Architect's): each must authenticate and belong to the recorded
   * actor. Any failure is a clean startup failure naming the role —
   * expired/revoked tokens are an operator re-mint, not something the
   * crew can or should fix itself.
   */
  async validateAll(serverBaseUrl: string, store: TokenStore): Promise<void> {
    const failures: string[] = []
    for (const role of ALL_ROLES) {
      const record = store.actors[role]
      try {
        const me = await ApiClient.asAgent(serverBaseUrl, record.token).me()
        if (me.id !== record.actorId) {
          failures.push(`${role}: token belongs to actor ${me.id}, tokens file records ${record.actorId}`)
        }
      } catch (err) {
        failures.push(`${role}: token rejected (${String(err)}) — expired, revoked, or captain unreachable`)
      }
    }
    if (failures.length > 0) {
      throw new Error(
        `Captain agent token validation failed:\n` +
        failures.map(f => `  - ${f}`).join('\n') +
        `\n${OPERATOR_REMEDY}`,
      )
    }
  }

  /** Return an ApiClient authenticated as the given role. */
  getClient(
    role: Role,
    baseUrl: string,
    store: TokenStore,
    onUnauthorized?: () => void,
  ): ApiClient {
    const record = store.actors[role]
    if (!record) throw new Error(`No actor record for role: ${role}`)
    return ApiClient.asAgent(baseUrl, record.token, onUnauthorized)
  }
}

// ── Writing (operator bootstrap only) ──────────────────────────────────────────

/** Atomic write with tight perms: tmp file 0600, then rename. */
export function saveTokenStore(tokensFile: string, store: TokenStore): void {
  fs.mkdirSync(path.dirname(tokensFile), { recursive: true, mode: 0o700 })
  const tmp = `${tokensFile}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2), { encoding: 'utf-8', mode: 0o600 })
  fs.chmodSync(tmp, 0o600) // in case tmp pre-existed with looser perms
  fs.renameSync(tmp, tokensFile)
  fs.chmodSync(tokensFile, 0o600)
}

// ── Shape validation ───────────────────────────────────────────────────────────

export function validateTokenStoreShape(raw: unknown): string | null {
  if (typeof raw !== 'object' || raw === null) return 'not an object'
  const obj = raw as Record<string, unknown>
  if (obj['schemaVersion'] !== 3) {
    return `schemaVersion is ${JSON.stringify(obj['schemaVersion'])}, expected 3 ` +
      '(legacy token stores must be upgraded by the operator bootstrap, ' +
      'which reuses the recorded actor IDs)'
  }
  if (typeof obj['crewId'] !== 'string' || !obj['crewId']) return 'missing crewId'
  if (typeof obj['teamName'] !== 'string' || !obj['teamName']) return 'missing teamName'
  if (typeof obj['userActorId'] !== 'string' || !obj['userActorId']) return 'missing userActorId'
  if (typeof obj['actors'] !== 'object' || obj['actors'] === null) return 'missing actors'
  const actors = obj['actors'] as Record<string, unknown>
  for (const role of ALL_ROLES) {
    const record = actors[role]
    if (!record || typeof record !== 'object') return `missing actor record for role ${role}`
    const r = record as Record<string, unknown>
    for (const field of ['actorId', 'token', 'displayName', 'personalName']) {
      if (typeof r[field] !== 'string' || !r[field]) return `actor ${role} missing ${field}`
    }
  }
  return null
}
