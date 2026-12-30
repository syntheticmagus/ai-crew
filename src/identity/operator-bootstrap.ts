import * as fs from 'fs'
import { Role, ALL_ROLES, ROLE_DISPLAY_NAME } from '../config/types'
import { generateIdentity } from './name-generator'
import { TokenStore, ActorRecord, saveTokenStore } from './actor-store'

// ── Operator bootstrap ─────────────────────────────────────────────────────────
// Run by Justin (the operator) wherever the captain user password
// legitimately lives — NEVER on the crew VM. Ensures the seven agent
// actors exist, mints fresh scoped tokens, revokes predecessors, and
// writes the tokens file for provisioning onto the VM.
//
// Actor-bloat fix: a crew has a stable crewId and every actor display
// name carries a stable marker "[ai-crew:<crewId>:<role>]". Resolution
// is idempotent — recorded actor ID first, then marker match, create
// only if neither exists. (The old bootstrap generated a fresh random
// team/personal identity on every call and then searched by exact
// display name, so reuse never matched and every bootstrap minted
// seven new actors. It also swallowed listActors failures and created
// fresh actors anyway; here a list failure aborts before any creation.)

export type CaptainActor = {
  id: string
  kind: 'user' | 'agent'
  displayName: string
  createdAt: string
}

export type CaptainTokenMeta = {
  id: string
  actorId: string
  createdAt: string
  expiresAt: string | null
  revokedAt: string | null
}

/** The slice of captain's user-only API the operator bootstrap needs. */
export interface OperatorCaptainClient {
  me(): Promise<CaptainActor>
  listActors(): Promise<CaptainActor[]>
  createActor(displayName: string): Promise<CaptainActor>
  patchActorDisplayName(actorId: string, displayName: string): Promise<CaptainActor>
  createActorToken(actorId: string, expiresInDays: number): Promise<{ token: string; tokenId?: string; expiresAt?: string }>
  listActorTokens(actorId: string): Promise<CaptainTokenMeta[]>
  revokeActorToken(actorId: string, tokenId: string): Promise<void>
}

// ── Stable identity marker ─────────────────────────────────────────────────────

export function actorMarker(crewId: string, role: Role): string {
  return `[ai-crew:${crewId}:${role}]`
}

export function displayNameFor(
  personalName: string,
  role: Role,
  teamName: string,
  crewId: string,
): string {
  return `${personalName} (${ROLE_DISPLAY_NAME[role]}) · ${teamName} ${actorMarker(crewId, role)}`
}

const MARKER_RE = /^(.*) \(([^)]*)\) · (.*) \[ai-crew:([^:\]]+):([a-z]+)\]$/

export function parseDisplayName(displayName: string): {
  personalName: string; teamName: string; crewId: string; role: string
} | null {
  const m = MARKER_RE.exec(displayName)
  if (!m) return null
  return { personalName: m[1]!, teamName: m[3]!, crewId: m[4]!, role: m[5]! }
}

export function validateCrewId(crewId: string): string {
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(crewId)) {
    throw new Error(
      `Invalid CREW_ID "${crewId}": use lowercase letters, digits, and hyphens ` +
      '(e.g. crew-1). It is the crew\'s stable identity — pick once, reuse forever.',
    )
  }
  return crewId
}

/**
 * Resolve the existing actor for a role, or null if none exists.
 * Recorded ID (from a prior tokens file) wins; otherwise marker match,
 * earliest-created first. Never creates anything.
 */
export function resolveActorForRole(
  existingActors: CaptainActor[],
  crewId: string,
  role: Role,
  recordedActorId?: string,
): { actor: CaptainActor | null; duplicates: CaptainActor[] } {
  const agents = existingActors.filter(a => a.kind === 'agent')
  const marker = actorMarker(crewId, role)
  const matches = agents
    .filter(a => a.displayName.endsWith(marker))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  if (recordedActorId) {
    const recorded = agents.find(a => a.id === recordedActorId)
    if (recorded) {
      return { actor: recorded, duplicates: matches.filter(a => a.id !== recorded.id) }
    }
  }
  return { actor: matches[0] ?? null, duplicates: matches.slice(1) }
}

// ── Existing tokens file (any schema) ──────────────────────────────────────────

type ExistingStore = {
  crewId?: string
  teamName?: string
  actors: Partial<Record<Role, { actorId?: string; displayName?: string; personalName?: string }>>
}

