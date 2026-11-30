import { existsSync, lstatSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileNameFor, isVerified } from './downloader'

/**
 * Notes models live where LM Studio keeps its own, ~/.lmstudio/models/<publisher>/<model>/<file>.gguf, so one copy serves Yogurt,
 * LM Studio, llama.cpp and anything else that looks there (OpenPencil's local models too) instead of one copy for each app.
 * Speech and meaning-search models are not language models and keep their own folders.
 */
export const sharedLlmRoot = (home = homedir()): string => join(home, '.lmstudio', 'models')

const PART = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

/** The folder a model download belongs in: <root>/<publisher>/<model> from its Hugging Face address, else the root itself. */
export function llmDirFor(root: string, url: string): string {
  try {
    const u = new URL(url)
    const [publisher, model] = u.pathname.split('/').filter(Boolean)
    if (u.hostname === 'huggingface.co' && publisher && model && PART.test(publisher) && PART.test(model)) return join(root, publisher, model)
  } catch { /* not an address: the root */ }
  return root
}

/**
 * Where a notes model is, or goes. The shared folder first; a copy an earlier Yogurt left in its own folder is still used
 * (a real file there, not a link to the shared one); a model that is nowhere is downloaded into the shared folder.
 */
export function resolveLlmDir(o: { root: string | undefined; legacy: string; url: string; sha256?: string }): string {
  if (!o.root) return o.legacy
  const shared = llmDirFor(o.root, o.url)
  const fileName = fileNameFor(o.url)
  if (isVerified(shared, fileName, o.sha256)) return shared
  const own = (() => { try { return lstatSync(join(o.legacy, fileName)).isFile() } catch { return false } })()
  if (own && existsSync(join(o.legacy, fileName)) && isVerified(o.legacy, fileName, o.sha256)) return o.legacy
  return shared
}
