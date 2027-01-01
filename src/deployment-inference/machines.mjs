import { ensure } from './core.mjs';

// `blocked` never leads back to `ready`: a person has to start a new instance.
export const INSTANCE = Object.freeze({
  requested: ['validating', 'failed', 'blocked', 'stopped'],
  validating: ['waiting', 'loading', 'failed', 'blocked', 'stopped', 'stopping', 'unknown'],
  waiting: ['validating', 'stopped', 'failed', 'blocked', 'stopping', 'unknown'],
  loading: ['ready', 'failed', 'blocked', 'stopping', 'unknown'],
  ready: ['busy', 'draining', 'stopping', 'blocked', 'failed', 'unknown'],
  busy: ['ready', 'draining', 'stopping', 'blocked', 'failed', 'unknown'],
  draining: ['stopping', 'blocked', 'unknown'],
  blocked: ['stopping', 'stopped', 'unknown'],
  stopping: ['stopped', 'unknown'],
  unknown: ['stopping', 'stopped', 'blocked'],
  stopped: [], failed: [],
});
export const FINAL = Object.freeze(['stopped', 'failed']);
export const SERVING = Object.freeze(['ready', 'busy']);

export function move(record, to) {
  ensure(INSTANCE[record.state]?.includes(to), 'invalid-transition', `${record.state} -> ${to}`);
  record.state = to;
}
