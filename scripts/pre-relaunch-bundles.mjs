import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readBundles, repairBundles } from '../lib/bundle-guard.js'
import { disabledInLastRun, resyncConsent, defaultStatePath, defaultOperationsPath } from '../lib/consent-resync.js'
import { locateAppAsar } from '../lib/bundle-resolvable.js'

function parseArgs(argv) {
  const out = { profileDir: '', lastGoodPath: '', knownGoodPath: '', require: [], statePath: '', operationsPath: '', skipConsent: false }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--profile-dir') out.profileDir = argv[++i] ?? ''
    else if (arg.startsWith('--profile-dir=')) out.profileDir = arg.slice('--profile-dir='.length)
    else if (arg === '--last-good') out.lastGoodPath = argv[++i] ?? ''
    else if (arg.startsWith('--last-good=')) out.lastGoodPath = arg.slice('--last-good='.length)
    else if (arg === '--known-good') out.knownGoodPath = argv[++i] ?? ''
    else if (arg.startsWith('--known-good=')) out.knownGoodPath = arg.slice('--known-good='.length)
    else if (arg === '--require') out.require.push(argv[++i] ?? '')
    else if (arg.startsWith('--require=')) out.require.push(arg.slice('--require='.length))
    else if (arg === '--state') out.statePath = argv[++i] ?? ''
    else if (arg.startsWith('--state=')) out.statePath = arg.slice('--state='.length)
    else if (arg === '--operations') out.operationsPath = argv[++i] ?? ''
    else if (arg.startsWith('--operations=')) out.operationsPath = arg.slice('--operations='.length)
    else if (arg === '--asar') out.asarPath = argv[++i] ?? ''
    else if (arg.startsWith('--asar=')) out.asarPath = arg.slice('--asar='.length)
    else if (arg === '--policy') out.policyPath = argv[++i] ?? ''
    else if (arg.startsWith('--policy=')) out.policyPath = arg.slice('--policy='.length)
    else if (arg === '--skip-consent') out.skipConsent = true
    else if (arg === '--help' || arg === '-h') out.help = true
    else throw new Error(`unknown argument: ${arg}`)
  }
  return out
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    process.stdout.write('Usage: node scripts/pre-relaunch-bundles.mjs --profile-dir <dir> [--last-good <file>] [--known-good <file>] [--require <bundle>]... [--state <file>] [--operations <file>] [--skip-consent]\n')
    return
  }
  if (!args.profileDir) throw new Error('--profile-dir is required')
  let knownGood
  if (args.knownGoodPath) {
    const parsed = JSON.parse(await readFile(args.knownGoodPath, 'utf8'))
    if (!Array.isArray(parsed)) throw new Error('--known-good must contain a JSON array')
    knownGood = parsed
  }

  // Order matters: clear the stale consent first, otherwise the bundle list is
  // restored and then re-trimmed by ds-bot's next enforcement pass.
  const home = process.env.USERPROFILE ?? process.env.HOME ?? ''
  let consent = null
  if (!args.skipConsent && home) {
    const operationsPath = args.operationsPath || defaultOperationsPath(home)
    const statePath = args.statePath || defaultStatePath(home)
    const disabled = await disabledInLastRun(operationsPath)
    if (disabled.length > 0) {
      consent = await resyncConsent({ statePath, bundles: disabled })
    } else {
      consent = { cleared: [], absent: [], skipped: true }
    }
  }

  // DSH 自带 bundle 在 app.asar 归档内，普通 fs 看不到；不传 asarPath 就
  // 无法区分「宿主自带」和「装不上」，只能退化成全部保留（不清理孤儿）。
  const asarPath = args.asarPath || locateAppAsar()
  const result = await repairBundles({
    profileDir: resolve(args.profileDir),
    knownGood,
    lastGoodPath: args.lastGoodPath || undefined,
    asarPath,
    policyPath: args.policyPath || undefined,
  })
  const bundles = await readBundles(args.profileDir)
  const missingRequired = args.require.filter((name) => !bundles.includes(name))
  const output = { consent, asarPath: asarPath ?? null, ...result, required: args.require, missingRequired }
  process.stdout.write(`${JSON.stringify(output, null, 2)}\n`)
  if (result.current === 0 || result.verified === 0 || missingRequired.length > 0) process.exitCode = 1
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`pre-relaunch-bundles: ${error?.message ?? error}\n`)
    process.exitCode = 1
  })
}