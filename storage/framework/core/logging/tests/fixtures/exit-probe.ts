import process from 'node:process'
import { log } from '../../src/index'

// Logs, then exits on the very next statement with nothing awaited, the way
// a command written as `log.error(...); process.exit(1)` does.
//   cold  - the first log calls of the process, logger not built yet
//   warm  - the logger already built by an earlier, awaited line
//   large - a line bigger than a pipe buffer, with stderr already touched
//           (which makes Bun's piped stderr nonblocking, as CLI setup does)
const mode = process.argv[2] ?? 'cold'

if (mode === 'warm')
  await log.info('warm-up line')

if (mode === 'large') {
  void process.stderr
  log.error(`large:${'x'.repeat(200_000)}:end`)
}
else {
  log.info('info line')
  log.warn('warn line')
  log.error('error line')
}

process.exit(1)
