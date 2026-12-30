// ── Git host HTTP client ───────────────────────────────────────────────────────
// Thin helper for talking to the git-host REST API (POST /api/repos).
// All other git communication uses the standard Git Smart HTTP protocol,
// which simple-git handles automatically once the remote URL is set.

/**
 * Sanitize an arbitrary folder name so it is safe to use as a git-host repo name.
 * git-host only allows [A-Za-z0-9_-]; everything else becomes "-".
 * Leading/trailing dashes and runs of dashes are collapsed.
 */
export function sanitizeRepoName(name: string): string {
  return name
    .replace(/[^A-Za-z0-9_-]/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
}

/**
 * Credential-free remote URL for a git-host repo. The crew password is
 * NEVER embedded in the URL (it would persist in .git/config, readable
 * by any agent shell); pushes present it via GIT_ASKPASS scoped to the
 * push subprocess — see git-manager.ts.
 */
export function gitHostRemoteUrl(gitHostUrl: string, repoName: string): string {
  const baseUrl = new URL(gitHostUrl)
  return `${baseUrl.protocol}//${baseUrl.host}/${sanitizeRepoName(repoName)}.git`
}

/** Strip credentials from text before logging (URLs, bare password). */
export function scrubCredentials(text: string, password?: string): string {
  let out = text.replace(/(https?:\/\/)[^/@\s]+@/g, '$1')
  if (password) out = out.split(password).join('[redacted]')
  out = out.replace(/(https?:\/\/[^:\s/]+):[^@\s]+@/g, '$1:[redacted]@')
  return out
}

/**
 * Ensure a repo exists on the git-host server, creating it if necessary.
 * Returns the credential-free HTTP URL for use as a git remote.
 * Authenticates with git-host's CREW_PASSWORD (create is a crew right;
 * list/delete are not, and crew never attempts them).
 *
 * Treats HTTP 409 (already exists) as success — idempotent across restarts.
 * Throws on network errors or unexpected HTTP status codes.
 */
export async function ensureGitHostRepo(
  gitHostUrl: string,
  crewPassword: string,
  repoName: string,
): Promise<string> {
  const sanitized = sanitizeRepoName(repoName)
  const credentials = Buffer.from(`git:${crewPassword}`).toString('base64')

  const response = await fetch(`${gitHostUrl}/api/repos`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Basic ${credentials}`,
    },
    body: JSON.stringify({ name: sanitized }),
  })

  if (response.status !== 201 && response.status !== 409) {
    const body = await response.text()
    throw new Error(`git-host returned HTTP ${response.status}: ${body}`)
  }

  return gitHostRemoteUrl(gitHostUrl, sanitized)
}
