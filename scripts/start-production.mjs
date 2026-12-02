import { spawn } from 'node:child_process';
const child = spawn(process.execPath, ['build-server/server/index.js'], { stdio: 'inherit', env: { ...process.env, NODE_ENV: 'production', PROJECT_ROOT: process.cwd() } });
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => child.kill(signal));
child.on('exit', code => process.exit(code ?? 1));
