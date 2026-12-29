import { execSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

const COMPOSE_FILE = path.resolve(__dirname, 'docker-compose-test.yml');

const SERVICES = ['neutrino'];

function readRunDir(): string {
  const runDir = process.env.RUN_DIR;
  if (runDir && fs.existsSync(runDir)) return runDir;

  // Fall back to reading the meta file written during setup
  const metaPath = runDir ? path.join(runDir, '.run_meta.json') : null;
  if (metaPath && fs.existsSync(metaPath)) {
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
    return meta.runDir as string;
  }

  throw new Error('Cannot determine RUN_DIR in teardown');
}

function saveServiceLogs(runDir: string): void {
  console.log('Saving service logs...');
  for (const svc of SERVICES) {
    // Not `${svc}.log`: that is the service's own log, written into this directory by the
    // container's user, and on Linux the runner may not write to it.
    const logFile = path.join(runDir, 'service-logs', `${svc}.docker.log`);
    try {
      execSync(
        `docker compose -f "${COMPOSE_FILE}" logs --no-color "${svc}" > "${logFile}" 2>&1`,
        { env: { ...process.env }, shell: '/bin/bash' },
      );
    } catch (err) {
      // Non-fatal: service may not have started
      console.warn(`Teardown: could not save the logs of ${svc}:`, err);
    }
  }
}

function snapshotDatabases(runDir: string): void {
  console.log('Snapshotting databases...');
  const dataDir = path.join(runDir, 'data');
  const dbDir = path.join(runDir, 'databases');

  if (!fs.existsSync(dataDir)) return;

  for (const file of fs.readdirSync(dataDir)) {
    if (!file.endsWith('.db')) continue;
    const src = path.join(dataDir, file);
    const dest = path.join(dbDir, file);
    try {
      fs.copyFileSync(src, dest);
    } catch {
      // Non-fatal
    }
  }
}

export default async function globalTeardown(): Promise<void> {
  let runDir: string;
  try {
    runDir = readRunDir();
  } catch (err) {
    console.error('Teardown: could not determine RUN_DIR:', err);
    runDir = '';
  }

  if (runDir) {
    saveServiceLogs(runDir);
    snapshotDatabases(runDir);
  }

  console.log('Stopping Docker stack...');
  try {
    execSync(`docker compose -f "${COMPOSE_FILE}" down`, {
      stdio: 'inherit',
      env: { ...process.env },
    });
  } catch (err) {
    console.error('Failed to stop Docker stack:', err);
  }

  if (runDir) {
    console.log(`\nArtifacts saved to: ${runDir}`);
  }
}
