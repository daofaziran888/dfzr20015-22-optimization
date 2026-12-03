import { $, notify, action, list } from "./client.js";
import {
  createDeskController,
  formatCoordinates,
  formatTime,
  normalizePlotId,
  STORAGE_KEYS,
} from "./inspection-core.js";

/*
 * 移动端田间巡检工作台（/desk/index.html）。
 * 业务规则与持久化/路由全部在 inspection-core.js，这里只做 DOM 绑定与渲染。
 * 对外暴露 window.fieldDesk，便于现场调试与自动化场景核对状态。
 */

const controller = createDeskController();

// 供自动化/现场排查使用的只读+操作句柄。
window.fieldDesk = {
  controller,
  STORAGE_KEYS,
  formatCoordinates,
  formatTime,
  normalizePlotId,
};
document.dispatchEvent(new CustomEvent("field-desk:ready", { detail: window.fieldDesk }));

const els = {
  status: $("status"),
  plotSelect: $("plot-select"),
  plotCustomToggle: $("plot-custom-toggle"),
  plotCustomRow: $("plot-custom-row"),
  plotCustom: $("plot-custom"),
  plotCustomApply: $("plot-custom-apply"),
  plotChips: $("plot-chips"),
  resume: $("resume"),
  form: $("form"),
  formMode: $("form-mode"),
  site: $("site"),
  note: $("note"),
  locate: $("locate"),
  cancelLocate: $("cancel-locate"),
  location: $("location"),
  review: $("review"),
  save: $("save"),
  newInspection: $("new-inspection"),
  saveHint: $("save-hint"),
  draftList: $("draft-list"),
  items: $("items"),
  exportBtn: $("export"),
};

