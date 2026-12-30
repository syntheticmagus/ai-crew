// ── Shell environment allowlist ────────────────────────────────────────────────
// Agent shells and every other subprocess the harness spawns get ONLY the
// variables below — never the crew's own secrets (captain agent tokens,
// harbor agent token, git-host crew password, model API keys, or anything
// else from the crew .env). Inside the VM the workspace is otherwise
// unrestricted; secrets are simply not part of the workspace.

const ALLOWED_ENV_VARS = [
  // POSIX basics
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TERM', 'TMPDIR', 'TZ',
  'LANG', 'LANGUAGE',
  // Windows basics (local dev)
  'SystemRoot', 'windir', 'ComSpec', 'PATHEXT', 'APPDATA', 'LOCALAPPDATA',
  'TEMP', 'TMP', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'USERNAME',
  'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'ProgramFiles',
  'ProgramFiles(x86)', 'ProgramData', 'CommonProgramFiles',
] as const

/**
 * Build the environment for an agent-visible subprocess from an allowlist.
 * `extra` is for harness-scoped values a specific subprocess legitimately
 * needs (e.g. GIT_ASKPASS for a git-host push) — never crew secrets
 * beyond the one credential that subprocess exists to present.
 */
export function buildShellEnv(
  source: NodeJS.ProcessEnv = process.env,
  extra: Record<string, string> = {},
): Record<string, string> {
  const env: Record<string, string> = {}
  for (const name of ALLOWED_ENV_VARS) {
    const value = source[name]
    if (value !== undefined) env[name] = value
  }
  // Locale categories (LC_ALL, LC_CTYPE, …) are safe and sometimes needed.
  for (const [name, value] of Object.entries(source)) {
    if (name.startsWith('LC_') && value !== undefined) env[name] = value
  }
  return { ...env, ...extra }
}
