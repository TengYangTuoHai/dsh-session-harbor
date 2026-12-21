/** Upgrade the remote DSH CLI to the local DSH version over an SSH login shell. */

const DSH_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
export const DSH_UPGRADE_COMPLETE = 'session-harbor: DSH upgrade complete';

/**
 * @param {unknown} version - the local DSH release version.
 * @returns {string} the validated version.
 */
export function normalizeDshVersion(version) {
  if (typeof version !== 'string' || !DSH_VERSION.test(version)) {
    throw new TypeError('A valid local DSH version is required to upgrade a remote DSH.');
  }
  return version;
}

export function parseDshVersion(output) {
  if (typeof output !== 'string') return null;
  const match = /(?:^|[^\w.-])(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?=$|[^\w.-])/.exec(output);
  return match ? match[1] : null;
}

function shellPath(value) {
  if (value === '~') return '"$HOME"';
  if (value.startsWith('~/')) return `"$HOME"/${quote(value.slice(2))}`;
  return quote(value);
}

function dshExecutable(dshPath) {
  const value = typeof dshPath === 'string' && dshPath ? dshPath : 'dsh';
  return `dsh_bin=${shellPath(value)}`;
}

/**
 * Build the remote POSIX login-shell script that upgrades the global DSH CLI.
 * The script prefers the login shell's npm, then the npm installed with the nvm
 * runtime that frequently owns dsh (with that runtime's node first on PATH so
 * npm uses its own prefix), and verifies the resulting dsh --version.
 * @param {string} version - the local DSH release version to install.
 * @param {string} [dshPath] - the remote DSH executable from the saved target.
 * @returns {string} the shell script.
 */
export function dshUpgradeScript(version, dshPath = 'dsh') {
  const wanted = normalizeDshVersion(version);
  return [
    'set -eu',
    `wanted='${wanted}'`,
    dshExecutable(dshPath),
    'if ! command -v "$dsh_bin" >/dev/null 2>&1 && [ ! -x "$dsh_bin" ]; then',
    "  echo 'session-harbor: dsh was not found in the login shell PATH.' >&2",
    '  exit 127',
    'fi',
    'current=$("$dsh_bin" --version 2>/dev/null || true)',
    'if [ "$current" = "$wanted" ]; then',
    '  echo "session-harbor: DSH is already $wanted"',
    "  echo 'session-harbor: DSH upgrade complete'",
    '  exit 0',
    'fi',
    'attempt() {',
    '  npm_bin=$1',
    '  if [ ! -x "$npm_bin" ]; then return 1; fi',
    '  npm_dir=${npm_bin%/*}',
    '  echo "session-harbor: installing @deepseek-ai/dsh@$wanted with $npm_bin"',
    '  if PATH="$npm_dir:$PATH" "$npm_bin" install -g "@deepseek-ai/dsh@$wanted" --no-audit --no-fund; then',
    '    now=$("$dsh_bin" --version 2>/dev/null || true)',
    '    if [ "$now" = "$wanted" ]; then return 0; fi',
    '    echo "session-harbor: npm finished but dsh reports $now" >&2',
    '  fi',
    '  return 1',
    '}',
    'npm_bin=$(command -v npm 2>/dev/null || true)',
    "if [ -n \"$npm_bin\" ] && attempt \"$npm_bin\"; then echo 'session-harbor: DSH upgrade complete'; exit 0; fi",
    'for npm_bin in "$HOME"/.nvm/versions/node/*/bin/npm; do',
    "  if [ -x \"$npm_bin\" ] && attempt \"$npm_bin\"; then echo 'session-harbor: DSH upgrade complete'; exit 0; fi",
    'done',
    'echo "session-harbor: could not upgrade DSH to $wanted" >&2',
    'exit 1',
  ].join('\n') + '\n';
}

/**
 * Build the remote login-shell script that prints the installed DSH version.
 * @param {string} [dshPath] - the remote DSH executable from the saved target.
 * @returns {string} the shell script.
 */
export function dshVersionScript(dshPath = 'dsh') {
  return [
    'set -eu',
    dshExecutable(dshPath),
    'if ! command -v "$dsh_bin" >/dev/null 2>&1 && [ ! -x "$dsh_bin" ]; then',
    "  echo 'session-harbor: dsh was not found in the login shell PATH.' >&2",
    '  exit 127',
    'fi',
    '"$dsh_bin" --version',
  ].join('\n') + '\n';
}

function quote(value) {
  return "'" + String(value).replace(/'/g, "'\"'\"'") + "'";
}

/**
 * @param {string} version - the local DSH release version to install.
 * @param {string} [dshPath] - the remote DSH executable from the saved target.
 * @returns {string} the remote command argument answered by ssh.
 */
export function dshUpgradeCommand(version, dshPath = 'dsh') {
  return '"${SHELL:-/bin/sh}" -lc ' + quote(dshUpgradeScript(version, dshPath));
}

/**
 * @param {string} [dshPath] - the remote DSH executable from the saved target.
 * @returns {string} the remote command argument answering the DSH version.
 */
export function dshVersionCommand(dshPath = 'dsh') {
  return '"${SHELL:-/bin/sh}" -lc ' + quote(dshVersionScript(dshPath));
}
