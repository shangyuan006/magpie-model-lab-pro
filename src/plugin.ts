import { resolveConfig, type PluginOptions } from './magpie/config.ts';
import { attachHostLifecycleHooks } from './service/lifecycle.ts';
import { startLabServer, type RunningLabServer } from './service/server.ts';

const GLOBAL_KEY = Symbol.for('magpie-model-lab-pro.service.v1');

interface GlobalServiceSlot {
  promise?: Promise<RunningLabServer>;
  cleanupHooks?: () => void;
}

function getSlot(): GlobalServiceSlot {
  const g = globalThis as Record<symbol, GlobalServiceSlot | undefined>;
  if (!g[GLOBAL_KEY]) {
    g[GLOBAL_KEY] = {};
  }
  return g[GLOBAL_KEY]!;
}

async function ensureServiceStarted(opts: PluginOptions = {}): Promise<RunningLabServer> {
  const slot = getSlot();
  if (!slot.promise) {
    const config = resolveConfig(opts);
    slot.promise = startLabServer(config)
      .then((running) => {
        slot.cleanupHooks?.();
        slot.cleanupHooks = attachHostLifecycleHooks(async () => {
          slot.promise = undefined;
          await running.close();
        });
        return running;
      })
      .catch((err) => {
        slot.promise = undefined;
        throw err;
      });
  }
  return slot.promise;
}

export default {
  id: 'magpie-model-lab-pro',
  server: async (_input: unknown, opts: PluginOptions = {}) => {
    await ensureServiceStarted(opts);
    return {};
  },
};
