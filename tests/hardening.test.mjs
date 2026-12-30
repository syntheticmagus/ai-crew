// Hardening regression tests (node:test, no extra deps).
// Covers the seams this PR touches: shell env allowlist, credential
// diet, board roster key, git credential scrubbing, operator-bootstrap
// actor idempotence (the actor-bloat bug), and token validation.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import * as http from 'http'

import { buildShellEnv } from '../dist/agents/tools/shell-env.js'
import { assertCredentialDiet } from '../dist/config/loader.js'
import { buildBoardSchema } from '../dist/board/schema.js'
import { gitHostRemoteUrl, scrubCredentials } from '../dist/git/git-host-client.js'
import { ActorStore } from '../dist/identity/actor-store.js'
import {
  bootstrapActors,
  resolveActorForRole,
  displayNameFor,
} from '../dist/identity/operator-bootstrap.js'
import { Role, ALL_ROLES } from '../dist/config/types.js'

// ── Shell env allowlist ─────────────────────────────────────────────────────

test('shell env contains allowlisted vars only, never crew secrets', () => {
  const env = buildShellEnv({
    PATH: '/usr/bin',
    HOME: '/home/ubuntu',
    LANG: 'en_US.UTF-8',
    LC_ALL: 'C',
    SERVER_USER_PASSWORD: 'nope',
    HARBOR_AGENT_TOKEN: 'nope',
    GIT_HOST_CREW_PASSWORD: 'nope',
    MODEL_API_KEY: 'nope',
    ANTHROPIC_API_KEY: 'nope',
    RANDOM_OTHER: 'nope',
  })
  assert.equal(env.PATH, '/usr/bin')
  assert.equal(env.HOME, '/home/ubuntu')
  assert.equal(env.LC_ALL, 'C')
  for (const secret of [
    'SERVER_USER_PASSWORD', 'HARBOR_AGENT_TOKEN', 'GIT_HOST_CREW_PASSWORD',
    'MODEL_API_KEY', 'ANTHROPIC_API_KEY', 'RANDOM_OTHER',
  ]) {
    assert.equal(env[secret], undefined, `${secret} leaked into shell env`)
  }
})

// ── Credential diet ─────────────────────────────────────────────────────────

test('legacy/admin credential names are refused at startup', () => {
  for (const name of ['SERVER_USER_PASSWORD', 'HARBOR_AUTH_TOKEN', 'GIT_HOST_PASSWORD']) {
    assert.throws(() => assertCredentialDiet({ [name]: 'x' }), new RegExp(name))
  }
  assert.doesNotThrow(() => assertCredentialDiet({
    HARBOR_AGENT_TOKEN: 'x',
    GIT_HOST_CREW_PASSWORD: 'y',
  }))
})

// ── Board roster key ────────────────────────────────────────────────────────

test('board schema roster uses agents[].id (captain scoping key)', () => {
  const actors = Object.fromEntries(
    ALL_ROLES.map(role => [role, { actorId: `id-${role}` }]),
  )
  const schema = buildBoardSchema(actors)
  assert.equal(schema.agents.length, 7)
  for (const agent of schema.agents) {
    assert.ok(agent.id, 'roster entry missing id')
    assert.equal(agent.actor_id, undefined, 'legacy actor_id key present')
  }
})

// ── Git credential handling ─────────────────────────────────────────────────

test('git-host remote URL is credential-free; errors are scrubbed', () => {
  const url = gitHostRemoteUrl('http://git-host.internal:3456', 'my repo!')
  assert.equal(url, 'http://git-host.internal:3456/my-repo.git')
  assert.ok(!url.includes('@'))

  const dirty = 'fatal: unable to access http://git:s3cret@host/repo.git/ (s3cret)'
  const clean = scrubCredentials(dirty, 's3cret')
  assert.ok(!clean.includes('s3cret'), clean)
})

// ── Operator bootstrap: actor idempotence (actor-bloat regression) ─────────

class FakeCaptain {
  constructor() {
    this.actors = [{ id: 'user-1', kind: 'user', displayName: 'Justin', createdAt: '2026-01-01T00:00:00Z' }]
    this.tokens = new Map() // actorId -> [{id, actorId, createdAt, expiresAt, revokedAt}]
    this.createCount = 0
    this.mintCount = 0
    this.failList = false
    this.seq = 0
  }
  async me() { return this.actors[0] }
  async listActors() {
    if (this.failList) throw new Error('captain unreachable')
    return [...this.actors]
  }
  async createActor(displayName) {
    this.createCount++
    const actor = {
      id: `actor-${++this.seq}`,
      kind: 'agent',
      displayName,
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, this.seq)).toISOString(),
    }
    this.actors.push(actor)
    return actor
  }
  async patchActorDisplayName(actorId, displayName) {
    const actor = this.actors.find(a => a.id === actorId)
    actor.displayName = displayName
    return actor
  }
  async createActorToken(actorId, expiresInDays) {
    this.mintCount++
    const id = `token-${++this.seq}`
    const list = this.tokens.get(actorId) ?? []
    list.push({ id, actorId, createdAt: new Date().toISOString(), expiresAt: null, revokedAt: null })
    this.tokens.set(actorId, list)
    return { token: `secret-${id}`, tokenId: id, expiresAt: new Date(Date.now() + expiresInDays * 864e5).toISOString() }
  }
  async listActorTokens(actorId) { return [...(this.tokens.get(actorId) ?? [])] }
  async revokeActorToken(actorId, tokenId) {
    const t = (this.tokens.get(actorId) ?? []).find(t => t.id === tokenId)
    if (t) t.revokedAt = new Date().toISOString()
  }
  liveTokens(actorId) {
    return (this.tokens.get(actorId) ?? []).filter(t => !t.revokedAt)
  }
}

function tmpTokensFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-crew-test-'))
  return path.join(dir, 'tokens.json')
}
const quiet = () => {}

test('re-bootstrap reuses the same seven actors and revokes predecessors', async () => {
  const captain = new FakeCaptain()
  const tokensFile = tmpTokensFile()

  const first = await bootstrapActors(captain, { tokensFile, crewId: 'crew-1', log: quiet })
  assert.equal(captain.createCount, 7)
  const firstIds = ALL_ROLES.map(r => first.store.actors[r].actorId)
  assert.equal(first.store.schemaVersion, 3)
  assert.equal(first.store.userActorId, 'user-1')
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(tokensFile).mode & 0o777, 0o600)
  }

  // Second run: same file, no CREW_ID needed, zero new actors.
  const second = await bootstrapActors(captain, { tokensFile, log: quiet })
  assert.equal(captain.createCount, 7, 're-bootstrap minted duplicate actors')
  assert.deepEqual(ALL_ROLES.map(r => second.store.actors[r].actorId), firstIds)
  assert.equal(second.store.teamName, first.store.teamName)
  for (const role of ALL_ROLES) {
    assert.equal(captain.liveTokens(second.store.actors[role].actorId).length, 1,
      `${role} should have exactly one live token after re-bootstrap`)
    assert.notEqual(second.store.actors[role].token, first.store.actors[role].token)
  }
})

test('lost tokens file + same CREW_ID recovers actors by marker', async () => {
  const captain = new FakeCaptain()
  const first = await bootstrapActors(captain, { tokensFile: tmpTokensFile(), crewId: 'crew-9', log: quiet })
  const firstIds = ALL_ROLES.map(r => first.store.actors[r].actorId)

  const recovered = await bootstrapActors(captain, { tokensFile: tmpTokensFile(), crewId: 'crew-9', log: quiet })
  assert.equal(captain.createCount, 7, 'recovery minted duplicate actors')
  assert.deepEqual(ALL_ROLES.map(r => recovered.store.actors[r].actorId), firstIds)
  assert.equal(recovered.store.teamName, first.store.teamName)
})

test('listActors failure aborts before creating anything', async () => {
  const captain = new FakeCaptain()
  captain.failList = true
  await assert.rejects(
    bootstrapActors(captain, { tokensFile: tmpTokensFile(), crewId: 'crew-1', log: quiet }),
    /unreachable/,
  )
  assert.equal(captain.createCount, 0)
})

test('duplicate markers: reuse earliest, warn, create none', async () => {
  const captain = new FakeCaptain()
  const tokensFile = tmpTokensFile()
  const first = await bootstrapActors(captain, { tokensFile, crewId: 'crew-2', log: quiet })

  // Simulate pre-fix bloat: a duplicate architect with the same marker.
  const dup = await captain.createActor(first.store.actors[Role.Architect].displayName)
  const createsBefore = captain.createCount

  const second = await bootstrapActors(captain, { tokensFile, log: quiet })
  assert.equal(captain.createCount, createsBefore, 'bootstrap created actors despite duplicates')
  assert.equal(second.store.actors[Role.Architect].actorId, first.store.actors[Role.Architect].actorId)
  assert.ok(second.warnings.some(w => w.includes(dup.id)), 'duplicate not warned about')
})

test('legacy v2 tokens file migrates in place, reusing recorded actor IDs', async () => {
  const captain = new FakeCaptain()
  // Pre-marker actors, as the old bootstrap created them.
  const legacyActors = {}
  for (const role of ALL_ROLES) {
    const actor = await captain.createActor(`Pat (${role}) · Old Team`)
    legacyActors[role] = { actorId: actor.id, token: 'old', displayName: actor.displayName, personalName: 'Pat' }
  }
  const tokensFile = tmpTokensFile()
  fs.writeFileSync(tokensFile, JSON.stringify({
    schemaVersion: 2, teamName: 'Old Team', actors: legacyActors,
  }))
  const createsBefore = captain.createCount

  const { store } = await bootstrapActors(captain, { tokensFile, crewId: 'crew-1', log: quiet })
  assert.equal(captain.createCount, createsBefore, 'migration minted duplicate actors')
  for (const role of ALL_ROLES) {
    assert.equal(store.actors[role].actorId, legacyActors[role].actorId)
    assert.ok(store.actors[role].displayName.endsWith(`[ai-crew:crew-1:${role}]`),
      'display name not migrated onto stable marker')
  }
})

