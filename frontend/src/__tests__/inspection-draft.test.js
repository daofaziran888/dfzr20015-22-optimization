/**
 * 移动端分地块续办草稿场景测试（与 public/desk/main.js 共用 inspection-core.js）
 *
 * 完整复现验收剧本：
 *  A 发起定位（回调迟到）→ 点保存 A 但回执未明 → 休眠/重开 → 转去记 B
 *  → 释放 A 的旧回调 → 返回 A 核对（正式记录仅回查 / 唯一可续办草稿）
 *  → A 的迟到坐标不得串到 B，B 的笔记与位置独立恢复。
 */
import 'fake-indexeddb/auto'
import { describe, it, expect, beforeEach } from 'vitest'
import {
  createDeskController,
  createLocalKV,
  createIdbObservationRepo,
  DraftStore,
  LocationRouter,
  reconcilePlot,
  STORAGE_KEYS,
  DRAFT_STATE,
  LEGACY_PLOT_ID,
} from '../../public/desk/inspection-core.js'

const A = 'A'
const B = 'B'
const A_NOTE = 'A 地块：南坡样点稻叶出现褐色条斑，约两成叶片'
const B_NOTE = 'B 地块：北区小麦拔节正常，未见虫害'
const A_POINT = { lat: 30.2841, lon: 120.1523, accuracy: 12 }
const A_LATE_POINT = { lat: 30.2849, lon: 120.1531, accuracy: 18 }
const B_POINT = { lat: 31.2304, lon: 121.4737, accuracy: 9 }

/** 每次 requestPosition 产生一个可控 deferred，模拟可迟到/可释放的定位回调。 */
class ControlledLocator {
  constructor() {
    this.calls = []
    this.supported = true
  }
  requestPosition() {
    let resolve
    let reject
    const promise = new Promise((res, rej) => {
      resolve = res
      reject = rej
    })
    const call = { promise, resolve, reject }
    this.calls.push(call)
    return promise
  }
  resolve(index, point) {
    this.calls[index].resolve(point)
  }
  reject(index, err) {
    this.calls[index].reject(err)
  }
  async settle(index, value) {
    this.resolve(index, value)
    return this.calls[index].promise
  }
}

function uniqueRepo() {
  return createIdbObservationRepo({ dbName: `desk-test-${Math.random().toString(36).slice(2)}` })
}

/** 模拟「保存写入中途页面被杀」：put 永不完成，读操作走真实库（库里没有新记录）。 */
function hangingPutRepo(realRepo) {
  return {
    put: () => new Promise(() => {}),
    get: (id) => realRepo.get(id),
    all: () => realRepo.all(),
    latestForPlot: (p) => realRepo.latestForPlot(p),
  }
}

function newSession({ kv, observations, locator } = {}) {
  return createDeskController({
    kv: kv ?? createLocalKV(localStorage),
    observations: observations ?? uniqueRepo(),
    locator: locator ?? new ControlledLocator(),
  })
}

beforeEach(() => {
  localStorage.clear()
})

describe('分地块草稿分别恢复', () => {
  it('A、B 的笔记与坐标各自持久化，重开后按地块取回', async () => {
    const kv = createLocalKV(localStorage)
    const repo = uniqueRepo()
    const c1 = newSession({ kv, observations: repo, locator: new ControlledLocator() })
    await c1.init()
    await c1.selectPlot(A)
    c1.editField('site', '南坡二号样点')
    c1.editField('note', A_NOTE)
    c1.drafts.setPoint(A, A_POINT)

    await c1.selectPlot(B)
    c1.editField('site', '北区连片样点')
    c1.editField('note', B_NOTE)
    c1.drafts.setPoint(B, B_POINT)

    // 模拟刷新/重开：同一 localStorage 与 IndexedDB，全新控制器与路由。
    const c2 = newSession({ kv, observations: repo, locator: new ControlledLocator() })
    await c2.init()
    expect(c2.activePlotId()).toBe(B) // 上次活动地块是 B
    const bCurrent = await c2.selectPlot(B)
    expect(bCurrent.state).toBe('draft')
    expect(bCurrent.draft.note).toBe(B_NOTE)
    expect(bCurrent.draft.point).toMatchObject(B_POINT)

    const aCurrent = await c2.selectPlot(A)
    expect(aCurrent.state).toBe('draft')
    expect(aCurrent.draft.note).toBe(A_NOTE)
    expect(aCurrent.draft.point).toMatchObject(A_POINT)

    const ids = c2.drafts.activeDrafts().map((d) => d.plotId).sort()
    expect(ids).toEqual([A, B])
  })

  it('旧版单草稿键自动迁移到「未分地块」并保留笔记坐标与稳定 id', () => {
    localStorage.setItem(
      STORAGE_KEYS.legacyDraft,
      JSON.stringify({ id: 'legacy-uuid-1', site: '老点位', note: '旧版笔记', point: { lat: 1, lon: 2, accuracy: 3 } }),
    )
    const store = new DraftStore(createLocalKV(localStorage))
    const draft = store.get(LEGACY_PLOT_ID)
    expect(draft).not.toBeNull()
    expect(draft.id).toBe('legacy-uuid-1')
    expect(draft.site).toBe('老点位')
    expect(draft.note).toBe('旧版笔记')
    expect(draft.point).toMatchObject({ lat: 1, lon: 2, accuracy: 3 })
  })
})

