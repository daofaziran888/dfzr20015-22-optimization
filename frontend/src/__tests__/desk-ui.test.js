/**
 * desk 移动端页面 DOM 集成测试：
 * 加载真实 public/desk/index.html 与 main.js，在 happy-dom + fake-indexeddb 下
 * 用可控 geolocation 驱动完整 A/B 剧本，校验真实 DOM 渲染与存储状态。
 */
import 'fake-indexeddb/auto'
import { describe, it, expect, beforeAll } from 'vitest'
import deskHtml from '../../public/desk/index.html?raw'
import { createDeskController } from '../../public/desk/inspection-core.js'

const A_NOTE = 'A 地块：南坡样点稻叶出现褐色条斑，约两成叶片'
const B_NOTE = 'B 地块：北区小麦拔节正常，未见虫害'
// W3C GeolocationCoords 形状（mock navigator.geolocation 成功回调）。
const A_GEO = { latitude: 30.2849, longitude: 120.1531, accuracy: 18 }
const B_GEO = { latitude: 31.2304, longitude: 121.4737, accuracy: 9 }
const A_POINT = { lat: A_GEO.latitude, lon: A_GEO.longitude, accuracy: A_GEO.accuracy }
const B_POINT = { lat: B_GEO.latitude, lon: B_GEO.longitude, accuracy: B_GEO.accuracy }

const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms))

async function waitFor(predicate, label, timeout = 8000) {
  const start = Date.now()
  let lastError
  while (Date.now() - start < timeout) {
    try {
      const value = await predicate()
      if (value) return value
    } catch (err) {
      lastError = err
    }
    await tick(10)
  }
  throw new Error(`等待超时：${label}${lastError ? `（${lastError.message}）` : ''}`)
}

function setValue(el, value) {
  el.value = value
  el.dispatchEvent(new window.Event('input', { bubbles: true }))
}