let draftListRenderScheduled = false;
function scheduleDraftListRender() {
  if (draftListRenderScheduled) return;
  draftListRenderScheduled = true;
  requestAnimationFrame(() => {
    draftListRenderScheduled = false;
    renderDraftList();
  });
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function badge(text, kind) {
  return `<span class="badge badge-${kind}">${escapeHtml(text)}</span>`;
}

/* ------------------------------ 渲染 ------------------------------ */

function renderPlotSelect(snapshot) {
  const current = controller.activePlotId();
  const options = snapshot.plots.slice().sort((a, b) => a.plotId.localeCompare(b.plotId));
  if (current && !options.some((p) => p.plotId === current)) {
    options.unshift({ plotId: current, label: current });
  }
  const html = options
    .map(
      (p) =>
        `<option value="${escapeHtml(p.plotId)}"${p.plotId === current ? " selected" : ""}>` +
        `${escapeHtml(p.label || p.plotId)}${p.crop ? `（${escapeHtml(p.crop)}）` : ""}</option>`,
    )
    .join("");
  if (els.plotSelect.innerHTML !== html) els.plotSelect.innerHTML = html;
}

function renderChips(snapshot) {
  const current = controller.activePlotId();
  // 快捷 chips：内置地块 + 所有出现过草稿/登记的地块。
  const chips = snapshot.plots;
  els.plotChips.innerHTML = chips
    .map(
      (p) =>
        `<button type="button" class="chip${p.plotId === current ? " is-active" : ""}"` +
        ` data-plot-chip="${escapeHtml(p.plotId)}" aria-pressed="${p.plotId === current}">` +
        `${escapeHtml(p.plotId)}</button>`,
    )
    .join("");
}

function renderResume(current) {
  if (!current) {
    els.resume.className = "resume-banner";
    els.resume.textContent = "";
    return;
  }
  if (current.state === "committed" && current.record) {
    const r = current.record;
    els.resume.className = "resume-banner is-ok";
    els.resume.innerHTML =
      `<strong>✓ 地块 ${escapeHtml(current.plotId)} 的巡检已完成登记</strong>` +
      `<p>回执时间：${escapeHtml(formatTime(r.savedAt || r.created))}。` +
      `该正式记录只用于回查，不会再以未交草稿出现；如需再次巡检，请点「为该地块新建巡检」。</p>`;
    return;
  }
  if (current.state === "draft") {
    const d = current.draft;
    const warn = Boolean(current.interruptedSave || current.recoveredMissingRecord);
    els.resume.className = `resume-banner ${warn ? "is-warn" : "is-info"}`;
    const reason = current.interruptedSave
      ? "上次点了保存但没看到回执，重开对账后正式库中没有登记，已恢复为<b>可续办的唯一草稿</b>。"
      : current.recoveredMissingRecord
        ? "本机正式登记未找到，已把内容恢复为可续办草稿。"
        : `已恢复地块 <b>${escapeHtml(current.plotId)}</b> 的续办草稿`;
    const edited = d?.updatedAt ? `最后编辑 ${escapeHtml(formatTime(d.updatedAt))}；` : "";
    const coord = d?.point ? `坐标 ${escapeHtml(formatCoordinates(d.point))}；` : "尚未定位；";
    els.resume.innerHTML =
      `<strong>${warn ? "⚠ 保存回执未确认" : "✎ 续办草稿已恢复"}</strong>` +
      `<p>${reason}${edited}${coord}此前填写的笔记保留在下方。</p>`;
    return;
  }
  els.resume.className = "resume-banner is-info";
  els.resume.innerHTML =
    `<strong>地块 ${escapeHtml(current.plotId)} 暂无未完成巡检</strong>` +
    `<p>在下方填写笔记或记录位置，内容会立即保存为该地块的续办草稿。</p>`;
}

function renderLocationState(draft) {
  const pending = draft?.location?.state === "pending";
  if (pending) {
    els.location.textContent = "正在等待定位回调…（结果只会写入本地块草稿）";
    els.location.classList.add("is-pending");
    els.cancelLocate.hidden = false;
    els.locate.disabled = true;
  } else {
    els.location.textContent = formatCoordinates(draft?.point ?? null);
    els.location.classList.remove("is-pending");
    els.cancelLocate.hidden = true;
    els.locate.disabled = false;
  }
}

function syncFieldValue(el, value) {
  const next = value ?? "";
  // 正在该字段输入时不要用重绘覆盖（store 已随 input 同步），避免光标跳动。
  if (document.activeElement === el) return;
  if (el.value !== next) el.value = next;
}

function renderForm(current) {
  const reviewMode = current?.state === "committed" && current.record;
  els.form.dataset.mode = reviewMode ? "review" : "edit";

  if (reviewMode) {
    const r = current.record;
    const d = current.draft;
    els.formMode.textContent = "正式记录 · 仅可回查";
    els.formMode.className = "mode-tag mode-tag-ok";
    syncFieldValue(els.site, r.site ?? d?.site ?? "");
    syncFieldValue(els.note, r.note ?? d?.note ?? "");
    els.site.disabled = true;
    els.note.disabled = true;
    renderLocationState(d ?? { point: r.point ?? null, location: { state: "idle" } });
    els.review.hidden = false;
    els.review.className = "review-card";
    els.review.innerHTML =
      `<div class="review-meta">` +
      `<span>登记编号：${escapeHtml((r.commitId || r.id || "").slice(0, 13))}</span>` +
      `<span>登记时间：${escapeHtml(formatTime(r.savedAt || r.created))}</span>` +
      `<span>地块：${escapeHtml(r.plotLabel || current.plotId)}</span>` +
      `</div>` +
      `<p class="review-note">${escapeHtml(r.note || "")}</p>`;
    els.save.hidden = true;
    els.save.disabled = true;
    els.newInspection.hidden = false;
    els.locate.disabled = true;
    els.cancelLocate.hidden = true;
    els.saveHint.textContent = "这是已保存成功的正式登记，仅用于回查；迟到的定位读数不会改写它。";
    return;
  }

  // 编辑态（draft / empty）
  const draft = current?.draft ?? controller.activeDraft();
  els.formMode.textContent = current?.state === "draft" ? "续办草稿 · 可继续填写" : "新巡检 · 自动存草稿";
  els.formMode.className = "mode-tag mode-tag-draft";
  els.site.disabled = false;
  els.note.disabled = false;
  syncFieldValue(els.site, draft?.site ?? "");
  syncFieldValue(els.note, draft?.note ?? "");
  renderLocationState(draft ?? null);
  els.review.hidden = true;
  els.review.innerHTML = "";
  els.save.hidden = false;
  els.save.disabled = controller.snapshot().saveInFlight;
  els.newInspection.hidden = true;
  els.saveHint.textContent =
    "输入即存草稿（localStorage）；点保存后写入正式登记（IndexedDB）并给出回执。回执前休眠或断页，重开时会自动对账。";
}

function renderDraftList() {
  const drafts = controller.snapshot().activeDrafts;
  if (!drafts.length) {
    els.draftList.innerHTML = `<p class="empty-hint">暂无未提交的地块草稿。填写观察后会按地块出现在这里。</p>`;
    return;
  }
  els.draftList.innerHTML = drafts
    .map((d) => {
      const pending = d.location?.state === "pending";
      const excerpt = (d.note || "").trim().replace(/\s+/g, " ").slice(0, 70);
      return (
        `<article class="draft-card" data-plot-card="${escapeHtml(d.plotId)}">` +
        `<div class="draft-head">` +
        `<strong>${escapeHtml(d.plotLabel || d.plotId)}</strong>` +
        `<span class="badges">` +
        badge(d.status === "committing" ? "保存对账中" : "续办草稿", d.status === "committing" ? "warn" : "draft") +
        (pending ? badge("定位回调在途", "locating") : "") +
        `</span></div>` +
        `<p class="draft-excerpt">${escapeHtml(excerpt || "（还没有笔记）")}</p>` +
        `<small class="draft-meta">点位：${escapeHtml(d.site || "未命名点位")} · ` +
        `坐标：${escapeHtml(formatCoordinates(d.point))} · 编辑于 ${escapeHtml(formatTime(d.updatedAt))}</small>` +
        `<div class="draft-actions">` +
        `<button type="button" class="secondary" data-resume-plot="${escapeHtml(d.plotId)}">继续填写</button>` +
        (pending
          ? `<button type="button" class="secondary" data-cancel-plot="${escapeHtml(d.plotId)}">释放回调</button>`
          : "") +
        `</div></article>`
      );
    })
    .join("");
}

function renderRecords(records) {
  list(
    records,
    (el, row) => {
      const title = document.createElement("strong");
      title.className = "record-title";
      const plot = document.createElement("span");
      plot.className = "badge badge-ok record-plot";
      plot.textContent = row.plotLabel || row.plotId || "旧版记录";
      title.append(plot, document.createTextNode(` ${row.site || "未命名点位"}`));
      const text = document.createElement("p");
      text.className = "record-note";
      text.textContent = row.note || "";
      const meta = document.createElement("small");
      meta.className = "record-meta";
      meta.textContent =
        `${formatTime(row.savedAt || row.created)} · ${formatCoordinates(row.point)}` +
        (row.kind === "field-inspection" ? " · 正式登记" : "");
      el.append(title, text, meta);
    },
    "本机尚无正式登记。保存成功的巡检会列在这里，可随时回查。",
  );
}

function renderAll() {
  const snapshot = controller.snapshot();
  renderPlotSelect(snapshot);
  renderChips(snapshot);
  const current = controller.current();
  renderResume(current);
  renderForm(current);
  renderDraftList();
}

async function refreshRecords() {
  try {
    renderRecords(await controller.records());
  } catch (err) {
    notify(`本机日志读取失败：${err.message}`, true);
  }
}

/* ------------------------------ 交互 ------------------------------ */

async function switchPlot(rawId, { silent = false } = {}) {
  const id = normalizePlotId(rawId);
  if (!id) return;
  try {
    await controller.selectPlot(id);
    els.plotCustom.value = "";
    renderAll();
    const current = controller.current();
    if (!silent) {
      if (current?.state === "committed") {
        notify(`地块 ${id} 已有正式登记，仅供回查；要再记一次请点「为该地块新建巡检」`);
      } else if (current?.state === "draft") {
        notify(current.interruptedSave ? `已恢复 ${id} 的草稿（上次保存待对账）` : `已继续地块 ${id} 的续办草稿`);
      } else {
        notify(`已切换到地块 ${id}，填写内容将单独存为该地块草稿`);
      }
    }
  } catch (err) {
    notify(err.message, true);
  }
}

els.plotSelect.addEventListener("change", () => {
  if (els.plotSelect.value) void switchPlot(els.plotSelect.value);
});

els.plotCustomToggle.addEventListener("click", () => {
  const hidden = !els.plotCustomRow.hidden;
  els.plotCustomRow.hidden = hidden;
  els.plotCustomToggle.setAttribute("aria-expanded", String(!hidden));
  if (!hidden) els.plotCustom.focus();
});

function applyCustomPlot() {
  const id = els.plotCustom.value.trim();
  if (!id) {
    notify("请输入地块编号，例如 A、B 或 PLOT-A01", true);
    return;
  }
  els.plotCustomRow.hidden = true;
  els.plotCustomToggle.setAttribute("aria-expanded", "false");
  void switchPlot(id);
}
els.plotCustomApply.addEventListener("click", applyCustomPlot);
els.plotCustom.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    applyCustomPlot();
  }
});

