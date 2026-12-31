import process from 'node:process'

const scripts = process.argv.slice(2)

if (!scripts.length) {
  console.error('Usage: bun scripts/run-parallel.ts <script1> <script2> ...')
  process.exit(1)
}

const results = await Promise.all(scripts.map(async (script) => {
  const started = performance.now()
  const child = Bun.spawn([process.execPath, 'run', script], {
    cwd: process.cwd(),
    stdout: 'pipe',
    stderr: 'pipe',
    env: process.env,
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  const seconds = ((performance.now() - started) / 1000).toFixed(1)
  return { script, code, stdout, stderr, seconds }
}))

let failed = false

for (const res of results) {
  console.log(`::group::${res.script} (${res.code === 0 ? 'ok' : `exit ${res.code}`}, ${res.seconds}s)`)
  if (res.stdout) process.stdout.write(res.stdout)
  if (res.stderr) process.stderr.write(res.stderr)
  console.log('::endgroup::')
  if (res.code !== 0) failed = true
}

if (failed) process.exit(1)
