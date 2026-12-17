#!/usr/bin/env node
// /dubbing entry orchestrator.
//   key gate → input(s) → per-input split → global pool scheduler (all inputs×parts×languages in one queue) → per-input/per-language merge → notice.
//   usage: node scripts/dubbing.mjs "<local|URL|folder>" ["<another input>" ...] [--source auto] [--target en,ja] [--space "space name"] [--out path|folder]
//          node scripts/dubbing.mjs --resume "<statefile>"
import { writeFileSync, readFileSync, copyFileSync, mkdirSync, readdirSync, unlinkSync, renameSync, realpathSync, existsSync, statSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join, basename, dirname, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { preloadKeyEnv } from './resolve_key.mjs';
import { ExitCode, UsageError, isAuthError, friendlyError, errorClass, errorCode, ensureKey, ensureSpace } from '../lib/gates.mjs';
import { expandInputs, prepareInput } from '../lib/input.mjs';
import { getPlanStatus, spacePlanProps, isFreePlan, spaceTier } from '../lib/space.mjs';
import { getLanguageIndex, resolveLanguage, languageOptions, supportedSummary, entrySupportsModel } from '../lib/languages.mjs';
import { DEFAULT_MODEL, normalizeTtsModel, modelAllowedOnTier, supportsLipsync, MODEL_NOTE, MIN_PLAN, targetModels, dubRate, modelFor, modelsInUse } from '../lib/tts_models.mjs';
import { resolveChunks, recutChunk, SplitConfirmNeeded } from '../lib/split.mjs';
import { runSchedule } from '../lib/scheduler.mjs';
import { download, getStatus, getProjectDetail, upload, requestAudioSeparation, downloadSeparation, classifyUploadError } from '../lib/api_adapter.mjs';
import { mergeGroups, friendlyReason } from '../lib/merge.mjs';
import { messages, withUtm, SUBSCRIPTION_URL, projectUrl } from '../lib/messages.mjs';
import { checkForUpdate } from '../lib/update_check.mjs';
import { track, initTelemetry, setTelemetrySpace, primeTelemetrySpace, setAgentHost, setKeyUsed } from '../lib/telemetry.mjs';
import { makeStatusTicker, statusIntervalMs } from '../lib/status.mjs';
import { cleanupTempDirs, makeTempDir } from '../lib/tmp.mjs';
import { probe } from '../lib/ffmpeg.mjs';
import { AUDIO_EXT, CREDIT_RATE_LIPSYNC, UHD_CREDIT_MULT, UHD_BILLED_TIERS, POLL_INTERVAL_MS, MAX_IDLE_MS, FREE_PREVIEW_MS } from '../lib/config.mjs';

const log = (m) => console.error('  ' + m); // background verbose log (stderr)
// Milestones exposed to the user (stdout). The agent relays these [progress] lines to chat per the SKILL rules.
const notify = (m) => console.log(`[progress] ${m}`);

// split-confirm telemetry props: real units + an ESTIMATED part count (the exact split isn't computed until the confirmed re-run).
function splitConfirmProps(d = {}) {
  const SIZE_CAP = 1.9 * 1024 ** 3; // mirrors split.mjs SIZE_CAP (estimate only)
  if (d.reason === 'length') {
    return {
      reason: 'length',
      duration_sec: Number.isFinite(d.actualMs) ? Math.round(d.actualMs / 1000) : null,
      parts_est: (Number.isFinite(d.actualMs) && d.limitMs) ? Math.ceil(d.actualMs / d.limitMs) : null,
    };
  }
  return {
    reason: 'size',
    size_mb: Number.isFinite(d.actualBytes) ? Math.round(d.actualBytes / 1024 ** 2) : null,
    parts_est: Number.isFinite(d.actualBytes) ? Math.ceil(d.actualBytes / SIZE_CAP) : null,
  };
}

// Sum of known chunk spans across inputs → seconds (null when no boundaries are known, e.g. an unsplit whole).
function totalDurationSec(perInput) {
  const ms = (perInput || []).reduce((s, p) => s + (p.chunks || []).reduce(
    (a, c) => a + (Number.isFinite(c.startMs) && Number.isFinite(c.endMs) ? c.endMs - c.startMs : 0), 0), 0);
  return ms > 0 ? Math.round(ms / 1000) : null;
}

// Per-input lengths (sec) for telemetry: the upload register response's server-measured duration first,
// else the known chunk span. null when any chunk's length is unknown (e.g. external URL — uploaded later).
function inputDurationsSec(perInput) {
  return (perInput || []).map((pin) => {
    let sec = 0;
    for (const c of pin.chunks || []) {
      if (Number.isFinite(c.durationSec) && c.durationSec > 0) sec += c.durationSec;
      else if (Number.isFinite(c.startMs) && Number.isFinite(c.endMs)) sec += Math.round((c.endMs - c.startMs) / 1000);
      else return null; // one unknown chunk would make the input total lie
    }
    return sec > 0 ? sec : null;
  });
}

// Failure-reason → a fixed telemetry token. Free-text engine/service messages are bucketed to
// 'engine_error' so raw (possibly non-English) text is never sent. Shared by dubbing + separation.
function reasonToken(reason) {
  const map = {
    too_long: 'too_long', submit_failed: 'submit_failed', download_failed: 'download_failed',
    upload_failed: 'upload_failed', unsupported_format: 'unsupported_format',
    no_voice: 'no_voice', elapsed_exceeded: 'timeout', engine_error: 'engine_error',
    dub_processing: 'dub_processing', lipsync_failed: 'lipsync_failed',
  };
  return map[reason] ?? 'engine_error';
}

const reasonPhrase = (parts) => [...new Set(parts.map((r) => friendlyReason(r.reason)))].join(', ');

const USAGE = [
  'Usage: node scripts/dubbing.mjs "<file|folder|URL>" ["<another input>" ...] [--source auto] [--target en,ja] [--space "space name"] [--out <file|folder>] [--recursive] [--lipsync] [--force] [--no-save]',
  '       node scripts/dubbing.mjs --lipsync-only "<project-ref JSON | projectSeq[,projectSeq...]>" [--space "space name"] [--out <file|folder>]',
  '       node scripts/dubbing.mjs --separate "<file|folder|URL>" ["<another input>" ...] [--space "space name"] [--out folder]',
  '       node scripts/dubbing.mjs --resume "<state-file>"',
  '',
  '  --out           <file|folder> — an existing folder (or a path ending in / or \\) collects the results inside it;',
  '                  any other path is the output file itself (the real extension is added when it has none)',
  '  --target        language code(s), comma-separated — a code (en, ja) or a regional tag (en-GB, pt-PT, es-ES)',
  '  --tts-model     TTS voice model: linnet_4 · linnet_4_lite (Starter plan or higher, 0.24 credit/s) · linnet_3 · oriole · wren ·',
  '                  finch (Pro plan or higher, 0.2 credit/s) · nightingale (Starter plan or higher, 6 credits/s). Omitted → the server picks its default.',
  '                  Per language: <lang>=<model>, comma-separated, e.g. --tts-model en-GB=oriole (other targets keep the default)',
  '                  or --tts-model nightingale,en-GB=oriole (one run-wide model plus per-language exceptions)',
  '  --lipsync       dub, then generate the lip-synced video (extra credits; takes much longer than dubbing)',
  '  --lipsync-only  lip-sync an already-dubbed project (uses the [project-ref] line printed by a finished run; no re-dub charge)',
  '  --separate      split the source into voice / background / sub-background audio tracks (no dubbing; ~0.05 credit per second)',
  '  --force         skip the upfront credit-estimate gate of --lipsync',
  '  --no-save       leave the result on the server without downloading it (single/unsplit input only; not with --lipsync)',
  '  --allow-split   confirm the automatic split → process → merge of an over-limit input (set on the re-run after [split-confirm])',
  '  --allow-preview confirm dubbing only the first 30 seconds on a Free plan (set on the re-run after [free-limit])',
  '  --tts-as-is     dub a /tts audio as it is although it has edits not yet regenerated (set on the re-run after [tts-stale])',
].join('\n');

function parseArgs(argv) {
  const a = { source: 'auto', target: 'en', inputs: [] };
  const VALUE_FLAGS = { '--resume': 'resume', '--source': 'source', '--target': 'target', '--space': 'space', '--out': 'out', '--lipsync-only': 'lipsyncOnly', '--host': 'host', '--tts-model': 'ttsModel' };
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (t === '--help' || t === '-h') a.help = true;
    else if (t === '--recursive') a.recursive = true;
    else if (t === '--separate') a.separate = true;
    else if (t === '--lipsync') a.lipsync = true;
    else if (t === '--force') a.force = true;
    else if (t === '--allow-split') a.allowSplit = true; // user confirmed auto split→dub→merge (set on the re-run after [split-confirm])
    else if (t === '--allow-preview') a.allowPreview = true; // free plan: user confirmed dubbing only the first 30s (set on the re-run after [free-limit])
    else if (t === '--no-save') a.noSave = true; // server-only: skip downloading the result (single/unsplit input only)
    else if (t === '--tts-as-is') a.ttsAsIs = true; // user chose to dub a /tts audio that has edits not yet regenerated
    else if (t in VALUE_FLAGS) {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new UsageError(`Missing value for ${t}`);
      a[VALUE_FLAGS[t]] = v;
    } else if (t.startsWith('--')) {
      throw new UsageError(`Unknown option: ${t}`); // typos must not be swallowed as input paths
    } else a.inputs.push(t); // positional args (multiple): URL/path/folder may be mixed
  }
  // --tts-model: at most one run-wide model plus <lang>=<model> entries for single targets, always carried by the
  // current model names. No run-wide model → null: those targets' requests carry no model (server default).
  // ttsModelExplicit: the user chose a model somewhere; ttsModels: the per-language entries (keys as typed —
  // validateLanguages re-keys them to the list's tokens).
  a.ttsModelExplicit = a.ttsModel != null;
  a.ttsModels = {};
  if (a.ttsModelExplicit) {
    const unknown = (v) => new UsageError(`Unknown --tts-model "${v}" — use linnet_4, linnet_4_lite, linnet_3, oriole, wren, finch or nightingale (or <lang>=<model> for one language, or omit it for the server default).`);
    let base = null;
    for (const item of String(a.ttsModel).split(',').map((x) => x.trim()).filter(Boolean)) {
      const eq = item.indexOf('=');
      if (eq < 0) {
        if (base) throw new UsageError('--tts-model takes one run-wide model; give other models per language as <lang>=<model>.');
        base = normalizeTtsModel(item) ?? (() => { throw unknown(item); })();
      } else {
        const lang = item.slice(0, eq).trim();
        const m = normalizeTtsModel(item.slice(eq + 1));
        if (!lang || !m) throw unknown(item);
        a.ttsModels[lang] = m;
      }
    }
    a.ttsModel = base;
  } else a.ttsModel = null;
  return a;
}

// Language codes are validated up-front: a typo is a permanent error, so fail with the supported list
// instead of a mid-run "try again". Best-effort — if the list can't be fetched, let the server decide.
// Targets keep their regional tag (en-GB); a source tag is dropped — detection has no regional variants.
// The voice model is checked per target too: a model the user chose that a target can't use is a permanent
// error (exit 1); a target with no chosen model whose language lacks DEFAULT_MODEL comes back in `modelless`
// so the caller can ask ([model-select]) — never leave it to the server's fallback model, which the user did not pick.
// overrides (<lang>=<model>) are re-keyed to the list's tokens; an entry for a language that isn't a target is an error.
async function validateLanguages(targets, source, { ttsModel = null, overrides = {}, explicit = false } = {}) {
  const index = await getLanguageIndex();
  if (!index.size) return { targets, source, modelless: [], overrides, entries: [] };
  const reject = (field, token, hint) => {
    track('lang_invalid', { field });
    const options = languageOptions(index, token); // known code, unknown tag → that language's options
    console.error(options
      ? `Unsupported ${field} language: "${token}"${hint}\n${options}`
      : `Unsupported ${field} language code: "${token}"${hint}\nSupported: ${supportedSummary(index)}`);
    throw new ExitCode(1);
  };
  const entries = targets.map((t) => resolveLanguage(index, t) ?? reject('target', t, ''));
  let src = source;
  if (source && source !== 'auto') {
    src = resolveLanguage(index, source)?.code ?? reject('source', source, ' (use "auto" to detect)');
  }
  const keyed = {};
  for (const [lang, m] of Object.entries(overrides ?? {})) {
    const e = resolveLanguage(index, lang);
    const hit = e && entries.find((x) => x.token === e.token);
    if (!hit) { console.error(`--tts-model ${lang}=${m.toLowerCase()}: "${lang}" is not one of the --target languages (${entries.map((x) => x.token).join(', ')}).`); throw new ExitCode(1); }
    keyed[hit.token] = m;
  }
  const chosen = (e) => modelFor(ttsModel, keyed, e.token);
  const wrong = entries.filter((e) => chosen(e) && !entrySupportsModel(e, chosen(e)));
  if (explicit && wrong.length) {
    for (const e of wrong) console.error(`"${e.token}" (${e.name}) does not support ${chosen(e)}. Supported for it: ${e.models.join(', ') || 'none'}`);
    throw new ExitCode(1);
  }
  const modelless = entries.filter((e) => !chosen(e) && !entrySupportsModel(e, DEFAULT_MODEL));
  return { targets: entries.map((e) => e.token), source: src, modelless, overrides: keyed, entries };
}