els.plotChips.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-plot-chip]");
  if (btn) void switchPlot(btn.dataset.plotChip);
});

els.draftList.addEventListener("click", (e) => {
  const resume = e.target.closest("[data-resume-plot]");
  if (resume) {
    void switchPlot(resume.dataset.resumePlot);
    return;
  }
  const cancel = e.target.closest("[data-cancel-plot]");
  if (cancel) {
    const id = cancel.dataset.cancelPlot;
    const released = controller.cancelLocate(id);
    renderAll();
    notify(released.length ? `已释放地块 ${id} 的 ${released.length} 个定位回调` : `地块 ${id} 没有在途定位回调`);
  }
});

// 表单输入：每次按键同步落盘到当前地块草稿（休眠/被杀后笔记对得上）。
els.form.addEventListener("input", (e) => {
  if (e.target === els.site || e.target === els.note) {
    controller.editField(e.target.id, e.target.value);
    scheduleDraftListRender();
  }
});

// 控制器事件 → 轻量 UI 同步（输入中的表单字段不在此重绘，避免光标跳动）。
controller.on("locate-start", ({ plotId }) => {
  if (plotId === controller.activePlotId()) renderLocationState(controller.activeDraft());
  scheduleDraftListRender();
});
controller.on("location-applied", (outcome) => {
  if (outcome.routedToActive) renderLocationState(controller.activeDraft());
  scheduleDraftListRender();
});
controller.on("location-error", () => renderAll());
controller.on("locate-cancelled", () => renderAll());
controller.on("save-start", () => {
  els.save.disabled = true;
});
controller.on("save-end", () => {
  if (controller.current()?.state !== "committed") els.save.disabled = false;
});
controller.on("save-receipt", () => {
  renderAll();
  void refreshRecords();
});
controller.on("save-error", () => renderAll());
controller.on("new-draft", () => renderAll());

