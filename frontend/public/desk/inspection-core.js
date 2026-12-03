/**
 * 田间巡检移动端 · 分地块续办草稿 / 保存回执对账 / 定位回调定向路由
 *
 * 设计要点（对应现场休眠-重开场景）：
 * 1. 草稿按「地块编号」分别保存在 localStorage，每次输入同步落盘，页面休眠/被杀后
 *    刷新或重新进入都能按地块恢复笔记与坐标；旧版单草稿自动迁移到「未分地块」。
 * 2. 每条续办草稿有稳定 id，同时作为 IndexedDB 正式观察记录的主键。点「保存」时先
 *    落 `committing` 意图（含幂等 commitId），再写正式库；回执前休眠也能在重开时
 *    对账：正式库有记录 → 已登记，只可回查，不再以未交草稿出现；查无记录 → 回到
 *    唯一可续办草稿，笔记/坐标原样保留。
 * 3. 每次定位请求绑定 `{ plotId, draftId, requestId }` 令牌；迟到回调只按令牌写回
 *    对应地块的草稿，绝不读取「当前正在填写的地块」，因此 A 的回调不会串到 B。
 *    已登记的 A 忽略迟到读数；已释放的请求不再落坐标；新会话启动时释放上一会话
 *    残留的定位待办标记。
 *
 * 本文件不依赖框架与构建工具：浏览器端由 public/desk/main.js 直接 import，
 * 单元测试（vitest）也引用同一份实现，避免两套逻辑漂移。
 */

export const STORAGE_KEYS = {
  /** v2：按地块存放的续办草稿地图 */
  drafts: 'field-notebook:drafts:v2',
  /** 上次正在处理的地块，重开后回到同一地块 */
  activePlot: 'field-notebook:active-plot:v1',
  /** 旧版（单草稿）键，仅用于一次性迁移 */
  legacyDraft: 'field-notebook-draft',
}

export const DB = {
  name: 'field-notebook-v1',
  version: 1,
  store: 'observations',
}

export const DRAFT_STATE = {
  /** 未提交、可继续填写 */
  DRAFT: 'draft',
  /** 已点保存、回执未明（保存意图已落盘，等待正式库对账） */
  COMMITTING: 'committing',
  /** 正式记录已落库，仅供回查 */
  COMMITTED: 'committed',
}

/** 旧版无地块维度草稿的迁移归属 */
export const LEGACY_PLOT_ID = '__legacy__'

/** 与 src/data/seed.ts 地块档案保持一致的内置地块（可在界面输入任意地块编号） */
export const PLOT_PRESETS = [
  { plotId: 'PLOT-A01', label: 'PLOT-A01 南坡一号样点', crop: '水稻-南粳46' },
  { plotId: 'PLOT-A02', label: 'PLOT-A02 低洼地块', crop: '水稻-南粳46' },
  { plotId: 'PLOT-B01', label: 'PLOT-B01 北区连片地块', crop: '小麦-济麦22' },
  { plotId: 'PLOT-B02', label: 'PLOT-B02 东区开阔地块', crop: '玉米-郑单958' },
  { plotId: 'PLOT-C01', label: 'PLOT-C01 新开垦地块', crop: '大豆-中黄37' },
]

/** 归一化地块编号：去首尾空白、合并内部空白；A / B 与 PLOT-A01 各自独立。 */
export function normalizePlotId(raw) {
  return String(raw === null || raw === undefined ? '' : raw).trim().replace(/\s+/g, ' ')
}

/** 归一化定位点，兼容 {lat,lon} 与 {latitude,longitude} 两种形状。 */
export function normalizePoint(point) {
  if (!point || typeof point !== 'object') return null
  const lat = Number(point.lat ?? point.latitude)
  const lon = Number(point.lon ?? point.longitude ?? point.lng)
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null
  const accuracy = Number(point.accuracy)
  return {
    lat,
    lon,
    accuracy: Number.isFinite(accuracy) ? accuracy : null,
    at: point.at || point.timestamp || null,
  }
}

