// Packages with a flat wildcard export ship one entry for each runtime module.
export function publicModuleEntries(root: string): string[] {
  return Array.from(new Bun.Glob('*.ts').scanSync({ cwd: root, absolute: true }))
    .filter(file => !/\.(?:d|test|spec)\.ts$/.test(file))
    .sort()
}
