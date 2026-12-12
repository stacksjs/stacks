import type { TsLogsOptions } from '@stacksjs/ts-logs'
import * as p from '@stacksjs/path'

const config: TsLogsOptions = {
  verbose: false,
  level: 'debug',
  logDirectory: p.projectPath('storage/logs'),
}

export default config