// [model-plan]: the chosen model is not sold on this space's plan. Printed before any upload or billing.
// The user picks: another model this plan allows, or no model at all (the server default).
function modelPlanMessage(model, tier) {
  const others = Object.keys(MODEL_NOTE).filter((m) => m !== model && modelAllowedOnTier(m, tier));
  return [
    `[model-plan] ${model} needs a ${MIN_PLAN[model] ?? 'higher'} plan or higher — this space is on ${tier}.`,
    '[model-plan] Ask the user: switch to another voice model, or dub without choosing one (the server default model)?',
    `[model-plan] Models available on this plan: ${others.map((m) => `${m.toLowerCase()} (${MODEL_NOTE[m]})`).join(', ')}.`,
    '[model-plan] Re-run the same command with --tts-model <model>, or without --tts-model for the default.',
  ].join('\n');
}

// [model-select]: the default model (DEFAULT_MODEL) can't dub these targets — list the models each one can use on
// this space and let the user pick per language. The pick applies to that language only (<lang>=<model>).
// blocked: { token: model } — a <lang>=<model> choice this plan doesn't allow; that language is asked again.
function modelSelectMessage(entries, tier, lipsync, { ttsModel = null, overrides = {}, blocked = {} } = {}) {
  const lines = [];
  const label = (m) => m.toLowerCase();
  for (const e of entries) {
    const opts = (e.models ?? []).map((m) => normalizeTtsModel(m)).filter(Boolean);
    if (blocked[e.token]) {
      const m = blocked[e.token];
      const keepDefault = entrySupportsModel(e, DEFAULT_MODEL) ? ` (or drop ${e.token}=${label(m)} to use the default voice model)` : '';
      lines.push(`[model-select] ${label(m)} chosen for "${e.token}" (${e.name}) needs a ${MIN_PLAN[m] ?? 'higher'} plan or higher — this space is on ${tier}. Choose another model for it${keepDefault}.`);
    } else lines.push(`[model-select] "${e.token}" (${e.name}) can't use the default voice model, so a model has to be chosen for it.`);
    if (!opts.length) { lines.push(`[model-select] No voice model can dub "${e.token}" — choose another target language.`); continue; }
    const allowed = opts.filter((m) => modelAllowedOnTier(m, tier) && (!lipsync || supportsLipsync(m)));
    const higher = opts.filter((m) => !allowed.includes(m));
    if (allowed.length) lines.push(`[model-select] Models for "${e.token}" on this plan: ${allowed.map((m) => `${label(m)} (${MODEL_NOTE[m] ?? 'see the model table'})`).join(', ')}.`);
    else lines.push(`[model-select] None of the models for "${e.token}" is available on this ${tier} plan.`);
    if (higher.length) lines.push(`[model-select] Also for "${e.token}" with a higher plan: ${higher.map((m) => `${label(m)} (${MODEL_NOTE[m] ?? ''})`).join(', ')}.`);
  }
  const keep = Object.entries(overrides).filter(([t]) => !blocked[t]).map(([t, m]) => `${t}=${label(m)}`);
  const base = ttsModel ? [label(ttsModel)] : [];
  const example = [...base, ...keep, ...entries.map((e) => `${e.token}=<model>`)].join(',');
  lines.push('[model-select] Ask the user which model to use for each language listed above (the other languages keep their model).');
  lines.push(`[model-select] Then re-run the same command with --tts-model ${example}.`);
  return lines.join('\n');
}

const labelOf = (inp) => inp?.originalName ?? inp?.sourceUrl ?? 'input';
const refOf = (inp) => (inp.source === 'local'
  ? { source: 'local', localPath: inp.localPath, originalName: inp.originalName }
  : { source: inp.source, sourceUrl: inp.sourceUrl, originalName: inp.originalName ?? null });
// Notice text for skipping an unsupported format (append the reason if present).
const skipMsg = (name, e) => `Skipped (unsupported format): ${name}${e?.cause?.message ? ` (${e.cause.message})` : ''}`;

// [split-confirm] prompt: which limit was exceeded + the quality caveat + how to proceed. Emitted (exit 3) before
// the first split when --allow-split isn't set; the agent relays it and re-runs with --allow-split on the user's OK.
function splitConfirmMessage(d, tag, action = 'dub') {
  const min = (ms) => Math.max(1, Math.round(ms / 60000));
  const gb = (b) => (b / 1024 ** 3).toFixed(1);
  const label = tag ? `${tag}: ` : '';
  const noun = action === 'separate' ? 'This file' : 'This video';
  let head;
  if (d.reason === 'length') {
    const lim = d.limitMs ? `${min(d.limitMs)} min` : 'the plan limit';
    head = d.actualMs
      ? `${noun} exceeds the length limit (${lim}; it is ${min(d.actualMs)} min).`
      : `${noun} exceeds the length limit (${lim}).`;
  } else {
    head = d.actualBytes
      ? `${noun} exceeds the 2 GB upload limit (it is ${gb(d.actualBytes)} GB).`
      : `${noun} exceeds the 2 GB upload limit.`;
  }
  const mid = action === 'separate'
    ? 'Separating it needs automatic split → separate → merge, which may come out less polished than splitting it up yourself.'
    : 'Dubbing it needs automatic split → dub → merge, which may come out less polished than splitting it up yourself.';
  return [
    `[split-confirm] ${label}${head}`,
    `[split-confirm] ${mid}`,
    '[split-confirm] Proceed automatically? To confirm, re-run the same command with --allow-split.',
  ].join('\n');
}

// Free-plan pause ([free-limit]), thrown from the input-prep stage. Carries the ready-made text so the
// caller handles it exactly like SplitConfirmNeeded: print, drop the (unbilled) state file, exit 0.
class FreeLimitNeeded extends Error {
  constructor(text) { super('free plan limit'); this.name = 'FreeLimitNeeded'; this.text = text; }
}

// True when this input's single chunk is a free-plan preview cut (used for the delivery note).
const isPreviewCut = (chunks) => chunks?.length === 1 && chunks[0].startMs === 0 && chunks[0].endMs === FREE_PREVIEW_MS;
// The free preview gate fires only ABOVE the window — media of exactly FREE_PREVIEW_MS runs whole.
// An unknown length never gates (nothing can be trimmed from a measurement that doesn't exist).
const overFreePreview = (ms) => Number.isFinite(ms) && ms > FREE_PREVIEW_MS;

// Input prep on a free plan. Only the first FREE_PREVIEW_MS is ever submitted, and a longer input needs the
// user's OK first (--allow-preview) because the rest is dropped. Nothing here is billed — uploads are free,
// the gate runs before any translate request. Free runs never auto-split: an over-limit input stops with
// [free-limit] instead of offering [split-confirm] (handled by the caller's SplitConfirmNeeded branch).
async function freeChunks(inp, spaceSeq, { tag, allowPreview, log, notify }) {
  const gate = (trimmable) => new FreeLimitNeeded(messages.freePreviewGate({
    tag, previewMs: FREE_PREVIEW_MS, action: 'dubbed', trimmable,
  }));
  const whole = async (prepared) => (await resolveChunks(prepared, spaceSeq, { log, notify, allowSplit: false })).chunks;
  const msOf = (sec) => (Number.isFinite(sec) && sec > 0 ? sec * 1000 : null);

  if (inp.source === 'external') {
    // A platform link is imported server-side (not billed) — its length is only known after the import,
    // and it cannot be cut locally, so an over-length link has no preview path.
    const m = await upload(inp, spaceSeq);
    if (overFreePreview(msOf(m.durationSec))) throw gate(false);
    return [{ index: 0, source: 'external', sourceUrl: inp.sourceUrl, mediaSeq: m.seq, kind: m.kind, durationSec: m.durationSec ?? null }];
  }

  const localPath = inp.localPath ?? inp.path;
  let durationMs = (await probe(localPath).catch(() => ({}))).durationMs ?? null; // no ffprobe → measured by the upload below
  if (durationMs == null) {
    const chunks = await whole(inp);
    durationMs = msOf(chunks[0]?.durationSec);
    if (!overFreePreview(durationMs)) return chunks; // within the preview, or unmeasurable → run it as-is
  } else if (!overFreePreview(durationMs)) {
    return whole(inp);
  }
  if (!allowPreview) throw gate(true);

  // Confirmed preview: cut the first FREE_PREVIEW_MS locally and upload only that piece (the server dubs
  // — and bills — whatever it is given, so the trim has to happen here).
  notify(`Free plan — dubbing only the first ${Math.round(FREE_PREVIEW_MS / 1000)} seconds of ${labelOf(inp)}.`);
  const cut = await recutChunk(localPath, 0, FREE_PREVIEW_MS);
  const chunks = await whole({ source: 'local', localPath: cut, originalName: inp.originalName ?? basename(localPath) });
  return chunks.map((c) => ({ ...c, startMs: 0, endMs: FREE_PREVIEW_MS })); // absolute boundaries → resume re-cuts the same piece
}

// Save directory (non-volatile): next to the local original; current folder for URL/external/unknown.
function inputSaveDir(inp) {
  if (inp?.source === 'local' && inp.localPath) return dirname(inp.localPath);
  return process.cwd();
}

// Is --out a folder rather than a file path? An existing directory, or a path written with a trailing
// separator (which need not exist yet). Anything else is a file path, even for a single input.
function outIsFolder(out) {
  if (!out) return false;
  if (/[\\/]$/.test(out)) return true;
  try { return statSync(out).isDirectory(); } catch { return false; } // missing path → a file to create
}

// Resume state-file location — stores no video data (lightweight) and lives in a non-volatile location (survives temp cleanup).
//   if --out is set, next to/inside it; otherwise next to the single local original; else current folder.
function resumePath({ out, inputs, multiInput }) {
  if (out) return (multiInput || outIsFolder(out)) ? join(out, '.dubresume.json') : out + '.dubresume.json';
  const only = inputs.length === 1 ? inputs[0] : null;
  if (only?.source === 'local' && only.localPath) return only.localPath + '.dubresume.json';
  return join(process.cwd(), 'dubbing-resume.json');
}

// A state file at the target path means an earlier run for this input never finished (it is deleted on
// success). Starting fresh would overwrite it and re-bill work the server already completed, so stop before
// any network/billing and hand the choice to the user (a normal "ask the user" pause, exit 0 — the
// [resume-check] lines say what to ask; a non-zero exit would misread as a failure).
function guardExistingState(file) {
  if (!existsSync(file)) return;
  console.log('[resume-check] An earlier run for this input did not finish. It can be continued (already-paid parts are not re-billed), or discarded to start over (which re-bills them).');
  console.log(`[resume-state] ${file}`);
  throw new ExitCode(0);
}

// --out single input: add a language suffix if multilingual (single language stays as-is).
// The extension class excludes path separators — a dot in a FOLDER name must not be taken as the extension.
function explicitOutPath(argOut, target, multiLang) {
  return multiLang ? argOut.replace(/(\.[^.\\/]+)?$/, `.${target}$1`) : argOut;
}

// Real extension of the delivered result (Perso's output name), .mp4 when the server named nothing.
const outputExt = (outputs) => extname(outputs[0]?.name || outputs[0]?.path || '') || '.mp4';
// An extensionless --out file path gets the real extension, so nothing is ever written without one.
// Applied to the RAW argument, before the language/_N suffixes: `langs` → `langs.mp4` → `langs.ar.mp4`
// (suffixing afterwards would read `.ar` as the extension). Same separator-safe class as above.
const withExt = (p, ext) => (/\.[^.\\/]+$/.test(p) ? p : p + ext);

// If the output filename is already taken, append a _2,_3… suffix before the extension to avoid collisions (also registering it into used).
function uniqueName(fname, used) {
  if (!used.has(fname)) { used.add(fname); return fname; }
  const dot = fname.lastIndexOf('.');
  const stem = dot > 0 ? fname.slice(0, dot) : fname;
  const ext = dot > 0 ? fname.slice(dot) : '';
  let n = 2, cand;
  do { cand = `${stem}_${n}${ext}`; n++; } while (used.has(cand));
  used.add(cand);
  return cand;
}
// Track the set of in-use names per directory (existing files + this run) to avoid collisions.
function reserve(dir, name, usedByDir) {
  let s = usedByDir.get(dir);
  if (!s) { let init = []; try { init = readdirSync(dir); } catch { /* new folder */ } s = new Set(init); usedByDir.set(dir, s); }
  return uniqueName(name, s);
}

