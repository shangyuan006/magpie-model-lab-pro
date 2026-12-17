import { resolveConfig, type PluginOptions } from './magpie/config.ts';
import { attachHostLifecycleHooks } from './service/lifecycle.ts';
import { startLabServer } from './service/server.ts';

function parseArgs(argv: string[]): PluginOptions {
  const opts: PluginOptions = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--demo') opts.demo = true;
    else if (arg === '--port' && argv[i + 1]) opts.port = Number(argv[++i]);
    else if (arg === '--gateway' && argv[i + 1]) opts.gatewayUrl = argv[++i];
    else if (arg === '--api-key' && argv[i + 1]) opts.apiKey = argv[++i];
    else if (arg === '--data-dir' && argv[i + 1]) opts.dataDir = argv[++i];
    else if (arg === '--bank-source' && argv[i + 1]) opts.bankSource = argv[++i];
  }
  return opts;
}

const config = resolveConfig(parseArgs(process.argv.slice(2)));
const running = await startLabServer(config);
console.log(`[magpie-model-lab-pro] listening on ${running.url} (demo=${config.demo}, gateway=${config.gatewayUrl})`);

attachHostLifecycleHooks(
  async () => {
    await running.close();
  },
  { handleSignals: true },
);
