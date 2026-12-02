import { configDefaults, defineConfig } from 'vitest/config';

try { process.loadEnvFile('.env'); } catch { /* CI passes env directly */ }

// hookTimeout: PGlite start + migrations take about 10 s on a loaded box.
// .worktrees/: parallel work packages check out their branches there; each runs its own suite.
export default defineConfig({ test: { fileParallelism: false, testTimeout: 15_000, hookTimeout: 60_000, globalSetup: ['test/helpers/test-db.ts'],
  // Tests assume a site URL for the badge and website links (WC_SITE_URL is optional in production).
  env: { WC_SITE_URL: 'https://site.example', MAIL_FROM: 'Webinarclose <noreply@example.com>' },
  exclude: [...configDefaults.exclude, '.worktrees/**'] } });
