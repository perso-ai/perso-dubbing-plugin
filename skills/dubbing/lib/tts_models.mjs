// TTS voice models for dubbing (--tts-model). The server accepts the current names and the legacy ones
// case-insensitively and reports the current names (languages API supportedTtsModels) — the worker always
// sends the current name, so logs, state files and telemetry never mix the two spellings.
//
// No --tts-model → no ttsModel in the request: the server applies its own default (LINNET_4, or ORIOLE where
// a language lacks LINNET_4), so a change of default on the server needs no plugin release.

// Telemetry value for a run that left the model to the server.
export const DEFAULT_MODEL_LABEL = 'DEFAULT';

// Server rule for a request without ttsModel: the first of these the target language supports.
export const SERVER_DEFAULT_CANDIDATES = ['LINNET_4', 'ORIOLE'];
// The model a request without ttsModel is meant to get (only used to spot languages it can't dub; messages never
// name it, since the server may change its default). Such a language is not left to the server's fallback (ORIOLE):
// the worker stops with [model-select] so the user picks a model for that language.
export const DEFAULT_MODEL = 'LINNET_4';

/** The model sent for one target: its own --tts-model <lang>=<model> entry, else the run-wide model, else null (server default). */
export const modelFor = (base, overrides, target) => overrides?.[target] ?? base ?? null;

/** Every distinct model a run sends (null = server default excluded). */
export const modelsInUse = (base, overrides, targets) =>
  [...new Set((targets ?? []).map((t) => modelFor(base, overrides, t)).filter(Boolean))];

const ALIASES = {
  oriole: 'ORIOLE', audio_engine_v3: 'ORIOLE',
  nightingale: 'NIGHTINGALE',
  wren: 'WREN', eleven_v2: 'WREN',
  linnet_3: 'LINNET_3', linnet3: 'LINNET_3', dodo: 'LINNET_3', eleven_v3: 'LINNET_3',
  linnet_4: 'LINNET_4', linnet4: 'LINNET_4',
  linnet_4_lite: 'LINNET_4_LITE', linnet4_lite: 'LINNET_4_LITE', linnet4lite: 'LINNET_4_LITE', 'linnet_4-lite': 'LINNET_4_LITE', lite: 'LINNET_4_LITE',
  finch: 'FINCH',
};

/** CLI value → current model name; null when unknown. */
export function normalizeTtsModel(value) {
  return ALIASES[String(value ?? '').trim().toLowerCase()] ?? null;
}

// Plans each model is refused on (server PlanFeatureType deny-list; submit fails with 403 VT40314).
// Models not listed are allowed on every plan.
const DENIED_TIERS = {
  NIGHTINGALE: ['free'],
  LINNET_4_LITE: ['free'],
  FINCH: ['free', 'starter', 'creator'],
};

// The lowest plan that allows each gated model — for the [model-plan] message.
export const MIN_PLAN = { NIGHTINGALE: 'Starter', LINNET_4_LITE: 'Starter', FINCH: 'Pro' };

/** Does this plan tier allow the model? No model or an unknown tier never blocks — the server decides. */
export function modelAllowedOnTier(model, tier) {
  const t = String(tier ?? '').trim().toLowerCase();
  return !model || !t || !(DENIED_TIERS[model] ?? []).includes(t);
}

/** Telemetry: the language:model pairs of a dub request ("en:NIGHTINGALE", "en:DEFAULT" when left to the server). */
export const targetModels = (targets, model, overrides = null) =>
  (targets?.length ? targets.map((t) => `${t}:${modelFor(model, overrides, t) ?? DEFAULT_MODEL_LABEL}`) : null);

// Models whose dubs cannot be lip-synced. Empty since the server added NIGHTINGALE lip-sync (2026-12-01);
// kept so a future gap needs only a list entry.
const NO_LIPSYNC = new Set();
export const supportsLipsync = (model) => !NO_LIPSYNC.has(model);

// Dubbing credits per second (server QuotaCalculationStrategy, before any server-side promo ratio).
// k4: whether the 4K ×3 surcharge applies (pro/business/enterprise).
export const DUB_RATE = {
  NIGHTINGALE: { perSec: 6, k4: false },
  FINCH: { perSec: 0.2, k4: true },
  LINNET_4_LITE: { perSec: 0.24, k4: true },
};
export const dubRate = (model) => DUB_RATE[model] ?? { perSec: 1, k4: true };

// One-line facts per model for worker prompts ([model-plan] / [model-select]). Verifiable facts only.
export const MODEL_NOTE = {
  LINNET_4: '1 credit/s',
  ORIOLE: '1 credit/s',
  LINNET_3: '1 credit/s',
  WREN: '1 credit/s',
  LINNET_4_LITE: '0.24 credit/s; Starter plan or higher; one free regeneration after edits, then billed again',
  FINCH: '0.2 credit/s; Pro plan or higher',
  NIGHTINGALE: '6 credits/s; Starter plan or higher',
};