describe('保存回执对账：已完成 A 只回查，未完成 A 是唯一草稿', () => {
  it('分支一：A 保存已落正式库但没看到回执 → 重开判定正式记录，不再以未交草稿出现；迟到坐标不改写', async () => {
    const kv = createLocalKV(localStorage)
    const repo = uniqueRepo()
    const loc1 = new ControlledLocator()
    const c1 = newSession({ kv, observations: repo, locator: loc1 })
    await c1.init()
    await c1.selectPlot(A)
    c1.editField('site', '南坡二号样点')
    c1.editField('note', A_NOTE)

    // A 发起定位，回调迟到。
    const locateA = c1.locate()
    const aReq = c1.router.pendingForPlot(A)[0]
    expect(aReq).toBeTruthy()

    // 点保存且正式写入完成（现场因休眠没看到回执）。
    const saveResult = await c1.save()
    expect(saveResult.state).toBe('committed')
    const formalId = saveResult.record.id
    expect(formalId).toBe(c1.drafts.get(A).id)

    // A 的迟到坐标在登记之后才到：路由判定 A 已登记，忽略读数。
    loc1.resolve(0, A_LATE_POINT)
    const routeOutcome = await locateA
    expect(routeOutcome.outcome).toBe('committed')
    const formal = await repo.get(formalId)
    expect(formal.note).toBe(A_NOTE)
    expect(formal.point).toBeNull()
    expect(c1.drafts.get(A).status).toBe(DRAFT_STATE.COMMITTED)

    // —— 同事重开手机 ——
    const loc2 = new ControlledLocator()
    const c2 = newSession({ kv, observations: repo, locator: loc2 })
    await c2.init()
    const aAfterReopen = await c2.selectPlot(A)
    expect(aAfterReopen.state).toBe('committed')
    expect(aAfterReopen.record.id).toBe(formalId)
    expect(aAfterReopen.record.note).toBe(A_NOTE)
    expect(c2.drafts.activeDrafts().some((d) => d.plotId === A)).toBe(false)

    // —— 转去记 B：B 的笔记与位置独立 ——
    await c2.selectPlot(B)
    c2.editField('site', '北区样点')
    c2.editField('note', B_NOTE)
    const locateB = c2.locate()
    loc2.resolve(0, B_POINT)
    const bOutcome = await locateB
    expect(bOutcome.outcome).toBe('applied')
    expect(bOutcome.routedToActive).toBe(true)
    expect(c2.drafts.get(B).note).toBe(B_NOTE)
    expect(c2.drafts.get(B).point).toMatchObject(B_POINT)

    // —— 再返回 A：仍是只可回查的正式记录；B 不受影响 ——
    const aAgain = await c2.selectPlot(A)
    expect(aAgain.state).toBe('committed')
    expect(aAgain.record.point).toBeNull()
    expect(c2.drafts.get(B).note).toBe(B_NOTE)
    expect(c2.drafts.get(B).point).toMatchObject(B_POINT)

    // 正式日志中 A、B 各归各地块。
    const records = await c2.records()
    expect(records.find((r) => r.plotId === A)?.note).toBe(A_NOTE)
    expect(records.filter((r) => r.plotId === B)).toHaveLength(0) // B 尚未保存
  })

  it('分支二：A 保存意图已落盘但正式库无记录 → 重开恢复唯一可续办草稿，释放旧回调后 A 仍能接收新读数，且不串 B', async () => {
    const kv = createLocalKV(localStorage)
    const realRepo = uniqueRepo()
    const loc1 = new ControlledLocator()
    // 会话一：正式库写入挂起（模拟回执前休眠/被杀）。
    const c1 = newSession({ kv, observations: hangingPutRepo(realRepo), locator: loc1 })
    await c1.init()
    await c1.selectPlot(A)
    c1.editField('site', '南坡二号样点')
    c1.editField('note', A_NOTE)

    const locateA1 = c1.locate()
    const oldReq = c1.router.pendingForPlot(A)[0]

    // 点保存：markCommitting 同步落盘后，put 永久挂起。
    const savePromise = c1.save()
    await Promise.resolve()
    const persistedMap = JSON.parse(localStorage.getItem(STORAGE_KEYS.drafts))
    expect(persistedMap.drafts.find((d) => d.plotId === A).status).toBe(DRAFT_STATE.COMMITTING)
    void savePromise

    // 休眠前释放 A 的在途回调：之后兑现的迟到读数不得写入。
    const released = c1.cancelLocate(A)
    expect(released.map((r) => r.id)).toContain(oldReq.id)
    loc1.resolve(0, A_LATE_POINT)
    const oldOutcome = await locateA1
    expect(oldOutcome.outcome).toBe('released')
    expect(c1.drafts.get(A).point).toBeNull()

    // —— 同事重开手机（新控制器；真实正式库中没有 A 记录）——
    const loc2 = new ControlledLocator()
    const c2 = newSession({ kv, observations: realRepo, locator: loc2 })
    const snap = await c2.init()
    // 新会话不继承旧上下文的回调路由，并清掉持久化的「定位中」标记。
    expect(c2.router.pendingForPlot(A)).toHaveLength(0)
    expect(c2.drafts.get(A).location.state).toBe('idle')
    // init 即完成上次保存的对账：committing 但正式库无记录 → 恢复为草稿并带中断标记。
    expect(snap.current.state).toBe('draft')
    expect(snap.current.interruptedSave).toBe(true)

    const aAfter = await c2.selectPlot(A)
    expect(aAfter.state).toBe('draft')
    expect(aAfter.draft.note).toBe(A_NOTE)
    expect(aAfter.draft.site).toBe('南坡二号样点')
    expect(c2.drafts.activeDrafts().filter((d) => d.plotId === A)).toHaveLength(1)

    // —— A 重新发起定位，随后切到 B 填写；A 的回调在 B 正在填写时到达 ——
    const locateA2 = c2.locate()
    const aReq2 = c2.router.pendingForPlot(A)[0]
    await c2.selectPlot(B)
    c2.editField('site', '北区样点')
    c2.editField('note', B_NOTE)
    const locateB = c2.locate()
    const bReq = c2.router.pendingForPlot(B)[0]
    expect(c2.activePlotId()).toBe(B)

    // A 的迟到回调先到（loc2 第 0 个调用是 A，第 1 个是 B）。
    loc2.resolve(0, A_POINT)
    const aRoute = await locateA2
    expect(aRoute.outcome).toBe('applied')
    expect(aRoute.plotId).toBe(A)
    expect(aRoute.routedToActive).toBe(false)
    // 当前活动地块 B 的草稿坐标仍为空，证明没有串坐标。
    expect(c2.activeDraft().plotId).toBe(B)
    expect(c2.activeDraft().point).toBeNull()
    expect(c2.drafts.get(A).point).toMatchObject(A_POINT)

    // B 自己的回调到达。
    loc2.resolve(1, B_POINT)
    const bRoute = await locateB
    expect(bRoute.outcome).toBe('applied')
    expect(bRoute.routedToActive).toBe(true)
    expect(c2.drafts.get(B).point).toMatchObject(B_POINT)

    // —— 返回 A：可续办草稿，笔记与 A 坐标都在；B 不受影响 ——
    const aFinal = await c2.selectPlot(A)
    expect(aFinal.state).toBe('draft')
    expect(aFinal.draft.note).toBe(A_NOTE)
    expect(aFinal.draft.point).toMatchObject(A_POINT)
    expect(c2.drafts.get(B).note).toBe(B_NOTE)
    expect(c2.drafts.get(B).point).toMatchObject(B_POINT)

    // A 重新保存成功 → A 转正式记录并离开未交草稿列表；B 仍是唯一未交草稿。
    const receipt = await c2.save()
    expect(receipt.state).toBe('committed')
    const aCommitted = await c2.selectPlot(A)
    expect(aCommitted.state).toBe('committed')
    expect(c2.drafts.activeDrafts().map((d) => d.plotId)).toEqual([B])
    const aRecords = (await c2.records()).filter((r) => r.plotId === A)
    expect(aRecords).toHaveLength(1) // 同一稳定 id 幂等，无重复登记
    expect(aRecords[0].note).toBe(A_NOTE)
    expect(aRecords[0].point).toMatchObject(A_POINT)
  })
})