describe('/desk 移动端页面 A/B 续办场景（真实 DOM）', () => {
  let geoMock
  let doc

  beforeAll(async () => {
    localStorage.clear()
    if (!globalThis.requestAnimationFrame) {
      globalThis.requestAnimationFrame = (cb) => setTimeout(() => cb(Date.now()), 0)
    }
    doc = document

    // 注入页面 markup；去掉 <script> 标签（main.js 由本测试动态导入，避免 happy-dom 同步抓取）。
    const bodyHtml = deskHtml
      .match(/<body[^>]*>([\s\S]*?)<\/body>/i)[1]
      .replace(/<script[\s\S]*?<\/script>/gi, '')
    doc.body.innerHTML = bodyHtml

    // 可控 geolocation：getCurrentPosition 捕获成功回调，测试按需兑现。
    const captured = []
    geoMock = {
      calls: captured,
      getCurrentPosition(success, error) {
        captured.push({ success, error })
      },
      emitSuccess(index, coords) {
        captured[index].success({ coords, timestamp: Date.now() })
      },
    }
    Object.defineProperty(navigator, 'geolocation', {
      value: geoMock,
      configurable: true,
      writable: true,
    })
    if (!navigator.serviceWorker) {
      Object.defineProperty(navigator, 'serviceWorker', {
        value: { register: () => Promise.resolve() },
        configurable: true,
      })
    } else {
      navigator.serviceWorker.register = () => Promise.resolve()
    }

    await import('../../public/desk/main.js')
    await waitFor(() => doc.querySelector('#plot-select option'), '地块选择器渲染')
    await waitFor(() => window.fieldDesk?.controller?.current?.(), '启动对账完成')
    await tick(30)
  }, 30000)

  it('A 迟到回调不串 B、重开对账区分正式记录与唯一草稿', async () => {
    const c = window.fieldDesk.controller

    // 1) 用现场约定编号 A 进入地块。
    setValue(doc.getElementById('plot-custom'), 'A')
    doc.getElementById('plot-custom-apply').click()
    await waitFor(() => doc.getElementById('plot-select').value === 'A', '切换到 A')
    expect(c.activePlotId()).toBe('A')

    // 2) 填写 A 的点位与笔记（每次输入同步落盘）。
    setValue(doc.getElementById('site'), '南坡二号样点')
    setValue(doc.getElementById('note'), A_NOTE)
    await waitFor(
      () =>
        JSON.parse(localStorage.getItem('field-notebook:drafts:v2')).drafts.find(
          (d) => d.plotId === 'A',
        )?.note === A_NOTE,
      'A 笔记落盘',
    )

    // 3) A 发起定位，回调保持在途。
    doc.getElementById('locate').click()
    await waitFor(() => c.router.pendingForPlot('A').length === 1, 'A 定位在途')
    expect(doc.getElementById('cancel-locate').hidden).toBe(false)

    // 4) 同事转去记 B 并填写。
    setValue(doc.getElementById('plot-custom'), 'B')
    doc.getElementById('plot-custom-apply').click()
    await waitFor(() => doc.getElementById('plot-select').value === 'B', '切换到 B')
    setValue(doc.getElementById('site'), '北区样点')
    setValue(doc.getElementById('note'), B_NOTE)
    await tick(30)
    expect(doc.getElementById('location').textContent).toContain('尚未定位')

    // 5) A 的定位仍在途时，B 也发起自己的定位（两个令牌并存，互不阻塞）。
    doc.getElementById('locate').click()
    await waitFor(() => c.router.pendingForPlot('B').length === 1, 'B 定位在途')
    expect(geoMock.calls).toHaveLength(2) // call0=A, call1=B
    expect(doc.getElementById('location').textContent).toContain('等待定位')

    // 6) A 的迟到定位回调在 B 正在填写/等待时到达（geo 第 0 个调用属于 A）。
    geoMock.emitSuccess(0, A_GEO)
    await waitFor(() => c.drafts.get('A')?.point != null, 'A 坐标路由到 A 草稿')
    await waitFor(() => doc.getElementById('status').textContent.includes('归入地块 A'), 'A 回调已归位提示')
    await tick(40)
    // B 的位置读数仍是 B 自己的等待态，绝不能显示 A 的坐标；B 草稿无坐标。
    expect(doc.getElementById('location').textContent).not.toContain('30.28490')
    expect(doc.getElementById('location').textContent).toContain('等待定位')
    expect(c.drafts.get('B').point).toBeNull()
    expect(c.drafts.get('A').point.lat).toBeCloseTo(A_POINT.lat, 5)

    // 7) B 的回调到达（geo 第 1 个调用属于 B），B 读数更新为 B 坐标。
    geoMock.emitSuccess(1, B_GEO)
    await waitFor(() => doc.getElementById('location').textContent.includes('121.47370'), 'B 坐标显示')
    expect(doc.getElementById('location').textContent).toContain('121.47370')
    expect(c.drafts.get('B').point).toMatchObject({ lat: B_POINT.lat, lon: B_POINT.lon })

    // 8) 返回 A：仍是可续办草稿，笔记与 A 坐标完整；草稿列表含 A、B 两张卡。
    const select = doc.getElementById('plot-select')
    select.value = 'A'
    select.dispatchEvent(new window.Event('change', { bubbles: true }))
    await waitFor(() => doc.getElementById('note').value === A_NOTE, '返回 A 后恢复 A 笔记')
    expect(doc.getElementById('form').dataset.mode).toBe('edit')
    expect(doc.getElementById('site').value).toBe('南坡二号样点')
    expect(doc.getElementById('location').textContent).toContain('30.28490')
    const cardPlots = [...doc.querySelectorAll('[data-plot-card]')].map((el) => el.dataset.plotCard).sort()
    expect(cardPlots).toEqual(['A', 'B'])

    // 9) 保存 A：出现回执并转入仅回查的正式记录态；未交草稿列表只剩 B；日志含 A。
    doc.getElementById('form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }))
    await waitFor(() => doc.getElementById('form').dataset.mode === 'review', 'A 保存后转回查态')
    expect(doc.getElementById('save').hidden).toBe(true)
    expect(doc.getElementById('new-inspection').hidden).toBe(false)
    expect(doc.getElementById('resume').textContent).toContain('已完成登记')
    await waitFor(
      () => [...doc.querySelectorAll('[data-plot-card]')].map((el) => el.dataset.plotCard).join(',') === 'B',
      '未交草稿只剩 B',
    )
    await waitFor(() => doc.getElementById('items').textContent.includes(A_NOTE), 'A 进入本机日志')
    expect(doc.getElementById('items').textContent).toContain(A_NOTE)
    const aRecord = (await c.records()).find((r) => r.plotId === 'A')
    expect(aRecord.note).toBe(A_NOTE)
    expect(aRecord.point.lat).toBeCloseTo(A_POINT.lat, 5)

    // 10) 模拟刷新/重开：新控制器读同一份 localStorage + IndexedDB 对账。
    const c2 = createDeskController()
    const snap = await c2.init()
    expect(snap.activePlotId).toBe('A')
    expect(snap.current.state).toBe('committed')
    const bAfterReopen = await c2.selectPlot('B')
    expect(bAfterReopen.state).toBe('draft')
    expect(bAfterReopen.draft.note).toBe(B_NOTE)
    expect(bAfterReopen.draft.point).toMatchObject({ lat: B_POINT.lat })
  }, 20000)
})
