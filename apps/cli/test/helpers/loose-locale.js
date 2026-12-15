'use strict'

const { spawnSync } = require('node:child_process')

// Bash ranges follow the locale: under glibc's en_US.UTF-8 and pt_BR.UTF-8,
// [0-9] also matches digits of other scripts, while C.UTF-8 (the CI default)
// does not. Tests of the deploy scripts force the first locale here that
// shows it; undefined when none does.
const looseLocale = ['en_US.UTF-8', 'pt_BR.UTF-8'].find((l) =>
  spawnSync('bash', ['-c', '[[ ١ =~ ^[0-9]$ ]]'], { env: { ...process.env, LC_ALL: l } }).status === 0)

module.exports = { looseLocale }
