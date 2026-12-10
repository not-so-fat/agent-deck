'use strict';
/**
 * Mandatory read-observation for NOT-801 D2 Node children.
 *
 * The D2 acceptance test must prove the outer operator HOME is left
 * *unread*, not just unchanged — and `chmod 000` proves nothing for
 * privileged runners or readers that swallow EACCES, while strace is
 * unavailable wherever ptrace is blocked (NOT-801 repair round 3). This
 * hook is the mandatory layer that always runs: loaded via
 * `NODE_OPTIONS=--require` into every D2 child (and, through env
 * inheritance, into any Node grandchildren they spawn), it records every
 * `fs` path argument under `D2_FS_TRACE_ROOT` to `D2_FS_TRACE_LOG`.
 *
 * Plain CJS so `--require` loads it before either module system starts;
 * the patched builtin is shared with ESM `import fs from 'node:fs'` too.
 * A no-op unless both env vars are set, and defensive throughout: the
 * hook must never break the child it observes. The parent pre-creates
 * the log and requires the `#hook-loaded` marker, so a child that never
 * loaded the hook fails loudly instead of passing unverified.
 */

const fs = require('node:fs');
const path = require('node:path');

const rootRaw = process.env.D2_FS_TRACE_ROOT;
const logFile = process.env.D2_FS_TRACE_LOG;

if (rootRaw && logFile) {
  const append = fs.appendFileSync;
  const root = rootRaw.replace(/\/+$/, '') || '/';
  const prefix = root === '/' ? '/' : root + path.sep;

  function pathOf(value) {
    if (typeof value === 'string') {
      return value;
    }
    if (typeof Buffer !== 'undefined' && Buffer.isBuffer(value)) {
      try {
        return value.toString();
      } catch {
        return '';
      }
    }
    try {
      if (value && typeof value === 'object' && typeof value.href === 'string') {
        return require('node:url').fileURLToPath(value);
      }
    } catch {
      // Not a file URL — not a watched path.
    }
    return '';
  }

  function isWatched(candidate) {
    if (!candidate) {
      return false;
    }
    if (candidate === root || candidate.startsWith(prefix)) {
      return true;
    }
    if (candidate.startsWith('file://')) {
      try {
        const filePath = require('node:url').fileURLToPath(candidate);
        return filePath === root || filePath.startsWith(prefix);
      } catch {
        return false;
      }
    }
    return false;
  }

  function record(method, firstArg) {
    let candidate = '';
    try {
      candidate = pathOf(firstArg);
    } catch {
      return;
    }
    if (!isWatched(candidate)) {
      return;
    }
    if (candidate.startsWith('file://')) {
      try {
        candidate = require('node:url').fileURLToPath(candidate);
      } catch {
        return;
      }
    }
    try {
      append.call(fs, logFile, `${method}\t${candidate}\n`);
    } catch {
      // The log is the parent's to check; never break the child over it.
    }
  }

  function patch(target, names) {
    for (const name of names) {
      let original;
      try {
        original = target[name];
      } catch {
        continue;
      }
      if (typeof original !== 'function') {
        continue;
      }
      try {
        target[name] = function tracedFsEntry(firstArg, ...rest) {
          record(name, firstArg);
          return original.call(this, firstArg, ...rest);
        };
      } catch {
        // A frozen export stays unpatched; strace still covers it.
      }
    }
  }

  patch(fs, [
    'accessSync',
    'appendFileSync',
    'copyFileSync',
    'cpSync',
    'createReadStream',
    'createWriteStream',
    'existsSync',
    'lstatSync',
    'openSync',
    'opendirSync',
    'readdirSync',
    'readFileSync',
    'readlinkSync',
    'realpathSync',
    'statSync',
    'statfsSync',
    'watch',
    'watchFile',
    'access',
    'appendFile',
    'copyFile',
    'cp',
    'lstat',
    'open',
    'opendir',
    'readdir',
    'readFile',
    'readlink',
    'realpath',
    'stat',
    'statfs',
    'unwatchFile',
    'writeFile',
    'writeFileSync',
  ]);
  try {
    if (fs.realpathSync && typeof fs.realpathSync.native === 'function') {
      const native = fs.realpathSync.native;
      fs.realpathSync.native = function tracedRealpathNative(firstArg, ...rest) {
        record('realpathSync.native', firstArg);
        return native.call(this, firstArg, ...rest);
      };
    }
  } catch {
    // Covered above by the plain realpathSync patch.
  }
  try {
    if (fs.promises && typeof fs.promises === 'object') {
      patch(fs.promises, [
        'access',
        'appendFile',
        'copyFile',
        'cp',
        'lstat',
        'open',
        'opendir',
        'readdir',
        'readFile',
        'readlink',
        'realpath',
        'stat',
        'statfs',
        'watch',
        'writeFile',
      ]);
    }
  } catch {
    // Sync layer still applies.
  }

  try {
    append.call(fs, logFile, `#hook-loaded pid=${process.pid}\n`);
  } catch {
    // The parent requires this marker and fails loudly without it.
  }
}
