import { DatabaseWorkflowStore } from '../../src/workflow'
import { checkWorkflowResume } from './workflow-resume'

const { ensureDatabaseConfigLoaded, initializeDbConfig, resetDatabaseConnection } = await import('@stacksjs/database')
await ensureDatabaseConfigLoaded()
initializeDbConfig({ app: { env: 'test' }, database: { default: 'sqlite', connections: { sqlite: { database: process.env.DB_DATABASE_PATH } }, queryLogging: { enabled: false } } })
await checkWorkflowResume(new DatabaseWorkflowStore())
resetDatabaseConnection()
console.log('workflow resume OK')
