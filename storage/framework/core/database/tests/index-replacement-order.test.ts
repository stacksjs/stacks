import { describe, expect, it } from 'bun:test'
import { groupGeneratedStatements } from '../src/migrations'

/**
 * A replaced index is created before the old one is dropped.
 *
 * The diff emits a table's index drops first, and the catch-all file they
 * land in is numbered before the per-index create files. On MySQL that order
 * fails whenever a foreign key is using the old index: "Cannot drop index
 * 'issue_labels_issue_index': needed in a foreign key constraint". Creating
 * the replacement first gives the foreign key another index to use, and costs
 * every other dialect nothing.
 */
describe('replacing an index', () => {
  const plan = {
    dialect: 'mysql',
    tables: [{
      table: 'issue_labels',
      columns: [{ name: 'issue_id' }, { name: 'label_id' }],
      indexes: [{ name: 'issue_labels_issue_index', columns: ['issue_id', 'label_id'] }],
    }],
  } as any

  const labelsOf = (groups: Array<{ label: string }>) => groups.map(group => group.label)
  // Where a statement runs: files in order, statements in order within each.
  const position = (groups: Array<{ statements: string[] }>, fragment: string) =>
    groups.flatMap(group => group.statements).findIndex(statement => statement.includes(fragment))

  it('drops the old index after its replacement exists (MySQL)', () => {
    const groups = groupGeneratedStatements([
      'DROP INDEX `issue_labels_issue_index` ON `issue_labels`;',
      'ALTER TABLE `access_token_permissions` MODIFY COLUMN `scope` ENUM(\'a\', \'b\') NOT NULL;',
      'CREATE UNIQUE INDEX `issue_labels_issue_label_unique` ON `issue_labels` (`issue_id`, `label_id`);',
    ], plan)

    expect(position(groups, 'CREATE UNIQUE INDEX')).toBeLessThan(position(groups, 'DROP INDEX'))
    // Its own file, not the catch-all, which is numbered by its first statement.
    expect(labelsOf(groups)).toEqual([
      'auto-misc',
      'create-issue_labels_issue_label_unique-index-in-issue_labels',
      'drop-issue_labels_issue_index-index-in-issue_labels',
    ])
  })

  it('drops the old index after its replacement exists (Postgres)', () => {
    const groups = groupGeneratedStatements([
      'DROP INDEX IF EXISTS "issue_labels_issue_index";',
      'CREATE UNIQUE INDEX IF NOT EXISTS "issue_labels_issue_label_unique" ON "issue_labels" ("issue_id", "label_id");',
    ], { ...plan, dialect: 'postgres' })

    expect(position(groups, 'CREATE UNIQUE INDEX')).toBeLessThan(position(groups, 'DROP INDEX'))
  })

  it('still drops first when the new index reuses the name', () => {
    const groups = groupGeneratedStatements([
      'DROP INDEX `issue_labels_issue_index` ON `issue_labels`;',
      'CREATE UNIQUE INDEX `issue_labels_issue_index` ON `issue_labels` (`issue_id`, `label_id`);',
    ], plan)

    expect(position(groups, 'DROP INDEX')).toBeLessThan(position(groups, 'CREATE UNIQUE INDEX'))
  })

  it('still drops first when a column the index covers is dropped or changed', () => {
    for (const change of [
      'ALTER TABLE `issue_labels` DROP COLUMN `label_id`;',
      'ALTER TABLE `issue_labels` MODIFY COLUMN `label_id` TEXT;',
    ]) {
      const statements = [
        'DROP INDEX `issue_labels_issue_index` ON `issue_labels`;',
        change,
        'CREATE INDEX `issue_labels_issue_only` ON `issue_labels` (`issue_id`);',
      ]
      const groups = groupGeneratedStatements(statements, plan)
      expect(position(groups, 'DROP INDEX')).toBeLessThan(position(groups, change.slice(0, 40)))
    }
  })

  it('leaves a drop with no replacement on its table where it was', () => {
    const groups = groupGeneratedStatements([
      'DROP INDEX `issue_labels_issue_index` ON `issue_labels`;',
      'CREATE INDEX `issues_state_index` ON `issues` (`state`);',
    ], plan)

    expect(position(groups, 'DROP INDEX')).toBe(0)
  })
})