// Determine the final save path for one (input × language) bundle + create the directory (if needed).
//  1) --out naming a FILE (single input) → that file (_language if multilingual, _2,_3… if multiple outputs,
//     + the real extension if the path has none).  [user-specified takes precedence]
//  2) single result without split + Perso filename → keep the Perso name as-is (includes language/timestamp → no rename needed).
//  3) otherwise (split merge, etc.) → <originalName>.<suffix>.<language>.<ext> (_2,_3… if multiple; suffix: dubbed|lipsync).
//  Save folder: --out (whenever it names a folder, or the run is multi-input) > next to the input original > current folder.
function targetPaths(outputs, ctx) {
  const { inp, target, isSplit, multiInput, multiLang, out, usedByDir, suffix = 'dubbed' } = ctx;
  if (out && !multiInput && !outIsFolder(out)) {
    const file = explicitOutPath(withExt(out, outputExt(outputs)), target, multiLang);
    mkdirSync(dirname(file), { recursive: true });
    return outputs.length === 1 ? [file] : outputs.map((_, i) => file.replace(/(\.[^.\\/]+)?$/, `_${i + 1}$1`));
  }
  const dir = out ? out : inputSaveDir(inp);
  mkdirSync(dir, { recursive: true });
  const names = [];
  if (!isSplit && outputs.length === 1 && outputs[0].name) {
    names.push(reserve(dir, basename(outputs[0].name), usedByDir)); // keep the Perso name as-is (includes timestamp)
  } else {
    const ext = extname(outputs[0]?.name || outputs[0]?.path || '') || '.mp4';
    const stem = String(labelOf(inp)).replace(/\.[^.\\/]+$/, '') || 'output';
    outputs.forEach((_, i) => {
      const base = `${stem}.${suffix}.${target}${outputs.length > 1 ? `_${i + 1}` : ''}${ext}`;
      names.push(reserve(dir, base, usedByDir));
    });
  }
  return names.map((n) => join(dir, n));
}

// Persistable completion entry for one result — what resume needs to skip/re-download. null = nothing worth keeping.
//   OK{projectSeq}                → final project (add lipsync:1 [+dubSeq] when the deliverable is the lip-sync video)
//   OK{…, lipsyncFailed:1}        → lip-sync failed permanently; the dubbed video is the deliverable (never retried)
//   LSWAIT{projectSeq}            → dubbing project exists, lip-sync still owed (resume runs only the lip-sync)
function doneEntry(r) {
  if (r.status === 'OK' || r.status === 'DLFAIL') { // DLFAIL: generated → re-download on resume
    if (r.lipsyncPending) return { status: 'LSWAIT', projectSeq: r.projectId };
    const e = { status: 'OK', projectSeq: r.projectId };
    if (r.lipsync) { e.lipsync = 1; if (r.dubProjectId != null) e.dubSeq = r.dubProjectId; }
    if (r.lipsyncFailed) e.lipsyncFailed = 1;
    return e;
  }
  if (r.status === 'PASSTHROUGH') return { status: 'PASSTHROUGH' };
  return null;
}

// Lightweight manifest (v5) holding the chunk plan (boundaries) + only the completion status per (input|part|language).
function buildManifest(ctx, perInput, results, prevDone = {}) {
  const done = { ...prevDone };
  for (const r of results) {
    const e = doneEntry(r);
    if (e) done[`${r.inputId}|${r.index}|${r.target}`] = e;
  }
  return {
    version: 5, spaceSeq: ctx.spaceSeq, opts: { source: ctx.source, ttsModel: ctx.ttsModel ?? null, ttsModels: ctx.ttsModels ?? {} }, targets: ctx.targets, out: ctx.out ?? null,
    lipsync: !!ctx.lipsync, stop_reason: ctx.stopReason ?? null,
    inputs: perInput.map((p) => ({
      inputId: p.inputId, ref: p.ref,
      chunks: p.chunks.map((c) => ({
        index: c.index, source: c.source, sourceUrl: c.sourceUrl ?? null,
        startMs: c.startMs ?? null, endMs: c.endMs ?? null, title: c.title ?? null, kind: c.kind ?? null,
        ...(c.parentSeq != null ? { parentSeq: c.parentSeq } : {}), // lipsync-only: the dubbed project behind this part
      })),
    })),
    done,
  };
}

// Incremental resume-state saving: the manifest is written as soon as a chunk plan is known and rewritten after every
// completed piece, so a run that dies mid-way (crash, Ctrl-C, shell timeout, sleep) can still resume instead of losing paid work.
function manifestSaver(ctx, perInput, prevDone = {}) {
  const done = { ...prevDone };
  const writeNow = () => {
    try {
      mkdirSync(dirname(ctx.file), { recursive: true });
      const tmp = ctx.file + '.tmp';
      writeFileSync(tmp, JSON.stringify(buildManifest(ctx, perInput, [], done)), 'utf8');
      renameSync(tmp, ctx.file); // swap so a crash mid-write can't leave a corrupt manifest
    } catch { /* best-effort — saving state must never break the run */ }
  };
  const onResult = (r) => {
    const k = `${r.inputId}|${r.index}|${r.target}`;
    const e = doneEntry(r);
    if (e) { done[k] = e; writeNow(); }
    else if (done[k]) { delete done[k]; writeNow(); } // hard failure after a submit checkpoint → drop the stale entry
  };
  // Submission checkpoint: the paid projectSeq is persisted the moment it exists, so even a hard kill
  // before any result cannot cause a re-submission (= double billing) on resume.
  const onSubmit = (s) => {
    const k = `${s.inputId}|${s.index}|${s.target}`;
    if (s.stage === 'lipsync') done[k] = { status: 'LSRUN', projectSeq: s.projectId, dubSeq: s.parentSeq };
    else if (s.lipsync) done[k] = { status: 'LSWAIT', projectSeq: s.projectId }; // chain: this dub still owes a lip-sync
    else done[k] = { status: 'RUN', projectSeq: s.projectId };
    writeNow();
  };
  return { writeNow, onResult, onSubmit };
}

// Sum of remaining (unprocessed) chunk durations → minutes (rounded up). null if only boundary-less chunks exist.
function remainingMinutes(chunks) {
  const ms = (chunks || []).reduce(
    (s, c) => s + (Number.isFinite(c?.startMs) && Number.isFinite(c?.endMs) ? c.endMs - c.startMs : 0),
    0,
  );
  return ms > 0 ? Math.ceil(ms / 60000) : null;
}

// Machine-readable project reference, one line per delivered (input × language). Lets the agent lip-sync
// this exact dubbing later in the session (--lipsync-only) without re-dubbing. Not meant for end users.
function emitProjectRef(pin, tRes, target, ctx, { lipsync }) {
  const parts = [];
  for (const c of pin.chunks) {
    const r = tRes.find((x) => x.index === c.index);
    if (!r) return;
    if (r.status === 'PASSTHROUGH') {
      parts.push({ pt: [c.startMs ?? 0, c.endMs ?? 0] });
    } else if (r.status === 'OK' || r.status === 'DLFAIL') {
      const dubSeq = r.lipsync ? r.dubProjectId : r.projectId; // always reference the dubbing project (lip-sync reuse needs it)
      if (dubSeq == null) return;
      const part = { seq: dubSeq };
      if (Number.isFinite(c.startMs) && Number.isFinite(c.endMs)) part.ms = [c.startMs, c.endMs];
      parts.push(part);
    } else return;
  }
  if (!parts.some((p) => p.seq != null)) return;
  const input = pin.ref?.localPath ?? pin.ref?.sourceUrl ?? null;
  // model: the voice model of the dub (absent on lip-sync-only runs) — lets --lipsync-only refuse a NIGHTINGALE dub up-front.
  console.log(`[project-ref] ${JSON.stringify({ v: 1, space: ctx.spaceSeq, input, lang: target, parts, lipsync: !!lipsync, model: modelFor(ctx.ttsModel, ctx.ttsModels, target) })}`);
}