export function readExistingStore(tokensFile: string): ExistingStore | null {
  if (!fs.existsSync(tokensFile)) return null
  const raw = JSON.parse(fs.readFileSync(tokensFile, 'utf-8')) as Record<string, unknown>
  const actorsRaw = (raw['actors'] ?? {}) as Record<string, Record<string, unknown>>
  const actors: ExistingStore['actors'] = {}
  for (const role of ALL_ROLES) {
    const r = actorsRaw[role]
    if (r) {
      actors[role] = {
        actorId: typeof r['actorId'] === 'string' ? r['actorId'] : undefined,
        displayName: typeof r['displayName'] === 'string' ? r['displayName'] : undefined,
        personalName: typeof r['personalName'] === 'string' ? r['personalName'] : undefined,
      }
    }
  }
  return {
    crewId: typeof raw['crewId'] === 'string' ? raw['crewId'] : undefined,
    teamName: typeof raw['teamName'] === 'string' ? raw['teamName'] : undefined,
    actors,
  }
}

// ── Bootstrap orchestration ────────────────────────────────────────────────────

export type BootstrapOptions = {
  tokensFile: string
  /** Required the first time; thereafter read from the tokens file. */
  crewId?: string
  expiresInDays?: number
  log?: (msg: string) => void
}

export async function bootstrapActors(
  client: OperatorCaptainClient,
  opts: BootstrapOptions,
): Promise<{ store: TokenStore; warnings: string[] }> {
  const log = opts.log ?? ((msg: string) => console.log(msg))
  const warnings: string[] = []
  const expiresInDays = opts.expiresInDays ?? 90
  if (!Number.isInteger(expiresInDays) || expiresInDays < 1 || expiresInDays > 365) {
    throw new Error(`expiresInDays must be an integer 1–365 (got ${expiresInDays})`)
  }

  // Existing file: a malformed one is recoverable via marker lookup,
  // but only when the operator explicitly names the crew.
  let existing: ExistingStore | null = null
  try {
    existing = readExistingStore(opts.tokensFile)
  } catch (err) {
    if (!opts.crewId) {
      throw new Error(
        `Existing tokens file ${opts.tokensFile} is unreadable (${String(err)}). ` +
        'Re-run with CREW_ID set to recover the crew identity by marker, or move the file aside.',
      )
    }
    warnings.push(`existing tokens file unreadable (${String(err)}) — recovering by crew marker`)
  }

  const crewId = validateCrewId(opts.crewId ?? existing?.crewId ?? (() => {
    throw new Error(
      'CREW_ID is required the first time (e.g. CREW_ID=crew-1). It is stored ' +
      'in the tokens file and is how re-bootstrap finds the same actors instead ' +
      'of minting duplicates. Pick a stable name for this crew and reuse it.',
    )
  })())
  if (existing?.crewId && existing.crewId !== crewId) {
    throw new Error(
      `CREW_ID=${crewId} does not match the tokens file's crewId=${existing.crewId}. ` +
      'Refusing to re-identify an existing crew; use a different tokens file for a different crew.',
    )
  }

  const me = await client.me()
  if (me.kind !== 'user') {
    throw new Error(`Operator bootstrap must run as the captain user; /auth/me returned kind=${me.kind}.`)
  }

  // A list failure ABORTS. The old code swallowed it and created fresh
  // actors — one of the duplicate-actor leaks.
  const existingActors = await client.listActors()

  // Resolve every role before creating anything.
  const resolved = new Map<Role, CaptainActor | null>()
  for (const role of ALL_ROLES) {
    const { actor, duplicates } = resolveActorForRole(
      existingActors, crewId, role, existing?.actors[role]?.actorId,
    )
    resolved.set(role, actor)
    if (duplicates.length > 0) {
      warnings.push(
        `${role}: ${duplicates.length} duplicate actor(s) carry this crew's marker ` +
        `(${duplicates.map(d => d.id).join(', ')}); reusing ${actor!.id}, creating none. ` +
        'Duplicates are left in place — delete/revoke them in captain manually if desired.',
      )
    }
  }

  // Team/personal names: existing file, then parsed from marker display
  // names, then (genuinely new crew only) generated. Never regenerated
  // over an existing crew.
  const generated = generateIdentity(ALL_ROLES)
  let teamName = existing?.teamName
  if (!teamName) {
    for (const role of ALL_ROLES) {
      const actor = resolved.get(role)
      const parsed = actor ? parseDisplayName(actor.displayName) : null
      if (parsed) { teamName = parsed.teamName; break }
    }
  }
  teamName = teamName ?? generated.teamName

  const actors = {} as Record<Role, ActorRecord>

  for (const role of ALL_ROLES) {
    let actor = resolved.get(role) ?? null
    const parsed = actor ? parseDisplayName(actor.displayName) : null
    const personalName =
      existing?.actors[role]?.personalName ?? parsed?.personalName ?? generated.agentNames[role]
    const displayName = displayNameFor(personalName, role, teamName, crewId)

    if (!actor) {
      log(`  Creating actor: ${displayName}`)
      actor = await client.createActor(displayName)
    } else {
      log(`  Reusing actor: ${displayName} (${actor.id})`)
      if (actor.displayName !== displayName) {
        // Migrates legacy (pre-marker) actors onto the stable identity.
        await client.patchActorDisplayName(actor.id, displayName)
      }
    }

    // Mint the replacement first, then revoke every predecessor, so a
    // mint failure never leaves the crew tokenless.
    const predecessors = (await client.listActorTokens(actor.id))
      .filter(t => !t.revokedAt)
    const minted = await client.createActorToken(actor.id, expiresInDays)
    for (const old of predecessors) {
      if (minted.tokenId && old.id === minted.tokenId) continue
      try {
        await client.revokeActorToken(actor.id, old.id)
      } catch (err) {
        warnings.push(`${role}: failed to revoke predecessor token ${old.id} (${String(err)}) — revoke it manually in captain`)
      }
    }
    if (predecessors.length > 0) {
      log(`    minted fresh token (${expiresInDays}d), revoked ${predecessors.length} predecessor(s)`)
    }

    actors[role] = {
      actorId: actor.id,
      token: minted.token,
      displayName,
      personalName,
      ...(minted.expiresAt ? { tokenExpiresAt: minted.expiresAt } : {}),
    }
  }

  const store: TokenStore = {
    schemaVersion: 3,
    crewId,
    teamName,
    userActorId: me.id,
    actors,
  }
  saveTokenStore(opts.tokensFile, store)
  log(`Wrote tokens file (0600): ${opts.tokensFile}`)
  return { store, warnings }
}