export function makeId(prefix = 'id') {
  const c = globalThis.crypto
  if (c && typeof c.randomUUID === 'function') {
    try {
      return c.randomUUID()
    } catch {
      /* fall through */
    }
  }
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`
}

/** 坐标的人类可读文本，与旧版桌面页风格一致。 */
export function formatCoordinates(point) {
  if (!point) return '尚未定位'
  const acc = Number.isFinite(Number(point.accuracy))
    ? `（±${Math.round(Number(point.accuracy))} 米）`
    : ''
  return `${point.lat.toFixed(5)}, ${point.lon.toFixed(5)}${acc}`
}

export function formatTime(iso) {
  if (!iso) return ''
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? String(iso) : d.toLocaleString()
}

/* ------------------------------------------------------------------ */
/* 同步 KV 存储适配（localStorage）                                      */
/* ------------------------------------------------------------------ */

export function createLocalKV(storage) {
  const s =
    storage ??
    (typeof globalThis.localStorage !== 'undefined' ? globalThis.localStorage : null)
  if (!s) throw new Error('localStorage 不可用，草稿无法持久保存')
  return {
    get(key) {
      try {
        return s.getItem(key)
      } catch {
        return null
      }
    },
    set(key, value) {
      s.setItem(key, value)
    },
    remove(key) {
      try {
        s.removeItem(key)
      } catch {
        /* 忽略清理失败 */
      }
    },
  }
}

/* ------------------------------------------------------------------ */
/* 分地块草稿仓库：localStorage 全量地图，每次变更同步落盘                */
/* ------------------------------------------------------------------ */

export class DraftStore {
  /**
   * @param {{get:(k:string)=>string|null,set:(k:string,v:string)=>void,remove?:(k:string)=>void}} kv
   * @param {{now?:()=>string, uuid?:()=>string}} [options]
   */
  constructor(kv, options = {}) {
    if (!kv || typeof kv.set !== 'function') throw new Error('DraftStore 需要 KV 存储')
    this.kv = kv
    this.now = options.now ?? (() => new Date().toISOString())
    this.uuid = options.uuid ?? (() => makeId('draft'))
    /** @type {Map<string, Draft>} */
    this._drafts = new Map()
    this._load()
  }

  _load() {
    const raw = this.kv.get(STORAGE_KEYS.drafts)
    if (raw) {
      try {
        const parsed = JSON.parse(raw)
        const list = Array.isArray(parsed?.drafts)
          ? parsed.drafts
          : Array.isArray(parsed)
            ? parsed
            : Object.values(parsed ?? {})
        for (const item of list) {
          if (item && item.plotId) this._drafts.set(normalizePlotId(item.plotId), this._normalize(item))
        }
        return
      } catch {
        // 数据损坏时落到旧版迁移/空地图，避免整个页面不可用。
      }
    }
    this._migrateLegacyDraft()
    this._persist()
  }

  _migrateLegacyDraft() {
    const raw = this.kv.get(STORAGE_KEYS.legacyDraft)
    if (!raw) return
    try {
      const old = JSON.parse(raw)
      if (old && (old.site || old.note || old.point)) {
        this._drafts.set(
          LEGACY_PLOT_ID,
          this._normalize({
            id: old.id || this.uuid(),
            plotId: LEGACY_PLOT_ID,
            plotLabel: '未分地块（旧版单草稿迁移）',
            site: old.site || '',
            note: old.note || '',
            point: normalizePoint(old.point),
            status: DRAFT_STATE.DRAFT,
            createdAt: old.createdAt || this.now(),
            updatedAt: this.now(),
          }),
        )
      }
    } catch {
      /* 旧草稿损坏则忽略 */
    }
  }

  /** @param {any} d */
  _normalize(d) {
    const statuses = Object.values(DRAFT_STATE)
    const point = normalizePoint(d.point)
    return {
      id: typeof d.id === 'string' && d.id ? d.id : this.uuid(),
      plotId: normalizePlotId(d.plotId),
      plotLabel: typeof d.plotLabel === 'string' && d.plotLabel.trim() ? d.plotLabel : normalizePlotId(d.plotId),
      site: typeof d.site === 'string' ? d.site : '',
      note: typeof d.note === 'string' ? d.note : '',
      point,
      status: statuses.includes(d.status) ? d.status : DRAFT_STATE.DRAFT,
      commitId: d.commitId ?? null,
      saveRequestedAt: d.saveRequestedAt ?? null,
      committedAt: d.committedAt ?? null,
      recordId: d.recordId ?? null,
      location: {
        state: d.location?.state === 'pending' ? 'pending' : 'idle',
        requestId: d.location?.requestId ?? null,
        startedAt: d.location?.startedAt ?? null,
      },
      createdAt: d.createdAt || this.now(),
      updatedAt: d.updatedAt || this.now(),
    }
  }

  _persist() {
    const payload = { version: 2, savedAt: this.now(), drafts: [...this._drafts.values()] }
    this.kv.set(STORAGE_KEYS.drafts, JSON.stringify(payload))
  }

  /** 全部地块草稿，按最后编辑倒序。 */
  all() {
    return [...this._drafts.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  }

  /** 未交草稿（含保存中待对账），保存成功的不再出现。 */
  activeDrafts() {
    return this.all().filter((d) => d.status !== DRAFT_STATE.COMMITTED)
  }

  /** @returns {Draft|null} */
  get(plotId) {
    const id = normalizePlotId(plotId)
    return id ? this._drafts.get(id) ?? null : null
  }

  activePlotId() {
    const v = this.kv.get(STORAGE_KEYS.activePlot)
    return v ? normalizePlotId(v) : null
  }

  setActivePlot(plotId) {
    const id = normalizePlotId(plotId)
    if (id) this.kv.set(STORAGE_KEYS.activePlot, id)
  }

  /** 取地块草稿，不存在则创建「唯一续办草稿」。 */
  ensure(plotId, meta = {}) {
    const id = normalizePlotId(plotId)
    if (!id) throw new Error('缺少地块编号')
    let draft = this._drafts.get(id)
    if (!draft) {
      draft = this._normalize({ plotId: id, plotLabel: meta.label || id, ...meta })
      this._drafts.set(id, draft)
      this._persist()
    } else if (meta.label && draft.plotLabel !== meta.label) {
      draft.plotLabel = meta.label
      this._persist()
    }
    return draft
  }

  patch(plotId, changes = {}) {
    const draft = this.ensure(plotId, { label: changes.plotLabel })
    if (changes.site !== undefined) draft.site = String(changes.site)
    if (changes.note !== undefined) draft.note = String(changes.note)
    if (changes.plotLabel) draft.plotLabel = String(changes.plotLabel)
    draft.updatedAt = this.now()
    this._persist()
    return draft
  }

  setPoint(plotId, point, meta = {}) {
    const draft = this.ensure(plotId)
    const normalized = normalizePoint(point)
    if (!normalized) throw new Error('坐标无效')
    draft.point = { ...normalized, at: meta.at ?? this.now() }
    draft.updatedAt = this.now()
    this._persist()
    return draft
  }

  setLocationPending(plotId, requestId) {
    const draft = this.get(plotId)
    if (!draft) return null
    draft.location = { state: 'pending', requestId, startedAt: this.now() }
    this._persist()
    return draft
  }

  /** 仅当该地块当前定位令牌仍是 requestId 时才清除待定位标记，避免覆盖更新的请求。 */
  clearLocationPendingIf(plotId, requestId) {
    const draft = this.get(plotId)
    if (!draft) return null
    if (draft.location.state === 'pending' && draft.location.requestId === requestId) {
      draft.location = { state: 'idle', requestId: null, startedAt: null }
      this._persist()
    }
    return draft
  }

  /** 新会话启动：上一会话的定位回调不可能在新上下文送达，释放残留 pending 标记。 */
  releaseStaleLocationBindings() {
    let changed = false
    for (const draft of this._drafts.values()) {
      if (draft.location.state === 'pending') {
        draft.location = { state: 'idle', requestId: null, startedAt: null }
        changed = true
      }
    }
    if (changed) this._persist()
    return changed
  }

  /** 点保存后、正式库写入前调用：保存意图先落盘。 */
  markCommitting(plotId, commitId) {
    const draft = this.ensure(plotId)
    draft.status = DRAFT_STATE.COMMITTING
    draft.commitId = commitId || draft.commitId || makeId('commit')
    draft.saveRequestedAt = this.now()
    draft.updatedAt = this.now()
    this._persist()
    return draft
  }

  /** 正式库回执到达：标记已登记，草稿移出未交列表。 */
  markCommitted(plotId, info = {}) {
    const draft = this.ensure(plotId)
    draft.status = DRAFT_STATE.COMMITTED
    draft.commitId = info.commitId ?? draft.commitId
    draft.recordId = info.recordId ?? draft.recordId ?? draft.id
    draft.committedAt = info.at ?? this.now()
    draft.location = { state: 'idle', requestId: null, startedAt: null }
    draft.updatedAt = this.now()
    this._persist()
    return draft
  }

  /** 保存意图在但正式记录查无此事：回到可续办草稿，内容全部保留。 */
  revertToDraft(plotId) {
    const draft = this.get(plotId)
    if (draft && draft.status === DRAFT_STATE.COMMITTING) {
      draft.status = DRAFT_STATE.DRAFT
      draft.updatedAt = this.now()
      this._persist()
    }
    return draft
  }

  /** 正式标记与正式库不一致（如正式库被清）时，把内容降级回可编辑草稿。 */
  reopenDraft(plotId) {
    const draft = this.get(plotId)
    if (draft && draft.status === DRAFT_STATE.COMMITTED) {
      draft.status = DRAFT_STATE.DRAFT
      draft.committedAt = null
      draft.recordId = null
      draft.updatedAt = this.now()
      this._persist()
    }
    return draft
  }

  /** 已登记地块发起下一次巡检：生成该地块新的唯一续办草稿。 */
  startNew(plotId, meta = {}) {
    const id = normalizePlotId(plotId)
    const previous = this._drafts.get(id)
    const draft = this._normalize({
      id: this.uuid(),
      plotId: id,
      plotLabel: meta.label || previous?.plotLabel || id,
      status: DRAFT_STATE.DRAFT,
      createdAt: this.now(),
      updatedAt: this.now(),
    })
    this._drafts.set(id, draft)
    this._persist()
    return draft
  }

  discard(plotId) {
    this._drafts.delete(normalizePlotId(plotId))
    this._persist()
  }

  /** 兼容页面隐藏/卸载钩子的显式落盘（所有变更本已同步写入，这里确保一次）。 */
  flush() {
    this._persist()
  }
}

/* ------------------------------------------------------------------ */
/* IndexedDB 正式观察记录仓库                                            */
/* ------------------------------------------------------------------ */

/**
 * @param {{indexedDB?: any, dbName?: string, version?: number, store?: string}} [options]
 */
export function createIdbObservationRepo(options = {}) {
  const idb =
    options.indexedDB ?? (typeof globalThis.indexedDB !== 'undefined' ? globalThis.indexedDB : null)
  const dbName = options.dbName ?? DB.name
  const version = options.version ?? DB.version
  const storeName = options.store ?? DB.store
  /** @type {Promise<any>|null} */
  let dbPromise = null

  function openDB() {
    if (dbPromise) return dbPromise
    dbPromise = new Promise((resolve, reject) => {
      if (!idb) {
        reject(new Error('IndexedDB 不可用，正式登记无法落盘'))
        return
      }
      const request = idb.open(dbName, version)
      request.onupgradeneeded = () => {
        const db = request.result
        if (!db.objectStoreNames.contains(storeName)) {
          db.createObjectStore(storeName, { keyPath: 'id' })
        }
      }
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error || new Error('本机日志数据库打开失败'))
    })
    return dbPromise
  }

  function awaitTx(tx) {
    return new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve()
      tx.onabort = () => reject(tx.error || new Error('本机存储事务中断'))
      tx.onerror = () => reject(tx.error || new Error('本机存储事务失败'))
    })
  }

  function timeOf(record) {
    return Date.parse(record?.savedAt || record?.created || record?.committedAt || 0) || 0
  }

  return {
    dbName,
    async put(record) {
      const db = await openDB()
      const tx = db.transaction(storeName, 'readwrite')
      tx.objectStore(storeName).put(record)
      await awaitTx(tx)
    },
    async get(id) {
      const db = await openDB()
      return new Promise((resolve, reject) => {
        const request = db.transaction(storeName, 'readonly').objectStore(storeName).get(id)
        request.onsuccess = () => resolve(request.result ?? null)
        request.onerror = () => reject(request.error)
      })
    },
    async all() {
      const db = await openDB()
      return new Promise((resolve, reject) => {
        const request = db.transaction(storeName, 'readonly').objectStore(storeName).getAll()
        request.onsuccess = () =>
          resolve((request.result ?? []).slice().sort((a, b) => timeOf(b) - timeOf(a)))
        request.onerror = () => reject(request.error)
      })
    },
    /** 某地块最新一条正式登记（含旧版无 plotId 记录不会误匹配）。 */
    async latestForPlot(plotId) {
      const id = normalizePlotId(plotId)
      if (!id) return null
      const all = await this.all()
      return all.find((r) => normalizePlotId(r.plotId) === id) ?? null
    },
    async count() {
      const all = await this.all()
      return all.length
    },
  }
}

/* ------------------------------------------------------------------ */
/* 保存对账：判断地块当前是「正式记录（回查）」还是「唯一续办草稿」        */
/* ------------------------------------------------------------------ */

async function safeGet(repo, id) {
  if (!id) return null
  try {
    return await repo.get(id)
  } catch {
    return null
  }
}

/**
 * 重开/返回地块时的核心对账。
 * @returns {Promise<{state:'committed'|'draft'|'empty', plotId:string, record?:any, draft?:Draft|null, note?:string}>}
 */
export async function reconcilePlot(plotId, ctx) {
  const { drafts, observations } = ctx
  const id = normalizePlotId(plotId)
  const draft = drafts.get(id)

  // 1) 本地仍是草稿/保存中：以稳定草稿 id 查正式库，判断那次保存是否已完成。
  if (draft && (draft.status === DRAFT_STATE.DRAFT || draft.status === DRAFT_STATE.COMMITTING)) {
    const record = await safeGet(observations, draft.id)
    if (record) {
      const committed = drafts.markCommitted(id, {
        recordId: record.id,
        commitId: draft.commitId ?? record.commitId ?? null,
        at: record.savedAt ?? record.created,
      })
      return { state: 'committed', plotId: id, record, draft: committed }
    }
    if (draft.status === DRAFT_STATE.COMMITTING) {
      // 保存意图在、正式记录不在：回执前休眠且写入未完成 → 回到可续办草稿。
      const restored = drafts.revertToDraft(id)
      return {
        state: 'draft',
        plotId: id,
        draft: restored,
        interruptedSave: true,
        note: '上次保存回执未确认，已恢复为续办草稿，笔记与坐标均在',
      }
    }
    return { state: 'draft', plotId: id, draft }
  }

  // 2) 本地标记已登记，或没有活动草稿：以正式库为准。
  const byId = draft?.recordId ? await safeGet(observations, draft.recordId) : null
  const latest = await observations.latestForPlot(id).catch(() => null)
  const record = byId ?? latest
  if (record) {
    if (!draft || draft.status !== DRAFT_STATE.COMMITTED || draft.recordId !== record.id) {
      const committed = drafts.markCommitted(id, {
        recordId: record.id,
        commitId: record.commitId ?? null,
        at: record.savedAt ?? record.created,
      })
      return { state: 'committed', plotId: id, record, draft: committed, reconciled: true }
    }
    return { state: 'committed', plotId: id, record, draft }
  }

  // 3) 本地说已登记但正式库查无记录：降级为可续办草稿，避免内容被锁死在回查态。
  if (draft && draft.status === DRAFT_STATE.COMMITTED) {
    const reopened = drafts.reopenDraft(id)
    return { state: 'draft', plotId: id, draft: reopened, recoveredMissingRecord: true }
  }

  return { state: 'empty', plotId: id, draft: null }
}

/* ------------------------------------------------------------------ */
/* 定位回调路由：请求令牌 ↔ 地块/草稿目标，回调绝不串地块                */
/* ------------------------------------------------------------------ */

export class LocationRouter {
  constructor() {
    /** @type {Map<string, LocationRequest>} */
    this.requests = new Map()
  }

  /**
   * 绑定一次定位请求的目标。
   * @param {{plotId:string, draftId:string}} target
   * @returns {LocationRequest}
   */
  bind(target) {
    const request = {
      id: makeId('loc'),
      plotId: normalizePlotId(target.plotId),
      draftId: target.draftId,
      state: 'pending', // pending | delivered | ignored | released | failed
      released: false,
      createdAt: Date.now(),
      settledAt: null,
    }
    this.requests.set(request.id, request)
    return request
  }

  get(requestId) {
    return this.requests.get(requestId) ?? null
  }

  complete(requestId, state) {
    const request = this.requests.get(requestId)
    if (request) {
      request.state = state
      request.settledAt = Date.now()
    }
    return request ?? null
  }

  /** 释放单个回调：之后迟到的结果一律不再写入任何草稿。 */
  release(requestId) {
    const request = this.requests.get(requestId)
    if (request && request.state === 'pending') {
      request.released = true
      request.state = 'released'
      request.settledAt = Date.now()
    }
    return request ?? null
  }

  /** 释放某地块全部在途回调（切换会话/取消定位时使用）。 */
  releaseForPlot(plotId) {
    const id = normalizePlotId(plotId)
    /** @type {LocationRequest[]} */
    const released = []
    for (const request of this.requests.values()) {
      if (request.plotId === id && request.state === 'pending') {
        request.released = true
        request.state = 'released'
        request.settledAt = Date.now()
        released.push(request)
      }
    }
    return released
  }

  /** 新会话初始化：内存中本就没有旧上下文的请求，这里做一次显式清空语义。 */
  releaseAll() {
    const all = [...this.requests.values()]
    for (const request of all) {
      if (request.state === 'pending') {
        request.released = true
        request.state = 'released'
        request.settledAt = Date.now()
      }
    }
    return all
  }

  pendingForPlot(plotId) {
    const id = normalizePlotId(plotId)
    return [...this.requests.values()].filter(
      (r) => r.plotId === id && r.state === 'pending',
    )
  }

  snapshot() {
    return [...this.requests.values()].map((r) => ({ ...r }))
  }
}

/* ------------------------------------------------------------------ */
/* 浏览器定位适配器                                                      */
/* ------------------------------------------------------------------ */

export function createGeolocationLocator(geolocation) {
  const geo =
    geolocation ??
    (typeof globalThis.navigator !== 'undefined' ? globalThis.navigator.geolocation : null)

  function mapError(err) {
    if (!err) return new Error('定位失败')
    if (err.code === 1 /* PERMISSION_DENIED */)
      return new Error('GPS 定位授权被拒绝，请在设备设置中允许位置访问，或手工填写点位')
    if (err.code === 2 /* POSITION_UNAVAILABLE */)
      return new Error('GPS 位置不可用，请移动到开阔区域后重试')
    if (err.code === 3 /* TIMEOUT */) return new Error('GPS 定位超时，请确认设备 GPS 已开启后重试')
    return new Error(`GPS 定位失败：${err.message || '未知错误'}`)
  }

  return {
    supported: Boolean(geo && typeof geo.getCurrentPosition === 'function'),
    requestPosition(options = {}) {
      const { timeoutMs = 10000, enableHighAccuracy = true, maximumAge = 30000 } = options
      return new Promise((resolve, reject) => {
        if (!geo || typeof geo.getCurrentPosition !== 'function') {
          reject(new Error('此设备无法定位，可以手工填写点位'))
          return
        }
        geo.getCurrentPosition(
          (pos) => {
            const coords = pos?.coords ?? {}
            resolve(
              normalizePoint({
                lat: coords.latitude,
                lon: coords.longitude,
                accuracy: coords.accuracy,
                at: pos.timestamp ? new Date(pos.timestamp).toISOString() : null,
              }),
            )
          },
          (err) => reject(mapError(err)),
          { timeout: timeoutMs, enableHighAccuracy, maximumAge },
        )
      })
    },
  }
}

/* ------------------------------------------------------------------ */
/* 保存记录构造                                                          */
/* ------------------------------------------------------------------ */

export function buildObservation(draft, now = () => new Date().toISOString()) {
  const savedAt = now()
  return {
    id: draft.id, // 稳定主键：同一续办草稿重试/重复保存只覆盖同一条正式记录
    kind: 'field-inspection',
    schema: 2,
    plotId: draft.plotId,
    plotLabel: draft.plotLabel,
    site: draft.site,
    note: draft.note,
    point: draft.point,
    draftId: draft.id,
    commitId: draft.commitId,
    draftCreatedAt: draft.createdAt,
    savedAt,
    created: savedAt, // 兼容旧版日志列表按 created 排序/展示
    source: 'desk-mobile',
  }
}

/* ------------------------------------------------------------------ */
/* 应用控制器：把仓库、对账、路由、定位拼成可被 UI / 测试驱动的一个入口      */
/* ------------------------------------------------------------------ */

/**
 * @typedef {Object} DeskController
 * @property {DraftStore} drafts
 * @property {any} observations
 * @property {LocationRouter} router
 */

/**
 * @param {Object} [options]
 * @param {object} [options.kv]                 注入 KV（测试）
 * @param {any} [options.storage]               直接传 localStorage
 * @param {DraftStore} [options.drafts]         注入草稿仓库
 * @param {any} [options.observations]          注入正式记录仓库
 * @param {any} [options.locator]               注入定位器 { requestPosition }
 * @param {any} [options.indexedDB]
 * @param {Array} [options.plots]
 * @param {()=>string} [options.now]
 * @param {()=>string} [options.uuid]
 */
export function createDeskController(options = {}) {
  const kv = options.kv ?? createLocalKV(options.storage)
  const now = options.now ?? (() => new Date().toISOString())
  const drafts =
    options.drafts ?? new DraftStore(kv, { now, uuid: options.uuid ?? (() => makeId('draft')) })
  const observations =
    options.observations ?? createIdbObservationRepo({ indexedDB: options.indexedDB })
  const locator = options.locator ?? createGeolocationLocator()
  const plots = options.plots ?? PLOT_PRESETS
  const router = new LocationRouter()

  /** @type {Set<(type:string,payload:any)=>void>} */
  const listeners = new Set()
  let activePlotId = drafts.activePlotId()
  /** @type {any|null} 当前地块最近一次对账结果 */
  let current = null
  let saveInFlight = false

  function emit(type, payload) {
    for (const fn of listeners) {
      try {
        fn(type, payload)
      } catch {
        /* 单个监听者异常不影响状态流转 */
      }
    }
  }

  /** 订阅控制器事件；返回取消订阅函数。 */
  function on(type, fn) {
    const handler = (t, p) => {
      if (t === type) fn(p)
    }
    listeners.add(handler)
    return () => listeners.delete(handler)
  }

  function metaFor(plotId) {
    const id = normalizePlotId(plotId)
    const preset = plots.find((p) => normalizePlotId(p.plotId) === id)
    return { label: preset?.label ?? id, crop: preset?.crop ?? '', plot: preset ?? null }
  }

  /** 合并内置地块与草稿/正式库中出现过的地块，供选择器渲染。 */
  function plotOptions() {
    const map = new Map()
    for (const p of plots) {
      const id = normalizePlotId(p.plotId)
      map.set(id, { plotId: id, label: p.label ?? id, crop: p.crop ?? '' })
    }
    for (const d of drafts.all()) {
      if (!map.has(d.plotId)) map.set(d.plotId, { plotId: d.plotId, label: d.plotLabel, crop: '' })
    }
    return [...map.values()]
  }

  /** 页面启动 / 重开：释放上一会话残留回调标记，并对账上次地块。 */
  async function init() {
    drafts.releaseStaleLocationBindings()
    router.releaseAll()
    if (activePlotId) {
      current = await reconcilePlot(activePlotId, { drafts, observations, now })
    }
    emit('init', snapshot())
    return snapshot()
  }

  function snapshot() {
    return {
      activePlotId,
      plots: plotOptions(),
      current,
      drafts: drafts.all(),
      activeDrafts: drafts.activeDrafts(),
      router: router.snapshot(),
      saveInFlight,
      locatorSupported: Boolean(locator?.supported ?? true),
    }
  }

  /** 切换/选择地块：持久化选择并立即对账（正式记录 or 唯一草稿）。 */
  async function selectPlot(rawPlotId) {
    const id = normalizePlotId(rawPlotId)
    if (!id) throw new Error('请选择或填写巡检地块编号')
    activePlotId = id
    drafts.setActivePlot(id)
    current = await reconcilePlot(id, { drafts, observations, now })
    emit('plot-change', { activePlotId: id, current, snapshot: snapshot() })
    return current
  }

  /** 表单字段编辑：同步落盘。已登记（回查态）的地块不接受改写。 */
  function editField(field, value) {
    if (field !== 'site' && field !== 'note') return null
    const draft = drafts.ensure(activePlotId, metaFor(activePlotId))
    if (draft.status === DRAFT_STATE.COMMITTED) return draft
    drafts.patch(activePlotId, { [field]: value })
    const updated = drafts.get(activePlotId)
    if (current && current.plotId === activePlotId) current = { ...current, draft: updated }
    emit('draft-change', { plotId: activePlotId, field, draft: updated })
    return updated
  }

  /** 当前活动地块的草稿（供 UI 取值）。 */
  function activeDraft() {
    return drafts.get(activePlotId)
  }

  /**
   * 保存当前地块巡检。
   * 成功 → 返回正式回执并把草稿移出未交列表；失败 → 草稿保留可重试。
   */
  async function save() {
    if (saveInFlight) throw new Error('正在保存，请等待本次回执')
    const draft = drafts.get(activePlotId)
    if (!draft) throw new Error('请先选择巡检地块')
    if (draft.status === DRAFT_STATE.COMMITTED) {
      const record = await observations.get(draft.recordId ?? draft.id).catch(() => null)
      return { state: 'committed', plotId: activePlotId, record, draft }
    }
    const site = (draft.site || '').trim()
    const note = (draft.note || '').trim()
    if (!site) throw new Error('请填写点位名称')
    if (!note) throw new Error('请填写观察笔记')

    saveInFlight = true
    emit('save-start', { plotId: activePlotId })
    try {
      // 1) 保存意图先同步落盘（含幂等 commitId）——回执前休眠也能对账。
      const commitId = draft.commitId || makeId('commit')
      const committing = drafts.markCommitting(activePlotId, commitId)
      const record = buildObservation(committing, now)
      // 2) 正式库幂等写入，主键为草稿稳定 id；重复保存不会产生重复登记。
      await observations.put(record)
      // 3) 回执到达。
      const committed = drafts.markCommitted(activePlotId, {
        recordId: record.id,
        commitId,
        at: record.savedAt,
      })
      current = { state: 'committed', plotId: activePlotId, record, draft: committed }
      emit('save-receipt', { plotId: activePlotId, record, draft: committed })
      return { state: 'committed', plotId: activePlotId, record, draft: committed }
    } catch (err) {
      drafts.revertToDraft(activePlotId)
      const restored = drafts.get(activePlotId)
      current = { state: 'draft', plotId: activePlotId, draft: restored, saveError: err?.message || String(err) }
      emit('save-error', { plotId: activePlotId, error: err?.message || String(err) })
      throw err instanceof Error ? err : new Error(String(err))
    } finally {
      saveInFlight = false
      emit('save-end', { plotId: activePlotId })
    }
  }

  /**
   * 为当前地块发起定位。请求令牌绑定目标地块+草稿实例；
   * 回调到达时按令牌路由，即使用户已经切换到别的地块也不会串坐标。
   */
  async function locate(options = {}) {
    const draft = drafts.ensure(activePlotId, metaFor(activePlotId))
    if (draft.status === DRAFT_STATE.COMMITTED) {
      throw new Error('该地块本次巡检已登记，正式记录仅供回查；请新建巡检后再定位')
    }
    const request = router.bind({ plotId: activePlotId, draftId: draft.id })
    drafts.setLocationPending(activePlotId, request.id)
    emit('locate-start', { request: { ...request }, plotId: activePlotId })
    try {
      const point = await locator.requestPosition(options)
      const outcome = routeLocation(request.id, point)
      if (outcome.outcome === 'applied') emit('location-applied', outcome)
      return outcome
    } catch (err) {
      router.complete(request.id, 'failed')
      drafts.clearLocationPendingIf(request.plotId, request.id)
      emit('location-error', { requestId: request.id, plotId: request.plotId, error: err?.message || String(err) })
      throw err instanceof Error ? err : new Error(String(err))
    }
  }

  /**
   * 定位回调落地（也供测试/外部模拟迟到回调直接调用）。
   * 关键：一切以请求令牌登记的目标为准，不看当前 UI 正在编辑哪个地块。
   */
  function routeLocation(requestId, point) {
    const request = router.get(requestId)
    if (!request) return { outcome: 'unknown-request', requestId }
    if (request.released || request.state === 'released') {
      return { outcome: 'released', requestId, plotId: request.plotId }
    }
    const target = drafts.get(request.plotId)
    if (!target) return { outcome: 'draft-missing', requestId, plotId: request.plotId }
    if (target.id !== request.draftId) {
      // 草稿已被新建/替换（例如已登记后开了下一次巡检），旧回调不得写入新草稿。
      router.complete(requestId, 'superseded')
      return { outcome: 'superseded', requestId, plotId: request.plotId }
    }
    if (target.status === DRAFT_STATE.COMMITTED) {
      // A 已完成登记：迟到的设备读数只属于旧草稿，正式记录保持回查不变。
      router.complete(requestId, 'ignored')
      drafts.clearLocationPendingIf(request.plotId, request.id)
      return { outcome: 'committed', requestId, plotId: request.plotId, recordId: target.recordId }
    }
    const updated = drafts.setPoint(request.plotId, point, { at: now() })
    drafts.clearLocationPendingIf(request.plotId, request.id)
    router.complete(requestId, 'delivered')
    if (current && current.plotId === request.plotId) current = { ...current, draft: updated }
    return {
      outcome: 'applied',
      requestId,
      plotId: request.plotId,
      draftId: request.draftId,
      point: updated.point,
      draft: updated,
      activePlotId,
      routedToActive: activePlotId === request.plotId,
    }
  }

  /** 取消/释放当前地块（或指定地块）的在途定位回调。 */
  function cancelLocate(rawPlotId = activePlotId) {
    const id = normalizePlotId(rawPlotId)
    const released = router.releaseForPlot(id)
    for (const req of released) drafts.clearLocationPendingIf(id, req.id)
    emit('locate-cancelled', { plotId: id, released: released.map((r) => r.id) })
    return released
  }

  /** 已登记地块发起下一次巡检：创建该地块新的唯一草稿并切回编辑态。 */
  function startNewInspection(rawPlotId = activePlotId) {
    const id = normalizePlotId(rawPlotId)
    if (!id) throw new Error('缺少地块编号')
    const draft = drafts.startNew(id, metaFor(id))
    activePlotId = id
    drafts.setActivePlot(id)
    current = { state: 'draft', plotId: id, draft }
    emit('new-draft', { plotId: id, draft })
    return draft
  }

  async function records() {
    return observations.all()
  }

  function flush() {
    drafts.flush()
  }

  return {
    // 依赖与状态
    kv,
    drafts,
    observations,
    router,
    plots,
    // 事件
    on,
    emit,
    // 生命周期 / 查询
    init,
    snapshot,
    plotOptions,
    activePlotId: () => activePlotId,
    activeDraft,
    current: () => current,
    // 地块与编辑
    selectPlot,
    editField,
    startNewInspection,
    // 保存与定位
    save,
    locate,
    routeLocation,
    cancelLocate,
    // 日志 / 导出
    records,
    flush,
  }
}
