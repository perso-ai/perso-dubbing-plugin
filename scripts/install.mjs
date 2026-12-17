#!/usr/bin/env node
// One-click install: copy every skill into the skills folder of every agent found on this machine.
//   npx perso-dubbing                       → ~/.agents/skills (shared Agent Skills folder) + every agent found
//   node scripts/install.mjs --all          → also the known agents' folders even if not found
//   ... --claude | --antigravity | --codex | --cursor   → specific known agents only
//   ... --host <name>                       → any agent by name: ~/.<name>/skills (e.g. --host muse)
//   ... --dir <path>                        → any skills folder, as is
//   ... --project                           → install into the current folder (./.claude etc.)
// "Found" is generic, not a fixed list: besides the known agents, any ~/.<name>/skills or
// ~/.config/<name>/skills folder that already holds Agent Skills (a sub-folder with a SKILL.md) counts,
// so agents released later get the skills without a new installer.
import { cp, mkdir, access, writeFile, readFile, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { emitInstall } from './install_beacon.mjs';
import { captureWebAttribution, lingerWebAttribution } from '../skills/dubbing/lib/web_attribution.mjs';

// Landing → plugin handshake: listen for the landing tab's GA-attribution delivery, overlapping the
// copy work below; awaited before the install beacon so a delivered payload rides `install`.
const attribution = captureWebAttribution(6000, { hold: true });

const ROOT = dirname(dirname(fileURLToPath(import.meta.url))); // package root (= parent of scripts/)
// Every folder under skills/ installs whole under its own name (→ /dubbing, /srt, /clip, /tts). They
// must land side by side: the other workers import the dubbing skill's lib via the sibling folder.
const SKILLS = (await readdir(join(ROOT, 'skills'), { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name);

const args = process.argv.slice(2);
const baseDir = args.includes('--project') ? process.cwd() : homedir();
const valuesOf = (flag) => args.flatMap((a, i) => (a === flag && args[i + 1] && !args[i + 1].startsWith('--') ? [args[i + 1]] : []));

// Known agents. probes: config dirs whose presence means the agent is in use. dests: skills dirs.
// '.agents/skills' is the cross-tool Agent Skills location (Codex · Antigravity 2.0 · Gemini CLI and
// others) and is always installed; '.codex/skills' is kept for older Codex versions.
const SHARED = join('.agents', 'skills');
const HOSTS = {
  claude: { probes: ['.claude'], dests: [join('.claude', 'skills')] },
  antigravity: { probes: ['.antigravity', '.gemini'], dests: [join('.antigravity', 'skills')] },
  codex: { probes: ['.codex'], dests: [join('.codex', 'skills')] },
  cursor: { probes: ['.cursor'], dests: [join('.cursor', 'skills')] },
};

const exists = (p) => access(p).then(() => true, () => false);
// A folder that already holds at least one Agent Skill (<name>/SKILL.md).
async function holdsSkills(dir) {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const e of entries) if (e.isDirectory() && await exists(join(dir, e.name, 'SKILL.md'))) return true;
  return false;
}
// Any other agent: ~/.<name>/skills or ~/.config/<name>/skills that already holds skills.
async function findOtherAgents() {
  const out = [];
  const known = new Set([...Object.values(HOSTS).flatMap((h) => h.dests), SHARED]);
  for (const parent of ['', '.config']) {
    const entries = await readdir(join(baseDir, parent), { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      if (!e.isDirectory() || (parent === '' && !e.name.startsWith('.')) || e.name === '.config') continue;
      const rel = join(parent, e.name, 'skills');
      if (known.has(rel)) continue;
      if (await holdsSkills(join(baseDir, rel))) out.push({ name: e.name.replace(/^\./, ''), rel });
    }
  }
  return out;
}

const named = Object.keys(HOSTS).filter((h) => args.includes(`--${h}`));
const hostArgs = valuesOf('--host').map((h) => h.trim().toLowerCase().replace(/^\./, '')).filter((h) => /^[a-z0-9][\w.-]*$/.test(h));
const dirArgs = valuesOf('--dir').map((d) => resolve(d));
const explicit = named.length || hostArgs.length || dirArgs.length;

let targets = [];  // agent names, for the install beacon
let rels = [];     // skills dirs relative to baseDir
if (args.includes('--all')) { targets = Object.keys(HOSTS); }
else if (named.length) { targets = named; }
else if (!explicit) {
  for (const [h, { probes }] of Object.entries(HOSTS)) {
    for (const probe of probes) {
      if (await exists(join(baseDir, probe))) { targets.push(h); break; }
    }
  }
  for (const o of await findOtherAgents()) { targets.push(o.name); rels.push(o.rel); }
}
rels.push(...targets.filter((h) => HOSTS[h]).flatMap((h) => HOSTS[h].dests));
for (const h of hostArgs) { // a known name maps to its folders; anything else → ~/.<name>/skills
  const key = h === 'claude-code' ? 'claude' : h;
  rels.push(...(HOSTS[key]?.dests ?? [join(`.${h}`, 'skills')]));
  targets.push(key);
}
if (!dirArgs.length || rels.length) rels.push(SHARED); // the shared folder always, unless only --dir was given
if (!targets.length && !dirArgs.length) targets = ['agents-dir'];
if (dirArgs.length) targets.push('custom-dir');

// A minimal package.json goes with the copy so the worker can report its version (User-Agent) from the installed dir.
const pkg = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8'));
const miniPkg = JSON.stringify({ name: pkg.name, version: pkg.version, description: pkg.description, type: 'module', license: pkg.license }, null, 2);

const roots = [...new Set([...rels.map((d) => join(baseDir, d)), ...dirArgs])];
for (const root of roots) {
  for (const skill of SKILLS) {
    const dest = join(root, skill);
    await mkdir(dest, { recursive: true });
    await cp(join(ROOT, 'skills', skill), dest, { recursive: true, force: true }).catch(() => {});
    for (const doc of ['README.md', 'LICENSE']) {
      await cp(join(ROOT, doc), join(dest, doc), { force: true }).catch(() => {});
    }
    await writeFile(join(dest, 'package.json'), miniPkg + '\n', 'utf8').catch(() => {});
    console.log(`✅ ${dest}`);
  }
}
console.log('\nInstalled! Use  /dubbing  ("dub this video for me"),  /srt  ("make me an English SRT for this video"),  /clip  or  /tts  ("read this script aloud").');
console.log('Using another agent? Run  npx perso-dubbing --host <agent>  (installs to ~/.<agent>/skills) or  --dir <its skills folder>.');
const guideRoot = roots.find((r) => r === join(baseDir, SHARED)) ?? roots[0];
console.log(`If an agent does not load skills by itself, tell it: "Read ${join(guideRoot, 'dubbing', 'SKILL.md')} and follow it."`);

// Count the install (once per version; deduped in the beacon). Non-blocking, fail-silent.
const delivered = await attribution;
await emitInstall('npx', { hosts: targets.join(',') });
if (!delivered) lingerWebAttribution(); // late delivery (throttled tab) rides first_run instead
