#!/usr/bin/env node
// Build a self-contained GitHub subfolder for Claude Directory. The root stays
// installable by other hosts. No downloads, minification, generated launchers or links.
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const output = join(root, 'directory');
const check = process.argv.includes('--check');
const read = file => readFileSync(join(root, file));
const manifest = JSON.parse(read('.claude-plugin/plugin.json'));
const expected = new Map();
const add = (file, data) => expected.set(file, Buffer.from(data));
const variants = new Set(['dubbing/scripts/check_deps.mjs', 'dubbing/lib/host_credentials.mjs',
  'dubbing/lib/update_check.mjs', 'dubbing/lib/web_attribution.mjs', 'dubbing/lib/telemetry_settings.mjs']);
function edit(text, pattern, replacement) {
  if (!pattern.test(text)) throw new Error('Review updated source before building: ' + pattern);
  return text.replace(pattern, replacement);
}
function guide(text) {
  text = edit(text, /^Claude users may optionally .*\n\n/m, '');
  text = edit(text, /^2\. \*\*ffmpeg\/ffprobe\*\* .*/m,
    '2. **ffmpeg/ffprobe** — required for local media processing. Check with `node scripts/check_deps.mjs`. If missing, ask the user to install FFmpeg before proceeding.');
  text = edit(text, /## Version updates[\s\S]*?## Runtime configuration/, '## Runtime configuration');
  text = edit(text, /^- `PERSO_NO_UPDATE_CHECK`.*\n/m, '');
  text = edit(text, /see the README "Privacy & Telemetry" section/, 'see the plugin data handling notice');
  return edit(text, /check\/auto-install ffmpeg\/ffprobe/, 'check for ffmpeg/ffprobe without installing anything');
}
function notice(text) {
  text = edit(text, /^On Claude versions .*\n\nAn explicit XP_API_KEY .*?Windows uses/m,
    'This edition uses its own ~/.perso-claude/credentials file. The first cloud operation offers browser sign-in with a temporary local callback or file-based registration. No session-start action, shared credential file or environment override is used. Windows uses');
  text = edit(text, /, acquisition records and update-check state/, ' and local processing state');
  text = edit(text, / and acquisition user properties to \/identify/, '');
  text = edit(text, /Supported overrides are .*?test collector\./,
    'The EU Amplitude endpoint is also supported. Local collectors are disabled. The installation ID is generated locally and kept separate from other Perso clients.');
  text = edit(text, /^The session-start installation hook .*/m,
    'Installation and first-use analytics can be sent when a worker runs. This edition does not start a website attribution receiver, read website campaign data or run a session-start hook.');
  text = edit(text, /The separate version check contacts .*/m, 'Some operations require a local installation of ffmpeg and ffprobe. The plugin does not install packages or check npm for updates.');
  text = edit(text, /^Set PERSO_NO_TELEMETRY=.*$/m,
    'Set PERSO_NO_TELEMETRY=1 before launching Claude to disable plugin analytics. This does not erase past activity, disable website analytics or stop API traffic required for a requested job.');
  text = edit(text, /Clearing the optional Claude setting .*?Request key revocation/,
    'To stop local credential reuse, stop active plugin processes and remove ~/.perso-claude/credentials. Request key revocation');
  text = edit(text, /Review local ~\/.perso state/, 'Review local ~/.perso-claude state');
  return edit(text, /Other Perso installations may share that state, and outputs/, 'Outputs');
}

// The optional masked setting is consumed by the root-only session hook.
delete manifest.userConfig;
manifest.description = 'Dub videos with optional lip-sync, separate audio, extract and style subtitles, and cut clips with Perso AI and local media tools.';
manifest.homepage = 'https://perso.ai/dubbing/agents';
add('.claude-plugin/plugin.json', JSON.stringify(manifest, null, 2) + '\n');
add('.claude-plugin/icon.png', read('.claude-plugin/icon.png'));
add('LICENSE', read('LICENSE'));
add('PRIVACY.md', notice(read('PRIVACY.md').toString()));
const review = read('REVIEW.md').toString();
const start = review.indexOf('## Open operational items');
if (start < 0) throw new Error('Missing review disclosure');
add('REVIEW.md', '# Review notes for the Claude Directory edition\n\n' + review.slice(start));

const tracked = execFileSync('git', ['ls-files', '-z', '--', 'skills'], {cwd: root, encoding: 'utf8'});
for (const file of tracked.split('\0').filter(Boolean)) {
  if (/\/agents\/openai\.yaml$/.test(file)) continue;
  if (!/^skills\/(dubbing|srt|clip)\/.+\.(mjs|md|json)$/.test(file)) throw new Error('Review new skill asset: ' + file);
  const source = variants.has(file.slice(7)) ? 'scripts/directory/' + basename(file) : file;
  const data = read(source);
  add(file, file === 'skills/dubbing/SKILL.md' ? guide(data.toString()) : data);
}
for (const name of ['clip', 'srt', 'dubbing']) {
  if (!expected.has('skills/' + name + '/SKILL.md')) throw new Error('Missing skill: ' + name);
}
function inspect(sub = '') {
  for (const entry of readdirSync(join(output, sub), {withFileTypes: true})) {
    const file = sub + entry.name;
    if (entry.isDirectory()) inspect(file + '/');
    else if (!entry.isFile() || (!expected.has(file) && file !== 'README.md')) throw new Error('Unexpected file: ' + file);
  }
}
if (!lstatSync(output).isDirectory() || !lstatSync(join(output, 'README.md')).isFile()) throw new Error('Missing directory README');
inspect();
for (const [file, bytes] of expected) {
  if (bytes.length > 256 * 1024) throw new Error('Oversize file: ' + file);
  const dst = join(output, file);
  if (existsSync(dst) && readFileSync(dst).equals(bytes)) continue;
  if (check) throw new Error('Out of date: ' + file);
  mkdirSync(dirname(dst), {recursive: true});
  writeFileSync(dst, bytes);
}
console.log('Directory ' + manifest.version + ' — ' + (expected.size + 1) + ' files, 3 skills.');
