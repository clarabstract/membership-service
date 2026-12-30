import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { describe, it } from 'node:test';
// The setup's own code for the parts of `apply` that need no account. These files are not its public API.
import { describeService } from 'service-deployment-setup/dist/service-code/describe.js';
import { readMigrationFiles } from 'service-deployment-setup/dist/database/migration-files.js';
import { createDatabase, PACKAGE_FOLDER } from './support/membership.ts';
import { testServer } from './support/postgres-server.ts';

describe('the deployment setup', () => {
  it('describes the service from its main entry', async () => {
    assert.deepEqual(await describeService(PACKAGE_FOLDER, process.env, { setsFixedCallers: true }), {
      packageName: 'membership-service',
      name: 'membership',
      skills: [],
      scopes: { read: 'membership:read', write: 'membership:write', admin: 'membership:admin' },
      schemas: ['public'],
      roles: ['CHAT', 'SCRIPT', 'OWNER'],
      adminUi: true,
      sharedTables: [],
      maxDatabaseConnections: 10,
      variables: {
        databaseUrl: 'DATABASE_URL',
        publicAddress: 'PUBLIC_ADDRESS',
        trustedIssuers: 'TRUSTED_ISSUERS',
        signInApp: 'SIGN_IN_APP',
        fixedCallerIssuers: 'FIXED_CALLER_ISSUERS',
      },
    });
  });

  it('takes the migrations', async () => {
    assert.deepEqual((await readMigrationFiles(PACKAGE_FOLDER)).map((file) => file.name), ['0001-initial.sql']);
  });

  it('starts it in production with the settings it gives, and is answered 401 without a token', async () => {
    const database = await createDatabase(testServer());
    const issuer = 'https://membership-test.example.org/';
    const port = 20000 + Math.floor(Math.random() * 20000);
    const child = spawn(process.execPath, ['dist/start.js'], {
      cwd: PACKAGE_FOLDER,
      stdio: ['ignore', 'ignore', 'pipe'],
      env: {
        SYSTEMROOT: process.env['SYSTEMROOT'],
        NODE_ENV: 'production',
        PORT: String(port),
        DATABASE_URL: database.url,
        PUBLIC_ADDRESS: 'https://membership.example.org',
        TRUSTED_ISSUERS: JSON.stringify([
          { issuer, keysUrl: `${issuer}.well-known/jwks.json`, claims: { provider: 'auth0', namespace: 'https://membership.example.org/' } },
        ]),
        SIGN_IN_APP: JSON.stringify({ issuer, clientId: 'abc123' }),
      },
    });
    let logged = '';
    child.stderr.on('data', (chunk) => (logged += chunk));
    const exited = once(child, 'exit');
    try {
      let answer: Response | undefined;
      for (let tries = 0; answer === undefined && child.exitCode === null && tries < 100; tries++) {
        answer = await fetch(`http://127.0.0.1:${port}/jsonrpc`, { method: 'POST' }).catch(() => undefined);
        if (answer === undefined) await new Promise((resolve) => setTimeout(resolve, 100));
      }
      assert.equal(answer?.status, 401, logged);
    } finally {
      child.kill();
      await exited;
      await database.owner.end();
    }
  });
});
