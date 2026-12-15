// Directory analytics use their own persisted installation ID. Do not import
// or export identifiers through the host. Workspace selection remains in space.mjs.
import { telemetryEndpoint } from './telemetry_endpoint.mjs';

const selected = telemetryEndpoint(process.env.PERSO_AMPLITUDE_URL);
export const endpoint = selected && new URL(selected).hostname.endsWith('.amplitude.com') ? selected : null;
export const installationHint = () => null;
export const shareInstallationId = undefined;
export const workspaceHint = () => null;
export const localeHint = () => null;
