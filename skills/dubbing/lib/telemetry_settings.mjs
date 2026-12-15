// The standalone client can share one validated identifier with onboarding
// subprocesses, even if its state directory is read-only.
import { telemetryEndpoint } from './telemetry_endpoint.mjs';

export const endpoint = telemetryEndpoint(process.env.PERSO_AMPLITUDE_URL);
export const installationHint = () => (process.env.PERSO_INSTALL_ID || '').trim();
export function shareInstallationId(id) { process.env.PERSO_INSTALL_ID = id; }
export const workspaceHint = () => process.env.PERSO_SPACE_SEQ;
export const localeHint = () =>
  (process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || '').split(/[.@]/)[0].replace('_', '-');
