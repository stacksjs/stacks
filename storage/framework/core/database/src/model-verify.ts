/**
 * Model-to-migration verification gate (`buddy migrate:verify-models`).
 * Ensures every migration file is generator-owned (no stray hand-written DDL)
 * and every declared app model table is represented in the generated corpus.
 */
import type { AnyNode, Program } from 'acorn'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse } from 'acorn'
import { extractUpSql, splitSqlStatements } from './rollback'
import { isGeneratedMigration } from './generated-migration-marker'
import { isGeneratedTypeScriptMigration } from './ts-model-emitter'
import { isMigrationFile, isTypeScriptMigrationFile } from './ts-migrations'

const identifier = /(?:"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]+\]|[\w$]+)/.source
const table = `(?:${identifier}\\s*\\.\\s*)?(${identifier})(?=\\s|\\(|$)`
const createTable = new RegExp(String.raw`^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?${table}`, 'i')
const dropTable = new RegExp(String.raw`^DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?${table}`, 'i')
const renameTable = new RegExp(String.raw`^ALTER\s+TABLE\s+${table}\s+RENAME\s+TO\s+${table}`, 'i')

function unquote(token: string): string {
  if (/^["`\[]/.test(token))
    return token.slice(1, -1).replaceAll(token[0]!.repeat(2), token[0]!).toLowerCase()

  return token.toLowerCase()
}

function applySqlTables(source: string, tables: Set<string>): void {
  for (const sql of splitSqlStatements(extractUpSql(source))) {
    const created = createTable.exec(sql)
    const dropped = dropTable.exec(sql)
    const renamed = renameTable.exec(sql)
    if (created)
      tables.add(unquote(created[1]!))
    else if (dropped)
      tables.delete(unquote(dropped[1]!))
    else if (renamed && tables.delete(unquote(renamed[1]!)))
      tables.add(unquote(renamed[2]!))
  }
}

// The emitter writes the JS subset of TypeScript. Inspect only direct calls
// in forward statements. Never import a migration to determine its ownership.
export function applySchemaTables(source: string, tables: Set<string>): void {
  let program: Program

  try {
    program = parse(source, { ecmaVersion: 'latest', sourceType: 'module' })
  }
  catch {
    // Unknown syntax cannot prove coverage.
    return
  }

  function inspect(node: AnyNode): void {
    if (node.type === 'BlockStatement')
      node.body.forEach(inspect)
    else if (node.type === 'ExpressionStatement')
      inspect(node.expression)
    else if (node.type === 'AwaitExpression')
      inspect(node.argument)
    else if (node.type === 'CallExpression') {
      const { callee, arguments: args } = node

      if (callee.type !== 'MemberExpression' || callee.computed || callee.object.type !== 'Identifier'
        || !['Schema', 'schema'].includes(callee.object.name) || callee.property.type !== 'Identifier')
        return

      const [first, second] = args
      if (first?.type !== 'Literal' || typeof first.value !== 'string')
        return

      const name = first.value.toLowerCase()
      const method = callee.property.name
      if (method === 'create' || method === 'createIfNotExists')
        tables.add(name)
      else if (method === 'drop' || method === 'dropIfExists')
        tables.delete(name)
      else if (method === 'rename' && second?.type === 'Literal' && typeof second.value === 'string' && tables.delete(name))
        tables.add(second.value.toLowerCase())
    }
  }

  for (const statement of program.body) {
    if (statement.type === 'ExportDefaultDeclaration' || statement.type === 'ExportNamedDeclaration') {
      const handler = statement.declaration
      if (statement.type === 'ExportNamedDeclaration' && !(handler?.type === 'FunctionDeclaration' && handler.id?.name === 'up'))
        continue

      if (handler?.type === 'ArrowFunctionExpression' || handler?.type === 'FunctionExpression' || handler?.type === 'FunctionDeclaration')
        inspect(handler.body)
    }
    else if (statement.type === 'ExpressionStatement')
      inspect(statement)
  }
}

export interface ModelMigrationVerificationReport {
  ok: boolean
  checkedFiles: number
  handWrittenFiles: string[]
  missingTables: string[]
}

export function verifyModelDrivenMigrationCorpus(options: {
  migrationsDir: string
  expectedTables: string[]
}): ModelMigrationVerificationReport {

  const handWrittenFiles: string[] = []
  const discoveredTables = new Set<string>()
  let checkedFiles = 0

  if (existsSync(options.migrationsDir)) {
    const entries = readdirSync(options.migrationsDir).filter(isMigrationFile).sort()

    for (const file of entries) {
      checkedFiles++
      const content = readFileSync(join(options.migrationsDir, file), 'utf8')
      const generated = isTypeScriptMigrationFile(file)
        ? isGeneratedTypeScriptMigration(content)
        : (content.trimStart().startsWith('-- qb:generated') || isGeneratedMigration(options.migrationsDir, file))

      if (!generated) {
        handWrittenFiles.push(file)
      }

      if (isTypeScriptMigrationFile(file))
        applySchemaTables(content, discoveredTables)
      else
        applySqlTables(content, discoveredTables)
    }
  }

  const missingTables = options.expectedTables
    .map(t => t.toLowerCase())
    .filter(t => !discoveredTables.has(t))

  return {
    ok: handWrittenFiles.length === 0 && missingTables.length === 0 && checkedFiles > 0,
    checkedFiles,
    handWrittenFiles,
    missingTables,
  }
}