// 定位：不用 action() 的共享 busy 锁——A 的回调在途时，切到 B 仍可发起 B 自己的
// 定位；每次请求由 core 绑定 {地块, 草稿} 令牌，回调按令牌路由，互不串坐标。
els.locate.addEventListener("click", async () => {
  const plotId = controller.activePlotId();
  if (controller.activeDraft()?.location?.state === "pending") {
    notify(`地块 ${plotId} 正在等待定位结果，请稍候或点「释放定位回调」`);
    return;
  }
  try {
    const outcome = await controller.locate();
    renderAll();
    if (outcome.outcome === "applied") {
      if (outcome.routedToActive) {
        notify(`定位已加入地块 ${outcome.plotId} 的草稿`);
      } else {
        notify(`迟到的定位结果已归入地块 ${outcome.plotId} 的草稿，未影响当前地块`);
      }
    } else if (outcome.outcome === "committed") {
      notify(`地块 ${outcome.plotId} 已登记，迟到坐标未改写正式记录`);
    } else if (outcome.outcome === "released") {
      notify("该定位回调已释放，结果未写入");
    }
  } catch (err) {
    renderAll();
    notify(err?.message || "定位失败", true);
  }
});

els.cancelLocate.addEventListener("click", () => {
  const id = controller.activePlotId();
  const released = controller.cancelLocate(id);
  renderAll();
  notify(released.length ? `已释放地块 ${id} 的定位回调` : "当前地块没有在途定位");
});

els.newInspection.addEventListener("click", () => {
  const draft = controller.startNewInspection();
  renderAll();
  notify(`已为地块 ${draft.plotId} 新建续办草稿，可继续填写`);
  els.note.focus();
});

// 保存：action 包装会捕获错误并红字提示；成功回执在这里提示并刷新日志。
action(els.form, "submit", async () => {
  const result = await controller.save();
  renderAll();
  await refreshRecords();
  if (result.state === "committed") {
    const label = result.record?.plotLabel || result.plotId;
    notify(`✓ 地块 ${label} 的巡检已保存在本机并生成回执，可在下方正式登记中回查`);
  }
});

action(els.exportBtn, "click", async () => {
  const records = await controller.records();
  const payload = {
    exportedAt: new Date().toISOString(),
    source: "field-desk",
    records,
    drafts: controller.snapshot().drafts,
  };
  const url = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = `field-notebook-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  notify(`已导出 ${records.length} 条正式登记与 ${payload.drafts.length} 份草稿`);
});

/* --------------------- 休眠 / 重开可靠性钩子 --------------------- */

function flushOnHide() {
  try {
    controller.flush();
  } catch {
    /* 落盘失败已在写入路径提示 */
  }
}
window.addEventListener("pagehide", flushOnHide);
window.addEventListener("beforeunload", flushOnHide);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") flushOnHide();
  if (document.visibilityState === "visible") renderAll();
});
// bfcache 恢复时 DOM 与控制器内存仍在，按状态重绘一次。
window.addEventListener("pageshow", () => renderAll());

// 请求浏览器尽量保留本机存储，降低系统清理草稿的概率。
if (navigator.storage?.persist) {
  navigator.storage.persist().catch(() => {});
}

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("./sw.js").catch(() => notify("离线启动未就绪，请联网重开一次", true));
}

/* ------------------------------ 启动 ------------------------------ */

async function boot() {
  await controller.init();
  // 首次打开且没有上次地块时，默认落到第一个内置地块，表单可直接填写。
  if (!controller.activePlotId()) {
    await controller.selectPlot(controller.plots[0].plotId);
  }
  renderAll();
  await refreshRecords();
}

boot().catch((err) => notify(err?.message || "工作台初始化失败", true));
