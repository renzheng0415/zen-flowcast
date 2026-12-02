#!/usr/bin/env node
import { spawn } from 'node:child_process';
import path from 'node:path';

const executable = process.argv[2] || process.env.ZEN_FLOWCAST_BIN;
if (!executable || !path.isAbsolute(executable)) {
  console.error('Specify the absolute Zen FlowCast executable path.');
  process.exitCode = 2;
} else {
  const child = spawn(executable, ['cli', 'keepalive', 'check', '--json'], { stdio: 'inherit', shell: false, timeout: 120000 });
  child.on('error', (error) => { console.error(error.code); process.exitCode = 1; });
  child.on('exit', (code) => { process.exitCode = code ?? 1; });
}