describe('定位回调路由隔离（同会话）', () => {
  it('切到另一地块后到达的坐标只写原地块草稿', async () => {
    const kv = createLocalKV(localStorage)
    const loc = new ControlledLocator()
    const c = newSession({ kv, observations: uniqueRepo(), locator: loc })
    await c.init()
    await c.selectPlot(A)
    c.editField('note', A_NOTE)
    const locateA = c.locate()
    const aReq = c.router.pendingForPlot(A)[0]

    await c.selectPlot(B)
    c.editField('note', B_NOTE)

    const outcome = c.routeLocation(aReq.id, A_LATE_POINT)
    expect(outcome.outcome).toBe('applied')
    expect(outcome.routedToActive).toBe(false)
    expect(c.drafts.get(A).point).toMatchObject(A_LATE_POINT)
    expect(c.drafts.get(B).point).toBeNull()

    loc.resolve(0, A_LATE_POINT)
    await locateA
  })

  it('释放请求后迟到回调被丢弃，坐标不写入', async () => {
    const kv = createLocalKV(localStorage)
    const loc = new ControlledLocator()
    const c = newSession({ kv, observations: uniqueRepo(), locator: loc })
    await c.init()
    await c.selectPlot(A)
    c.editField('note', A_NOTE)
    const locateA = c.locate()
    const req = c.router.pendingForPlot(A)[0]
    const released = c.cancelLocate(A)
    expect(released.map((r) => r.id)).toContain(req.id)

    const outcome = c.routeLocation(req.id, A_POINT)
    expect(outcome.outcome).toBe('released')
    expect(c.drafts.get(A).point).toBeNull()

    loc.resolve(0, A_POINT)
    const settled = await locateA
    expect(settled.outcome).toBe('released')
  })

  it('已登记地块的迟到回调被忽略，正式记录不被改写', async () => {
    const kv = createLocalKV(localStorage)
    const loc = new ControlledLocator()
    const c = newSession({ kv, observations: uniqueRepo(), locator: loc })
    await c.init()
    await c.selectPlot(A)
    c.editField('site', 's')
    c.editField('note', A_NOTE)
    const locateA = c.locate()
    const req = c.router.pendingForPlot(A)[0]
    await c.save()
    const outcome = c.routeLocation(req.id, A_POINT)
    expect(outcome.outcome).toBe('committed')
    loc.resolve(0, A_POINT)
    await locateA.catch(() => {})
    const record = await c.observations.get(c.drafts.get(A).recordId)
    expect(record.point).toBeNull()
  })

  it('Router 原语：releaseForPlot / releaseAll 语义正确', () => {
    const router = new LocationRouter()
    const r1 = router.bind({ plotId: A, draftId: 'd1' })
    const r2 = router.bind({ plotId: B, draftId: 'd2' })
    const r3 = router.bind({ plotId: A, draftId: 'd1' })
    expect(router.pendingForPlot(A).map((r) => r.id).sort()).toEqual([r1.id, r3.id].sort())
    const releasedA = router.releaseForPlot(A)
    expect(releasedA).toHaveLength(2)
    expect(router.get(r1.id).state).toBe('released')
    expect(router.get(r2.id).state).toBe('pending')
    router.releaseAll()
    expect(router.get(r2.id).state).toBe('released')
  })
})

