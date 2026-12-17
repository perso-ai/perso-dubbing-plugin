// Builds client runtime info (version, execution environment).
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url)); // <skill-root>/lib
const ROOT = dirname(HERE);

// Every agent host reports as one unified channel — API logs and UTM segment by version only.
export const CLIENT_HOST = 'agents';

// No browser can open on this machine (headless box / SSH session). The connect flow delivers the key to
// a 127.0.0.1 listener, so its page is only usable in a browser on the SAME machine — where this is true
// the workers skip it and register from a file instead. Pure (env, platform) → unit-testable.
// Windows always has a desktop session; DISPLAY (X/XWayland) anywhere means a browser can open.
export function isHeadlessEnv(env = process.env, platform = process.platform) {
  if (platform === 'win32') return false;
  const has = (k) => !!String(env?.[k] ?? '').trim();
  if (has('DISPLAY')) return false;
  if (platform === 'linux') return !has('WAYLAND_DISPLAY');
  return has('SSH_CONNECTION') || has('SSH_TTY'); // macOS/BSD: only a remote session counts as headless
}

// The skill sits either at the package root (installed copy) or under <repo>/skills/dubbing — check both for package.json.
function readVersion() {
  for (const dir of [ROOT, join(ROOT, '..', '..')]) {
    try {
      const v = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version;
      if (v) return v;
    } catch { /* try next */ }
  }
  return '0.0.0';
}

export const CLIENT_VERSION = readVersion();
export const CLIENT_USER_AGENT = `perso-dubbing/${CLIENT_VERSION} (host=${CLIENT_HOST})`;

// Which coding agent this process runs under — telemetry segmentation only (the API User-Agent /
// UTM channel above stays the unified 'agents'). Best-effort, returning the detection source too so
// telemetry can weight it. Order: an explicit PERSO_AGENT_HOST, CLAUDECODE (verified on Claude
// Code), an agent-specific install path, prefix scans of known agents' env (unverified), then the
// shared ~/.agents path. The path rule is generic so agents we have never heard of still get a name: the first
// dot-folder on the path (~/.muse/skills/... → 'muse'), else the folder holding skills/
// (~/.config/muse/skills/... → 'muse'). '~/.agents/skills' is shared by several agents, so it
// yields 'agents-dir'. A worker's --host self-report overrides all of this (source 'self').
const GENERIC_DIRS = new Set(['config', 'local', 'share', 'cache', 'npm', 'npm-global', 'nvm', 'pnpm', 'yarn', 'bun', 'volta', 'tmp', 'temp']);
const HOST_ALIASES = { claude: 'claude-code', agents: 'agents-dir' };
const hostName = (dir) => {
  const v = String(dir ?? '').replace(/^\./, '').trim().toLowerCase();
  if (!v || GENERIC_DIRS.has(v) || !/^[a-z0-9][a-z0-9._-]{0,39}$/.test(v)) return null;
  return HOST_ALIASES[v] ?? v;
};
export function hostFromPath(path) {
  const parts = String(path ?? '').replace(/\\/g, '/').toLowerCase().split('/');
  for (const seg of parts) {
    if (seg.startsWith('.') && seg.length > 1) { const h = hostName(seg); if (h) return h; }
  }
  // Folder holding skills/, but only under a hidden config tree and never our own package/repo
  // (an npx cache or a git checkout is not an agent).
  const i = parts.lastIndexOf('skills');
  if (i < 1 || parts.includes('node_modules') || !parts.slice(0, i - 1).some((x) => x.startsWith('.'))) return null;
  return parts[i - 1].startsWith('perso') ? null : hostName(parts[i - 1]);
}
function detectAgentHost() {
  const env = process.env;
  const explicit = hostName(env.PERSO_AGENT_HOST);
  if (explicit) return { host: explicit, source: 'env' };
  if (env.CLAUDECODE || env.CLAUDE_CODE_ENTRYPOINT) return { host: 'claude-code', source: 'env' };
  // An agent's own skills folder names it more reliably than an env prefix, which another tool's
  // variables can carry (e.g. a Codex companion plugin sets CODEX_* inside Claude Code).
  const fromPath = hostFromPath(HERE);
  if (fromPath && fromPath !== 'agents-dir') return { host: fromPath, source: 'path' };
  const has = (prefix) => Object.keys(env).some((k) => k.startsWith(prefix) && !k.startsWith(`${prefix}COMPANION_`));
  if (has('CURSOR_')) return { host: 'cursor', source: 'env' };
  if (has('CODEX_')) return { host: 'codex', source: 'env' };
  if (has('ANTIGRAVITY_')) return { host: 'antigravity', source: 'env' };
  if (has('GEMINI_')) return { host: 'gemini', source: 'env' };
  if (fromPath) return { host: fromPath, source: 'path' };
  return { host: 'unknown', source: 'none' };
}
const detected = detectAgentHost();
export const AGENT_HOST = detected.host;
export const AGENT_HOST_SOURCE = detected.source;
