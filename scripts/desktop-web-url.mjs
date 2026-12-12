#!/usr/bin/env node
/** Read the Desktop Host's authenticated entry URL through its local inspector. */
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'

function parseArgs(argv) {
  const out = { inspectPort: '', baseUrl: '' }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--inspect-port') out.inspectPort = argv[++i] ?? ''
    else if (arg.startsWith('--inspect-port=')) out.inspectPort = arg.slice('--inspect-port='.length)
    else if (arg === '--base-url') out.baseUrl = argv[++i] ?? ''
    else if (arg.startsWith('--base-url=')) out.baseUrl = arg.slice('--base-url='.length)
    else if (arg === '--help' || arg === '-h') out.help = true
    else throw new Error(`unknown argument: ${arg}`)
  }
  return out
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    process.stdout.write('Usage: node scripts/desktop-web-url.mjs --inspect-port <port> [--base-url http://127.0.0.1:<port>/]\n')
    return
  }
  const port = Number(args.inspectPort)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('--inspect-port is required')
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(5000) })).json()
  const target = targets.find((item) => item.type === 'page' && item.webSocketDebuggerUrl)
  if (!target) throw new Error('inspector has no page target')
  const ws = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('inspector websocket open timeout')), 5000)
    ws.addEventListener('open', () => { clearTimeout(timer); resolve() }, { once: true })
    ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('inspector websocket error')) }, { once: true })
  })
  let nextId = 0
  const pending = new Map()
  ws.addEventListener('message', (event) => {
    const message = JSON.parse(String(event.data))
    if (message.id === undefined || !pending.has(message.id)) return
    const entry = pending.get(message.id)
    pending.delete(message.id)
    if (message.error) entry.reject(new Error(JSON.stringify(message.error)))
    else entry.resolve(message.result)
  })
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++nextId
    pending.set(id, { resolve, reject })
    ws.send(JSON.stringify({ id, method, params }))
  })
  try {
    const document = await send('DOM.getDocument', { depth: -1, pierce: true })
    let fiber = null
    const walk = (node) => {
      if (fiber) return
      if (node.nodeName === 'FIBER') { fiber = node; return }
      for (const child of node.children ?? []) walk(child)
    }
    walk(document.root)
    if (!fiber) throw new Error('inspector Cordis tree has no fiber')
    const resolved = await send('DOM.resolveNode', { nodeId: fiber.nodeId })
    const objectId = resolved.object?.objectId
    if (!objectId) throw new Error('cannot resolve Cordis fiber')
    const baseLiteral = JSON.stringify(args.baseUrl)
    const expression = `function(){const web=this.ctx.get('webServer');const base=${baseLiteral}||(web?web.protocol+'//127.0.0.1:'+web.port+'/':'');if(!base)throw new Error('webServer is unavailable');const entries=[];this.ctx.emit('webserver/entry-url',base,entries);const row=entries.find((item)=>typeof item.url==='string'&&item.url);if(!row)throw new Error('no authenticated entry URL');return {base,url:row.url}}`
    const result = await send('Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: expression,
      returnByValue: true,
    })
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? 'entry URL evaluation failed')
    process.stdout.write(`${JSON.stringify(result.result.value, null, 2)}\n`)
  } finally {
    ws.close()
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`desktop-web-url: ${error?.message ?? error}\n`)
    process.exitCode = 1
  })
}
