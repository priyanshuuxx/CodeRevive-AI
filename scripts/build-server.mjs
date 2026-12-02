import { spawnSync } from 'node:child_process';
import { cpSync, rmSync } from 'node:fs';
rmSync('build-server', { recursive: true, force: true });
const result = spawnSync(process.execPath, ['node_modules/typescript/bin/tsc', '-p', 'tsconfig.production.json'], { stdio: 'inherit' });
if (result.status !== 0) process.exit(result.status ?? 1);
cpSync('server/assets', 'build-server/server/assets', { recursive: true });
