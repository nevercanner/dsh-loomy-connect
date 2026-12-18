/**
 * Read a credential Loomy 2.0.2 protects with Electron safeStorage.
 *
 * On Windows Loomy 2.0.2 no longer writes the old `auth-session.json` sidecar.
 * Its official-model credential lives in `session.enc`, encrypted with the
 * Chromium/Electron `os_crypt` key kept in the app's `Local State`. This module
 * only reverses that storage format; it never modifies Loomy's files or
 * contacts any service.
 *
 * Format learned from the installed Loomy build:
 * - `Local State` has `os_crypt.encrypted_key`, base64 of `DPAPI` + Windows
 *   DPAPI blob. Unprotecting the blob yields the 32-byte AES-GCM key.
 * - `Cache/official-models/session.enc` is `v10` + 12-byte nonce + AES-GCM
 *   ciphertext + 16-byte tag. Plaintext is JSON with a session-bearing
 *   `value` object, which also carries the official gateway `baseUrl`.
 */
import { execFileSync } from 'node:child_process'
import { createDecipheriv } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

export type SafeStorageCredential = {
  session: string
  baseUrl?: string
  userId?: string
}

type SafeStorageValue = Record<string, unknown> & { session?: unknown; baseUrl?: unknown }

const DPAPI_PREFIX = Buffer.from('DPAPI', 'ascii')
const V10_PREFIX = Buffer.from('v10', 'ascii')
const NONCE_LENGTH = 12
const TAG_LENGTH = 16

function decodeBase64(value: string): Buffer | undefined {
  try { return Buffer.from(value, 'base64') } catch { return undefined }
}

/** Minimal DPAPI shim, overridden in tests. */
export interface DpapiProvider { unprotect(buffer: Buffer): Buffer | Promise<Buffer> }

export function createWindowsDpapi(): DpapiProvider {
  return {
    unprotect(buffer) {
      const script = [
        'Add-Type -AssemblyName System.Security;',
        '$b=[Convert]::FromBase64String([Console]::In.ReadToEnd());',
        '$p=[System.Security.Cryptography.ProtectedData]::Unprotect(',
        '$b,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser);',
        '[Console]::Write([Convert]::ToBase64String($p))',
      ].join('')
      const result = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
        input: buffer.toString('base64'), encoding: 'utf8', timeout: 15_000, maxBuffer: 8 * 1024 * 1024,
      })
      return Buffer.from(result.trim(), 'base64')
    },
  }
}

function findString(record: Record<string, unknown>, names: readonly string[], depth = 0, forbidden: readonly string[] = []): string | undefined {
  if (depth > 5) return undefined
  for (const name of names) {
    if (forbidden.includes(name)) continue
    const value = record[name]
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  for (const [name, value] of Object.entries(record)) {
    if (forbidden.includes(name)) continue
    if (typeof value !== 'object' || value === null || Array.isArray(value)) continue
    const found = findString(value as Record<string, unknown>, names, depth + 1, forbidden)
    if (found !== undefined) return found
  }
  return undefined
}

/** Decrypt one `session.enc` buffer with the Windows `os_crypt` key. */
export function decryptLoomySafeStorage(payload: Buffer, key: Buffer, dpapi: DpapiProvider): Promise<SafeStorageCredential | undefined> {
  void dpapi
  if (payload.length < V10_PREFIX.length + NONCE_LENGTH + TAG_LENGTH + 1) return Promise.resolve(undefined)
  if (!payload.subarray(0, V10_PREFIX.length).equals(V10_PREFIX)) return Promise.resolve(undefined)
  if (key.length !== 32) return Promise.resolve(undefined)
  const nonce = payload.subarray(V10_PREFIX.length, V10_PREFIX.length + NONCE_LENGTH)
  const ciphertext = payload.subarray(V10_PREFIX.length + NONCE_LENGTH, payload.length - TAG_LENGTH)
  const tag = payload.subarray(payload.length - TAG_LENGTH)
  const decipher = createDecipheriv('aes-256-gcm', key, nonce)
  decipher.setAuthTag(tag)
  const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()])
  let document: unknown
  try { document = JSON.parse(plain.toString('utf8')) } catch { return Promise.resolve(undefined) }
  if (typeof document !== 'object' || document === null || Array.isArray(document)) return Promise.resolve(undefined)
  const value = findValue(document as Record<string, unknown>)
  if (value === undefined) return Promise.resolve(undefined)
  const session = findString(value, ['session', 'token', 'accessToken', 'access_token'], 0, ['baseUrl', 'base_url'])
  if (session === undefined) return Promise.resolve(undefined)
  const baseUrl = findString(value, ['baseUrl', 'base_url'])
  const userId = findString(document as Record<string, unknown>, ['userId', 'userid', 'userIdStr'], 1, ['session', 'token', 'accessToken', 'access_token'])
  return Promise.resolve({
    session,
    ...baseUrl === undefined ? {} : { baseUrl },
    ...userId === undefined ? {} : { userId },
  })
}

function findValue(document: Record<string, unknown>, depth = 0): SafeStorageValue | undefined {
  if (depth > 5) return undefined
  if (typeof document.value === 'object' && document.value !== null && !Array.isArray(document.value)) {
    return document.value as SafeStorageValue
  }
  for (const value of Object.values(document)) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) continue
    const found = findValue(value as Record<string, unknown>, depth + 1)
    if (found !== undefined) return found
  }
  return undefined
}

/** Resolve Loomy's Windows per-user data root. */
export function loomyUserDataDir(): string {
  return join(homedir(), '.loomy')
}

export async function readLoomySafeStorageCredential(root = loomyUserDataDir(), dpapi: DpapiProvider = createWindowsDpapi(), keyOverride?: Buffer): Promise<SafeStorageCredential | undefined> {
  const stateFile = join(root, 'Local State')
  const sessionFile = join(root, 'Cache', 'official-models', 'session.enc')
  const [stateText, payload] = await Promise.all([
    readFile(stateFile, 'utf8').catch(() => undefined),
    readFile(sessionFile).catch(() => undefined),
  ])
  if (stateText === undefined || payload === undefined) return undefined
  let state: unknown
  try { state = JSON.parse(stateText) } catch { return undefined }
  if (typeof state !== 'object' || state === null) return undefined
  const osCrypt = (state as Record<string, unknown>).os_crypt
  if (typeof osCrypt !== 'object' || osCrypt === null) return undefined
  const encryptedKey = (osCrypt as Record<string, unknown>).encrypted_key
  if (typeof encryptedKey !== 'string') return undefined
  const wrapped = decodeBase64(encryptedKey)
  if (wrapped === undefined || wrapped.length <= DPAPI_PREFIX.length || !wrapped.subarray(0, DPAPI_PREFIX.length).equals(DPAPI_PREFIX)) return undefined
  const key = keyOverride ?? await dpapi.unprotect(wrapped.subarray(DPAPI_PREFIX.length))
  return decryptLoomySafeStorage(payload, key, dpapi)
}
