#!/usr/bin/env node
/**
 * Verify the installed plugin runtime can read Loomy 2.0.2's Electron
 * safeStorage credential. Prints only metadata, never the session token.
 */
import { resolve } from 'node:path'

const target = resolve(process.argv[2] ?? new URL('../lib/index.js', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/u, '$1'))
const plugin = await import(`file://${target.replace(/\\/gu, '/')}`)

if (typeof plugin.readLoomyCredential !== 'function') throw new Error('readLoomyCredential is not exported')
const credential = await plugin.readLoomyCredential().catch(error => {
  console.log(JSON.stringify({ ok: false, error: String(error) }))
  process.exitCode = 1
  return undefined
})
if (credential !== undefined) {
  console.log(JSON.stringify({
    ok: true,
    userId: credential.userId,
    baseUrl: credential.baseUrl ?? null,
    sessionLength: credential.session.length,
    sessionPrefix: credential.session.slice(0, 6),
  }, null, 2))
  if (credential.baseUrl !== undefined) {
    const response = await fetch(`${credential.baseUrl.replace(/\/+$/u, '')}/models`, {
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${credential.session}`,
      },
    })
    console.log(JSON.stringify({ modelsHttp: response.status }))
    if (!response.ok) {
      console.log((await response.text()).slice(0, 200))
      process.exitCode = 1
    }
  }
}