// ── Captain user-session client (operator only) ────────────────────────────────

export class CaptainOperatorClient implements OperatorCaptainClient {
  private constructor(
    private readonly baseUrl: string,
    private readonly cookie: string,
  ) {}

  static async login(baseUrl: string, password: string): Promise<CaptainOperatorClient> {
    const res = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password }),
      redirect: 'manual',
    })
    if (!res.ok) throw new Error(`Captain login failed: HTTP ${res.status}`)
    const cookie = res.headers.get('set-cookie') ?? ''
    if (!cookie) throw new Error('Captain login succeeded but returned no session cookie')
    return new CaptainOperatorClient(baseUrl.replace(/\/$/, ''), cookie)
  }

  private async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', Cookie: this.cookie },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'manual',
    })
    if (res.status === 204) return undefined as T
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      throw new Error(`${method} ${path} → HTTP ${res.status}${text ? `: ${text}` : ''}`)
    }
    return res.json() as Promise<T>
  }

  me(): Promise<CaptainActor> {
    return this.call('GET', '/auth/me')
  }

  listActors(): Promise<CaptainActor[]> {
    return this.call('GET', '/api/actors')
  }

  createActor(displayName: string): Promise<CaptainActor> {
    return this.call('POST', '/api/actors', { display_name: displayName })
  }

  patchActorDisplayName(actorId: string, displayName: string): Promise<CaptainActor> {
    return this.call('PATCH', `/api/actors/${actorId}`, { display_name: displayName })
  }

  async createActorToken(
    actorId: string,
    expiresInDays: number,
  ): Promise<{ token: string; tokenId?: string; expiresAt?: string }> {
    const res = await this.call<{ token: string; token_id?: string; expires_at?: string }>(
      'POST', `/api/actors/${actorId}/tokens`, { expires_in_days: expiresInDays },
    )
    return { token: res.token, tokenId: res.token_id, expiresAt: res.expires_at }
  }

  listActorTokens(actorId: string): Promise<CaptainTokenMeta[]> {
    return this.call('GET', `/api/actors/${actorId}/tokens`)
  }

  async revokeActorToken(actorId: string, tokenId: string): Promise<void> {
    await this.call('DELETE', `/api/actors/${actorId}/tokens/${tokenId}`)
  }
}