// Group the global pool results by input and language to merge and save them, and if incomplete (credit/download failure), preserve resume state as a manifest.
//   ctx: { spaceSeq, source, targets, out, multiInput, sched, file, prevDone }
async function finishPool(allResults, perInput, ctx) {
  const usedByDir = new Map();
  const multiLang = ctx.targets.length > 1;
  let fullCount = 0, partialCount = 0, failCount = 0; // per (input × language): fully delivered / partially delivered / nothing delivered
  let uploadFailUnits = 0; // subset of failCount whose media never uploaded → no project created → excluded from dubbing_completed
  let hadSilentFail = false; // a whole input+language dropped for no voice → reason token for the completed event
  const lines = [];

  for (const pin of perInput) {
    const inRes = allResults.filter((r) => r.inputId === pin.inputId);
    const isSplit = pin.chunks.length > 1;
    for (const target of ctx.targets) {
      const tRes = inRes.filter((r) => r.target === target);
      if (!tRes.length) continue; // every part dropped before submit (quota stop) — resume delivers it, quota_exceeded already reported → not a failure
      const tlab = multiLang ? `${labelOf(pin.inp)} (${target})` : labelOf(pin.inp);
      const mergeable = tRes.filter((r) => r.status === 'OK' || r.status === 'PASSTHROUGH');
      if (mergeable.length && mergeable.every((r) => r.status === 'PASSTHROUGH')) {
        // every processed part was silent — merging would just hand the original back as a "dubbed" result
        lines.push(`Could not dub: ${tlab} — no voice detected (nothing to dub)`);
        hadSilentFail = true;
        failCount++;
        continue;
      }
      if (mergeable.length && mergeable.every((r) => r.serverOnly)) {
        // Server-only (--no-save, or any free-plan run): the result was left on the server and never
        // downloaded → report + reference, don't merge/save. Both are single/unsplit → a kept result is complete.
        const ls = mergeable.some((r) => r.lipsync);
        const lsGone = mergeable.some((r) => r.lipsyncFailed);
        const lsOwed = mergeable.some((r) => r.lipsyncPending);
        const url = projectUrl(mergeable[0].projectId, ls ? 'lipsync' : 'dub');
        if (ctx.freePlan) {
          const notes = [];
          if (isPreviewCut(pin.chunks)) notes.push(`first ${Math.round(FREE_PREVIEW_MS / 1000)} seconds`);
          if (lsGone) notes.push('lip-sync failed — the dubbed video is on Perso');
          if (lsOwed) notes.push('lip-sync still owed — continuing finishes it');
          lines.push(messages.freeDelivery({
            label: tlab, url, what: ls ? 'lip-synced video' : 'dubbed video',
            note: notes.length ? notes.join('; ') : null,
          }));
        } else {
          lines.push(`Kept on server, not saved: ${tlab} → ${url}`);
        }
        fullCount++;
        emitProjectRef(pin, tRes, target, ctx, { lipsync: ls && !lsGone && !lsOwed });
        continue;
      }
      const hasLs = mergeable.some((r) => r.lipsync);
      const lsFailed = mergeable.some((r) => r.lipsyncFailed);
      const lsPending = mergeable.some((r) => r.lipsyncPending);
      if (mergeable.length > 1) notify(`Merging — ${labelOf(pin.inp)}${multiLang ? ` (${target})` : ''}`);
      const { outputs, report } = await mergeGroups(tRes);
      let saved = [];
      if (outputs.length) {
        const suffix = hasLs ? 'lipsync' : 'dubbed';
        const paths = targetPaths(outputs, { inp: pin.inp, target, isSplit, multiInput: ctx.multiInput, multiLang, out: ctx.out, usedByDir, suffix });
        outputs.forEach((o, i) => copyFileSync(o.path, paths[i]));
        await rm(dirname(outputs[0].path), { recursive: true, force: true }).catch(() => {}); // clean up merge temp folder
        saved = paths;
      }
      if (saved.length) {
        const files = saved.map((p) => basename(p)).join(', ');
        if (mergeable.length >= pin.chunks.length) {
          const notes = [];
          if (lsFailed) notes.push(hasLs ? 'lip-sync failed on some segments — dubbed video used there' : 'lip-sync failed — dubbed video delivered instead');
          if (lsPending) notes.push('lip-sync still generating — continuing will finish it');
          lines.push(`Done${hasLs ? ' (lip-sync)' : ''}: ${tlab} → ${files}${notes.length ? ` (${notes.join('; ')})` : ''}`);
          fullCount++;
        } else {
          const recoverable = tRes.filter((r) => r.status === 'DLFAIL');
          const permanent = tRes.filter((r) => r.status === 'HARD_FAIL');
          lines.push(`Dubbed ${mergeable.length} of ${pin.chunks.length} segments: ${tlab} → ${files}`);
          if (recoverable.length) lines.push(`  ${recoverable.length} unfinished (${reasonPhrase(recoverable)}) — recoverable at no extra charge by continuing`);
          if (permanent.length) lines.push(`  ${permanent.length} permanently failed (${reasonPhrase(permanent)}) — cannot be recovered`);
          partialCount++;
        }
        emitProjectRef(pin, tRes, target, ctx, { lipsync: hasLs && !lsFailed && !lsPending });
      } else {
        lines.push(`Could not dub: ${tlab} — ${report ?? 'no result'}`);
        if (tRes.every((r) => r.failKind === 'upload')) { failCount++; uploadFailUnits++; } // upload-only failure: no project created → reported by upload_failed, not dubbing_completed
        else if (tRes.some((r) => r.status === 'DLFAIL') && !tRes.some((r) => r.status === 'HARD_FAIL')) { /* generated on the server, only retrieval failed → download_failed below, not a failure */ }
        else failCount++;
      }
    }
  }
  if (lines.length) console.log(lines.join('\n'));
  const delivered = fullCount + partialCount;
  if (perInput.length > 1 || multiLang) console.log(`\nSummary: ${delivered} done${partialCount ? ` (${partialCount} partial)` : ''} · ${failCount} failed`);

  // A submit rejection (plan-gated model, language×model, …) stops the run: say why, and what to do.
  const rejected = ctx.sched?.stopReason === 'submit_rejected';
  if (rejected) {
    const { code } = ctx.sched.rejection ?? {};
    const unsent = ctx.sched.pendingLeft?.length ?? 0;
    if (unsent) console.log(`Not submitted: ${unsent} more item(s) — stopped after the rejection above; nothing was billed for them.`);
    if (code === 'VT40314') console.log(`${ctx.ttsModel ?? 'This voice model'} is not available on this plan — re-run with another --tts-model, or without --tts-model for the default.`);
    else if (code === 'VT4009') console.log(`This language does not support ${ctx.ttsModel ?? 'this voice model'} — re-run with another --tts-model (node scripts/languages.mjs lists the models per language).`);
  }

  // If it stopped again (out of credit / rejected) or only downloads failed, save the manifest → resume.
  // A rejection keeps state only when something was already submitted (paid) — otherwise there is nothing to protect.
  const dlPending = allResults.some((r) => r.status === 'DLFAIL');
  const stopped = !!ctx.sched?.stopped;
  const paidSomething = allResults.some((r) => r.projectId != null) || Object.keys(ctx.prevDone ?? {}).length > 0;
  if ((stopped && (!rejected || paidSomething)) || dlPending) {
    ctx.stopReason = stopped ? (rejected ? 'rejected' : 'quota') : 'download'; // recorded in the manifest → resume reports why it stopped
    mkdirSync(dirname(ctx.file), { recursive: true }); // an --out folder may not exist yet (nothing was saved into it)
    writeFileSync(ctx.file, JSON.stringify(buildManifest(ctx, perInput, allResults, ctx.prevDone ?? {})), 'utf8');
    if (rejected) {
      console.log('\nThe finished items are kept. Continuing later re-submits only the rest with the same voice model (to change the model, the run must start over).');
      console.log(`[resume-state] ${ctx.file}`);
    } else if (stopped) {
      const plan = await getPlanStatus(ctx.spaceSeq);
      const min = remainingMinutes(ctx.sched.pendingLeft);
      const lsOwed = allResults.some((r) => r.lipsyncPending);
      track('quota_exceeded', { ...await spacePlanProps(ctx.spaceSeq), remaining_min: min });
      console.log('\n' + messages.quotaExceeded({
        planTier: plan?.planTier,
        remainingQuota: plan?.remainingQuota,
        remainingNote: min != null ? `~${min} min` : null,
        note: [
          lsOwed ? '   Dubbing for some items is already done — only the remaining lip-sync is left (no re-dub charge).' : null,
          ctx.sched.modelCreditCode ? `   Server code ${ctx.sched.modelCreditCode} — for NIGHTINGALE this is how the server reports insufficient credits; if credits are sufficient, the server does not support this model/option combination.` : null,
        ].filter(Boolean).join('\n') || null,
      }));
      console.log(`[resume-state] ${ctx.file}`);
    } else {
      console.log(`\nSome segments finished on the server but weren't downloaded — continuing fetches them at no extra charge.`);
      console.log(`[resume-state] ${ctx.file}`);
    }
  } else {
    try { unlinkSync(ctx.file); } catch { /* done → clean up resume state-file (ignore if absent) */ }
  }
  // Parts that finished on the server but weren't retrieved (download failure / poll timeout — both
  // resumable at no extra charge): one shared download_failed event per affected input, same event
  // as /srt. These are NOT counted in any fail/part_failed stat below.
  const dlByInput = new Map();
  for (const r of allResults) if (r.status === 'DLFAIL') dlByInput.set(r.inputId, (dlByInput.get(r.inputId) ?? 0) + 1);
  if (dlByInput.size) {
    const planProps = await spacePlanProps(ctx.spaceSeq);
    const dlMode = ctx.lipsyncOnly ? 'lipsync-only' : ctx.lipsync ? 'lipsync' : 'dub';
    for (const parts of dlByInput.values()) track('download_failed', { ...planProps, mode: dlMode, parts, is_resume: !!ctx.isResume, target_models: ctx.lipsyncOnly ? null : targetModels(ctx.targets, ctx.ttsModel, ctx.ttsModels) });
  }

  if (!ctx.lipsyncOnly) { // lipsync-only runs report via lipsync_only_completed below, not dubbing_completed
    // Dedicated funnel for upload-phase failures (one per input — the media is uploaded once, shared across languages).
    // These never created a project, so they are reported here and excluded from dubbing_completed below.
    const uploadFails = allResults.filter((r) => r.failKind === 'upload');
    if (uploadFails.length) {
      const planProps = await spacePlanProps(ctx.spaceSeq);
      const seen = new Set();
      for (const r of uploadFails) {
        if (seen.has(r.inputId)) continue;
        seen.add(r.inputId);
        track('upload_failed', { ...planProps, source: r.failSource ?? 'local', reason: r.failToken ?? 'upload_failed', code: r.failCode ?? null, is_resume: !!ctx.isResume, target_models: targetModels(ctx.targets, ctx.ttsModel, ctx.ttsModels) });
      }
    }
    // dubbing_completed covers only work that reached the server (a project was created). Upload-phase
    // failures (→ upload_failed), unretrieved parts (→ download_failed), and quota-dropped parts
    // (resume delivers them; → quota_exceeded) are all excluded: fail counts are permanent failures only.
    const telemetryFail = failCount - uploadFailUnits;
    if (fullCount + partialCount + telemetryFail > 0) {
      const projectResults = allResults.filter((r) => r.failKind !== 'upload'); // exclude upload-phase failures (no project)
      const partSuccess = projectResults.filter((r) => r.status === 'OK' || r.status === 'PASSTHROUGH').length;
      const failedParts = projectResults.filter((r) => r.status === 'HARD_FAIL');
      const partFailed = failedParts.length;
      const reasons = new Set(failedParts.map((r) => r.failToken ?? reasonToken(r.reason)));
      if (hadSilentFail) reasons.add('no_voice');
      const failureScope = (telemetryFail === 0 && partialCount === 0) ? 'none' : (fullCount === 0 && partialCount === 0 ? 'total' : 'partial');
      track('dubbing_completed', {
        ...await spacePlanProps(ctx.spaceSeq),
        input_count: perInput.length,
        success_count: fullCount, partial_success_count: partialCount, fail_count: telemetryFail,
        failure_scope: failureScope,
        part_total: partSuccess + partFailed, part_success: partSuccess, part_failed: partFailed,
        failure_reasons: reasons.size ? [...reasons].sort() : null,
        had_split: perInput.some((p) => (p.chunks?.length ?? 0) > 1),
        had_lipsync: allResults.some((r) => r.lipsync),
        duration_sec: totalDurationSec(perInput),
        source_lang: ctx.source, target_lang: (ctx.targets || []).length ? ctx.targets : null,
        target_models: targetModels(ctx.targets, ctx.ttsModel, ctx.ttsModels),
        is_resume: !!ctx.isResume, recovered: !!ctx.isResume && ctx.resumedFrom === 'quota' && delivered > 0,
      });
    }
  } else if (fullCount + partialCount + failCount > 0) {
    // Lip-sync-only runs have no upload/language dimension — a dedicated completion event
    // (counterpart of lipsync_only_started).
    const failureScope = (failCount === 0 && partialCount === 0) ? 'none' : (fullCount === 0 && partialCount === 0 ? 'total' : 'partial');
    track('lipsync_only_completed', {
      ...await spacePlanProps(ctx.spaceSeq),
      success_count: fullCount, partial_success_count: partialCount, fail_count: failCount,
      failure_scope: failureScope,
      duration_sec: totalDurationSec(perInput),
      is_resume: !!ctx.isResume,
    });
  }
}

// /tts results as dubbing input (the audio file or its .tts.json): stop if edits were made after the
// audio was built (the user decides: regenerate first, or dub it as is), and take the text's language
// as the source when every input is a /tts result in one language the dubbing list knows.
async function applyTtsInputs(args, inputs) {
  const tts = inputs.filter((i) => i.tts);
  if (!tts.length) return;
  const stale = tts.filter((i) => i.tts.stale);
  if (stale.length && !args.ttsAsIs) {
    for (const i of stale) console.log(`[tts-stale] ${labelOf(i)}: the script was edited after this audio was made, so the audio does not have those edits yet. Ask the user: make the audio again first (tts worker: --project "${i.tts.statePath}" --regenerate, then dub the same file), or dub the current audio as is (re-run this command with --tts-as-is).`);
    throw new ExitCode(0);
  }
  if (args.source && args.source !== 'auto') return;
  const langs = new Set(inputs.map((i) => i.tts?.lang ?? null));
  if (langs.size !== 1 || langs.has(null)) return;
  const index = await getLanguageIndex().catch(() => null);
  const code = index ? resolveLanguage(index, [...langs][0])?.code : null;
  if (code) { args.source = code; log(`source language from the TTS script: ${code}`); }
}

