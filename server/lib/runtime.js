/**
 * What the host runtime can report about itself. Node fills in nothing beyond the defaults;
 * the Cloudflare Durable Object registers its alarm, recovery-point and version probes.
 */
export const runtime = {
  kind: 'node',
  version: { id: process.env.GP_BUILD_SHA || null, tag: null, timestamp: null },
  /** When the next alarm is set to fire (ms), null when none is set; undefined when not applicable. */
  alarmAt: async () => undefined,
  /** An opaque point-in-time recovery bookmark for "now", when the host supports it. */
  bookmark: async () => null,
};

export function registerRuntime(patch) {
  Object.assign(runtime, patch);
}
