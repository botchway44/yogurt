import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { llmDirFor, resolveLlmDir, sharedLlmRoot } from '../src/main/modelFolders'

const HF = 'https://huggingface.co/google/gemma-4-26B-A4B-it-qat-q4_0-gguf/resolve/abc/gemma-4-26B_q4_0-it.gguf'
const FILE = 'gemma-4-26B_q4_0-it.gguf'
const SHA = 'a'.repeat(64)
const dirs: string[] = []
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'yogurt-folders-')); dirs.push(d); return d }
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })
const put = (dir: string, sha = SHA) => { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, FILE), 'x'); writeFileSync(join(dir, FILE + '.ok'), sha) }

describe('shared notes-model folder', () => {
  it('is LM Studio’s models folder', () => {
    expect(sharedLlmRoot('/Users/me')).toBe('/Users/me/.lmstudio/models')
  })

  it('names a model’s folder <publisher>/<model> from its Hugging Face address', () => {
    expect(llmDirFor('/r', HF)).toBe('/r/google/gemma-4-26B-A4B-it-qat-q4_0-gguf')
  })

  it('falls back to the root for any other address, and never lets a path escape', () => {
    expect(llmDirFor('/r', 'https://example.com/a/b/c.gguf')).toBe('/r')
    for (const sneaky of ['https://huggingface.co/../x/resolve/main/c.gguf', 'https://huggingface.co/%2e%2e/%2e%2e/etc/resolve/c.gguf', 'https://huggingface.co/a%2f..%2f..%2fb/m/resolve/c.gguf']) {
      expect(llmDirFor('/r', sneaky).startsWith('/r')).toBe(true)
      expect(llmDirFor('/r', sneaky)).not.toContain('..')
    }
    expect(llmDirFor('/r', 'not an address')).toBe('/r')
  })
})

describe('resolveLlmDir', () => {
  it('without a shared folder keeps the old folder', () => {
    expect(resolveLlmDir({ root: undefined, legacy: '/old', url: HF })).toBe('/old')
  })

  it('uses the shared copy when it is there and verified', () => {
    const root = tmp(), legacy = tmp()
    put(join(root, 'google', 'gemma-4-26B-A4B-it-qat-q4_0-gguf'))
    expect(resolveLlmDir({ root, legacy, url: HF, sha256: SHA })).toBe(join(root, 'google', 'gemma-4-26B-A4B-it-qat-q4_0-gguf'))
  })

  it('keeps using a real copy an earlier Yogurt left in its own folder', () => {
    const root = tmp(), legacy = tmp()
    put(legacy)
    expect(resolveLlmDir({ root, legacy, url: HF, sha256: SHA })).toBe(legacy)
  })

  it('downloads into the shared folder when the model is nowhere', () => {
    const root = tmp(), legacy = tmp()
    expect(resolveLlmDir({ root, legacy, url: HF, sha256: SHA })).toBe(join(root, 'google', 'gemma-4-26B-A4B-it-qat-q4_0-gguf'))
  })

  it('does not trust a copy whose hash differs', () => {
    const root = tmp(), legacy = tmp()
    put(join(root, 'google', 'gemma-4-26B-A4B-it-qat-q4_0-gguf'), 'b'.repeat(64))
    put(legacy, 'c'.repeat(64))
    expect(resolveLlmDir({ root, legacy, url: HF, sha256: SHA })).toBe(join(root, 'google', 'gemma-4-26B-A4B-it-qat-q4_0-gguf'))
  })

  it('a link in the old folder to the shared copy resolves to the shared copy', () => {
    const root = tmp(), legacy = tmp()
    const shared = join(root, 'google', 'gemma-4-26B-A4B-it-qat-q4_0-gguf')
    put(shared)
    symlinkSync(join(shared, FILE), join(legacy, FILE)); symlinkSync(join(shared, FILE + '.ok'), join(legacy, FILE + '.ok'))
    expect(resolveLlmDir({ root, legacy, url: HF, sha256: SHA })).toBe(shared)
  })
})
