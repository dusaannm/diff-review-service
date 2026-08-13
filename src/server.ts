import { buildApp } from './app.ts';
import { loadConfig } from './config.ts';

async function main(): Promise<void> {
  const config = loadConfig();

  if (config.authTokens.length === 0) {
    // Failing fast beats booting with a weak default token: every /v1 route
    // would otherwise reject everything, or worse, accept a guessable secret.
    console.error('AUTH_TOKEN is required (comma-separated for multiple tokens).');
    process.exit(1);
  }

  const app = buildApp({ config, logger: true });

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      void app.close().then(
        () => process.exit(0),
        () => process.exit(1),
      );
    });
  }

  await app.listen({ port: config.port, host: config.host });
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
