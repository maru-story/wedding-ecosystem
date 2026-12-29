import { spawnSync } from 'node:child_process';

const url = process.env.DATABASE_URL;

function verifyDatabaseTarget() {
  let target;
  try {
    target = new URL(url);
  } catch {
    throw new Error('Invalid DATABASE_URL');
  }
  if (
    process.env.NODE_ENV === 'production' ||
    !['postgresql:', 'postgres:'].includes(target.protocol) ||
    !['localhost', '127.0.0.1', '[::1]'].includes(target.hostname) ||
    !/^\/[a-z0-9_]+$/i.test(target.pathname) ||
    !target.pathname.slice(1).toLowerCase().split('_').includes('test') ||
    !['', '?schema=public'].includes(target.search) ||
    target.hash
  )
    throw new Error('Live verification requires an isolated local test database.');
}

function run(command, args, cwd = '.') {
  const result = spawnSync(command, args, { cwd, stdio: 'inherit' });
  if (result.error || result.status !== 0) throw new Error(`${command} ${args.join(' ')} failed`);
}

try {
  if (url) verifyDatabaseTarget();
  process.env.DATABASE_URL = url || 'postgresql://127.0.0.1:1/offline_test';
  process.env.DATABASE_POOLED_URL = process.env.DATABASE_URL;
  process.env.NODE_ENV = 'test';
  run('turbo', ['build', '--filter=@wedding/api']);
  run('tsc', ['--noEmit', '--project', 'packages/api']);
  run('turbo', ['lint', '--filter=@wedding/api']);
  run('prisma', ['validate'], 'packages/db');
  run('vitest', ['run', 'src/routes/studio/studio.test.ts'], 'packages/api');
  if (url) {
    process.env.REQUIRE_DB_INTEGRATION = '1';
    run(
      'prisma',
      [
        'migrate',
        'diff',
        '--from-config-datasource',
        '--to-schema',
        'prisma/schema.prisma',
        '--exit-code',
      ],
      'packages/db'
    );
    run('vitest', ['run', 'src/tenant-isolation.integration.test.ts'], 'packages/db');
    run('vitest', ['run', 'src/routes/studio/studio.integration.test.ts'], 'packages/api');
    run('vitest', ['run', 'src/routes/studio/couple-cms.integration.test.ts'], 'packages/api');
    run('vitest', ['run', 'src/routes/studio/pca.integration.test.ts'], 'packages/api');
    run('vitest', ['run', 'src/routes/studio/ai-director.integration.test.ts'], 'packages/api');
  } else {
    console.info('SKIP PostgreSQL drift, RLS and Studio integration tests (no DATABASE_URL)');
  }
  console.info('verify-api PASS');
} catch (error) {
  console.error('verify-api FAIL', error.message);
  process.exitCode = 1;
}
