import { EXECUTABLE } from './actions.js';
import { loadIntegration } from '../integrations.js';

/** Shared by the planner, scoring engine and execution selection. Configuration is not
 * evidence of a successful API connection. createAction still enforces the final policy. */
export function actionLane(opportunity, settings, connected) {
  const connector = EXECUTABLE[`${opportunity.channel}:${opportunity.kind}`];
  return connector && settings.approval[connector] !== 'manual' && connected(connector) ? 'exec' : 'manual';
}

export function connectionLookup() {
  const cache = new Map();
  return (connector) => {
    if (!cache.has(connector)) cache.set(connector, Boolean(loadIntegration(connector)));
    return cache.get(connector);
  };
}