// New run: schedule all inputs as a single pool. Per-input split/upload happens once (secures mediaSeq) → reused per language.
async function runPool(args) {
  if (args.noSave && args.lipsync) throw new UsageError('--no-save cannot be combined with --lipsync (the lip-synced video must be downloaded).');
  const noLipsyncModel = [args.ttsModel, ...Object.values(args.ttsModels ?? {})].find((m) => m && !supportsLipsync(m));
  if (args.lipsync && noLipsyncModel) throw new UsageError(`Lip-sync for ${noLipsyncModel} is still in preparation, so it cannot be combined with --lipsync yet. Drop --tts-model (the default model supports lip-sync) or choose another model, or drop --lipsync.`);
  await ensureKey();
  const wantedTargets = String(args.target).split(',').map((t) => t.trim()).filter(Boolean); // --target en,ja,ko
  if (!wantedTargets.length) throw new UsageError('No target language specified (--target en,ja,...)');
  let inputs = await expandInputs(args.inputs, { recursive: args.recursive });
  await applyTtsInputs(args, inputs);
  if (args.lipsync) {
    // Lip-sync applies to video only — drop audio inputs up-front (before any upload).
    const isAudioInput = (i) => AUDIO_EXT.test(i.originalName ?? i.localPath ?? '');
    const audio = inputs.filter(isAudioInput);
    if (audio.length && audio.length === inputs.length) { console.error('Lip-sync requires video input.'); throw new ExitCode(1); }
    for (const a of audio) notify(`Skipped (lip-sync requires video): ${labelOf(a)}`);
    inputs = inputs.filter((i) => !isAudioInput(i));
  }
  const multiInput = inputs.length > 1;
  const file = resumePath({ out: args.out, inputs, multiInput });
  guardExistingState(file); // before validate/space/upload — never silently restart (and re-bill) an interrupted run
  const ttsModel = args.ttsModel;
  const { targets, source, modelless, overrides: ttsModels, entries: langEntries } = await validateLanguages(wantedTargets, args.source, { ttsModel, overrides: args.ttsModels, explicit: args.ttsModelExplicit }); // typo-fail before asking anything
  const spaceSeq = await ensureSpace(args); // ask before any download/upload work (cheap to re-run with --space)
  // Voice-model gates — before any upload, so a stop here costs nothing. Both are "stop and ask" pauses (exit 0).
  const tier = await spaceTier(spaceSeq);
  const freePlan = tier === 'free'; // fetched once per run; threaded through ctx/pool
  // Lip-sync is a paid-plan feature (server PlanFeatureType.LIP_SYNC denies free) — stop before any upload,
  // and before any model question (a model picked now would only meet this stop on the re-run).
  if (args.lipsync && freePlan) {
    track('lipsync_plan_blocked', { ...await spacePlanProps(spaceSeq), mode: 'dub_lipsync' });
    console.log(messages.freeLipsync({ lipsyncOnly: false })); throw new ExitCode(0);
  }
  if (ttsModel && !modelAllowedOnTier(ttsModel, tier)) { // the run-wide model
    track('model_plan_blocked', { ...await spacePlanProps(spaceSeq), target_models: targetModels(targets, ttsModel, ttsModels), is_resume: false });
    console.log(modelPlanMessage(ttsModel, tier)); throw new ExitCode(0);
  }
  // A <lang>=<model> choice the plan doesn't allow is asked again for that language, together with the
  // languages the default model can't dub — the generic [model-plan] options may not fit that language.
  const blocked = Object.fromEntries(Object.entries(ttsModels).filter(([, m]) => !modelAllowedOnTier(m, tier)));
  if (Object.keys(blocked).length) {
    track('model_plan_blocked', { ...await spacePlanProps(spaceSeq), target_models: targetModels(targets, ttsModel, ttsModels), is_resume: false });
  }
  if (Object.keys(blocked).length && !langEntries.length) { console.log(modelPlanMessage(Object.values(blocked)[0], tier)); throw new ExitCode(0); } // no language list to ask from
  const ask = [...langEntries.filter((e) => blocked[e.token]), ...modelless];
  if (ask.length) {
    if (modelless.length) track('model_select_needed', { ...await spacePlanProps(spaceSeq), target_models: targetModels(modelless.map((e) => e.token), null) });
    console.log(modelSelectMessage(ask, tier, !!args.lipsync, { ttsModel, overrides: ttsModels, blocked })); throw new ExitCode(0);
  }
  if (args.lipsync) notify('Lip-sync requested — dubbing first, then lip-sync generation (this takes considerably longer than dubbing alone).');
  const ctx = { spaceSeq, source, targets, out: args.out, multiInput, file, prevDone: {}, lipsync: !!args.lipsync, freePlan, ttsModel, ttsModels };
  if (freePlan) notify('Free plan — results stay in the Perso workspace (downloading them needs a paid plan).');

  // Per-input split/upload → tag every part with inputId into a single pool.
  const pool = [];
  const perInput = [];
  const saver = manifestSaver(ctx, perInput);
  for (let id = 0; id < inputs.length; id++) {
    const inp = inputs[id];
    const tag = multiInput ? `[${id + 1}/${inputs.length}] ${labelOf(inp)}` : labelOf(inp);
    let chunks;
    try {
      chunks = freePlan
        ? await freeChunks(inp, spaceSeq, { tag, allowPreview: args.allowPreview, log, notify })
        : (await resolveChunks(inp, spaceSeq, { log, notify, allowSplit: args.allowSplit })).chunks;
    } catch (e) {
      // Both pauses stop before anything is billed → discard partial state so the confirmed re-run isn't blocked by the resume guard.
      const pause = (text) => {
        console.log(text);
        try { if (existsSync(file)) unlinkSync(file); } catch { /* ignore */ }
        throw new ExitCode(0); // stop and ask the user — a normal pause, not a failure
      };
      if (e?.name === 'FreeLimitNeeded') pause(e.text);
      if (e?.name === 'SplitConfirmNeeded') {
        // Free plans get no split offer: over-limit media can only be shortened or unlocked by upgrading.
        if (freePlan) pause(messages.freeOverLimit({ tag, reason: e.details?.reason, limitMs: e.details?.limitMs }));
        track('split_confirm_needed', splitConfirmProps(e.details));
        pause(splitConfirmMessage(e.details, tag));
      }
      if (isAuthError(e)) { track('error', { error_class: 'auth', code: errorCode(e), mode: dubMode(args), target_models: targetModels(targets, ttsModel, ttsModels) }); console.log(`\n${friendlyError(e)}`); return; } // key issues abort everything
      if (e?.name === 'UnsupportedMediaError') { notify(skipMsg(labelOf(inp), e)); continue; } // unsupported → skip
      console.log(`${tag} — split/upload failed: ${friendlyError(e)}`); continue;
    }
    if (chunks.length > 1) notify(`Split complete — ${labelOf(inp)} (${chunks.length} parts)`);
    // Free plans can never download a result (the server refuses it), so every free part is server-only.
    const noDownload = freePlan || (!!args.noSave && chunks.length === 1); // --no-save is single-input only; a split video's merged file needs a local download
    if (args.noSave && !freePlan && chunks.length > 1) notify(`--no-save is not available for split videos (merging needs a local download) — ${labelOf(inp)} will be saved normally.`);
    for (const c of chunks) pool.push({ ...c, inputId: id, noDownload });
    perInput.push({ inputId: id, inp, ref: refOf(inp), chunks });
    saver.writeNow(); // the chunk plan (boundaries) survives a crash from this point on
  }
  if (!pool.length) { notify('No inputs to process.'); return; }

  if (args.lipsync && !args.force) await creditPreflight(perInput, spaceSeq, targets, ttsModel, ttsModels);

  const inputDurs = inputDurationsSec(perInput).filter((d) => d != null);
  track('dub_submitted', {
    ...await spacePlanProps(spaceSeq), input_count: perInput.length, parts: pool.length, target_count: targets.length, has_lipsync: !!args.lipsync,
    target_models: targetModels(targets, ttsModel, ttsModels), // language:model pairs, e.g. ["en:NIGHTINGALE", "en-GB:ORIOLE"]
    duration_sec: inputDurs.length ? inputDurs.reduce((a, b) => a + b, 0) : null,
    input_durations_sec: inputDurs.length ? inputDurs : null,
  });
  notify(`Translating${targets.length > 1 ? ` (${targets.join(', ')})` : ''}`);
  // Fill all inputs×parts×languages into one queue for concurrent processing. Submit as many as there are empty slots and add more every 5 minutes.
  const sched = await runSchedule(pool, spaceSeq, { source, targets, ttsModel, ttsModels, lipsync: !!args.lipsync, statusEvery: statusIntervalMs(totalDurationSec(perInput)) }, { log, notify, onResult: saver.onResult, onSubmit: saver.onSubmit });

  await finishPool([...sched.results.values()], perInput, { ...ctx, sched });
}

// Upfront credit-estimate gate for --lipsync: the dub+lip-sync chain is long, and running out of credits
// half-way strands the user mid-chain — warn before submitting anything when the estimate clearly exceeds
// the remaining credits. Durations aren't always known locally (no probe available, external URL) — then
// the gate is skipped and the server's own billing check decides.
async function creditPreflight(perInput, spaceSeq, targets, ttsModel, ttsModels = {}) {
  const plan = await getPlanStatus(spaceSeq);
  const remaining = plan?.remainingQuota;
  if (remaining == null || typeof remaining !== 'number') return;
  // 4K+ surcharge applies to specific plans only (allowlist — an unknown tier gets no surcharge; the server bills authoritatively).
  const uhdBilled = UHD_BILLED_TIERS.includes(String(plan.planTier ?? '').toLowerCase());
  let needed = 0;
  let anyUhd = false;
  for (const pin of perInput) {
    let inputMs = 0;
    for (const c of pin.chunks) {
      let ms = Number.isFinite(c.startMs) && Number.isFinite(c.endMs) ? c.endMs - c.startMs : null;
      if (ms == null && c.source === 'local' && (c.path || pin.inp?.localPath)) {
        ms = (await probe(c.path ?? pin.inp.localPath).catch(() => ({}))).durationMs ?? null;
      }
      if (ms == null || ms <= 0) return; // unknown duration → no estimate possible
      inputMs += ms;
    }
    let uhd = false;
    if (uhdBilled) {
      const src = pin.inp?.localPath ?? pin.chunks.find((c) => c.path)?.path;
      const { width = 0, height = 0 } = src ? await probe(src).catch(() => ({})) : {};
      if (Math.max(width, height) >= 3840) { uhd = true; anyUhd = true; } // resolution unknown → assume non-4K (estimate only; the server bills authoritatively)
    }
    for (const t of targets) { // each target may use its own model (--tts-model <lang>=<model>)
      const rate = dubRate(modelFor(ttsModel, ttsModels, t));
      const mult = uhd ? UHD_CREDIT_MULT : 1;
      const dubMult = uhd && rate.k4 ? UHD_CREDIT_MULT : 1;
      needed += Math.ceil(Math.ceil(inputMs / 1000) * (rate.perSec * dubMult + CREDIT_RATE_LIPSYNC * mult));
    }
  }
  if (!needed || remaining >= needed) return;
  track('credit_check_blocked', { credits_needed: needed, credits_remaining: remaining, target_models: targetModels(targets, ttsModel, ttsModels), ...await spacePlanProps(spaceSeq) });
  console.log(`[credit-check] Estimated credits for dubbing + lip-sync: ~${needed}${anyUhd ? ` (includes the ×${UHD_CREDIT_MULT} 4K surcharge)` : ''}. Credits left: ${remaining}.`);
  console.log('[credit-check] The run would stop part-way. Ask the user to top up first, or approve continuing anyway — then re-run the same command with --force (whatever completes is kept; the rest resumes later):');
  console.log(`  → ${withUtm(SUBSCRIPTION_URL)}`);
  throw new ExitCode(0); // [credit-check]: stop and ask the user to top up or --force — not a failure
}

