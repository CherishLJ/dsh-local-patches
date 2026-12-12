/**
 * Apply or revoke the versioned DSH compatibility exemptions shipped with
 * local-patches. The file format is DSH's own profile-local compatibility.json.
 */
import { readFile, writeFile, mkdir, rename, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const DEFAULT_MANIFEST = fileURLToPath(new URL('../compat/dsh-0.3.0-rc.1.json', import.meta.url))

function assertRecord(value, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be a JSON object`)
  }
}

export function mergeCompatibility(existing, manifest, { revoke = false } = {}) {
  assertRecord(existing, 'compatibility.json')
  assertRecord(manifest, 'compatibility manifest')
  if (typeof manifest.runtime !== 'string' || manifest.runtime === '') {
    throw new Error('compatibility manifest runtime must be a non-empty string')
  }
  assertRecord(manifest.exemptions, 'compatibility manifest exemptions')
  const next = structuredClone(existing)
  for (const [key, versions] of Object.entries(manifest.exemptions)) {
    if (!Array.isArray(versions) || versions.some((version) => typeof version !== 'string' || version === '')) {
      throw new Error(`compatibility manifest ${key} must list non-empty runtime versions`)
    }
    const current = Array.isArray(next[key]) ? next[key].slice() : []
    if (revoke) {
      const kept = current.filter((version) => !versions.includes(version))
      if (kept.length > 0) next[key] = kept
      else delete next[key]
    } else {
      next[key] = [...new Set([...current, ...versions])]
    }
  }
  return next
}

export async function applyCompatibility({
  profileDir,
  manifestPath = DEFAULT_MANIFEST,
  dryRun = false,
  revoke = false,
} = {}) {
  if (!profileDir) throw new Error('profileDir is required')
  const dir = resolve(profileDir)
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  const file = join(dir, 'compatibility.json')
  let before = {}
  try {
    before = JSON.parse(await readFile(file, 'utf8'))
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  assertRecord(before, file)
  const after = mergeCompatibility(before, manifest, { revoke })
  const changed = JSON.stringify(before) !== JSON.stringify(after)
  if (changed && !dryRun) {
    await mkdir(dirname(file), { recursive: true })
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
    await writeFile(tmp, `${JSON.stringify(after, null, 2)}\n`, 'utf8')
    try {
      await rename(tmp, file)
    } catch (error) {
      if (error?.code !== 'EEXIST' && error?.code !== 'EPERM' && error?.code !== 'ENOTEMPTY') throw error
      await rm(file, { force: true }).catch(() => {})
      await rename(tmp, file)
    }
  }
  return { file, changed, dryRun, revoke, before, after }
}

async function main() {
  const args = process.argv.slice(2)
  let profileDir = ''
  let dryRun = false
  let revoke = false
  let check = false
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--profile-dir') profileDir = args[++i] ?? ''
    else if (arg.startsWith('--profile-dir=')) profileDir = arg.slice('--profile-dir='.length)
    else if (arg === '--dry-run') dryRun = true
    else if (arg === '--revoke') revoke = true
    else if (arg === '--check') check = true
    else if (arg === '--help' || arg === '-h') {
      process.stdout.write('Usage: node scripts/manage-compat.mjs --profile-dir <dir> [--dry-run] [--revoke] [--check]\n')
      return
    } else throw new Error(`unknown argument: ${arg}`)
  }
  if (!profileDir) throw new Error('--profile-dir is required')
  const result = await applyCompatibility({ profileDir, dryRun, revoke })
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  if (check && result.changed) process.exitCode = 1
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`local-patches compat: ${error?.message ?? error}\n`)
    process.exitCode = 1
  })
}