describe('对账边界', () => {
  it('committing 意图 + 正式库已有同 id 记录 → 直接判定已登记（回执迟到）', async () => {
    localStorage.clear()
    const kv = createLocalKV(localStorage)
    const store = new DraftStore(kv)
    const draft = store.ensure(A, { label: 'A' })
    store.markCommitting(A, 'commit-1')
    const repo = uniqueRepo()
    await repo.put({
      id: draft.id,
      plotId: A,
      plotLabel: 'A',
      site: 's',
      note: A_NOTE,
      point: null,
      commitId: 'commit-1',
      savedAt: new Date().toISOString(),
      created: new Date().toISOString(),
    })
    const result = await reconcilePlot(A, { drafts: store, observations: repo })
    expect(result.state).toBe('committed')
    expect(result.record.note).toBe(A_NOTE)
    expect(store.get(A).status).toBe(DRAFT_STATE.COMMITTED)
  })

  it('本地标记已登记但正式库丢失 → 降级为可续办草稿', async () => {
    localStorage.clear()
    const kv = createLocalKV(localStorage)
    const store = new DraftStore(kv)
    store.ensure(A, { label: 'A' })
    store.markCommitted(A, { recordId: 'missing-id' })
    const result = await reconcilePlot(A, { drafts: store, observations: uniqueRepo() })
    expect(result.state).toBe('draft')
    expect(result.recoveredMissingRecord).toBe(true)
    expect(store.get(A).status).toBe(DRAFT_STATE.DRAFT)
  })

  it('同一草稿重复保存幂等：正式库只有一条记录', async () => {
    const kv = createLocalKV(localStorage)
    const c = newSession({ kv, observations: uniqueRepo(), locator: new ControlledLocator() })
    await c.init()
    await c.selectPlot(A)
    c.editField('site', 's')
    c.editField('note', A_NOTE)
    const first = await c.save()
    const second = await c.save()
    expect(second.state).toBe('committed')
    const all = await c.observations.all()
    expect(all.filter((r) => r.plotId === A)).toHaveLength(1)
    expect(first.record.id).toBe(second.record?.id ?? first.record.id)
  })
})
