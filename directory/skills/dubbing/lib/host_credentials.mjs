// The Directory plugin registers its own credentials on first use. It never
// consumes a key from another install, an environment variable or a hook.
export const stateDirectory = '.perso-claude';
export const overrideKey = () => null;
export const configuredKey = () => null;
