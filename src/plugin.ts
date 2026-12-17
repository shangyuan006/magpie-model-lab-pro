import { resolveConfig, type PluginOptions } from './magpie/config.ts';
import { attachHostLifecycleHooks } from './service/lifecycle.ts';
import { startLabServer, type RunningLabServer } from './service/server.ts';

const GLOBAL_KEY = Symbol.for('magpie-model-lab-pro.service.v2');

interface GlobalServiceSlot {
  configKey?: string;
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
  const config = resolveConfig(opts);
  const nextKey = JSON.stringify({
    port: config.port,
    gatewayUrl: config.gatewayUrl,
    apiKey: config.apiKey,
    dataDir: config.dataDir,
    demo: config.demo,
    bankSource: config.bankSource,
  });

  if (slot.promise && slot.configKey !== nextKey) {
    const prev = await slot.promise.catch(() => null);
    slot.cleanupHooks?.();
    slot.cleanupHooks = undefined;
    slot.promise = undefined;
    slot.configKey = undefined;
    if (prev) await prev.close().catch(() => {});
  }

  if (!slot.promise) {
    slot.configKey = nextKey;
    slot.promise = startLabServer(config)
      .then((running) => {
        slot.cleanupHooks?.();
        // Shared Magpie Bun host: observe stdin EOF only, NEVER swallow host SIGTERM/SIGINT
        slot.cleanupHooks = attachHostLifecycleHooks(
          async () => {
            slot.promise = undefined;
            slot.configKey = undefined;
            await running.close();
          },
          { handleSignals: false },
        );
        return running;
      })
      .catch((err) => {
        slot.promise = undefined;
        slot.configKey = undefined;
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