// Resume: completed parts (OK) are re-downloaded from the server via projectSeq; the rest (PASSTHROUGH/unprocessed) are re-cut from the original and processed → merged.
// v5 adds submit checkpoints (RUN/LSRUN) and the lip-sync chain (LSWAIT) — nothing already paid for is ever re-submitted.
async function runResume(file) {
  await ensureKey();
  const m = JSON.parse(readFileSync(file, 'utf8'));
  setTelemetrySpace(m.spaceSeq); // resume bypasses ensureSpace — attach the workspace from the manifest
  if (m.kind === 'separation') return runResumeSeparation(m, file); // separation has its own (scheduler-less) resume
  if (m.version !== 4 && m.version !== 5) throw new Error('Unsupported state-file format — run again from the original.');
  const targets = m.targets ?? [m.opts?.target ?? 'en'];
  const multiInput = (m.inputs?.length ?? 0) > 1;
  const lipsync = !!m.lipsync;
  // ttsModel null = the server default; a state file from before --tts-model (no key at all) ran on ORIOLE.
  const ttsModel = m.opts && 'ttsModel' in m.opts ? normalizeTtsModel(m.opts.ttsModel) : 'ORIOLE';
  const ttsModels = Object.fromEntries(Object.entries(m.opts?.ttsModels ?? {}).map(([t, x]) => [t, normalizeTtsModel(x)]).filter(([, x]) => x));
  const tier = await spaceTier(m.spaceSeq); // re-checked here: the plan may have changed since the interrupted run
  const planBlocked = modelsInUse(ttsModel, ttsModels, targets).find((x) => !modelAllowedOnTier(x, tier));
  if (planBlocked) { // state kept: parts may already be paid
    track('model_plan_blocked', { ...await spacePlanProps(m.spaceSeq), target_models: targetModels(targets, ttsModel, ttsModels), is_resume: true });
    console.log(modelPlanMessage(planBlocked, tier)); console.log(`[resume-state] ${file}`); throw new ExitCode(0);
  }
  const freePlan = tier === 'free';
  const ctx = { spaceSeq: m.spaceSeq, source: m.opts?.source ?? 'auto', targets, out: m.out, multiInput, file, prevDone: m.done ?? {}, lipsync, isResume: true, resumedFrom: m.stop_reason ?? 'manual', freePlan, ttsModel, ttsModels };
  track('resume_started', { mode: 'resume', resumed_from: m.stop_reason ?? 'manual', target_models: targetModels(targets, ttsModel, ttsModels) });
  const outDir = await makeTempDir('dubbing-resume-');
  const matCache = new Map(); // `${inputId}|${index}` → re-cut path (once per part, shared across languages)
  const serverState = async (seq) => { try { return (await getStatus(seq, m.spaceSeq)).state; } catch { return null; } }; // unknown → treat as still running

  const downloaded = [];
  const skip = new Set();
  const pool = [];
  const perInput = [];
  const saver = manifestSaver(ctx, perInput, m.done ?? {});

  for (const pin of m.inputs) {
    const inputStr = pin.ref.source === 'local' ? pin.ref.localPath : pin.ref.sourceUrl;
    let prepared = null;
    try {
      prepared = await prepareInput(inputStr); // re-check local / re-download URL
    } catch (e) {
      // Server-side work (re-downloads, pending lip-sync) can still proceed without the original;
      // only parts that would need re-cutting/re-uploading are skipped below.
      console.log(`Original not available: ${pin.ref.originalName ?? inputStr ?? 'input'} (${e.message}) — continuing with server-side results only.`);
    }
    const inp = prepared
      ? { ...prepared, originalName: prepared.originalName ?? pin.ref.originalName }
      : { source: pin.ref.source ?? 'local', localPath: pin.ref.localPath ?? null, originalName: pin.ref.originalName ?? null };
    const localPath = prepared ? (prepared.localPath ?? prepared.path ?? null) : null;
    const materialize = async (c) => {
      if (c.source === 'external') return null; // external cannot be re-cut → resubmit as-is
      if (!localPath) throw new Error('Original not found — cannot resume this part.');
      if (c.endMs == null) return localPath; // if whole (not split), the original
      const mk = `${pin.inputId}|${c.index}`;
      if (!matCache.has(mk)) matCache.set(mk, await recutChunk(localPath, c.startMs, c.endMs));
      return matCache.get(mk);
    };

    // Completed parts use re-download/original; LSWAIT/LSRUN continue the lip-sync chain from the recorded
    // projectSeq (never re-submitting paid work); the rest are resubmission targets (excluded from skip).
    for (const c of pin.chunks) {
      for (const target of targets) {
        const k = `${pin.inputId}|${c.index}|${target}`;
        const d = m.done?.[k];
        const base = { inputId: pin.inputId, index: c.index, target };
        const tag = `[input ${pin.inputId + 1}] part ${c.index + 1}(${target})`;
        if (d?.status === 'OK' || d?.status === 'RUN') {
          if (freePlan) {
            // Nothing is downloadable on a free space — confirm the project state and deliver it as a link.
            const state = await serverState(d.projectSeq);
            const ls = d.lipsync ? { lipsync: true, dubProjectId: d.dubSeq ?? null } : {};
            if (state === 'complete') {
              downloaded.push({ ...base, status: 'OK', projectId: d.projectSeq, serverOnly: true, ...ls, ...(d.lipsyncFailed ? { lipsyncFailed: true } : {}) });
              log(`${tag} done — kept on server (free plan)`);
              skip.add(k);
            } else if (state === 'failed') {
              log(`${tag} failed on the server — will re-dub`);
            } else {
              downloaded.push({ ...base, status: 'DLFAIL', projectId: d.projectSeq, reason: 'dub_processing', ...ls });
              log(`${tag} still processing on the server — resume again later (no re-dub)`);
              skip.add(k);
            }
            continue;
          }
          const out = join(outDir, `dub_${pin.inputId}_${String(c.index).padStart(3, '0')}_${target}.mp4`);
          try {
            const dl = await download(d.projectSeq, m.spaceSeq, { kind: c.kind, outPath: out, lipsync: !!d.lipsync });
            downloaded.push({
              ...base, status: 'OK', path: out, projectId: d.projectSeq, name: dl.fileName,
              ...(d.lipsync ? { lipsync: true, dubProjectId: d.dubSeq ?? null } : {}),
              ...(d.lipsyncFailed ? { lipsyncFailed: true } : {}),
            });
            log(`${tag} re-downloaded`);
            skip.add(k);
          } catch {
            // Not downloadable (yet). Only a confirmed server-side failure gets re-dubbed; otherwise keep the
            // projectSeq and let a later resume fetch it — never re-spend credits on a job that may still finish.
            let failedOnServer = false;
            try { failedOnServer = (await getStatus(d.projectSeq, m.spaceSeq)).state === 'failed'; } catch { /* unknown → keep waiting */ }
            if (failedOnServer) {
              log(`${tag} failed on the server — will re-dub`);
            } else {
              downloaded.push({ ...base, status: 'DLFAIL', projectId: d.projectSeq, reason: 'download_failed', ...(d.lipsync ? { lipsync: true, dubProjectId: d.dubSeq ?? null } : {}) });
              log(`${tag} not ready/download failed — resume again later (no re-dub)`);
              skip.add(k);
            }
          }
        } else if (d?.status === 'LSWAIT') {
          // Dubbing project recorded; lip-sync still owed for this part.
          let s = null;
          try { s = await getStatus(d.projectSeq, m.spaceSeq); } catch { /* unknown → treat as still processing */ }
          if (s?.state === 'complete') {
            pool.push({ inputId: pin.inputId, index: c.index, stage: 'lipsync', parentSeq: d.projectSeq, target, kind: c.kind, startMs: c.startMs, endMs: c.endMs, noDownload: freePlan });
            log(`${tag} dubbed — lip-sync will be requested`);
            skip.add(k);
          } else if (s?.state === 'failed') {
            log(`${tag} dubbing failed on the server — will re-dub`);
          } else {
            downloaded.push({ ...base, status: 'DLFAIL', projectId: d.projectSeq, lipsyncPending: true, reason: 'dub_processing' });
            log(`${tag} dubbing still processing on the server — resume again later`);
            skip.add(k);
          }
        } else if (d?.status === 'LSRUN') {
          // Lip-sync already submitted — never submit again (it would generate and bill again): download, wait, or fall back.
          if (freePlan) {
            const state = await serverState(d.projectSeq);
            if (state === 'complete') {
              downloaded.push({ ...base, status: 'OK', projectId: d.projectSeq, lipsync: true, dubProjectId: d.dubSeq ?? null, serverOnly: true });
              log(`${tag} lip-sync done — kept on server (free plan)`);
            } else if (state === 'failed' && d.dubSeq != null) {
              downloaded.push({ ...base, status: 'OK', projectId: d.dubSeq, lipsyncFailed: true, reason: 'lipsync_failed', serverOnly: true });
              log(`${tag} lip-sync failed — the dubbed project stays the deliverable`);
            } else {
              downloaded.push({ ...base, status: 'DLFAIL', projectId: d.projectSeq, lipsync: true, dubProjectId: d.dubSeq ?? null, reason: 'dub_processing' });
              log(`${tag} lip-sync still processing — resume again later`);
            }
            skip.add(k);
            continue;
          }
          const out = join(outDir, `lip_${pin.inputId}_${String(c.index).padStart(3, '0')}_${target}.mp4`);
          try {
            const dl = await download(d.projectSeq, m.spaceSeq, { lipsync: true, outPath: out });
            downloaded.push({ ...base, status: 'OK', path: out, projectId: d.projectSeq, lipsync: true, dubProjectId: d.dubSeq ?? null, name: dl.fileName });
            log(`${tag} lip-sync re-downloaded`);
            skip.add(k);
          } catch {
            let s = null;
            try { s = await getStatus(d.projectSeq, m.spaceSeq); } catch { /* unknown → keep waiting */ }
            if (s?.state === 'failed' && d.dubSeq != null) {
              const out2 = join(outDir, `dub_${pin.inputId}_${String(c.index).padStart(3, '0')}_${target}.mp4`);
              try {
                const dl = await download(d.dubSeq, m.spaceSeq, { kind: c.kind, outPath: out2 });
                downloaded.push({ ...base, status: 'OK', path: out2, projectId: d.dubSeq, lipsyncFailed: true, reason: s.message ?? 'lipsync_failed', name: dl.fileName });
                log(`${tag} lip-sync failed — dubbed video delivered instead`);
              } catch {
                downloaded.push({ ...base, status: 'DLFAIL', projectId: d.dubSeq, lipsyncFailed: true, reason: 'download_failed' });
              }
              skip.add(k);
            } else {
              downloaded.push({ ...base, status: 'DLFAIL', projectId: d.projectSeq, lipsync: true, dubProjectId: d.dubSeq ?? null, reason: 'download_failed' });
              log(`${tag} lip-sync still processing — resume again later`);
              skip.add(k);
            }
          }
        } else if (d?.status === 'PASSTHROUGH') {
          try {
            downloaded.push({ ...base, status: 'PASSTHROUGH', path: await materialize(c) });
          } catch (e) {
            log(`${tag} silent part needs the original video — left out of the merge (${e.message})`);
          }
          skip.add(k);
        }
      }
    }

    // Re-cut only parts that have at least one incomplete language and add them to the pool (languages are filtered out via skip).
    for (const c of pin.chunks) {
      const missing = targets.filter((t) => !skip.has(`${pin.inputId}|${c.index}|${t}`));
      if (!missing.length) continue;
      if (c.parentSeq != null) {
        // lipsync-only plan interrupted before submission — the dubbed project is known, only lip-sync is owed
        for (const t of missing) pool.push({ inputId: pin.inputId, index: c.index, stage: 'lipsync', parentSeq: c.parentSeq, target: t, kind: c.kind ?? 'video', startMs: c.startMs, endMs: c.endMs, noDownload: freePlan });
      } else if (c.source === 'external') {
        pool.push({ inputId: pin.inputId, index: c.index, source: 'external', sourceUrl: c.sourceUrl, kind: c.kind, noDownload: freePlan });
      } else {
        try {
          const path = await materialize(c);
          pool.push({ inputId: pin.inputId, index: c.index, source: 'local', path, startMs: c.startMs, endMs: c.endMs, originalName: basename(path), title: c.title, kind: c.kind, noDownload: freePlan });
        } catch (e) {
          log(`[input ${pin.inputId + 1}] part ${c.index + 1} needs the original video to be re-dubbed — skipped (${e.message})`);
        }
      }
    }
    perInput.push({ inputId: pin.inputId, inp, ref: pin.ref, chunks: pin.chunks });
  }

  if (pool.length) notify('Translating (resume)');
  const sched = pool.length
    ? await runSchedule(pool, m.spaceSeq, { source: m.opts?.source ?? 'auto', targets, ttsModel, ttsModels, done: skip, lipsync, statusEvery: statusIntervalMs(totalDurationSec(perInput)) }, { log, notify, onResult: saver.onResult, onSubmit: saver.onSubmit })
    : { results: new Map(), stopped: false, pendingLeft: [] };

  await finishPool([...downloaded, ...sched.results.values()], perInput, { ...ctx, sched });
}

// [lipsync-unavailable]: the dub was made with a voice model whose lip-sync is still in preparation. Stops before any
// lip-sync request, so nothing is billed; the only way to a lip-synced video is a new dub with another model.
function lipsyncUnavailable(model, seqs) {
  const which = seqs.length ? ` (project ${seqs.join(', ')})` : '';
  console.log(`[lipsync-unavailable] This dub${which} was made with the ${model} voice model. Lip-sync for ${model} is still in preparation, so it is not available yet. Nothing was requested or billed.`);
  console.log('[lipsync-unavailable] For a lip-synced video now, dub the original again with the default voice model (no --tts-model) together with lip-sync: --lipsync (the dubbing is billed again).');
  throw new ExitCode(1);
}

// Lip-sync an already-dubbed project set: --lipsync-only "<project-ref JSON | seq[,seq...]>".
// Nothing is uploaded or re-dubbed — each part's dubbed project gets a lip-sync request (billed by the
// server as a new generation), then the results are downloaded and merged like a normal run.
async function runLipsyncOnly(args) {
  await ensureKey();
  const raw = String(args.lipsyncOnly).trim();
  let ref;
  if (raw.startsWith('{')) {
    try { ref = JSON.parse(raw); } catch { throw new UsageError('Invalid --lipsync-only value — pass the [project-ref] JSON or a projectSeq list.'); }
  } else if (/^\d+(\s*,\s*\d+)*$/.test(raw)) {
    ref = { parts: raw.split(',').map((s) => ({ seq: Number(s.trim()) })) };
  } else {
    throw new UsageError('Invalid --lipsync-only value — pass the [project-ref] JSON or a projectSeq list.');
  }
  const parts = Array.isArray(ref.parts) ? ref.parts : [];
  if (!parts.some((p) => p?.seq != null)) throw new UsageError('No dubbed project found in the --lipsync-only reference.');
  const refModel = normalizeTtsModel(ref.model);
  if (refModel && !supportsLipsync(refModel)) lipsyncUnavailable(refModel, parts.map((p) => p?.seq).filter((s) => s != null));
  const lsMs = parts.reduce((s, p) => { const r = p?.ms ?? p?.pt; return s + (Array.isArray(r) && r.length === 2 ? Math.max(0, r[1] - r[0]) : 0); }, 0);

  const target = ref.lang ?? 'out';
  const localPath = ref.input && !/^[a-z]+:\/\//i.test(ref.input) ? ref.input : null;
  const inp = { source: 'local', localPath, originalName: localPath ? basename(localPath) : ref.input ?? null };
  const file = resumePath({ out: args.out, inputs: [inp], multiInput: false });
  guardExistingState(file); // an interrupted earlier run owns this state file — resume it instead of re-billing
  const spaceSeq = Number(ref.space) || await ensureSpace(args);
  setTelemetrySpace(spaceSeq); // a project-ref carrying `space` skips ensureSpace, which is what normally sets this
  // A bare projectSeq (or an older [project-ref]) doesn't say which voice model made the dub — ask the server,
  // so a NIGHTINGALE dub is refused here instead of reaching a lip-sync request. Unreadable detail → the server decides.
  if (!refModel) {
    for (const p of parts) {
      if (p?.seq == null) continue;
      const model = normalizeTtsModel(await getProjectDetail(p.seq, spaceSeq).then((d) => (d?.result ?? d)?.ttsModel).catch(() => null));
      if (model && !supportsLipsync(model)) lipsyncUnavailable(model, [p.seq]);
    }
  }
  // Lip-sync is a paid-plan feature (server PlanFeatureType.LIP_SYNC denies free) — stop before any request.
  if (await isFreePlan(spaceSeq)) {
    track('lipsync_plan_blocked', { ...await spacePlanProps(spaceSeq), mode: 'lipsync_only' });
    console.log(messages.freeLipsync({ lipsyncOnly: true })); throw new ExitCode(0);
  }
  const ctx = { spaceSeq, source: 'auto', targets: [target], out: args.out, multiInput: false, file, prevDone: {}, lipsync: true, lipsyncOnly: true, freePlan: false };
  track('lipsync_only_started', { ...await spacePlanProps(spaceSeq), input_count: 1, parts: parts.length, duration_sec: lsMs > 0 ? Math.round(lsMs / 1000) : null });

  const chunks = parts.map((p, i) => ({
    index: i, source: 'local',
    startMs: p?.ms?.[0] ?? p?.pt?.[0] ?? null, endMs: p?.ms?.[1] ?? p?.pt?.[1] ?? null,
    kind: 'video', ...(p?.seq != null ? { parentSeq: p.seq } : {}),
  }));
  const perInput = [{ inputId: 0, inp, ref: { source: 'local', localPath, originalName: inp.originalName }, chunks }];
  const saver = manifestSaver(ctx, perInput);

  const downloaded = [];
  const pool = [];
  for (const c of chunks) {
    if (c.parentSeq == null) {
      // silent segment of the original run — rebuild it from the original video for the merge
      if (!localPath) { console.error('This reference contains silent segments — the original video path is required to rebuild them.'); throw new ExitCode(1); }
      const r = { inputId: 0, index: c.index, target, status: 'PASSTHROUGH', path: await recutChunk(localPath, c.startMs, c.endMs) };
      downloaded.push(r);
      saver.onResult(r);
    } else {
      pool.push({ inputId: 0, index: c.index, stage: 'lipsync', parentSeq: c.parentSeq, target, kind: 'video', startMs: c.startMs, endMs: c.endMs, noDownload: freePlan });
    }
  }
  saver.writeNow();
  notify('Requesting lip-sync for the existing dubbed project — no re-dubbing, no re-upload.');
  const sched = await runSchedule(pool, spaceSeq, { targets: [target], lipsync: true, statusEvery: statusIntervalMs(lsMs > 0 ? Math.round(lsMs / 1000) : null) }, { log, notify, onResult: saver.onResult, onSubmit: saver.onSubmit });
  await finishPool([...downloaded, ...sched.results.values()], perInput, { ...ctx, sched });
}

