import { homedir } from 'node:os'
import { basename, delimiter, dirname, join } from 'node:path'

/** PATH for native Codex CLI / app-server processes (sessions, control queries, login status):
 * Lodestar's own Node directory (when hosted by Node) and user tool directories first, then the
 * inherited PATH, then Homebrew and standard system directories so `#!/usr/bin/env node` resolves
 * under launchd/systemd. User bins stay ahead of the inherited PATH for deterministic tool
 * resolution; system directories stay last so a stale `/usr/local/bin/node` cannot shadow the
 * modern node that `#!/usr/bin/env node` shims need. */
export function buildCodexSpawnPath(inherited: string = process.env.PATH ?? ''): string {
  const execDir = /^node(?:\.exe)?$/i.test(basename(process.execPath)) ? dirname(process.execPath) : ''
  if (process.platform === 'win32') {
    return [...new Set([execDir, ...inherited.split(delimiter)].filter(Boolean))].join(delimiter)
  }
  return [...new Set([
    execDir,
    join(homedir(), '.local', 'npm-global', 'bin'),
    join(homedir(), '.local', 'bin'),
    join(homedir(), '.bun', 'bin'),
    ...inherited.split(delimiter),
    '/opt/homebrew/bin',
    '/usr/local/bin', '/usr/bin', '/bin',
  ].filter(Boolean))].join(delimiter)
}
