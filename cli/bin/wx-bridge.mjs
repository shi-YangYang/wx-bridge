#!/usr/bin/env node
import { run } from '../src/commands.mjs';

run(process.argv.slice(2)).then(
  (code) => {
    if (typeof code === 'number') process.exitCode = code;
  },
  (error) => {
    process.stderr.write(`错误：${error?.message || error}\n`);
    process.exitCode = 1;
  },
);