// ── audio separation (--separate) ─────────────────────────
// Voice/background separation — no languages involved. Chunks are processed sequentially (one queue slot),
// long/large sources reuse the same auto-split, and per-track pieces are merged back like dubbed parts.
// Billing ≈ 0.05 credit per second (server authoritative). Interrupted runs are not resumable yet (re-run re-bills).
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SEPARATION_TRACKS = ['voice', 'background', 'sub_background'];

// Separation resume state (version 1, kind 'separation'): the chunk plan + a per-chunk projectId checkpoint.
// Mirrors the dubbing manifest but keyed by inputId|chunkIndex (no target language).
function buildSepManifest(ctx, perInput, done) {
  return {
    version: 1, kind: 'separation', spaceSeq: ctx.spaceSeq, out: ctx.out ?? null,
    inputs: perInput.map((p) => ({
      inputId: p.inputId, ref: p.ref,
      chunks: p.chunks.map((c) => ({
        index: c.index, source: c.source, sourceUrl: c.sourceUrl ?? null,
        startMs: c.startMs ?? null, endMs: c.endMs ?? null, title: c.title ?? null, kind: c.kind ?? null,
      })),
    })),
    done, // `${inputId}|${index}` → { status:'RUN'|'OK'|'HARD_FAIL', projectId?, reason? }
  };
}
function sepSaver(ctx, perInput, prevDone = {}) {
  const done = { ...prevDone };
  const writeNow = () => {
    try {
      mkdirSync(dirname(ctx.file), { recursive: true });
      const tmp = ctx.file + '.tmp';
      writeFileSync(tmp, JSON.stringify(buildSepManifest(ctx, perInput, done)), 'utf8');
      renameSync(tmp, ctx.file);
    } catch { /* best-effort — saving state must never break the run */ }
  };
  return {
    writeNow, done,
    // The paid projectId is persisted the moment it exists → a hard kill can't cause a re-submission on resume.
    onSubmit: (inputId, index, projectId) => { done[`${inputId}|${index}`] = { status: 'RUN', projectId }; writeNow(); },
    onComplete: (inputId, index, projectId) => { done[`${inputId}|${index}`] = { status: 'OK', projectId }; writeNow(); },
    onFail: (inputId, index, reason, extra = {}) => { done[`${inputId}|${index}`] = { status: 'HARD_FAIL', reason, ...extra }; writeNow(); },
  };
}

async function runSeparation(args) {
  await ensureKey();
  const inputs = await expandInputs(args.inputs, { recursive: args.recursive });
  const multiInput = inputs.length > 1;
  const file = resumePath({ out: args.out, inputs, multiInput });
  guardExistingState(file); // block re-running the original; --resume continues without re-billing submitted parts
  const spaceSeq = await ensureSpace(args);
  const freePlan = await isFreePlan(spaceSeq); // free: separated tracks can only be played on Perso
  const ctx = { spaceSeq, out: args.out ?? null, file, freePlan };
  if (freePlan) notify('Free plan — separated tracks stay in the Perso workspace (downloading them needs a paid plan).');
  const perInput = [];
  const saver = sepSaver(ctx, perInput);
  // Phase 1 — resolve chunk plans (split-confirm happens here) and persist them before any submission.
  for (let id = 0; id < inputs.length; id++) {
    const inp = inputs[id];
    let chunks;
    try {
      ({ chunks } = await resolveChunks(inp, spaceSeq, { log, notify, allowSplit: !freePlan && args.allowSplit }));
    } catch (e) {
      if (e?.name === 'SplitConfirmNeeded') {
        const tag = multiInput ? labelOf(inp) : null;
        // Free plans get no split offer: over-limit media can only be shortened or unlocked by upgrading.
        if (freePlan) console.log(messages.freeOverLimit({ tag, reason: e.details?.reason, limitMs: e.details?.limitMs }));
        else {
          track('split_confirm_needed', splitConfirmProps(e.details));
          console.log(splitConfirmMessage(e.details, tag, 'separate'));
        }
        try { if (existsSync(file)) unlinkSync(file); } catch { /* nothing billed yet → safe to discard */ }
        throw new ExitCode(0); // stop and ask the user — a normal pause, not a failure
      }
      if (e?.name === 'UnsupportedMediaError') { notify(skipMsg(labelOf(inp), e)); continue; }
      notify(`Could not prepare: ${labelOf(inp)} — ${friendlyError(e)}`); continue;
    }
    if (chunks.length > 1) notify(`Split complete — ${labelOf(inp)} (${chunks.length} parts)`);
    perInput.push({ inputId: id, inp, ref: refOf(inp), chunks });
    saver.writeNow();
  }
  if (!perInput.length) { notify('No inputs to separate.'); return; }
  notify('Separating voice/background');
  // Phase 2 — submit (checkpointed) → wait → download → merge → save.
  const pending = await separationProcess(perInput, spaceSeq, ctx, saver, null, false);
  finishSepState(file, pending);
}

// Drop the state file only when nothing paid is still owed; otherwise keep it and point at --resume (no re-billing).
function finishSepState(file, pending) {
  if (pending) { notify('Some segments still need downloading — continuing fetches them at no extra charge.'); console.log(`[resume-state] ${file}`); return; }
  try { if (existsSync(file)) unlinkSync(file); } catch { /* ignore */ }
}

// Resume: reload the chunk plan, re-cut/re-upload only the parts never submitted, poll/re-download the submitted ones.
async function runResumeSeparation(m, file) {
  if (m.version !== 1) throw new Error('Unsupported separation state-file format — run again from the original.');
  const spaceSeq = m.spaceSeq;
  const ctx = { spaceSeq, out: m.out ?? null, file, freePlan: await isFreePlan(spaceSeq) };
  const perInput = [];
  const recutCache = new Map(); // `${inputId}|${index}` → re-cut path (once per part)
  for (const pin of m.inputs) {
    const inputStr = pin.ref.source === 'local' ? pin.ref.localPath : pin.ref.sourceUrl;
    let localPath = null; // null when the original can't be re-prepared → materializeFor's guard fires cleanly (server-side parts still resume)
    try { const prepared = await prepareInput(inputStr); localPath = prepared.localPath ?? prepared.path ?? null; }
    catch (e) { console.log(`Original not available: ${pin.ref.originalName ?? inputStr ?? 'input'} (${e.message}) — server-side results only.`); }
    perInput.push({ inputId: pin.inputId, ref: pin.ref, inp: pin.ref, chunks: pin.chunks, _localPath: localPath });
  }
  const saver = sepSaver(ctx, perInput, m.done ?? {});
  const materializeFor = async (pin, c) => {
    if (c.source === 'external') return null; // can't re-cut → upload the source URL
    if (!pin._localPath) throw new Error('Original not found — cannot resume this part.');
    if (c.endMs == null) return pin._localPath; // whole (unsplit) → the original
    const mk = `${pin.inputId}|${c.index}`;
    if (!recutCache.has(mk)) recutCache.set(mk, await recutChunk(pin._localPath, c.startMs, c.endMs));
    return recutCache.get(mk);
  };
  const pending = await separationProcess(perInput, spaceSeq, ctx, saver, materializeFor, true);
  finishSepState(file, pending);
}

// Per-input: separate every chunk (checkpointing each submission), merge tracks, save. Shared by run + resume.
// Returns true when some paid part is still owed (undelivered) → the caller must keep the state file for resume.
async function separationProcess(perInput, spaceSeq, ctx, saver, materializeFor, isResume = false) {
  const usedByDir = new Map();
  let fullCount = 0, partialCount = 0, failCount = 0; // per input: all tracks/parts delivered / delivered with excluded parts / nothing delivered
  const flags = { pending: false };
  const tmp = await makeTempDir('dubbing-sep-');
  const total = perInput.length;
  const ticker = makeStatusTicker(statusIntervalMs(totalDurationSec(perInput)));
  for (let i = 0; i < perInput.length; i++) {
    const pin = perInput[i];
    try {
      const { byTrack, seqs } = await separateChunks(pin, spaceSeq, tmp, saver, materializeFor, flags, { ticker, index: i, total, freePlan: ctx.freePlan });
      // Free plan: nothing was downloaded (the server refuses it) — deliver the separation project link instead.
      const { line, excluded } = ctx.freePlan
        ? { line: freeSeparationLine(pin, seqs, byTrack), excluded: false }
        : await saveSeparationTracks(pin, byTrack, { out: ctx.out, usedByDir });
      notify(total > 1 ? `${line} (${i + 1}/${total})` : line); // stream each finished input, don't buffer to the end
      if (line.startsWith('Could not separate')) failCount++; else if (excluded) partialCount++; else fullCount++;
    } catch (e) {
      if (e?.httpStatus === 402) { // out of credits — finished inputs already streamed above → just the top-up/resume path
        const plan = await getPlanStatus(spaceSeq);
        console.log(messages.quotaExceeded({ planTier: plan?.planTier, remainingQuota: plan?.remainingQuota }));
        console.log(`[resume-state] ${ctx.file}`);
        throw new ExitCode(0); // credits ran out but finished work was delivered + resume is available — a recoverable stop, not a failure (matches the dub path)
      }
      if (e?.name === 'UnsupportedMediaError') { notify(skipMsg(labelOf(pin.inp ?? pin.ref), e)); continue; }
      flags.pending = true; // errored after some chunks may have been billed → keep state so resume re-downloads them
      failCount++;
      notify(`Could not separate: ${labelOf(pin.inp ?? pin.ref)} — ${friendlyError(e)}`);
    }
  }
  const delivered = fullCount + partialCount;
  if (total > 1) console.log(`\nSummary: ${delivered} done${partialCount ? ` (${partialCount} partial)` : ''} · ${failCount} failed`);

  // Group the per-chunk state by input to separate upload-phase failures (no project created) from the rest.
  const byInput = new Map();
  for (const [k, d] of Object.entries(saver.done ?? {})) {
    const inputId = Number(k.split('|')[0]);
    const arr = byInput.get(inputId) ?? [];
    arr.push(d);
    byInput.set(inputId, arr);
  }
  const planProps = await spacePlanProps(spaceSeq);
  let uploadOnlyFailInputs = 0; // inputs whose only outcome was an upload failure → excluded from separation_completed
  for (const [inputId, entries] of byInput) {
    const uf = entries.find((d) => d.failKind === 'upload');
    if (!uf) continue;
    track('upload_failed', { ...planProps, source: uf.failSource ?? 'local', reason: uf.failToken ?? 'upload_failed', code: uf.failCode ?? null, is_resume: isResume });
    if (!entries.some((d) => d.status === 'OK')) uploadOnlyFailInputs++;
  }

  // separation_completed covers only work that reached the server; a run that only failed to upload has no project.
  const telemetryFail = failCount - uploadOnlyFailInputs;
  if (fullCount + partialCount + telemetryFail > 0) {
    const doneVals = Object.values(saver.done ?? {});
    const partSuccess = doneVals.filter((d) => d.status === 'OK').length;
    const failedParts = doneVals.filter((d) => d.status === 'HARD_FAIL' && d.failKind !== 'upload'); // exclude upload-phase failures (no project)
    const reasons = new Set(failedParts.map((d) => reasonToken(d.reason)));
    const failureScope = (telemetryFail === 0 && partialCount === 0) ? 'none' : (fullCount === 0 && partialCount === 0 ? 'total' : 'partial');
    track('separation_completed', {
      ...planProps,
      input_count: perInput.length,
      success_count: fullCount, partial_success_count: partialCount, fail_count: telemetryFail,
      failure_scope: failureScope,
      part_total: partSuccess + failedParts.length, part_success: partSuccess, part_failed: failedParts.length,
      failure_reasons: reasons.size ? [...reasons].sort() : null,
      duration_sec: totalDurationSec(perInput), is_resume: isResume,
    });
  }
  return flags.pending;
}

