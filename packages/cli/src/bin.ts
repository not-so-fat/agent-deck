#!/usr/bin/env node

import { runCli } from './index';
import { exitAfterFlush, guardBrokenPipes } from './flush-exit';

// NOT-1111: drain piped stdout/stderr before exiting so output larger than
// the pipe buffer is not dropped by process.exit, and a reader that closes
// early (EPIPE) ends the process quietly instead of crashing.
guardBrokenPipes();

runCli(process.argv)
  .then((code) => exitAfterFlush(code))
  .catch(async (error) => {
    console.error(error instanceof Error ? error.message : error);
    await exitAfterFlush(1);
  });
