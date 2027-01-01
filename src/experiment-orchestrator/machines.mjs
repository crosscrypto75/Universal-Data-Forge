// Every state change goes through `move`, so that no path can skip these tables.
import { ensure } from './core.mjs';

export const CAMPAIGN = Object.freeze({
  registered: ['approved', 'cancelled'],
  approved: ['running', 'registered', 'cancelled'],
  running: ['paused', 'completed', 'cancelling'],
  paused: ['running', 'registered', 'completed', 'cancelling'],
  cancelling: ['cancelled'],
  completed: ['closed', 'paused', 'registered'],
  cancelled: [], closed: [],
});
export const EXPERIMENT = Object.freeze({
  excluded: [],
  pending: ['queued', 'cancelled', 'excluded'],
  queued: ['submitting', 'cancelled', 'pending', 'excluded'],
  submitting: ['running', 'queued', 'failed', 'unknown'],
  running: ['stopping', 'completed', 'failed', 'interrupted', 'unknown', 'suspended', 'stopped', 'cancelled'],
  stopping: ['completed', 'failed', 'suspended', 'stopped', 'cancelled', 'interrupted', 'unknown'],
  suspended: ['submitting', 'queued', 'cancelled', 'stopped'],
  interrupted: ['submitting', 'queued', 'cancelled', 'running'],
  unknown: ['running', 'queued', 'completed', 'failed', 'cancelled', 'interrupted', 'stopping', 'suspended', 'stopped'],
  // Leaving a final state needs an explicit, authorised request.
  completed: ['queued'], failed: ['queued', 'cancelled'], stopped: ['queued'], cancelled: ['queued'],
});
export const ACTIVE = Object.freeze(['submitting', 'running', 'stopping', 'unknown']);
export const OPEN = Object.freeze(['pending', 'queued', ...ACTIVE, 'suspended', 'interrupted']);

export function move(table, record, to, log, detail = {}) {
  ensure(Object.hasOwn(table, record.state) && table[record.state].includes(to),
    'invalid-transition', `${record.state} -> ${to}`);
  log({ type: 'state', subject: record.id, from: record.state, to, ...detail });
  record.state = to;
}