// Free-plan delivery line for one separated input: the completed projects, as Perso links.
function freeSeparationLine(pin, seqs, byTrack) {
  const label = labelOf(pin.inp ?? pin.ref);
  if (!seqs.length) return `Could not separate: ${label} — ${byTrack.get('voice').find((r) => r.reason)?.reason ?? 'no result'}`;
  return messages.freeDelivery({ label, url: seqs.map((s) => projectUrl(s, 'separation')).join(' · '), what: 'separated audio' });
}

// Separate one input's chunks. A chunk with a recorded projectId is polled/re-downloaded (no re-submit); the rest are
// (re-cut/uploaded and) submitted, checkpointing the projectId the instant it exists.
// Returns the per-track pieces to merge plus the completed projectSeqs (the free plan's only deliverable).
async function separateChunks(pin, spaceSeq, tmp, saver, materializeFor, flags, status = {}) {
  const byTrack = new Map(SEPARATION_TRACKS.map((t) => [t, []]));
  const seqs = [];
  const heartbeat = (c) => status.ticker?.tick(() =>
    `separating — file ${(status.index ?? 0) + 1}/${status.total ?? 1}${pin.chunks.length > 1 ? `, part ${c.index + 1}/${pin.chunks.length}` : ''}`);
  const gap = (index, reason) => { for (const t of SEPARATION_TRACKS) byTrack.get(t).push({ index, status: 'HARD_FAIL', reason }); };
  for (const c of pin.chunks) {
    const prev = saver.done[`${pin.inputId}|${c.index}`];
    if (prev?.status === 'HARD_FAIL') { gap(c.index, prev.reason ?? 'failed'); continue; }
    let projectId = prev?.projectId ?? null;
    let obtainedMedia = false; // media in hand (uploaded or pre-existing) → a later failure is not an upload failure
    try {
      if (projectId == null) { // never submitted → (re-cut/upload and) submit
        let mediaSeq = c.mediaSeq ?? null, kind = c.kind ?? 'video';
        if (mediaSeq == null) {
          const cut = materializeFor ? await materializeFor(pin, c) : null;
          const ref = cut ? { source: 'local', localPath: cut, originalName: basename(cut) } // basename keeps the extension (c.title has none)
            : (c.source === 'external' ? { source: 'external', sourceUrl: c.sourceUrl } : refOf(pin.inp ?? pin.ref));
          ({ seq: mediaSeq, kind } = await upload(ref, spaceSeq));
        }
        obtainedMedia = true;
        ([projectId] = await requestAudioSeparation(spaceSeq, mediaSeq, { title: c.title, kind }));
        if (projectId == null) throw new Error('Separation request was not accepted.');
        saver.onSubmit(pin.inputId, c.index, projectId); // checkpoint the billed unit before any wait
        if (pin.chunks.length > 1) log(`part ${c.index + 1}/${pin.chunks.length}: separation submitted`);
      }
      if (prev?.status !== 'OK') { // RUN (resume) or freshly submitted → wait for completion
        const st = await waitForProject(projectId, spaceSeq, () => heartbeat(c));
        if (st.state !== 'complete') {
          if (st.timedOut) { flags.pending = true; gap(c.index, st.message ?? 'timed out'); continue; } // may still be running (paid) → keep the RUN checkpoint so resume re-polls it
          saver.onFail(pin.inputId, c.index, st.message ?? st.failureReason ?? 'failed'); // genuine server failure → terminal
          gap(c.index, st.message ?? st.failureReason ?? 'failed');
          continue;
        }
        saver.onComplete(pin.inputId, c.index, projectId);
      }
      seqs.push(projectId);
      if (status.freePlan) continue; // free: the tracks are not downloadable — the project link is the deliverable
      const tracks = await downloadSeparation(projectId, spaceSeq, (label, ext) => join(tmp, `sep_${pin.inputId}_${c.index}_${label}${ext}`));
      for (const t of tracks) byTrack.get(t.label)?.push({ index: c.index, status: 'OK', path: t.path, name: t.fileName });
    } catch (e) {
      if (e?.httpStatus === 402) throw e; // credit-out → let separationProcess deliver finished parts + surface the resume path
      const up = !obtainedMedia ? classifyUploadError(e) : null; // only a pre-project upload failure qualifies (mirror the scheduler's upload-phase guard)
      if (up) {
        // defined upload rejection (unsupported format / undownloadable external URL) → terminal, so resume
        // doesn't loop on it; keep the server's message for the user and record it for the upload_failed event.
        const msg = up.message || (up.token === 'unsupported_format' ? 'unsupported media format' : 'upload failed');
        saver.onFail(pin.inputId, c.index, msg, { failKind: 'upload', failToken: up.token, failCode: up.code, failSource: c.source === 'external' ? 'external' : 'local' });
        gap(c.index, msg);
        continue;
      }
      // One part failed to prepare/upload/submit/download (transient) — gap it so finished sibling parts still merge & save; keep state so resume retries.
      flags.pending = true;
      gap(c.index, friendlyError(e));
    }
  }
  return { byTrack, seqs };
}

async function saveSeparationTracks(pin, byTrack, { out, usedByDir }) {
  const inp = pin.inp ?? pin.ref;
  const dir = out ?? inputSaveDir(inp); // --separate treats --out as a folder (three tracks per input)
  mkdirSync(dir, { recursive: true });
  const stem = String(labelOf(inp)).replace(/\.[^.\\/]+$/, '') || 'output';
  const saved = [];
  let excluded = false;
  for (const t of SEPARATION_TRACKS) {
    const results = byTrack.get(t);
    if (!results.some((r) => r.status === 'OK')) continue;
    const { outputs, report } = await mergeGroups(results);
    if (report) excluded = true;
    for (let i = 0; i < outputs.length; i++) {
      const o = outputs[i];
      const ext = extname(o.name ?? o.path ?? '') || '.wav';
      const name = reserve(dir, `${stem}.${t}${outputs.length > 1 ? `_${i + 1}` : ''}${ext}`, usedByDir);
      copyFileSync(o.path, join(dir, name));
      saved.push(name);
    }
  }
  if (!saved.length) {
    const why = byTrack.get('voice').find((r) => r.reason)?.reason ?? 'no result';
    return { line: `Could not separate: ${labelOf(inp)} — ${why}`, excluded: false };
  }
  return { line: `Done (separation): ${labelOf(inp)} → ${saved.join(', ')}${excluded ? ' (some parts excluded)' : ''}`, excluded };
}

// Poll a project until it settles. Progress changes reset the idle window; a stuck job times out.
// onPoll fires each poll (the [status] heartbeat) — its own failures must never break the wait.
async function waitForProject(projectSeq, spaceSeq, onPoll) {
  let last = -1;
  let lastChange = Date.now();
  for (;;) {
    let st = null;
    try { st = await getStatus(projectSeq, spaceSeq); } catch { /* transient — keep polling */ }
    if (st?.state === 'complete' || st?.state === 'failed') return st;
    const p = st?.progress ?? -1;
    if (p !== last) { last = p; lastChange = Date.now(); if (p > 0) log(`separating... ${p}%`); }
    if (Date.now() - lastChange > MAX_IDLE_MS) return { state: 'failed', timedOut: true, message: 'timed out (no progress)' };
    try { onPoll?.(); } catch { /* heartbeat must never break the wait */ }
    await sleep(POLL_INTERVAL_MS);
  }
}

// Pure helper exports for testing (when run directly, only main below executes).
export { parseArgs, targetPaths, buildManifest, doneEntry, manifestSaver, finishPool, refOf, resumePath, explicitOutPath, outIsFolder, withExt, outputExt, remainingMinutes, guardExistingState, splitConfirmMessage, buildSepManifest, sepSaver, isPreviewCut, overFreePreview, freeSeparationLine };

// The workspace as far as argv alone reveals it, for the events that fire before the space gate.
// --resume and --lipsync-only both carry it in their own payload, so no network call is needed.
function earlySpaceHint(args) {
  if (/^\d+$/.test(String(args.space ?? '').trim())) return args.space; // raw seq; a space NAME needs the gate
  if (args.resume) {
    try { return JSON.parse(readFileSync(args.resume, 'utf8')).spaceSeq; } catch { /* unreadable → no hint */ }
  }
  const ref = String(args.lipsyncOnly ?? '').trim();
  if (ref.startsWith('{')) {
    try { return JSON.parse(ref).space; } catch { /* malformed → no hint */ }
  }
  return null;
}

// Telemetry mode label for a dubbing run — mirrors the run_started mode so errors correlate with the flow.
function dubMode(a) {
  return a?.resume ? 'resume' : a?.separate ? 'separate' : a?.lipsyncOnly ? 'lipsync-only' : a?.lipsync ? 'lipsync' : 'dub';
}
// Does this invocation submit new dubbing (where --tts-model applies)? Not resume/separate/lipsync-only.
const dubsNow = (a) => ['dub', 'lipsync'].includes(dubMode(a));
// --target as typed (before validation) — for the events that fire before the languages are resolved.
const argTargets = (a) => String(a?.target ?? '').split(',').map((s) => s.trim()).filter(Boolean);

async function main() {
  let exitCode = 0;
  let updateNotice = null; // daily version check, kicked off in the background and printed after the work finishes
  let args = {};
  try {
    preloadKeyEnv(); // pre-inject the key into env before async (at a clean point) → avoid a synchronous powershell call/crash in the main process
    primeTelemetrySpace(); // env pin / previous run — parseArgs itself can emit lang_invalid
    args = parseArgs(process.argv.slice(2));
    if (args.host) setAgentHost(args.host); // agent self-reports its runtime (telemetry only) — set before any track()
    setKeyUsed(true); // dubbing/lip-sync/separation all run on Perso's servers → key always used
    if (!args.help) {
      updateNotice = checkForUpdate().catch(() => null); // non-blocking; never fails the run
      primeTelemetrySpace(earlySpaceHint(args));
      initTelemetry(); // emits first_run once per install
      track('run_started', {
        mode: args.resume ? 'resume' : args.separate ? 'separate' : args.lipsyncOnly ? 'lipsync-only' : args.lipsync ? 'lipsync' : 'dub',
        input_count: args.inputs.length || null,
        target_count: argTargets(args).length || null,
        has_lipsync: !!(args.lipsync || args.lipsyncOnly),
        source_lang: args.source,
        target_models: dubsNow(args) ? targetModels(argTargets(args), args.ttsModel, args.ttsModels) : null,
      });
    }
    if (args.ttsModelExplicit && !dubsNow(args)) {
      throw new UsageError(args.resume ? '--tts-model cannot be changed on --resume — the model is taken from the state file.'
        : args.separate ? '--tts-model cannot be combined with --separate (no dubbing involved).'
          : '--tts-model has no effect with --lipsync-only (the dub already exists).');
    }
    if (args.help) console.log(USAGE);
    else if (args.resume) await runResume(args.resume);
    else if (args.separate) {
      if (args.lipsync || args.lipsyncOnly) throw new UsageError('Use --separate on its own — it cannot be combined with lip-sync options.');
      if (!args.inputs.length) { console.error(USAGE); exitCode = 1; }
      else await runSeparation(args);
    } else if (args.lipsyncOnly) {
      if (args.inputs.length) throw new UsageError('--lipsync-only takes no input files (the project reference identifies them).');
      if (args.lipsync) throw new UsageError('Use either --lipsync (dub + lip-sync) or --lipsync-only, not both.');
      await runLipsyncOnly(args);
    } else if (!args.inputs.length) {
      console.error(USAGE);
      exitCode = 1;
    } else await runPool(args);
  } catch (e) {
    if (e?.name === 'ExitCode') exitCode = e.code; // message already printed at the throw site
    else if (e?.name === 'UsageError') { console.error(`${e.message}\n${USAGE}`); exitCode = 1; }
    else { track('error', { error_class: errorClass(e), code: errorCode(e), mode: dubMode(args), target_models: dubsNow(args) ? targetModels(argTargets(args), args.ttsModel, args?.ttsModels) : null }); console.error(friendlyError(e)); exitCode = 1; }
  } finally {
    await cleanupTempDirs(); // bulk-clean the cut/schedule/merge/download temp folders
  }
  // After the work is done (never mid-job), surface a version-update notice if one is available.
  if (updateNotice) { try { const n = await updateNotice; if (n) console.log('\n' + n); } catch { /* ignore */ } }
  // Natural exit (loop drain) — process.exit() while fetch sockets are closing hits a Windows libuv assert
  // (async.c) that corrupts the exit code. The unref'd timer is a hard-exit fallback if a handle ever hangs.
  process.exitCode = exitCode;
  setTimeout(() => process.exit(exitCode), 5000).unref();
}

// main only when run directly (CLI). When imported (tests), expose helpers only and do not execute.
// realpath both sides — Node resolves symlinks for the main module, so a skill installed via symlink/junction
// would otherwise silently never run main (argv[1] keeps the link path while import.meta.url is the real one).
const isMain = (() => {
  if (!process.argv[1]) return false;
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); }
  catch { return false; }
})();
if (isMain) await main();
