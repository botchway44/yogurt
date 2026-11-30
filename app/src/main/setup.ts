import { asrCandidates, pick, pickModel, pickAsr, pickBySpeed, speedKey, type Catalog, type CatalogAsr, type Choice, type Hardware } from '@yogurt/picker'
import { lstatSync, readdirSync, rmSync } from 'node:fs'
import { basename, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { ChecksumError, DiskSpaceError, ensureFile, fileNameFor, isVerified, partialDownloadGB, type DownloadDeps } from './downloader'
import type { NotesModelOption, SetupState } from '../shared/types'
import { t } from '../shared/i18n'
import { tooSlow, tooWeak } from './localCheck'
import { resolveLlmDir } from './modelFolders'

/** What the speed check found on one computer (speedKey): the model kept (null: none keeps up) and each one's time over the clip's length */
export type SpeedResult = { key: string; model: string | null; rtf: Record<string, number | null>; at: number; /** whisper had to leave the graphics card while it was timed */ gpuOff?: boolean }
/** Windows and Linux: time a speech model on this computer (null: it ran out of time), and keep what was found */
export type SpeedDeps = {
  measure(modelPath: string): Promise<{ rtf: number | null; gpuOff?: boolean }>
  load(): SpeedResult | undefined
  save(r: SpeedResult): void
}

export type SetupDeps = {
  getHardware(): Promise<Hardware>
  /** the catalog in this build; never waits on the network */
  getCatalog(): Promise<Catalog>
  /** speech and notes models live in folders inside this one */
  modelsDir: string
  /** where notes models are kept for every app to share (modelFolders.ts); without it they live in modelsDir/llm */
  llmRoot?: string
  download: DownloadDeps
  /** fake mode only: treat every file as having this hash */
  sha256Override?: string
  /** waits between download retries; one retry per entry */
  retryDelaysMs?: number[]
  /** the first notes model downloads after ready: the waits between tries when it fails (the last one repeats) */
  notesRetryMs?: number[]
  upgradePreference?: { load(): boolean; save(skipped: boolean): void }
  /** the notes model the person picked in Settings (a catalog id); undefined: Yogurt picks for this computer */
  notesModelPreference?: { load(): string | undefined }
  /** Windows and Linux: the speed check picks the speech model (a Mac never has it: turbo, as always) */
  speed?: SpeedDeps
}

/** Where the models ended up, for the parts of the app that use them; llm once the first notes model is in (after ready) */
export type Installed = { asr: string; llm?: string; recommendedLlm?: string; /** meaning search across meetings; word search works without it */ embed?: string }

/** the first notes model keeps being tried after ready: a minute, five, then every ten (a download picks up where it stopped) */
const NOTES_RETRY_MS = [60_000, 5 * 60_000, 10 * 60_000]

const DISK_HEADROOM_GB = 10

/** Plain-English message for anything that can go wrong during setup. */
export function friendly(err: unknown): string {
  if (err instanceof DiskSpaceError) return t('The download needs {gb} GB more free space.', { gb: err.needGB })
  if (err instanceof ChecksumError) return t('The downloaded file is damaged.')
  const msg = err instanceof Error ? err.message : String(err)
  if (/fetch failed|ENOTFOUND|ECONN|ETIMEDOUT|EAI_AGAIN|network|socket|HTTP \d|receiving data/i.test(msg)) {
    return t('Download interrupted. Check your connection and try again.')
  }
  return t("Setup didn't finish. Try again.")
}

/** One file to fetch: where it goes inside the models folder, and how big it is (for the progress bar) */
type Item = { url: string; sha256: string; bytes: number; dir: string; fileName: string }


export class SetupController {
  private _state: SetupState = { phase: 'checking', fraction: 0 }
  private listeners = new Set<(s: SetupState) => void>()
  private busy = false
  private background: Promise<void> | undefined
  private backgroundItem: Item | undefined
  private firstItem: Item | undefined
  private upgradeAbort: AbortController | undefined
  private upgradeDownload: Promise<void> | undefined
  private upgradeChange: Promise<void> | undefined
  private backgroundFailed = false
  private switchAbort: AbortController | undefined
  private switching: Promise<void> | undefined
  private retryNotes: (() => void) | undefined
  private paths: Installed | undefined
  private notesListeners = new Set<() => void>()
  private embedListeners = new Set<() => void>()
  /** the embedding model's download, while it keeps being tried after a failure */
  private embedding: Promise<void> | undefined
  /** Try again after an error: time the speech models again instead of trusting what was stored */
  private recheck = false

  constructor(private deps: SetupDeps) {}

  get state() { return this._state }
  onState(cb: (s: SetupState) => void) { this.listeners.add(cb); return () => this.listeners.delete(cb) }
  private set(s: SetupState) {
    // the bar only moves forward, and only speaks up when a whole percent changes
    const prev = this._state
    if (s.phase === prev.phase && s.phase === 'downloading') {
      s = { ...s, fraction: Math.max(s.fraction, prev.fraction) }
      if (Math.floor(s.fraction * 100) === Math.floor(prev.fraction * 100)) { this._state = s; return }
    }
    this._state = s
    for (const l of this.listeners) l(s)
  }

  /** One notes model's download: in the shared folder, or where an earlier Yogurt left it (modelFolders.ts). */
  private llmItem(c: Choice): Item {
    const dir = resolveLlmDir({ root: this.deps.llmRoot, legacy: join(this.deps.modelsDir, 'llm'), url: c.build.url, sha256: this.deps.sha256Override ?? c.build.sha256 })
    return { url: c.build.url, sha256: c.build.sha256, bytes: c.build.sizeGB * 1e9, dir, fileName: fileNameFor(c.build.url) }
  }

  /** Where the models are, once setup is ready. The notes models show up when their downloads finish. */
  installed(): Installed | undefined { return this.paths }

  notesPath() { return this.paths?.recommendedLlm ?? this.paths?.llm }

  /** Settings' picker: every notes model in this build, and whether this computer has the memory for it (same check as startup). */
  async notesModelOptions(): Promise<NotesModelOption[]> {
    const [hw, catalog] = await Promise.all([this.deps.getHardware(), this.deps.getCatalog()])
    return catalog.models.map((m) => {
      const fit = pickModel(hw, catalog.models, m.id)
      const smallest = Math.min(...m.builds.map((b) => b.sizeGB))
      // the build this computer would use is on disk and verified (any build of a model that does not fit: it cannot be used anyway)
      const downloaded = (fit ? [fit.build] : m.builds).some((b) => isVerified(resolveLlmDir({ root: this.deps.llmRoot, legacy: join(this.deps.modelsDir, 'llm'), url: b.url, sha256: this.deps.sha256Override ?? b.sha256 }), fileNameFor(b.url), this.deps.sha256Override ?? b.sha256))
      return { id: m.id, name: m.name, sizeGB: fit ? fit.build.sizeGB : smallest, fits: fit !== null, downloaded }
    })
  }

  /**
   * A notes model was picked in Settings: download it now (progress in the state) and switch to it the moment it is in, with no
   * restart: the notes engine loads whatever notesPath() names on its next job. '' is Automatic, the model Yogurt would pick for
   * this computer. The current model keeps writing notes meanwhile, and picking again replaces a download still going.
   * The model it replaces stays on disk. Before setup has finished there is nothing to switch: the pick applies when it runs.
   */
  switchNotesModel(id: string): Promise<void> {
    this.switchAbort?.abort()
    const abort = new AbortController()
    this.switchAbort = abort
    // one at a time: an abandoned download has stopped writing its file before the next one starts
    const run = (this.switching ?? Promise.resolve()).then(() => this.doSwitch(id, abort), () => this.doSwitch(id, abort))
    this.switching = run
    return run
  }

  private async doSwitch(id: string, abort: AbortController) {
    if (abort.signal.aborted || !this.paths) return
    // what the progress and any error say the download is of (the model's name once it is known)
    let base: { id: string; name: string; totalBytes: number } = { id, name: id, totalBytes: 0 }
    try {
      const [hw, catalog] = await Promise.all([this.deps.getHardware(), this.deps.getCatalog()])
      const choice = id ? pickModel(hw, catalog.models, id) : pick(hw, catalog.models).recommended
      if (!choice || abort.signal.aborted) return
      const item = this.llmItem(choice)
      const target = join(item.dir, item.fileName)
      base = { id: choice.model.id, name: choice.model.name, totalBytes: item.bytes }
      if (this.notesPath() === target) { this.set({ ...this._state, notesSwitch: undefined }); return }
      // the bigger-model flow (a download or a removal under way) is the old way of changing models: this pick replaces it
      await this.upgradeChange
      this.upgradeAbort?.abort()
      await this.upgradeDownload
      abort.signal.throwIfAborted()
      const already = isVerified(item.dir, item.fileName, this.sha(item))
      let shown = -1
      if (!already) {
        await this.checkDisk([item])
        console.info('NOTES', `downloading the picked notes model ${item.fileName} (${(item.bytes / 1e9).toFixed(1)} GB)`)
        this.set({ ...this._state, notesSwitch: { ...base, fraction: 0 } })
      }
      const path = await this.fetch(item, already ? undefined : (p) => {
        if (abort.signal.aborted) return
        const pct = Math.floor(p.fraction * 100)
        if (pct === shown) return
        shown = pct
        this.set({ ...this._state, notesSwitch: { ...base, fraction: p.fraction, ...(p.etaSec > 0 && Number.isFinite(p.etaSec) ? { etaSec: p.etaSec } : {}) } })
      }, abort.signal)
      abort.signal.throwIfAborted()
      // from here the notes use it; the bigger-model flow is over for this session
      this.firstItem = item
      this.backgroundItem = undefined
      this.paths = { ...this.paths!, llm: path, recommendedLlm: undefined }
      this.set({ ...this._state, notesSwitch: undefined, notesUpgradeBytes: undefined, notesUpgradePending: undefined, notesUpgradeDownloading: undefined, notesUpgradeFraction: undefined, notesUpgradeTotalBytes: undefined, notesUpgradeEtaSec: undefined, notesUpgradeInstalled: undefined, notesUpgradeSkipped: undefined, notesUpgradeError: undefined })
      console.info('NOTES', `switched to the notes model ${item.fileName}`)
    } catch (err) {
      if (abort.signal.aborted) return
      console.warn('the picked notes model did not download', err)
      this.set({ ...this._state, notesSwitch: { ...base, fraction: this._state.notesSwitch?.fraction ?? 0, error: friendly(err) } })
    } finally {
      if (this.switchAbort === abort) this.switchAbort = undefined
    }
  }

  /**
   * Notes models on this computer that nothing is using: .gguf files in the notes-model folder (with their .ok and .part
   * markers) other than the one in use and the ones setup is managing. Nothing is offered until setup has run, nor while any
   * download or change is under way (its files are not unused). Speech and search models are never listed. Only Yogurt's own
   * folder is looked at: the shared one (modelFolders.ts) holds models other apps may be using, so nothing there is offered or
   * deleted, and a link left in Yogurt's folder to a shared model is never a plain file, so it is skipped too.
   */
  unusedNotesModels(): { files: string[]; bytes: number } {
    const s = this._state
    const busy = !this.paths || s.notesSwitch || s.notesDownloading || s.notesUpgradeDownloading || s.notesUpgradePending || s.notesRestoreFraction !== undefined
      || this.upgradeAbort || this.upgradeChange || this.switchAbort
    if (busy) return { files: [], bytes: 0 }
    const dir = join(this.deps.modelsDir, 'llm')
    const name = (path: string | undefined) => path ? basename(path) : undefined
    const keep = new Set([name(this.notesPath()), name(this.paths?.llm), name(this.paths?.recommendedLlm), this.firstItem?.fileName, this.backgroundItem?.fileName])
    let entries: string[]
    try { entries = readdirSync(dir) } catch { return { files: [], bytes: 0 } }
    const files: string[] = []
    let bytes = 0
    // a model's name, whether it is the finished file, its .ok marker, or what is left of a download that was cancelled
    const models = new Set(entries.map((f) => f.replace(/\.(ok|part)$/, '')).filter((f) => f.endsWith('.gguf') && !keep.has(f)))
    for (const model of models) {
      for (const f of [model, model + '.ok', model + '.part']) {
        // only plain files directly in the folder: never a link or a folder
        try {
          const st = lstatSync(join(dir, f))
          if (st.isFile()) { files.push(join(dir, f)); bytes += st.size }
        } catch { /* not there */ }
      }
    }
    return { files, bytes }
  }

  /** Delete what unusedNotesModels() lists, worked out again now; gives back the bytes freed. */
  deleteUnusedNotesModels(): number {
    const { files, bytes } = this.unusedNotesModels()
    for (const f of files) rmSync(f, { force: true })
    if (files.length) console.info('NOTES', `deleted ${files.length} unused notes model files (${(bytes / 1e9).toFixed(1)} GB)`)
    return bytes
  }

  /** The engine has disposed the old model and successfully loaded this one, inside the serial job queue. */
  notesModelLoaded(path: string) {
    const first = this.paths?.llm
    if (!first || first === path || path !== this.paths?.recommendedLlm || this.upgradeChange) return
    try {
      this.removeFiles(first)
      this.paths = { ...this.paths!, llm: undefined }
    } catch (err) { console.warn('could not remove the first notes model', err) }
  }

  private removeFiles(path: string) {
    for (const suffix of ['.ok', '.part', '']) rmSync(path + suffix, { force: true })
  }

  downloadUpgrade() {
    if (!this.backgroundItem || this.upgradeChange || this.upgradeAbort || this.paths?.recommendedLlm) return
    this.deps.upgradePreference?.save(false)
    this.set({ ...this._state, notesUpgradeSkipped: false, notesUpgradePending: true, notesUpgradeError: undefined })
    if (this.notesPath()) void this.startBackground(this.backgroundItem)
  }

  skipUpgrade(): Promise<void> {
    if (this.upgradeChange) return this.upgradeChange
    if (!this.backgroundItem || this.paths?.recommendedLlm) return Promise.resolve()
    this.deps.upgradePreference?.save(true)
    this.upgradeAbort?.abort()
    this.set({ ...this._state, notesUpgradeSkipped: true, notesUpgradePending: undefined })
    return this.changeUpgrade(async () => {
      await this.upgradeDownload
      this.removeFiles(join(this.backgroundItem!.dir, this.backgroundItem!.fileName))
      this.backgroundFailed = false
      this.set({ ...this._state, notesUpgradeDownloading: undefined, notesUpgradeFraction: undefined, notesUpgradeTotalBytes: undefined, notesUpgradeEtaSec: undefined, notesUpgradeError: undefined })
    })
  }

  /** Restore the first model before scheduling removal between jobs, after a confirmed engine unload. */
  removeUpgrade(retire: (remove: () => void) => Promise<void>): Promise<void> {
    if (this.upgradeChange) return this.upgradeChange
    const path = this.paths?.recommendedLlm
    if (!path || !this.firstItem) return Promise.resolve()
    return this.changeUpgrade(async () => {
      const item = this.firstItem!
      let shown = 0
      if (!isVerified(item.dir, item.fileName, this.sha(item))) this.set({ ...this._state, notesRestoreFraction: 0, notesRestoreTotalBytes: item.bytes })
      const first = await this.fetch(item, p => {
        const pct = Math.floor(p.fraction * 100)
        if (pct !== shown) {
          shown = pct
          this.set({ ...this._state, notesRestoreFraction: p.fraction, notesRestoreTotalBytes: item.bytes, notesRestoreEtaSec: p.etaSec > 0 && Number.isFinite(p.etaSec) ? p.etaSec : undefined })
        }
      }).finally(() => {
        this.set({ ...this._state, notesRestoreFraction: undefined, notesRestoreTotalBytes: undefined, notesRestoreEtaSec: undefined })
      })
      this.paths = { ...this.paths!, llm: first }
      await retire(() => {
        this.deps.upgradePreference?.save(true)
        this.removeFiles(path)
        this.paths = { ...this.paths!, recommendedLlm: undefined }
        this.set({ ...this._state, notesUpgradeInstalled: false, notesUpgradeSkipped: true })
      })
    })
  }

  private changeUpgrade(run: () => Promise<void>): Promise<void> {
    this.set({ ...this._state, notesUpgradeChanging: true })
    this.upgradeChange = Promise.resolve().then(run).finally(() => {
      this.upgradeChange = undefined
      this.set({ ...this._state, notesUpgradeChanging: undefined })
    })
    return this.upgradeChange
  }

  /** called once the first notes model is on the Mac (at ready when it already was) */
  onNotesModel(cb: () => void) { this.notesListeners.add(cb); return () => this.notesListeners.delete(cb) }

  /** called once the embedding model is on the Mac (at ready when it already was) */
  onEmbedModel(cb: () => void) { this.embedListeners.add(cb); return () => this.embedListeners.delete(cb) }

  /** Resolves when the notes and embedding models have finished downloading (or the bigger one gave up). Ready never waits for them. */
  async idle(): Promise<void> {
    await this.background
    await this.upgradeDownload
    await this.embedding
  }

  async start() {
    if (this.busy) return
    this.busy = true
    try { await this.run() } finally { this.busy = false }
  }

  /** Retry setup, wake the existing first-model wait, or retry the failed bigger model. */
  async retry() {
    if (this._state.phase === 'error') { this.recheck = true; return this.start() }
    if (this.retryNotes) { this.retryNotes(); return }
    if (this._state.phase === 'ready' && this.backgroundFailed) this.downloadUpgrade()
  }

  private async run() {
    this.set({ phase: 'checking', fraction: 0 })
    try {
      const [hw, catalog] = await Promise.all([this.deps.getHardware(), this.deps.getCatalog()])
      const auto = pick(hw, catalog.models)
      // A model picked in Settings replaces the automatic pick, and skips the starter-then-bigger sequence (no starter).
      const wanted = this.deps.notesModelPreference?.load()
      const chosen = wanted ? pickModel(hw, catalog.models, wanted) : null
      if (wanted && !chosen) console.warn('NOTES', `the picked notes model ${wanted} does not fit this computer or is not in this build: using the automatic pick`)
      const llm = chosen ? { ...auto, recommended: chosen, starter: null } : auto
      const weak = tooWeak(hw, !!llm.recommended)
      if (!llm.recommended || weak) return this.set({ phase: 'error', fraction: 0, message: weak ?? '' })

      // The first notes model is the starter when it downloads faster than the pick; otherwise the pick itself.
      const starter = llm.starter && llm.starter.build.sizeGB < llm.recommended.build.sizeGB ? llm.starter : llm.recommended
      const later = starter === llm.recommended ? undefined : llm.recommended
      console.info('NOTES', `notes models for this computer: ${starter.model.id}${later ? `, then ${later.model.id}` : ''} (graphics ${hw.gpu.kind}${hw.gpu.name ? ` ${hw.gpu.name}` : ''}, ${hw.totalRamGB} GB)`)
      const dirs = { asr: join(this.deps.modelsDir, 'asr'), embed: join(this.deps.modelsDir, 'embed') }

      // Speech first: ready (recording works) once it is in. The notes models come after.
      let asr = pickAsr(hw, catalog)
      const asrItem = (m: CatalogAsr): Item => ({ url: m.url, sha256: m.sha256, bytes: m.bytes, dir: dirs.asr, fileName: fileNameFor(m.url) })
      // whisper-server is built into the app (catalog.whisperServer.bundled), so only the speech model is downloaded for it.
      const starterItem = this.llmItem(starter)
      this.firstItem = starterItem
      this.backgroundItem = later && this.llmItem(later)
      const bigger = this.backgroundItem
      const hasUpgrade = !!bigger && isVerified(bigger.dir, bigger.fileName, this.sha(bigger))
      const skipped = this.deps.upgradePreference?.load() ?? false
      const e = catalog.embedding
      const embedItem: Item = { url: e.url, sha256: e.sha256, bytes: e.bytes, dir: dirs.embed, fileName: fileNameFor(e.url) }

      // Windows and Linux: the speed check's stored pick for this computer, or the models it will time, best first
      const speed = hw.os === 'darwin' ? undefined : this.deps.speed
      const key = speedKey(hw)
      const saved = speed && !this.recheck ? speed.load() : undefined
      this.recheck = false
      const known = saved?.key === key ? saved : undefined
      const candidates = speed ? asrCandidates(hw, catalog) : []
      if (speed && (known?.model === null || !candidates.length)) return this.set({ phase: 'error', fraction: 0, message: tooSlow(hw.os) })
      const keep = known && candidates.find((a) => a.id === known.model)

      const waitFor: Item[] = [asrItem(speed ? keep ?? candidates[0] : asr.model)]
      const total = waitFor.reduce((n, i) => n + i.bytes, 0)
      // room for the first notes model too, so it never runs out of disk after ready
      await this.checkDisk([...waitFor, ...(hasUpgrade ? [] : [starterItem]), embedItem])

      let done = 0
      const report = (item: Item, fraction: number) => this.set({ phase: 'downloading', fraction: Math.min(1, (done + item.bytes * fraction) / total) })
      const get = async (item: Item) => {
        // already on disk: no progress to show, so a finished install goes straight to ready
        if (!isVerified(item.dir, item.fileName, this.sha(item))) report(item, 0)
        const path = await this.fetch(item, (p) => report(item, p.fraction))
        done += item.bytes
        return path
      }

      // speech: if the first choice downloads corrupted twice, the smaller one takes its place
      const tried: string[] = []
      let asrPath: string | undefined
      if (speed && keep) asrPath = await get(asrItem(keep))
      else if (speed) {
        const r = await this.timeSpeech(speed, candidates, get, asrItem)
        speed.save({ key, ...r.result, at: Date.now() })
        if (!r.path) return this.set({ phase: 'error', fraction: this._state.fraction, message: tooSlow(hw.os) })
        asrPath = r.path
      }
      while (!asrPath) {
        try { asrPath = await get(asrItem(asr.model)) } catch (err) {
          if (!(err instanceof ChecksumError) || !asr.fallback) throw err
          tried.push(asr.model.id)
          asr = pickAsr(hw, catalog, { exclude: tried })
        }
      }
      this.paths = { asr: asrPath }
      if (hasUpgrade) {
        this.paths.recommendedLlm = join(bigger!.dir, bigger!.fileName)
        if (isVerified(starterItem.dir, starterItem.fileName, this.sha(starterItem))) this.paths.llm = join(starterItem.dir, starterItem.fileName)
      }
      this.set({ phase: 'ready', fraction: 1, notesUpgradeBytes: bigger?.bytes, notesUpgradeSkipped: skipped, notesUpgradeInstalled: hasUpgrade })
      this.startNotes(starterItem, embedItem)
    } catch (err) {
      console.error('setup failed', err)
      this.set({ phase: 'error', fraction: this._state.fraction, message: friendly(err) })
    }
  }

  /**
   * Windows and Linux: download each speech model in turn and time it on a short clip, until one reads two voices as fast
   * as they talk. The ones that were too slow are deleted again. A model that downloads corrupted is skipped.
   */
  private async timeSpeech(speed: SpeedDeps, candidates: CatalogAsr[], get: (i: Item) => Promise<string>, asrItem: (m: CatalogAsr) => Item) {
    const paths = new Map<string, string>()
    let gpuOff = false
    const r = await pickBySpeed(candidates, async (m) => {
      try { paths.set(m.id, await get(asrItem(m))) } catch (err) {
        if (err instanceof ChecksumError) { console.warn(`speed check: ${m.id} downloaded corrupted, trying the next one`); return null }
        throw err
      }
      // "Preparing the transcription model" while it is timed
      this.set({ phase: 'downloading', fraction: 1 })
      const t = await speed.measure(paths.get(m.id)!)
      if (t.gpuOff) gpuOff = true
      console.log(`speed check: ${m.id} took ${t.rtf === null ? 'too long' : `${t.rtf.toFixed(2)} x`} the clip's length`)
      return t.rtf
    })
    for (const [id, p] of paths) if (id !== r.model?.id) rmSync(p, { force: true })
    return { path: r.model && paths.get(r.model.id), result: { model: r.model?.id ?? null, rtf: r.rtf, ...(gpuOff ? { gpuOff } : {}) } }
  }

  /**
   * The first notes model downloads while Yogurt already records: it is tried until it lands (meetings recorded
   * meanwhile get their notes then). The bigger one follows.
   */
  private startNotes(first: Item, embed: Item) {
    this.background = (async () => {
      const waits = this.deps.notesRetryMs ?? NOTES_RETRY_MS
      // Waiting notes show whole percents; every 10% goes in the log.
      let shown = -1, logged = -1
      const progress = (p: { fraction: number; etaSec: number }) => {
        const pct = Math.floor(p.fraction * 100)
        if (Math.floor(pct / 10) > logged) { logged = Math.floor(pct / 10); console.info('NOTES', `notes model download ${pct}%`) }
        if (pct !== shown) { shown = pct; this.set({ ...this._state, notesFraction: p.fraction, notesEtaSec: p.etaSec > 0 && Number.isFinite(p.etaSec) ? p.etaSec : undefined }) }
      }
      const already = isVerified(first.dir, first.fileName, this.sha(first))
      if (!already && !this.paths?.recommendedLlm) console.info('NOTES', `downloading the notes model ${first.fileName}`)
      for (let i = 0; !this.paths?.recommendedLlm; i++) {
        shown = -1
        this.set({ ...this._state, notesError: undefined, ...(already ? {} : { notesDownloading: true, notesFraction: 0, notesTotalBytes: first.bytes, notesEtaSec: undefined }) })
        try {
          const path = await this.fetch(first, already ? undefined : progress)
          if (this.paths) this.paths = { ...this.paths, llm: path }
          if (!already) console.info('NOTES', 'the notes model is in')
          this.set({ ...this._state, notesFraction: undefined, notesDownloading: undefined, notesTotalBytes: undefined, notesEtaSec: undefined, notesUpgradePending: !!this.backgroundItem && !this._state.notesUpgradeSkipped })
          break
        } catch (err) {
          console.warn('the notes model did not download yet, trying again', err)
          await new Promise<void>((resolve) => {
            const wake = () => { clearTimeout(timer); this.retryNotes = undefined; resolve() }
            const timer = setTimeout(wake, waits[Math.min(i, waits.length - 1)])
            this.retryNotes = wake
            this.set({ ...this._state, notesError: friendly(err), notesDownloading: undefined, notesEtaSec: undefined })
          })
        }
      }
      for (const l of this.notesListeners) { try { l() } catch (e) { console.error('notes model listener failed', e) } }
    })()
    this.background = this.background.then(() => this.startEmbedding(embed))
    this.background = this.background.then(() => { if (this.backgroundItem) return this.startBackground(this.backgroundItem) })
  }

  /**
   * The embedding model (meaning search across meetings), small, after the first notes model. One try first, so the
   * bigger notes model never waits on it; failing, it keeps being tried meanwhile. Chat works on words until it lands.
   */
  private async startEmbedding(item: Item) {
    const landed = (path: string) => {
      if (this.paths) this.paths = { ...this.paths, embed: path }
      for (const l of this.embedListeners) { try { l() } catch (e) { console.error('embedding model listener failed', e) } }
    }
    try { landed(await this.fetch(item)); return } catch (err) { console.warn('the embedding model did not download yet, trying again', err) }
    const waits = this.deps.notesRetryMs ?? NOTES_RETRY_MS
    this.embedding = (async () => {
      for (let i = 0; ; i++) {
        await new Promise((r) => setTimeout(r, waits[Math.min(i, waits.length - 1)]))
        try { landed(await this.fetch(item)); return } catch (err) { console.warn('the embedding model did not download yet, trying again', err) }
      }
    })()
  }

  /** The bigger notes model downloads while Yogurt is already usable. Failing here is not an error screen. */
  private startBackground(item: Item): Promise<void> {
    if (this._state.notesUpgradeSkipped || this.upgradeChange || this.paths?.recommendedLlm) return Promise.resolve()
    if (this.upgradeAbort) return this.upgradeDownload!
    const abort = new AbortController()
    this.upgradeAbort = abort
    this.backgroundFailed = false
    const already = isVerified(item.dir, item.fileName, this.sha(item))
    if (!already) console.info('NOTES', `downloading the bigger notes model ${item.fileName} (${(item.bytes / 1e9).toFixed(1)} GB)`)
    let shown = -1
    const progress = (p: { fraction: number; etaSec: number }) => {
      if (abort.signal.aborted) return
      const pct = Math.floor(p.fraction * 100)
      if (pct !== shown) {
        shown = pct
        this.set({ ...this._state, notesUpgradeFraction: p.fraction, notesUpgradeEtaSec: p.etaSec > 0 && Number.isFinite(p.etaSec) ? p.etaSec : undefined })
      }
    }
    if (!already) this.set({ ...this._state, notesUpgradePending: undefined, notesUpgradeDownloading: true, notesUpgradeFraction: 0, notesUpgradeTotalBytes: item.bytes, notesUpgradeEtaSec: undefined, notesUpgradeError: undefined })
    this.upgradeDownload = this.fetch(item, already ? undefined : progress, abort.signal).then((path) => {
      abort.signal.throwIfAborted()
      if (!already) console.info('NOTES', 'the bigger notes model is in')
      if (this.paths) this.paths = { ...this.paths, recommendedLlm: path }
      this.set({ ...this._state, notesUpgradeInstalled: true, notesUpgradePending: undefined, notesUpgradeDownloading: undefined, notesUpgradeFraction: undefined, notesUpgradeTotalBytes: undefined, notesUpgradeEtaSec: undefined, notesUpgradeError: undefined })
    }).catch((err) => {
      if (abort.signal.aborted) return
      this.backgroundFailed = true
      console.warn('the bigger notes model did not download', err)
      this.set({ ...this._state, notesUpgradeDownloading: undefined, notesUpgradeEtaSec: undefined, notesUpgradeError: friendly(err) })
    }).finally(() => { this.upgradeAbort = undefined })
    return this.upgradeDownload
  }

  private async checkDisk(items: Item[]) {
    const missing = items.filter((i) => !isVerified(i.dir, i.fileName, this.sha(i)))
    if (!missing.length) return
    const need = missing.reduce((n, i) => n + i.bytes / 1e9 - partialDownloadGB(i.dir, i.fileName), 0) + DISK_HEADROOM_GB - (await this.deps.download.freeDiskGB(this.deps.modelsDir))
    if (need > 0) throw new DiskSpaceError(Math.ceil(need))
  }

  private sha(i: Item) { return this.deps.sha256Override ?? i.sha256 }

  /** Download (or reuse) a verified file, retrying transient failures. */
  private async fetch(i: Item, onProgress?: (p: { fraction: number; etaSec: number }) => void, signal?: AbortSignal): Promise<string> {
    const delays = this.deps.retryDelaysMs ?? [2000, 8000]
    for (let attempt = 0; ; attempt++) {
      try {
        signal?.throwIfAborted()
        return await ensureFile({ url: i.url, sha256: this.sha(i), sizeGB: i.bytes / 1e9, dir: i.dir, fileName: i.fileName, onProgress, signal }, this.deps.download)
      } catch (err) {
        signal?.throwIfAborted()
        if (err instanceof DiskSpaceError || err instanceof ChecksumError || attempt >= delays.length) throw err
        await delay(delays[attempt], undefined, { signal })
      }
    }
  }
}

