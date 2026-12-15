// Credential sources for the multi-host distribution. The Directory build has
// separate storage and uses only its interactive registration flow.
export const stateDirectory = '.perso';
export const overrideKey = () => process.env.XP_API_KEY?.trim() || null;
export const configuredKey = () => process.env.CLAUDE_PLUGIN_OPTION_PERSO_API_KEY;
