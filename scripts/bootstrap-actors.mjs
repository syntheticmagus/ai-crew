#!/usr/bin/env node
// Operator bootstrap: mint/re-mint the crew's captain agent tokens.
//
// Run by operator wherever the captain user password legitimately lives —
// NEVER on the crew VM (the crew holds only scoped agent tokens).
//
//   npm ci && npm run build
//   SERVER_BASE_URL=http://captain.internal \
//   SERVER_USER_PASSWORD='...' \
//   CREW_ID=crew-1 \
//   node scripts/bootstrap-actors.mjs [tokens-file]
//
// Idempotent: the same CREW_ID always resolves to the same seven actors
// (stable marker in display names); re-running mints fresh 90-day tokens
// and revokes predecessors. Default tokens file: ~/.config/ai-crew/tokens.json
// Provision the resulting file onto the crew VM at the same path (0600).

import * as os from 'os'
import * as path from 'path'
import { fileURLToPath } from 'url'

const here = path.dirname(fileURLToPath(import.meta.url))

let bootstrapActors, CaptainOperatorClient
try {
  ;({ bootstrapActors, CaptainOperatorClient } = await import(
    path.join(here, '..', 'dist', 'identity', 'operator-bootstrap.js')
  ))
} catch {
  console.error('dist/ not built. Run: npm ci && npm run build')
  process.exit(1)
}

const baseUrl = process.env.SERVER_BASE_URL
const password = process.env.SERVER_USER_PASSWORD
if (!baseUrl || !password) {
  console.error(
    'SERVER_BASE_URL and SERVER_USER_PASSWORD are required.\n' +
    'This is an operator step: run it where the captain user password ' +
    'legitimately lives, never on the crew VM.',
  )
  process.exit(1)
}

const tokensFile = process.argv[2]
  ?? process.env.TOKENS_FILE
  ?? path.join(os.homedir(), '.config', 'ai-crew', 'tokens.json')

const expiresInDays = process.env.TOKEN_EXPIRY_DAYS
  ? parseInt(process.env.TOKEN_EXPIRY_DAYS, 10)
  : 90

try {
  const client = await CaptainOperatorClient.login(baseUrl, password)
  const { store, warnings } = await bootstrapActors(client, {
    tokensFile,
    crewId: process.env.CREW_ID || undefined,
    expiresInDays,
  })
  console.log(`Crew "${store.crewId}" (${store.teamName}): 7 actors, tokens expire in ${expiresInDays} days.`)
  for (const w of warnings) console.warn(`WARNING: ${w}`)
  console.log(`Provision ${tokensFile} onto the crew VM (0600), then start ai-crew.`)
  if (warnings.length > 0) process.exit(2)
} catch (err) {
  console.error(`Bootstrap failed: ${err instanceof Error ? err.message : String(err)}`)
  process.exit(1)
}