test('resolveActorForRole prefers recorded ID, then earliest marker match', () => {
  const actors = [
    { id: 'b', kind: 'agent', displayName: displayNameFor('Pat', Role.PM, 'Team', 'crew-1'), createdAt: '2026-02-01T00:00:00Z' },
    { id: 'a', kind: 'agent', displayName: displayNameFor('Pat', Role.PM, 'Team', 'crew-1'), createdAt: '2026-01-01T00:00:00Z' },
    { id: 'other-crew', kind: 'agent', displayName: displayNameFor('Pat', Role.PM, 'Team', 'crew-2'), createdAt: '2025-01-01T00:00:00Z' },
  ]
  assert.equal(resolveActorForRole(actors, 'crew-1', Role.PM).actor.id, 'a')
  assert.equal(resolveActorForRole(actors, 'crew-1', Role.PM, 'b').actor.id, 'b')
  assert.equal(resolveActorForRole(actors, 'crew-3', Role.PM).actor, null)
})

test('CREW_ID is required first time and must match an existing file', async () => {
  const captain = new FakeCaptain()
  await assert.rejects(
    bootstrapActors(captain, { tokensFile: tmpTokensFile(), log: quiet }),
    /CREW_ID is required/,
  )
  const tokensFile = tmpTokensFile()
  await bootstrapActors(captain, { tokensFile, crewId: 'crew-1', log: quiet })
  await assert.rejects(
    bootstrapActors(captain, { tokensFile, crewId: 'crew-2', log: quiet }),
    /does not match/,
  )
})

// ── Runtime token store ─────────────────────────────────────────────────────

test('crew runtime refuses missing or legacy tokens files with operator remedy', () => {
  assert.throws(() => new ActorStore(tmpTokensFile()).load(), /bootstrap-actors/)
  const legacy = tmpTokensFile()
  fs.writeFileSync(legacy, JSON.stringify({ schemaVersion: 2, teamName: 'X', actors: {} }))
  assert.throws(() => new ActorStore(legacy).load(), /schemaVersion/)
})

test('validateAll checks every role and names failures', async () => {
  const captain = new FakeCaptain()
  const tokensFile = tmpTokensFile()
  const { store } = await bootstrapActors(captain, { tokensFile, crewId: 'crew-1', log: quiet })

  // Fake captain /auth/me: token "secret-token-N" -> its actor; 401 otherwise.
  const tokenToActor = new Map()
  for (const role of ALL_ROLES) tokenToActor.set(store.actors[role].token, store.actors[role].actorId)
  const server = http.createServer((req, res) => {
    const token = (req.headers.authorization ?? '').replace('Bearer ', '')
    const actorId = tokenToActor.get(token)
    if (!actorId) { res.writeHead(401).end('{}'); return }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ id: actorId, kind: 'agent', displayName: 'x', createdAt: '', updatedAt: '' }))
  })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  const baseUrl = `http://127.0.0.1:${server.address().port}`
  try {
    await new ActorStore(tokensFile).validateAll(baseUrl, store)

    const broken = structuredClone(store)
    broken.actors[Role.Tester].token = 'expired-token'
    broken.actors[Role.Reviewer].actorId = 'someone-else'
    await assert.rejects(
      new ActorStore(tokensFile).validateAll(baseUrl, broken),
      err => /tester/.test(err.message) && /reviewer/.test(err.message),
    )
  } finally {
    server.close()
  }
})

// ── Harbor port allocation contract (ai-harbor#2) ───────────────────────────

test('harbor_allocate_port / harbor_release_port use the exact /api/ports contract', async () => {
  const { dispatchDevTool } = await import('../dist/agents/tools/dev-tools.js')
  const seen = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', c => { body += c })
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body })
      res.writeHead(req.method === 'POST' ? 201 : 200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(req.method === 'POST'
        ? { success: true, name: 'my-app', owner: 'crew-1', port: 20000, existing: false, allocated_at: '2026-12-29T00:00:00Z' }
        : { success: true, name: 'my-app', owner: 'crew-1', port: 20000, released: true }))
    })
  })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  const config = {
    harbor: {
      url: `http://127.0.0.1:${server.address().port}`,
      agentToken: 'agent-token-xyz',
      deployHost: '10.0.0.50',
    },
  }
  try {
    const alloc = await dispatchDevTool('harbor_allocate_port', { name: 'my-app' }, config, os.tmpdir())
    assert.equal(alloc.port, 20000)
    assert.equal(alloc.existing, false)
    const rel = await dispatchDevTool('harbor_release_port', { name: 'my-app' }, config, os.tmpdir())
    assert.equal(rel.released, true)

    assert.deepEqual(seen.map(s => `${s.method} ${s.url}`), [
      'POST /api/ports',
      'DELETE /api/ports/my-app',
    ])
    assert.equal(seen[0].auth, 'Bearer agent-token-xyz')
    assert.deepEqual(JSON.parse(seen[0].body), { name: 'my-app' },
      'caller supplies name only, never owner')
  } finally {
    server.close()
  }
})
