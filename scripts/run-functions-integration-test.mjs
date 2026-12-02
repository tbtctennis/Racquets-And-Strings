import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const stripeOnly = process.argv.includes('--stripe-only');
const stripeTests = 'tests/integration/stripe-paid-entry-and-membership.test.mjs';
const otherTests = [
  'tests/integration/functions.emulator.test.mjs',
  'tests/integration/cancellationJourney.emulator.test.mjs',
  'tests/integration/callableAuth.emulator.test.mjs',
];
const freePort = () =>
  new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string')
        return server.close(() => reject(new Error('Could not allocate emulator port.')));
      server.close((error) => (error ? reject(error) : resolve(address.port)));
    });
  });
const freePorts = async (count) => {
  const ports = [];
  while (ports.length < count) {
    const port = await freePort();
    if (!ports.includes(port)) ports.push(port);
  }
  return ports;
};

const main = async () => {
  const [authPort, firestorePort, functionsPort, hubPort, loggingPort, eventarcPort, tasksPort] = await freePorts(7);
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'rands-functions-integration-'));
  const sourceDir = path.join(tempDir, 'functions');
  const configPath = path.join(tempDir, 'firebase.json');
  const functionsPackage = JSON.parse(await readFile(path.join(root, 'functions', 'package.json'), 'utf8'));
  await mkdir(sourceDir);
  await writeFile(
    path.join(sourceDir, '.secret.local'),
    'STRIPE_SECRET_KEY=sk_test_local_placeholder\nSTRIPE_WEBHOOK_SECRET=whsec_local_stripe_paid_placeholder\n',
  );
  // 'junction' on Windows: a directory SYMLINK needs elevation there and fails with EPERM for
  // an ordinary user, while a junction does not. Ignored on POSIX.
  await symlink(
    path.join(root, 'functions', 'node_modules'),
    path.join(sourceDir, 'node_modules'),
    process.platform === 'win32' ? 'junction' : null,
  );
  await writeFile(
    path.join(sourceDir, 'package.json'),
    `${JSON.stringify({
      private: true,
      main: 'index.js',
      engines: functionsPackage.engines,
      dependencies: functionsPackage.dependencies,
    })}\n`,
  );
  await writeFile(
    path.join(sourceDir, 'index.js'),
    [
      "const admin = require('firebase-admin');",
      'admin.initializeApp();',
      `require(${JSON.stringify(path.join(root, 'tests', 'integration', 'support', 'stripePaidProviderStub.cjs'))}).installStripePaidProviderStub();`,
      `Object.assign(exports, require(${JSON.stringify(path.join(root, 'functions', 'stripeTournament.js'))}));`,
      `Object.assign(exports, require(${JSON.stringify(path.join(root, 'functions', 'stripeMembership.js'))}));`,
      `Object.assign(exports, require(${JSON.stringify(path.join(root, 'functions', 'paymentsWebhook.js'))}));`,
      ...(stripeOnly
        ? []
        : [
            `Object.assign(exports, require(${JSON.stringify(path.join(root, 'functions', 'completedResultCorrection.js'))}));`,
            `Object.assign(exports, require(${JSON.stringify(path.join(root, 'functions', 'rewards.js'))}));`,
            `Object.assign(exports, require(${JSON.stringify(path.join(root, 'functions', 'rallyPoints.js'))}));`,
            `Object.assign(exports, require(${JSON.stringify(path.join(root, 'functions', 'taskPoints.js'))}));`,
            `Object.assign(exports, require(${JSON.stringify(path.join(root, 'functions', 'accountLookup.js'))}));`,
            ...(existsSync(path.join(root, 'functions', 'bookings.js'))
              ? [`Object.assign(exports, require(${JSON.stringify(path.join(root, 'functions', 'bookings.js'))}));`]
              : []),
            ...(existsSync(path.join(root, 'functions', 'claims.js'))
              ? [`Object.assign(exports, require(${JSON.stringify(path.join(root, 'functions', 'claims.js'))}));`]
              : []),
            ...(existsSync(path.join(root, 'functions', 'serviceAdmin.js'))
              ? [`Object.assign(exports, require(${JSON.stringify(path.join(root, 'functions', 'serviceAdmin.js'))}));`]
              : []),
            ...(existsSync(path.join(root, 'functions', 'tournamentResults.js'))
              ? [
                  `Object.assign(exports, require(${JSON.stringify(path.join(root, 'functions', 'tournamentResults.js'))}));`,
                ]
              : []),
            ...(existsSync(path.join(root, 'functions', 'participantWorkflow.js'))
              ? [
                  `Object.assign(exports, require(${JSON.stringify(path.join(root, 'functions', 'participantWorkflow.js'))}));`,
                ]
              : []),
            ...(existsSync(path.join(root, 'functions', 'payments.js'))
              ? [`Object.assign(exports, require(${JSON.stringify(path.join(root, 'functions', 'payments.js'))}));`]
              : []),
            ...(existsSync(path.join(root, 'functions', 'competitionResults.js'))
              ? [
                  `Object.assign(exports, require(${JSON.stringify(path.join(root, 'functions', 'competitionResults.js'))}));`,
                ]
              : []),
            ...(existsSync(path.join(root, 'functions', 'withdrawalWorkflow.js'))
              ? [
                  `Object.assign(exports, require(${JSON.stringify(path.join(root, 'functions', 'withdrawalWorkflow.js'))}));`,
                ]
              : []),
            ...(existsSync(path.join(root, 'functions', 'courtResolution.js'))
              ? [
                  `Object.assign(exports, require(${JSON.stringify(path.join(root, 'functions', 'courtResolution.js'))}));`,
                ]
              : []),
            ...(existsSync(path.join(root, 'functions', 'organizerAssignment.js'))
              ? [
                  `Object.assign(exports, require(${JSON.stringify(path.join(root, 'functions', 'organizerAssignment.js'))}));`,
                ]
              : []),
            ...(existsSync(path.join(root, 'functions', 'matchCancel.js'))
              ? [`Object.assign(exports, require(${JSON.stringify(path.join(root, 'functions', 'matchCancel.js'))}));`]
              : []),
          ]),
      '',
    ].join('\n'),
  );
  await writeFile(
    configPath,
    `${JSON.stringify(
      {
        functions: { source: 'functions' },
        firestore: { rules: path.join(root, 'firestore.rules') },
        emulators: {
          auth: { host: '127.0.0.1', port: authPort },
          firestore: { host: '127.0.0.1', port: firestorePort },
          functions: { host: '127.0.0.1', port: functionsPort },
          hub: { host: '127.0.0.1', port: hubPort },
          logging: { host: '127.0.0.1', port: loggingPort },
          eventarc: { host: '127.0.0.1', port: eventarcPort },
          tasks: { host: '127.0.0.1', port: tasksPort },
          ui: { enabled: false },
        },
      },
      null,
      2,
    )}\n`,
  );
  const homebrewJava = '/opt/homebrew/opt/openjdk@21';
  const javaHome = path.join(homebrewJava, 'libexec/openjdk.jdk/Contents/Home');
  const env = {
    ...process.env,
    STRIPE_PAID_PROJECT_ID: 'rands-functions-test',
    STRIPE_MEMBERSHIP_SEASON_START: new Date(Date.now() - 86400_000).toISOString(),
    STRIPE_MEMBERSHIP_SEASON_END: new Date(Date.now() + 7 * 86400_000).toISOString(),
    STRIPE_SECRET_KEY: 'sk_test_local_placeholder',
    STRIPE_WEBHOOK_SECRET: 'whsec_local_stripe_paid_placeholder',
    EMAIL_DELIVERY_ENABLED: 'false',
    FIREBASE_AUTH_EMULATOR_HOST: `127.0.0.1:${authPort}`,
    FIREBASE_EMULATOR_PROJECT_ID: 'rands-functions-test',
    FIRESTORE_EMULATOR_HOST: `127.0.0.1:${firestorePort}`,
    FUNCTIONS_EMULATOR_HOST: `127.0.0.1:${functionsPort}`,
    GCLOUD_PROJECT: 'rands-functions-test',
    GOOGLE_CLOUD_PROJECT: 'rands-functions-test',
    PATH: existsSync(path.join(homebrewJava, 'bin/java'))
      ? `${path.join(homebrewJava, 'bin')}${path.delimiter}${process.env.PATH || ''}`
      : process.env.PATH,
  };
  if (existsSync(path.join(javaHome, 'bin/java'))) env.JAVA_HOME = javaHome;
  // Spawn the CLI's JS entrypoint with the running Node binary, NOT the node_modules/.bin
  // shim: Node refuses to spawn a .cmd without `shell: true` (CVE-2024-27980), which made
  // every emulator command fail with EINVAL on Windows.
  const firebase = path.join(root, 'node_modules', 'firebase-tools', 'lib', 'bin', 'firebase.js');
  const child = spawn(
    process.execPath,
    [
      firebase,
      'emulators:exec',
      '--config',
      configPath,
      '--only',
      'auth,firestore,functions',
      '--project',
      'rands-functions-test',
      `node --test --test-concurrency=1 ${[...(stripeOnly ? [] : otherTests), stripeTests].join(' ')}`,
    ],
    { cwd: root, env, stdio: 'inherit' },
  );
  try {
    process.exitCode = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code, signal) => resolve(code ?? (signal ? 1 : 0)));
    });
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
};

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
