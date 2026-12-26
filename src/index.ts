import { buildApp } from './app.js';
import { loadConfig } from './config.js';

const config = loadConfig();
const { server } = await buildApp(config);
await server.listen({ port: config.PORT, host: '0.0.0.0' });

// Finish in-flight requests and the current dispatch run before exiting.
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    server.log.info(`${signal} received, shutting down`);
    void server.close().then(() => process.exit(0));
  });
}
