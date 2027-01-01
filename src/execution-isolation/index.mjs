export { IsolationError } from './core.mjs';
export { CAPABILITIES, SECURE_REQUIREMENTS, checkPolicy, checkRequest, effective, modelReference } from './policy.mjs';
export { createSandboxManager } from './manager.mjs';
export { windowsAdapter } from './adapters/windows.mjs';
export { linuxAdapter } from './adapters/linux.mjs';
export { simulatedAdapter } from './adapters/simulated.mjs';

export const platformAdapter = async (options) => process.platform === 'win32'
  ? (await import('./adapters/windows.mjs')).windowsAdapter(options)
  : (await import('./adapters/linux.mjs')).linuxAdapter(options);
export { sandboxedInferenceEngine, sandboxedTrainingEngine } from './engines.mjs';

/** For UFD-007: `authority.publishEvents(ledgerSink(ledger))` style. */
export const ledgerSink = (ledger) => async (event) => { await ledger.append('execution-isolation', event); };
