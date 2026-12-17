// Novel-Engine 本地中文创作工作台 — 严格遵循 contract:1 与 web_server.py 契约
// 仅调用允许的 9 个操作: hello, list, create, open, propose, draft, approve, reject, search

const API_URL = "/api";
const CLIENT_HEADER = "workspace";

const ERROR_GUIDANCE = {
  STALE: {
    title: "基线冲突（STALE）",
    detail: "正式稿版本已更新，当前编辑或提案所依据的基线已过期。请先同步最新正式稿并对照差异，再重新生成待审提案。",
  },
  TERMINAL: {
    title: "提案已终态（TERMINAL）",
    detail: "该提案已处于终态（已批准、已拒绝或已被替代），不可重复操作。",
  },
  CONFIRM_DELETE: {
    title: "需要删章二次确认（CONFIRM_DELETE）",
    detail: "删除章节必须在右侧勾选确认待删章节 ID 后，再明确点击批准。",
  },
  LOCKED: {
    title: "章节受保护或已锁定（LOCKED）",
    detail: "已锁定的章节须先提交并批准独立解锁提案；受保护区间的原文禁止改动或删除。",
  },
  ORDER: {
    title: "卷章序号冲突（ORDER）",
    detail: "同卷内章序必须为正整数且不可重复，请调整卷号或章序后重试。",
  },
  EMPTY: {
    title: "无有效变更（EMPTY）",
    detail: "提交内容与当前正式稿完全一致，或正文为空白，无法生成待审提案。",
  },
  DEPENDENCY: {
    title: "存在引用依赖（DEPENDENCY）",
    detail: "目标记录仍被其他记录引用，或引用了不存在的记录。请先处理受影响的关联记录。",
  },
  TYPE: {
    title: "记录类型不可变更（TYPE）",
    detail: "同一记录 ID 不可更改其类型，请使用新的记录 ID。",
  },
  EVIDENCE: {
    title: "记忆引文校验失败（EVIDENCE）",
    detail: "记忆记录必须关联存在的章节，且引文须为章节原文的精确片段。",
  },
  SECRET: {
    title: "检测到敏感凭据（SECRET）",
    detail: "禁止在作品记录中写入密钥、令牌或密码类字段与文本。",
  },
  KEY_REUSED: {
    title: "幂等键冲突（KEY_REUSED）",
    detail: "同一请求幂等键被用于不同载荷，请重新发起操作。",
  },
  CONFIRMATION_REQUIRED: {
    title: "确认通道未开启（CONFIRMATION_REQUIRED）",
    detail: "当前 Harness 未授予作者确认能力（confirm=false），提案停留在待审状态，禁止代批。",
  },
  CAPABILITY: {
    title: "能力缺失（CAPABILITY）",
    detail: "当前宿主未提供该操作所需能力。",
  },
  DENIED: {
    title: "权限不足或操作未开放（DENIED）",
    detail: "当前身份或本地服务端未开放该操作，或无权访问目标作品。",
  },
  ORIGIN: {
    title: "来源或请求头校验未通过（ORIGIN）",
    detail: "请通过本机 http://127.0.0.1:8765/ 访问，并携带 X-Novel-Client: workspace 请求头。",
  },
  CONTRACT: {
    title: "契约版本不兼容（CONTRACT）",
    detail: "请求协议版本不被后端支持，请确认后端支持 contract:1。",
  },
  STORE: {
    title: "存储暂不可用（STORE）",
    detail: "本地 SQLite 书库访问失败，可使用原幂等键重试。",
  },
  INVALID: {
    title: "请求参数无效（INVALID）",
    detail: "请检查记录 ID、卷章序号、范围区间与必填字段是否合法。",
  },
  NETWORK: {
    title: "本地服务通信失败",
    detail: "无法连接到 127.0.0.1:8765 的 /api 接口，请确认 web_server.py 正在运行，然后使用原幂等键重试。",
  },
};

const RECORD_TYPE_LABELS = {
  chapter: "正文",
  volume: "卷纲",
  outline: "章纲",
  scene: "场景",
  plan: "计划",
  beat: "爽点",
  summary: "摘要",
  event: "事件",
  fact: "事实",
  state: "人物状态",
  thread: "伏笔",
  character: "人物",
  relation: "关系",
  rule: "规则",
  place: "地点",
  faction: "势力",
  ability: "能力",
  idea: "创意",
  brief: "立项",
  style: "文风规则",
  note: "笔记",
};

const STATUS_LABELS = {
  pending: "待审 (pending)",
  approved: "已批准 (approved)",
  rejected: "已拒绝 (rejected)",
  superseded: "已重写替代 (superseded)",
};

// Application State (100% live backend state; zero mock data)
const state = {
  harness: null,
  books: [],
  activeBookId: null,
  latestVersion: 0,
  viewedVersion: 0,
  bookData: null,       // open response for viewedVersion
  latestBookData: null, // open response for latest official version
  selectedChapterId: null,
  isCreatingChapter: false,
  editMode: "replace",  // "replace" | "append" | "range"
  editorDirty: false,
  activeCenterTab: "editor", // "editor" | "readback" | "render"
  activeNavTab: "chapters",  // "chapters" | "search"
  draftIdsByBook: new Map(), // Map<bookId, string[]> of draft IDs created/queried in this session
  drafts: [],                // Live draft responses for activeBookId
  activeDraft: null,
  deleteConfirmSet: new Set(),
  conflict: null,
  lastRetryablePayload: null,
  staleCompare: null,        // { officialVer, officialText, localText }
  searchResults: null,       // Latest search response for activeBookId
  logs: [],
  bookSwitchSeq: 0,
};

// DOM References
const $ = (id) => document.getElementById(id);

const els = {
  activeBookBar: $("activeBookBar"),
  versionPickerWrap: $("versionPickerWrap"),
  versionSelect: $("versionSelect"),
  harnessPill: $("harnessPill"),
  harnessPillText: $("harnessPillText"),
  btnRefreshAll: $("btnRefreshAll"),
  btnToggleLog: $("btnToggleLog"),
  logCount: $("logCount"),
  globalBanner: $("globalBanner"),

  btnOpenCreateBook: $("btnOpenCreateBook"),
  btnEmptyCreateBook: $("btnEmptyCreateBook"),
  bookList: $("bookList"),

  tabNavChapters: $("tabNavChapters"),
  tabNavSearch: $("tabNavSearch"),
  chapterCount: $("chapterCount"),
  otherRecordCount: $("otherRecordCount"),
  btnNewChapter: $("btnNewChapter"),
  chapterList: $("chapterList"),
  searchPanel: $("searchPanel"),
  officialSearchForm: $("officialSearchForm"),
  inputSearchKeyword: $("inputSearchKeyword"),
  btnRunSearch: $("btnRunSearch"),
  searchMeta: $("searchMeta"),
  searchResultList: $("searchResultList"),

  tabEditor: $("tabEditor"),
  tabReadback: $("tabReadback"),
  tabRenderBook: $("tabRenderBook"),
  workspaceMeta: $("workspaceMeta"),
  conflictBanner: $("conflictBanner"),
  historyBanner: $("historyBanner"),
  historyVersionLabel: $("historyVersionLabel"),
  btnBackLatest: $("btnBackLatest"),

  paneEditor: $("paneEditor"),
  paneReadback: $("paneReadback"),
  paneRenderBook: $("paneRenderBook"),

  editorEmptyState: $("editorEmptyState"),
  editorForm: $("editorForm"),
  inputChapterId: $("inputChapterId"),
  inputVolume: $("inputVolume"),
  inputOrder: $("inputOrder"),
  inputChapterTitle: $("inputChapterTitle"),
  editModeRow: $("editModeRow"),
  btnToggleLock: $("btnToggleLock"),
  btnProposeDelete: $("btnProposeDelete"),
  chapterProtectionNotice: $("chapterProtectionNotice"),
  rangeControls: $("rangeControls"),
  inputSpanStart: $("inputSpanStart"),
  inputSpanEnd: $("inputSpanEnd"),
  btnPickRangeFromOfficial: $("btnPickRangeFromOfficial"),
  rangeMetaHint: $("rangeMetaHint"),
  officialRangePicker: $("officialRangePicker"),
  rangeSelectedSlice: $("rangeSelectedSlice"),
  editorTextLabel: $("editorTextLabel"),
  editorCharCount: $("editorCharCount"),
  inputChapterText: $("inputChapterText"),
  editorBaselineChip: $("editorBaselineChip"),
  editorDirtyChip: $("editorDirtyChip"),
  btnResetEditor: $("btnResetEditor"),
  btnSubmitProposal: $("btnSubmitProposal"),

  staleComparePanel: $("staleComparePanel"),
  btnCloseStaleCompare: $("btnCloseStaleCompare"),
  staleOfficialVer: $("staleOfficialVer"),
  staleOfficialText: $("staleOfficialText"),
  staleLocalText: $("staleLocalText"),

  readbackSheet: $("readbackSheet"),
  chkRenderMarkdown: $("chkRenderMarkdown"),
  renderStatus: $("renderStatus"),
  renderWarnings: $("renderWarnings"),
  renderOutput: $("renderOutput"),

  btnToggleDraftList: $("btnToggleDraftList"),
  draftListCount: $("draftListCount"),
  draftHistoryPanel: $("draftHistoryPanel"),
  inputDraftLookup: $("inputDraftLookup"),
  btnLookupDraft: $("btnLookupDraft"),
  draftHistoryList: $("draftHistoryList"),

  proposalEmpty: $("proposalEmpty"),
  proposalDetail: $("proposalDetail"),
  propStatusBadge: $("propStatusBadge"),
  propBaseTag: $("propBaseTag"),
  propBookLabel: $("propBookLabel"),
  propDraftId: $("propDraftId"),
  propPreviewHash: $("propPreviewHash"),
  propParentLabel: $("propParentLabel"),
  propParentVal: $("propParentVal"),
  propParentId: $("propParentId"),
  propAffected: $("propAffected"),
  propStaleAlert: $("propStaleAlert"),
  propStaleMsg: $("propStaleMsg"),
  btnStaleRecoverFromProp: $("btnStaleRecoverFromProp"),
  propWarningsBox: $("propWarningsBox"),
  propWarningsCount: $("propWarningsCount"),
  propWarningsList: $("propWarningsList"),
  propChangesCount: $("propChangesCount"),
  propChangesList: $("propChangesList"),
  deleteConfirmBox: $("deleteConfirmBox"),
  deleteConfirmList: $("deleteConfirmList"),
  decisionBar: $("decisionBar"),
  btnApproveDraft: $("btnApproveDraft"),
  btnRejectDraft: $("btnRejectDraft"),
  btnLoadDraftToEditor: $("btnLoadDraftToEditor"),
  decisionNote: $("decisionNote"),

  logDrawer: $("logDrawer"),
  logList: $("logList"),
  btnClearLog: $("btnClearLog"),
  btnCloseLog: $("btnCloseLog"),

  createBookModal: $("createBookModal"),
  btnCloseCreateBook: $("btnCloseCreateBook"),
  btnCancelCreateBook: $("btnCancelCreateBook"),
  createBookForm: $("createBookForm"),
  inputBookTitle: $("inputBookTitle"),
  inputBookGenre: $("inputBookGenre"),
  createBookError: $("createBookError"),
  btnConfirmCreateBook: $("btnConfirmCreateBook"),

  toastContainer: $("toastContainer"),
};

// Utilities
function genKey() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof crypto !== "undefined" && crypto.getRandomValues) {
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  }
  return `k-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function shortId(id, len = 8) {
  if (!id) return "";
  return id.length > len ? `${id.slice(0, len)}…` : id;
}

function toast(message, type = "info") {
  while (els.toastContainer.children.length >= 2) {
    els.toastContainer.firstElementChild.remove();
  }
  const node = document.createElement("div");
  node.className = `toast ${type}`;
  node.textContent = message;
  els.toastContainer.appendChild(node);
  setTimeout(() => {
    node.classList.add("fade-out");
    setTimeout(() => node.remove(), 220);
  }, 2600);
}

// Contract API Transport
async function apiCall(payload) {
  const reqBody = { contract: 1, ...payload };
  const started = performance.now();
  let httpStatus = 0;
  let data = null;

  try {
    const resp = await fetch(API_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Novel-Client": CLIENT_HEADER,
      },
      body: JSON.stringify(reqBody),
    });
    httpStatus = resp.status;
    const text = await resp.text();
    try {
      data = JSON.parse(text);
    } catch {
      data = {
        contract: 1,
        status: "error",
        code: "INVALID",
        reason: `HTTP ${resp.status}: 非 JSON 响应`,
        retryable: false,
      };
    }
    if (!resp.ok && data && data.status !== "error") {
      data = {
        contract: 1,
        status: "error",
        code: "INVALID",
        reason: `HTTP ${resp.status}: ${data.reason || "请求被拒绝"}`,
        retryable: resp.status >= 500,
      };
    }
  } catch (err) {
    data = {
      contract: 1,
      status: "error",
      code: "NETWORK",
      reason: err instanceof Error ? err.message : String(err),
      retryable: true,
    };
  }

  const ms = Math.round(performance.now() - started);
  recordLog({
    time: new Date().toLocaleTimeString("zh-CN", { hour12: false }),
    op: reqBody.op,
    httpStatus,
    ms,
    req: reqBody,
    res: data,
  });
  return data;
}

function recordLog(entry) {
  state.logs.unshift(entry);
  if (state.logs.length > 80) state.logs.pop();
  els.logCount.textContent = String(state.logs.length);
  renderLogs();
}

function renderLogs() {
  if (!state.logs.length) {
    els.logList.innerHTML = `<div class="empty-hint">暂无通信记录</div>`;
    return;
  }
  els.logList.innerHTML = state.logs
    .map((item) => {
      const isErr = item.res?.status === "error";
      const ver = item.res?.version !== null && item.res?.version !== undefined ? ` · v${item.res.version}` : "";
      const statusText = isErr
        ? `error (${item.res.code || "ERR"})`
        : `${item.res?.status || "ok"}${ver}`;
      return `
        <div class="log-entry">
          <div class="log-entry-head">
            <span class="log-op">${escapeHtml(item.op)}</span>
            <span class="${isErr ? "log-status-err" : "log-status-ok"}">${escapeHtml(statusText)}</span>
            <span>HTTP ${item.httpStatus || "ERR"} · ${item.ms}ms</span>
            <span class="log-time">${escapeHtml(item.time)}</span>
          </div>
          <pre class="log-json">REQ: ${escapeHtml(JSON.stringify(item.req))}</pre>
          <pre class="log-json">RES: ${escapeHtml(JSON.stringify(item.res))}</pre>
        </div>
      `;
    })
    .join("");
}

// Line-level LCS Diff Engine
function computeLineDiff(beforeText, afterText) {
  const a = beforeText === null || beforeText === undefined ? [] : String(beforeText).split("\n");
  const b = afterText === null || afterText === undefined ? [] : String(afterText).split("\n");

  if (!a.length && !b.length) return [];
  if (!a.length) return b.map((line) => ({ type: "add", text: line }));
  if (!b.length) return a.map((line) => ({ type: "del", text: line }));

  if (a.length * b.length > 250000) {
    return [
      ...a.map((line) => ({ type: "del", text: line })),
      ...b.map((line) => ({ type: "add", text: line })),
    ];
  }

  const m = a.length;
  const n = b.length;
  const dp = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));

  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (a[i] === b[j]) {
        dp[i][j] = dp[i + 1][j + 1] + 1;
      } else {
        dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
      }
    }
  }

  const out = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      out.push({ type: "ctx", text: a[i] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      out.push({ type: "del", text: a[i] });
      i++;
    } else {
      out.push({ type: "add", text: b[j] });
      j++;
    }
  }
  while (i < m) out.push({ type: "del", text: a[i++] });
  while (j < n) out.push({ type: "add", text: b[j++] });
  return out;
}

// Record Helpers
function getOrderedChapters(bookData) {
  if (!bookData || !bookData.records) return [];
  const rows = Object.values(bookData.records).filter((r) => r.type === "chapter");
  rows.sort((x, y) => {
    const vx = x.volume ?? 1;
    const vy = y.volume ?? 1;
    if (vx !== vy) return vx - vy;
    if (x.order !== y.order) return x.order - y.order;
    return String(x.id).localeCompare(String(y.id));
  });
  return rows;
}

function getLatestChapter(id) {
  return state.latestBookData?.records?.[id] || null;
}

function getViewedChapter(id) {
  return state.bookData?.records?.[id] || null;
}

function getDeletedChapterIds(draft) {
  if (!draft || !Array.isArray(draft.changes)) return [];
  return draft.changes
    .filter((item) => !item.after && item.before && item.before.type === "chapter")
    .map((item) => item.id);
}

function rememberDraftId(bookId, draftId) {
  if (!bookId || !draftId) return;
  const list = state.draftIdsByBook.get(bookId) || [];
  const next = [draftId, ...list.filter((id) => id !== draftId)].slice(0, 30);
  state.draftIdsByBook.set(bookId, next);
}

// Conflict / Error Surface
function clearConflict() {
  state.conflict = null;
  state.lastRetryablePayload = null;
  els.conflictBanner.hidden = true;
  els.conflictBanner.innerHTML = "";
}

function showConflict(res, options = {}) {
  const code = res?.code || "INVALID";
  const info = ERROR_GUIDANCE[code] || {
    title: `操作失败（${code}）`,
    detail: res?.reason || "未知错误",
  };
  state.conflict = { code, res, options };
  state.lastRetryablePayload = res?.retryable && options.retryPayload ? options.retryPayload : null;

  const reasonText = res?.reason && res.reason !== code ? `后端说明：${res.reason}` : "";
  const retryText = res?.retryable ? "（可沿用原幂等键重试）" : "";

  const actionBtns = [];
  if (code === "STALE") {
    actionBtns.push(
      `<button type="button" class="btn btn-primary btn-xs" data-conflict-action="sync-stale">同步最新正式稿并对照差异</button>`
    );
  }
  if (state.lastRetryablePayload) {
    actionBtns.push(
      `<button type="button" class="btn btn-primary btn-xs" data-conflict-action="retry-idempotent">沿用原幂等键重试</button>`
    );
  }
  if (code === "LOCKED" && options.chapterId && getLatestChapter(options.chapterId)?.locked) {
    actionBtns.push(
      `<button type="button" class="btn btn-secondary btn-xs" data-conflict-action="unlock-chapter" data-chapter-id="${escapeHtml(options.chapterId)}">生成独立解锁提案</button>`
    );
  }
  if (code === "TERMINAL" && state.activeDraft?.draft) {
    actionBtns.push(
      `<button type="button" class="btn btn-secondary btn-xs" data-conflict-action="refresh-draft">刷新提案状态</button>`
    );
  }
  actionBtns.push(
    `<button type="button" class="btn btn-ghost btn-xs" data-conflict-action="dismiss">关闭提示</button>`
  );

  els.conflictBanner.innerHTML = `
    <div class="conflict-banner-top">
      <div>
        <span class="conflict-code">${escapeHtml(code)}</span>
        <strong>${escapeHtml(info.title)}</strong>${escapeHtml(retryText)}
        <div class="conflict-detail">
          ${escapeHtml(info.detail)}${reasonText ? ` · ${escapeHtml(reasonText)}` : ""}
        </div>
      </div>
    </div>
    <div class="conflict-actions">${actionBtns.join("")}</div>
  `;
  els.conflictBanner.hidden = false;
}

// Harness Handshake
async function handshake() {
  const res = await apiCall({ op: "hello" });
  if (res.status === "error") {
    state.harness = null;
    els.harnessPill.className = "harness-pill error";
    els.harnessPillText.textContent = `连接失败 (${res.code})`;
    els.globalBanner.className = "global-banner error";
    els.globalBanner.innerHTML = `<span>无法协商契约（${escapeHtml(res.code)}）：${escapeHtml(res.reason)}</span>`;
    els.globalBanner.hidden = false;
    return false;
  }

  state.harness = res;
  const caps = res.capabilities || {};
  const degraded = res.degraded || [];
  const confirmOk = caps.confirm === true;

  if (!confirmOk) {
    els.harnessPill.className = "harness-pill degraded";
    els.harnessPillText.textContent = "contract:1 · 确认关闭";
    els.globalBanner.className = "global-banner";
    els.globalBanner.innerHTML = `<span>当前模式：<code>${escapeHtml(res.mode)}</code>，范围：<code>${escapeHtml(String(res.scope))}</code>。作者确认能力未开启（<code>confirm=false</code>），提案仅可停留在待审状态。</span>`;
    els.globalBanner.hidden = false;
  } else {
    els.harnessPill.className = "harness-pill ok";
    els.harnessPillText.textContent = `contract:1 · ${res.mode || "poll"} · 确认就绪`;
    els.globalBanner.hidden = true;
  }

  els.harnessPill.title = `协议: contract ${res.contract}\n模式: ${res.mode}\n范围: ${JSON.stringify(res.scope)}\n能力: ${JSON.stringify(caps)}\n降级项: ${degraded.join(", ") || "无"}`;
  renderProposal();
  return true;
}

// Books Management
async function loadBooks(keepSelection = true) {
  const res = await apiCall({ op: "list" });
  if (res.status === "error") {
    els.bookList.innerHTML = `<div class="empty-hint">加载失败：${escapeHtml(res.code)} - ${escapeHtml(res.reason)}</div>`;
    showConflict(res);
    return;
  }
  state.books = res.books || [];
  renderBookList();

  if (keepSelection && state.activeBookId) {
    const stillExists = state.books.some((b) => b.book === state.activeBookId);
    if (!stillExists) {
      resetBookContext();
    }
  }
}

function resetBookContext() {
  state.activeBookId = null;
  state.latestVersion = 0;
  state.viewedVersion = 0;
  state.bookData = null;
  state.latestBookData = null;
  state.selectedChapterId = null;
  state.isCreatingChapter = false;
  state.editorDirty = false;
  state.drafts = [];
  state.activeDraft = null;
  state.deleteConfirmSet.clear();
  state.staleCompare = null;
  state.searchResults = null;
  clearConflict();
  renderAll();
}

async function selectBook(bookId, opts = {}) {
  const { preserveDraftId = null, preserveChapterId = null, switchToReadback = false } = opts;
  const seq = ++state.bookSwitchSeq;
  const isSwitching = state.activeBookId !== bookId;

  if (isSwitching) {
    // Strict cross-book isolation: clear every piece of previous book UI state
    state.activeBookId = bookId;
    state.selectedChapterId = null;
    state.isCreatingChapter = false;
    state.editorDirty = false;
    state.drafts = [];
    state.activeDraft = null;
    state.deleteConfirmSet.clear();
    state.staleCompare = null;
    state.searchResults = null;
    els.inputSearchKeyword.value = "";
    clearConflict();
    renderAll();
  }

  const openRes = await apiCall({ op: "open", book: bookId, params: {} });
  if (seq !== state.bookSwitchSeq) return;

  if (openRes.status === "error") {
    showConflict(openRes);
    return;
  }

  state.latestVersion = openRes.version;
  state.viewedVersion = openRes.version;
  state.latestBookData = openRes;
  state.bookData = openRes;

  const listItem = state.books.find((b) => b.book === bookId);
  if (listItem) listItem.version = openRes.version;

  const chapters = getOrderedChapters(openRes);
  if (preserveChapterId && openRes.records[preserveChapterId]?.type === "chapter") {
    state.selectedChapterId = preserveChapterId;
    state.isCreatingChapter = false;
  } else if (!isSwitching && state.selectedChapterId && openRes.records[state.selectedChapterId]) {
    // Keep existing selection
  } else if (chapters.length > 0) {
    state.selectedChapterId = chapters[0].id;
    state.isCreatingChapter = false;
  } else {
    state.selectedChapterId = null;
    state.isCreatingChapter = false;
  }

  if (isSwitching || !state.editorDirty) {
    loadEditorFromSelectedChapter();
  }

  if (switchToReadback) {
    switchCenterTab("readback");
  }
  renderAll();
  await refreshKnownDrafts(bookId, seq, preserveDraftId);

  if (state.activeNavTab === "search") {
    await runOfficialSearch();
  }
}

async function openHistoricalVersion(version) {
  if (!state.activeBookId) return;
  const seq = state.bookSwitchSeq;
  const res = await apiCall({
    op: "open",
    book: state.activeBookId,
    params: { version },
  });
  if (seq !== state.bookSwitchSeq) return;
  if (res.status === "error") {
    showConflict(res);
    return;
  }
  state.viewedVersion = res.version;
  state.bookData = res;
  if (res.version === state.latestVersion) {
    state.latestBookData = res;
  }

  const chapters = getOrderedChapters(res);
  if (!state.selectedChapterId || !res.records[state.selectedChapterId]) {
    state.selectedChapterId = chapters[0]?.id || null;
  }
  renderAll();
  if (state.activeNavTab === "search") {
    await runOfficialSearch();
  }
}

async function refreshKnownDrafts(bookId, seq, preferredDraftId = null) {
  const knownIds = state.draftIdsByBook.get(bookId) || [];
  if (preferredDraftId && !knownIds.includes(preferredDraftId)) {
    rememberDraftId(bookId, preferredDraftId);
  }
  const idsToFetch = state.draftIdsByBook.get(bookId) || [];
  const results = await Promise.all(
    idsToFetch.map((dId) => apiCall({ op: "draft", book: bookId, params: { draft: dId } }))
  );
  if (seq !== state.bookSwitchSeq) return;
  const fetched = results.filter((dRes) => dRes && dRes.status !== "error");
  state.drafts = fetched;

  if (preferredDraftId) {
    const target = fetched.find((d) => d.draft === preferredDraftId);
    if (target) state.activeDraft = target;
  } else if (state.activeDraft) {
    const refreshed = fetched.find((d) => d.draft === state.activeDraft.draft);
    state.activeDraft = refreshed || fetched.find((d) => d.status === "pending") || fetched[0] || null;
  } else {
    state.activeDraft = fetched.find((d) => d.status === "pending") || fetched[0] || null;
  }

  state.deleteConfirmSet.clear();
  renderDraftHistory();
  renderProposal();
}

// Official Version Search (uses allowed op: "search")
async function runOfficialSearch(e) {
  if (e) e.preventDefault();
  if (!state.activeBookId) return;

  const keyword = els.inputSearchKeyword.value.trim();
  const params = { version: state.viewedVersion };
  if (keyword) params.keyword = keyword;

  els.searchMeta.textContent = `正在检索正式版 v${state.viewedVersion}…`;
  const res = await apiCall({
    op: "search",
    book: state.activeBookId,
    params,
  });

  if (res.status === "error") {
    els.searchMeta.textContent = `检索失败 (${res.code})`;
    els.searchResultList.innerHTML = `<div class="empty-hint">${escapeHtml(res.reason)}</div>`;
    return;
  }

  state.searchResults = res;
  renderSearchResults();
}

function renderSearchResults() {
  if (!state.activeBookId) {
    els.searchResultList.innerHTML = `<div class="empty-hint">请先选择作品</div>`;
    return;
  }
  const res = state.searchResults;
  if (!res) {
    els.searchMeta.textContent = `检索范围：正式版 v${state.viewedVersion}（仅正式记录）`;
    els.searchResultList.innerHTML = `<div class="empty-hint">输入关键词或点击「检索」查询正式版记录</div>`;
    return;
  }

  const records = res.records || [];
  const omitted = res.omitted || [];
  els.searchMeta.textContent = `正式版 v${res.version}：命中 ${records.length} 条${omitted.length ? `（超预算省略 ${omitted.length} 条）` : ""}`;

  if (!records.length) {
    els.searchResultList.innerHTML = `<div class="empty-hint">无匹配正式记录</div>`;
    return;
  }

  els.searchResultList.innerHTML = records
    .map((rec) => {
      const typeLabel = RECORD_TYPE_LABELS[rec.type] || rec.type;
      const extra = rec.source ? `来源章: ${rec.source}` : rec.type === "chapter" ? `第${rec.volume ?? 1}卷 · 第${rec.order}章` : "";
      const attrs = rec.type === "chapter" ? `data-search-chapter-id="${escapeHtml(rec.id)}"` : "";
      return `
        <button type="button" class="record-item" ${attrs}>
          <div class="record-item-head">
            <span class="record-type-tag">${escapeHtml(typeLabel)}</span>
            <code>${escapeHtml(rec.id)}</code>
          </div>
          ${extra ? `<div class="record-extra">${escapeHtml(extra)}</div>` : ""}
          <div class="record-item-text">${escapeHtml(rec.text || "")}</div>
        </button>
      `;
    })
    .join("");
}

// Create Book Modal
function openCreateBookModal() {
  els.createBookError.hidden = true;
  els.createBookError.textContent = "";
  els.inputBookTitle.value = "";
  els.inputBookGenre.value = "幻想";
  els.createBookModal.hidden = false;
  els.inputBookTitle.focus();
}

function closeCreateBookModal() {
  els.createBookModal.hidden = true;
}

async function handleCreateBookSubmit(e) {
  e.preventDefault();
  const title = els.inputBookTitle.value.trim();
  const genre = els.inputBookGenre.value.trim() || "其他";
  if (!title) {
    els.createBookError.textContent = "请输入作品名称。";
    els.createBookError.hidden = false;
    return;
  }

  els.btnConfirmCreateBook.disabled = true;
  const res = await apiCall({
    op: "create",
    base: 0,
    key: genKey(),
    params: { title, genre },
  });
  els.btnConfirmCreateBook.disabled = false;

  if (res.status === "error") {
    els.createBookError.textContent = `${res.code}: ${res.reason}`;
    els.createBookError.hidden = false;
    return;
  }

  closeCreateBookModal();
  toast(`已创建作品《${res.title}》（ID: ${shortId(res.book)}）`, "success");
  await loadBooks(false);
  await selectBook(res.book);
  startNewChapterMode();
}

// Chapter Editor State Management
function suggestNextChapterDefaults() {
  const chapters = getOrderedChapters(state.latestBookData);
  const last = chapters[chapters.length - 1];
  const volume = last ? (last.volume ?? 1) : 1;
  const sameVolOrders = chapters
    .filter((c) => (c.volume ?? 1) === volume)
    .map((c) => c.order);
  const order = sameVolOrders.length ? Math.max(...sameVolOrders) + 1 : 1;

  const existingIds = new Set(Object.keys(state.latestBookData?.records || {}));
  let suffix = order;
  let id = `ch-${volume}-${suffix}`;
  while (existingIds.has(id)) {
    suffix++;
    id = `ch-${volume}-${suffix}`;
  }
  return { id, volume, order, title: `第${order}章 ` };
}

function startNewChapterMode() {
  if (!state.activeBookId) return;
  state.isCreatingChapter = true;
  state.selectedChapterId = null;
  state.editMode = "replace";
  state.editorDirty = false;
  clearConflict();

  const defaults = suggestNextChapterDefaults();
  els.inputChapterId.value = defaults.id;
  els.inputChapterId.readOnly = false;
  els.inputVolume.value = String(defaults.volume);
  els.inputOrder.value = String(defaults.order);
  els.inputChapterTitle.value = defaults.title;
  els.inputChapterText.value = "";

  setEditModeRadio("replace");
  switchCenterTab("editor");
  renderAll();
  els.inputChapterTitle.focus();
}

function selectChapter(chapterId) {
  state.selectedChapterId = chapterId;
  state.isCreatingChapter = false;
  state.editMode = "replace";
  state.editorDirty = false;
  state.staleCompare = null;
  clearConflict();
  loadEditorFromSelectedChapter();
  renderAll();
}

function loadEditorFromSelectedChapter() {
  const ch = getLatestChapter(state.selectedChapterId);
  if (!ch) return;
  els.inputChapterId.value = ch.id;
  els.inputChapterId.readOnly = true;
  els.inputVolume.value = String(ch.volume ?? 1);
  els.inputOrder.value = String(ch.order);
  els.inputChapterTitle.value = ch.title ?? "";

  setEditModeRadio("replace");
  state.editMode = "replace";
  els.inputChapterText.value = ch.text ?? "";
  els.officialRangePicker.value = ch.text ?? "";
  els.inputSpanStart.value = "0";
  els.inputSpanEnd.value = String(Math.min(10, (ch.text || "").length));
  state.editorDirty = false;
  updateRangePreview();
  updateEditorMeta();
}

function setEditModeRadio(mode) {
  state.editMode = mode;
  document.querySelectorAll('input[name="editMode"]').forEach((radio) => {
    radio.checked = radio.value === mode;
  });
}

function handleEditModeChange(newMode) {
  const ch = getLatestChapter(state.selectedChapterId);
  state.editMode = newMode;
  if (!ch) return;

  if (newMode === "replace") {
    els.editorTextLabel.textContent = "候选正文（整章替换）";
    els.inputChapterText.placeholder = "输入完整章节正文……";
    els.inputChapterText.value = ch.text ?? "";
  } else if (newMode === "append") {
    els.editorTextLabel.textContent = "续写内容（将追加到正式稿末尾）";
    els.inputChapterText.placeholder = "输入要追加到当前正式稿末尾的新段落……";
    els.inputChapterText.value = "";
  } else if (newMode === "range") {
    els.editorTextLabel.textContent = "局部替换文本（将替换上方选定区间）";
    els.inputChapterText.placeholder = "输入用于替换 [起始位置, 结束位置) 区间的新文本……";
    els.officialRangePicker.value = ch.text ?? "";
    const textLen = (ch.text || "").length;
    const start = Math.max(0, Math.min(Number(els.inputSpanStart.value) || 0, textLen));
    const end = Math.max(start, Math.min(Number(els.inputSpanEnd.value) || textLen, textLen));
    els.inputSpanStart.value = String(start);
    els.inputSpanEnd.value = String(end);
    els.inputChapterText.value = (ch.text || "").slice(start, end);
    updateRangePreview();
  }
  renderEditorControls();
  updateEditorMeta();
}

function updateRangePreview() {
  const ch = getLatestChapter(state.selectedChapterId);
  const official = ch?.text || "";
  const len = official.length;
  els.rangeMetaHint.textContent = `正式稿共 ${len} 字（合法范围 0..${len}）`;

  const start = parseInt(els.inputSpanStart.value, 10);
  const end = parseInt(els.inputSpanEnd.value, 10);
  if (Number.isNaN(start) || Number.isNaN(end) || start < 0 || end < start || end > len) {
    els.rangeSelectedSlice.textContent = `区间无效：需满足 0 ≤ 起始 ≤ 结束 ≤ ${len}`;
    els.rangeSelectedSlice.classList.add("invalid");
    return;
  }
  els.rangeSelectedSlice.classList.remove("invalid");
  const slice = official.slice(start, end);
  els.rangeSelectedSlice.textContent =
    start === end
      ? `将在第 ${start} 字处插入新文本（不删除原有字符）`
      : `待替换原文 [${start}, ${end})（${end - start} 字）：「${slice}」`;
}

function updateEditorMeta() {
  const text = els.inputChapterText.value;
  els.editorCharCount.textContent = `${text.length} 字`;
  els.editorDirtyChip.hidden = !state.editorDirty;
  els.editorBaselineChip.textContent = `提交基线：v${state.latestVersion}`;
}

function buildCurrentChapterPatch() {
  const id = els.inputChapterId.value.trim();
  const volume = parseInt(els.inputVolume.value, 10);
  const order = parseInt(els.inputOrder.value, 10);
  const title = els.inputChapterTitle.value;
  const text = els.inputChapterText.value;

  if (!id) throw new Error("请填写章节记录 ID。");
  if (!Number.isInteger(volume) || volume < 1) throw new Error("卷号必须为正整数。");
  if (!Number.isInteger(order) || order < 1) throw new Error("章序必须为正整数。");
  if (!text.trim()) throw new Error("正文内容不能为空白。");

  const existing = getLatestChapter(id);

  if (state.isCreatingChapter || !existing) {
    const patch = { id, type: "chapter", volume, order, text };
    if (title.trim()) patch.title = title.trim();
    return patch;
  }

  if (state.editMode === "replace") {
    const patch = { id, type: "chapter", volume, order, text };
    if (title.trim() || existing.title !== undefined) {
      patch.title = title.trim();
    }
    return patch;
  }

  if (state.editMode === "append") {
    const patch = { id, mode: "append", text };
    if (volume !== (existing.volume ?? 1)) patch.volume = volume;
    if (order !== existing.order) patch.order = order;
    if (title.trim() !== (existing.title ?? "")) patch.title = title.trim();
    return patch;
  }

  // range mode
  const start = parseInt(els.inputSpanStart.value, 10);
  const end = parseInt(els.inputSpanEnd.value, 10);
  const maxLen = (existing.text || "").length;
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || end > maxLen) {
    throw new Error(`局部替换区间 [${start}, ${end}) 越界，合法范围为 0..${maxLen}。`);
  }
  const patch = { id, mode: "range", span: [start, end], text };
  if (volume !== (existing.volume ?? 1)) patch.volume = volume;
  if (order !== existing.order) patch.order = order;
  if (title.trim() !== (existing.title ?? "")) patch.title = title.trim();
  return patch;
}

async function submitProposePayload(reqPayload, chapterId, localTextSnapshot) {
  els.btnSubmitProposal.disabled = true;
  const res = await apiCall(reqPayload);
  els.btnSubmitProposal.disabled = false;

  if (res.status === "error") {
    showConflict(res, {
      chapterId,
      localTextSnapshot,
      retryPayload: reqPayload,
    });
    if (res.code === "STALE") {
      toast("基线已过期（STALE），请先同步最新正式稿", "error");
    }
    return;
  }

  clearConflict();
  state.editorDirty = false;
  state.activeDraft = res;
  state.deleteConfirmSet.clear();
  rememberDraftId(state.activeBookId, res.draft);

  toast(`已生成待审提案（${shortId(res.draft)}），请在右侧核对差异后明确批准或拒绝。`, "success");
  await refreshKnownDrafts(state.activeBookId, state.bookSwitchSeq, res.draft);
  renderAll();
}

async function handleSubmitProposal(e) {
  e.preventDefault();
  if (!state.activeBookId) return;
  clearConflict();

  let patch;
  try {
    patch = buildCurrentChapterPatch();
  } catch (err) {
    showConflict({ code: "INVALID", reason: err.message, retryable: false });
    return;
  }

  const reqPayload = {
    op: "propose",
    book: state.activeBookId,
    base: state.latestVersion,
    key: genKey(),
    params: { changes: [patch] },
  };
  await submitProposePayload(reqPayload, patch.id, els.inputChapterText.value);
}

async function proposeLockToggle(chapterId, lockValue) {
  if (!state.activeBookId) return;
  clearConflict();
  const reqPayload = {
    op: "propose",
    book: state.activeBookId,
    base: state.latestVersion,
    key: genKey(),
    params: { changes: [{ id: chapterId, locked: lockValue }] },
  };
  const res = await apiCall(reqPayload);
  if (res.status === "error") {
    showConflict(res, { chapterId, retryPayload: reqPayload });
    return;
  }
  state.activeDraft = res;
  state.deleteConfirmSet.clear();
  rememberDraftId(state.activeBookId, res.draft);
  toast(lockValue ? "已生成锁定章节提案，请在右侧审批。" : "已生成独立解锁提案，请在右侧审批。", "success");
  await refreshKnownDrafts(state.activeBookId, state.bookSwitchSeq, res.draft);
  renderAll();
}

async function proposeDeleteChapter(chapterId) {
  if (!state.activeBookId) return;
  clearConflict();
  const reqPayload = {
    op: "propose",
    book: state.activeBookId,
    base: state.latestVersion,
    key: genKey(),
    params: { changes: [{ id: chapterId, delete: true }] },
  };
  const res = await apiCall(reqPayload);
  if (res.status === "error") {
    showConflict(res, { chapterId, retryPayload: reqPayload });
    return;
  }
  state.activeDraft = res;
  state.deleteConfirmSet.clear();
  rememberDraftId(state.activeBookId, res.draft);
  toast("已生成删章待审提案，批准前须在右侧勾选二次确认。", "warn");
  await refreshKnownDrafts(state.activeBookId, state.bookSwitchSeq, res.draft);
  renderAll();
}

// Explicit Author Decision Handlers (NO Auto-Approval!)
async function executeApprove(reqPayload, draft) {
  els.btnApproveDraft.disabled = true;
  els.btnRejectDraft.disabled = true;

  const res = await apiCall(reqPayload);

  if (res.status === "error") {
    if (res.code === "STALE" || res.code === "TERMINAL") {
      const latestOpen = await apiCall({ op: "open", book: state.activeBookId, params: {} });
      if (latestOpen.status !== "error") {
        const wasViewingLatest = state.viewedVersion === state.latestVersion;
        state.latestVersion = latestOpen.version;
        state.latestBookData = latestOpen;
        if (wasViewingLatest) {
          state.viewedVersion = latestOpen.version;
          state.bookData = latestOpen;
        }
      }
      await refreshKnownDrafts(state.activeBookId, state.bookSwitchSeq, draft.draft);
    }
    showConflict(res, { draft, retryPayload: reqPayload });
    renderAll();
    return;
  }

  const firstChangedChapter = (draft.changes || []).find(
    (c) => c.after && c.after.type === "chapter"
  );

  toast(`提案已批准！正式稿已更新至 v${res.version}，正在回读最新正式稿。`, "success");
  state.editorDirty = false;
  state.staleCompare = null;

  await loadBooks(true);
  await selectBook(state.activeBookId, {
    preserveDraftId: draft.draft,
    preserveChapterId: firstChangedChapter?.id || state.selectedChapterId,
    switchToReadback: Boolean(firstChangedChapter),
  });
}

async function handleApproveDraft() {
  const draft = state.activeDraft;
  if (!draft || !state.activeBookId) return;
  clearConflict();

  const deletedChapterIds = getDeletedChapterIds(draft);
  const confirmDelete = Array.from(state.deleteConfirmSet);

  const params = {
    draft: draft.draft,
    preview: draft.preview,
  };
  if (deletedChapterIds.length > 0 && confirmDelete.length > 0) {
    params.confirm_delete = confirmDelete;
  }

  const reqPayload = {
    op: "approve",
    book: state.activeBookId,
    base: draft.base,
    key: genKey(),
    params,
  };
  await executeApprove(reqPayload, draft);
}

async function executeReject(reqPayload, draft) {
  els.btnApproveDraft.disabled = true;
  els.btnRejectDraft.disabled = true;

  const res = await apiCall(reqPayload);

  if (res.status === "error") {
    if (res.code === "STALE" || res.code === "TERMINAL") {
      const latestOpen = await apiCall({ op: "open", book: state.activeBookId, params: {} });
      if (latestOpen.status !== "error") {
        const wasViewingLatest = state.viewedVersion === state.latestVersion;
        state.latestVersion = latestOpen.version;
        state.latestBookData = latestOpen;
        if (wasViewingLatest) {
          state.viewedVersion = latestOpen.version;
          state.bookData = latestOpen;
        }
      }
      await refreshKnownDrafts(state.activeBookId, state.bookSwitchSeq, draft.draft);
    }
    showConflict(res, { draft, retryPayload: reqPayload });
    renderAll();
    return;
  }

  toast(`已拒绝提案（${shortId(draft.draft)}），正式稿保持 v${res.version} 未受影响。`, "info");

  await selectBook(state.activeBookId, {
    preserveDraftId: draft.draft,
    preserveChapterId: state.selectedChapterId,
  });
}

async function handleRejectDraft() {
  const draft = state.activeDraft;
  if (!draft || !state.activeBookId) return;
  clearConflict();

  const reqPayload = {
    op: "reject",
    book: state.activeBookId,
    base: draft.base,
    key: genKey(),
    params: {
      draft: draft.draft,
      preview: draft.preview,
    },
  };
  await executeReject(reqPayload, draft);
}

function loadDraftToEditor(draft) {
  if (!draft) return;
  const chapterChange = (draft.changes || []).find(
    (c) => (c.after && c.after.type === "chapter") || (c.before && c.before.type === "chapter")
  );
  if (!chapterChange || !chapterChange.after) {
    toast("该提案不含可编辑的章节正文。", "warn");
    return;
  }

  const target = chapterChange.after;
  const existsInLatest = Boolean(getLatestChapter(target.id));

  if (existsInLatest) {
    state.isCreatingChapter = false;
    state.selectedChapterId = target.id;
    els.inputChapterId.readOnly = true;
  } else {
    state.isCreatingChapter = true;
    state.selectedChapterId = null;
    els.inputChapterId.readOnly = false;
  }

  els.inputChapterId.value = target.id;
  els.inputVolume.value = String(target.volume ?? 1);
  els.inputOrder.value = String(target.order ?? 1);
  els.inputChapterTitle.value = target.title ?? "";
  setEditModeRadio("replace");
  els.inputChapterText.value = target.text ?? "";
  state.editorDirty = true;

  switchCenterTab("editor");
  renderAll();
  els.inputChapterText.focus();
  toast(`已将提案 ${shortId(draft.draft)} 正文载入编辑器，可修改后基于 v${state.latestVersion} 重新生成提案。`, "info");
}

// Stale Recovery Flow (Preserves Author Work!)
async function recoverFromStale(sourceDraft = null) {
  if (!state.activeBookId) return;

  let localText = els.inputChapterText.value;
  let targetChapterId = els.inputChapterId.value.trim() || state.selectedChapterId;

  if (sourceDraft) {
    const chChange = (sourceDraft.changes || []).find(
      (c) => c.after && c.after.type === "chapter"
    );
    if (chChange) {
      targetChapterId = chChange.id;
      localText = chChange.after.text || "";
    }
  } else if (state.conflict?.options?.localTextSnapshot !== undefined) {
    localText = state.conflict.options.localTextSnapshot;
  }

  const openRes = await apiCall({ op: "open", book: state.activeBookId, params: {} });
  if (openRes.status === "error") {
    showConflict(openRes);
    return;
  }

  state.latestVersion = openRes.version;
  state.viewedVersion = openRes.version;
  state.latestBookData = openRes;
  state.bookData = openRes;
  clearConflict();

  await loadBooks(true);
  await refreshKnownDrafts(state.activeBookId, state.bookSwitchSeq, state.activeDraft?.draft);

  const latestOfficialChapter = targetChapterId ? openRes.records[targetChapterId] : null;
  if (latestOfficialChapter && latestOfficialChapter.type === "chapter") {
    state.selectedChapterId = targetChapterId;
    state.isCreatingChapter = false;
    els.inputChapterId.value = latestOfficialChapter.id;
    els.inputChapterId.readOnly = true;
    els.inputVolume.value = String(latestOfficialChapter.volume ?? 1);
    els.inputOrder.value = String(latestOfficialChapter.order);
    els.inputChapterTitle.value = latestOfficialChapter.title ?? "";
    setEditModeRadio("replace");
    els.inputChapterText.value = localText;
    state.editorDirty = true;

    state.staleCompare = {
      officialVer: `v${openRes.version}`,
      officialText: latestOfficialChapter.text || "",
      localText,
    };
  } else if (sourceDraft) {
    const chChange = (sourceDraft.changes || []).find((c) => c.after && c.after.type === "chapter");
    if (chChange) {
      state.isCreatingChapter = true;
      state.selectedChapterId = null;
      els.inputChapterId.value = chChange.after.id;
      els.inputChapterId.readOnly = false;
      els.inputVolume.value = String(chChange.after.volume ?? 1);
      els.inputOrder.value = String(chChange.after.order ?? 1);
      els.inputChapterTitle.value = chChange.after.title ?? "";
      setEditModeRadio("replace");
      els.inputChapterText.value = chChange.after.text || "";
      state.editorDirty = true;
      state.staleCompare = {
        officialVer: `v${openRes.version}（尚无该章节）`,
        officialText: "（最新正式稿中无此章节记录）",
        localText: chChange.after.text || "",
      };
    }
  }

  switchCenterTab("editor");
  renderAll();
  toast(`已同步至最新正式稿 v${openRes.version}，本地编辑内容已保留供对照合并。`, "info");
}

// Render Full Book Official View directly from official `open` records
function renderFullBookOfficial() {
  if (!state.activeBookId || !state.bookData) {
    els.renderStatus.textContent = "";
    els.renderWarnings.hidden = true;
    els.renderOutput.innerHTML = `<div class="empty-hint">选择作品后可按卷章顺序回读完整正式稿。</div>`;
    return;
  }

  const chapters = getOrderedChapters(state.bookData);
  const markdown = els.chkRenderMarkdown.checked;
  const heading = markdown ? "## " : "";
  const parts = [];
  const warnings = [];
  const lastByVolume = new Map();

  for (const ch of chapters) {
    const vol = ch.volume ?? 1;
    const order = ch.order;
    const prev = lastByVolume.get(vol) ?? 0;
    if (order !== prev + 1) {
      warnings.push(`第 ${vol} 卷第 ${order} 章序号不连续（上一章为第 ${prev} 章）`);
    }
    lastByVolume.set(vol, order);
    const title = ch.title || `第${order}章`;
    parts.push(`${heading}${title}\n${ch.text || ""}`);
  }

  const combined = parts.join("\n\n");
  els.renderStatus.textContent = `正式版 v${state.viewedVersion} · ${chapters.length} 章 · ${combined.length} 字`;

  if (warnings.length > 0) {
    els.renderWarnings.textContent = `章节顺序提示：${warnings.join("；")}`;
    els.renderWarnings.hidden = false;
  } else {
    els.renderWarnings.hidden = true;
  }

  if (combined) {
    els.renderOutput.textContent = combined;
  } else {
    els.renderOutput.innerHTML = `<div class="empty-hint">正式版 v${state.viewedVersion} 暂无章节正文。</div>`;
  }
}

// Lookup Draft Manually by ID (uses allowed op: "draft")
async function handleLookupDraft() {
  const id = els.inputDraftLookup.value.trim();
  if (!id || !state.activeBookId) return;
  clearConflict();
  const res = await apiCall({
    op: "draft",
    book: state.activeBookId,
    params: { draft: id },
  });
  if (res.status === "error") {
    showConflict(res);
    return;
  }
  rememberDraftId(state.activeBookId, res.draft);
  state.activeDraft = res;
  const idx = state.drafts.findIndex((d) => d.draft === res.draft);
  if (idx >= 0) {
    state.drafts[idx] = res;
  } else {
    state.drafts.unshift(res);
  }
  state.deleteConfirmSet.clear();
  renderDraftHistory();
  renderProposal();
  toast(`已载入提案 ${shortId(res.draft)}`, "info");
}

// UI Tab Switching
function switchCenterTab(tab) {
  state.activeCenterTab = tab;
  els.tabEditor.classList.toggle("active", tab === "editor");
  els.tabEditor.setAttribute("aria-selected", String(tab === "editor"));
  els.tabReadback.classList.toggle("active", tab === "readback");
  els.tabReadback.setAttribute("aria-selected", String(tab === "readback"));
  els.tabRenderBook.classList.toggle("active", tab === "render");
  els.tabRenderBook.setAttribute("aria-selected", String(tab === "render"));

  els.paneEditor.hidden = tab !== "editor";
  els.paneReadback.hidden = tab !== "readback";
  els.paneRenderBook.hidden = tab !== "render";

  if (tab === "readback") {
    renderOfficialReadback();
  } else if (tab === "render") {
    renderFullBookOfficial();
  }
}

function switchNavTab(tab) {
  state.activeNavTab = tab;
  els.tabNavChapters.classList.toggle("active", tab === "chapters");
  els.tabNavChapters.setAttribute("aria-selected", String(tab === "chapters"));
  els.tabNavSearch.classList.toggle("active", tab === "search");
  els.tabNavSearch.setAttribute("aria-selected", String(tab === "search"));

  els.chapterList.hidden = tab !== "chapters";
  els.searchPanel.hidden = tab !== "search";

  if (tab === "search" && state.activeBookId && !state.searchResults) {
    runOfficialSearch();
  }
}

// Render Functions
function renderAll() {
  renderTopBar();
  renderBookList();
  renderChapterList();
  renderEditorControls();
  renderOfficialReadback();
  renderFullBookOfficial();
  renderDraftHistory();
  renderProposal();
}

function renderTopBar() {
  if (!state.activeBookId || !state.bookData) {
    els.activeBookBar.innerHTML = `<span class="book-crumb-empty">未选择作品</span>`;
    els.versionPickerWrap.hidden = true;
    els.historyBanner.hidden = true;
    els.workspaceMeta.textContent = "";
    return;
  }

  els.activeBookBar.innerHTML = `
    <span class="book-crumb-title" title="${escapeHtml(state.bookData.title)}">${escapeHtml(state.bookData.title)}</span>
    <span class="book-crumb-tag">${escapeHtml(state.bookData.genre || "其他")}</span>
    <span class="book-crumb-id" title="Book ID: ${escapeHtml(state.activeBookId)}">#${escapeHtml(shortId(state.activeBookId, 8))}</span>
  `;

  els.versionPickerWrap.hidden = false;
  const opts = [];
  for (let v = state.latestVersion; v >= 0; v--) {
    const label = v === state.latestVersion ? `v${v}（最新）` : `v${v}（历史）`;
    opts.push(`<option value="${v}" ${v === state.viewedVersion ? "selected" : ""}>${label}</option>`);
  }
  els.versionSelect.innerHTML = opts.join("");

  const isHistorical = state.viewedVersion !== state.latestVersion;
  els.historyBanner.hidden = !isHistorical;
  if (isHistorical) {
    els.historyVersionLabel.textContent = `v${state.viewedVersion}`;
  }

  const chapterCount = getOrderedChapters(state.bookData).length;
  els.workspaceMeta.textContent = `正式版 v${state.viewedVersion} · ${chapterCount} 章`;
}

function renderBookList() {
  if (!state.books.length) {
    els.bookList.innerHTML = `<div class="empty-hint">书库为空，点击上方「+ 新建作品」开书。</div>`;
    return;
  }

  els.bookList.innerHTML = state.books
    .map((b) => {
      const active = b.book === state.activeBookId;
      return `
        <button type="button" class="book-item ${active ? "active" : ""}" data-book-id="${escapeHtml(b.book)}" role="option" aria-selected="${active}">
          <div class="book-item-top">
            <span class="book-item-title" title="${escapeHtml(b.title)}">${escapeHtml(b.title)}</span>
            <span class="book-item-ver">v${b.version}</span>
          </div>
          <div class="book-item-meta">
            <span>${escapeHtml(b.genre || "其他")}</span>
            <span class="book-item-id" title="${escapeHtml(b.book)}">${escapeHtml(shortId(b.book, 8))}</span>
          </div>
        </button>
      `;
    })
    .join("");
}

function renderChapterList() {
  els.btnNewChapter.disabled = !state.activeBookId;

  if (!state.activeBookId || !state.bookData) {
    els.chapterCount.textContent = "0";
    els.otherRecordCount.textContent = "0";
    els.chapterList.innerHTML = `<div class="empty-hint">请先选择或创建一本作品</div>`;
    return;
  }

  const chapters = getOrderedChapters(state.bookData);
  const totalRecords = Object.keys(state.bookData.records || {}).length;
  els.chapterCount.textContent = String(chapters.length);
  els.otherRecordCount.textContent = String(totalRecords);

  if (!chapters.length) {
    els.chapterList.innerHTML = `<div class="empty-hint">正式版 v${state.viewedVersion} 暂无章节，点击「+ 新建章节」开始写作。</div>`;
    return;
  }

  els.chapterList.innerHTML = chapters
    .map((ch) => {
      const active = !state.isCreatingChapter && state.selectedChapterId === ch.id;
      const vol = ch.volume ?? 1;
      const displayTitle = ch.title ? ch.title : `第${ch.order}章`;
      const charLen = (ch.text || "").length;
      return `
        <button type="button" class="chapter-item ${active ? "active" : ""}" data-chapter-id="${escapeHtml(ch.id)}">
          <div class="chapter-item-top">
            <span class="chapter-item-order">第${vol}卷 · 第${ch.order}章</span>
            ${ch.locked ? `<span class="badge-lock">已锁</span>` : ""}
          </div>
          <div class="chapter-item-title" title="${escapeHtml(displayTitle)}">${escapeHtml(displayTitle)}</div>
          <div class="chapter-item-meta">
            <code>${escapeHtml(ch.id)}</code>
            <span>${charLen} 字</span>
          </div>
        </button>
      `;
    })
    .join("");
}

function renderEditorControls() {
  const hasBook = Boolean(state.activeBookId);
  const hasForm = hasBook && (state.isCreatingChapter || Boolean(state.selectedChapterId));

  els.editorEmptyState.hidden = hasForm;
  els.editorForm.hidden = !hasForm;

  if (!hasBook) {
    els.btnEmptyCreateBook.hidden = false;
  } else if (!hasForm) {
    els.btnEmptyCreateBook.hidden = true;
    els.editorEmptyState.querySelector("h3").textContent = `《${state.bookData?.title || "当前作品"}》尚无章节`;
    els.editorEmptyState.querySelector("p").textContent =
      "点击左侧「+ 新建章节」撰写第一章。所有修改都会先生成待审提案，经你确认差异并批准后才写入正式稿。";
  }

  if (state.staleCompare) {
    els.staleComparePanel.hidden = false;
    els.staleOfficialVer.textContent = state.staleCompare.officialVer;
    els.staleOfficialText.textContent = state.staleCompare.officialText;
    els.staleLocalText.textContent = state.staleCompare.localText;
  } else {
    els.staleComparePanel.hidden = true;
  }

  if (!hasForm) return;

  const existing = !state.isCreatingChapter ? getLatestChapter(state.selectedChapterId) : null;
  els.editModeRow.hidden = !existing;
  els.rangeControls.hidden = !existing || state.editMode !== "range";

  if (existing) {
    els.btnToggleLock.textContent = existing.locked ? "解锁章节（独立提案）" : "锁定章节";
    els.btnProposeDelete.disabled = Boolean(existing.locked || (existing.protected && existing.protected.length));

    const notices = [];
    if (existing.locked) {
      notices.push("该章节当前处于锁定状态（locked=true），须先生成并批准独立解锁提案，才可修改正文或删除。");
    }
    if (existing.protected && existing.protected.length) {
      const spans = existing.protected.map(([a, b]) => `[${a}, ${b})`).join("、");
      notices.push(`存在手稿保护区间 ${spans}，修改不得变动保护区间内的原文。`);
    }
    if (notices.length) {
      els.chapterProtectionNotice.textContent = notices.join(" ");
      els.chapterProtectionNotice.hidden = false;
    } else {
      els.chapterProtectionNotice.hidden = true;
    }

    if (state.editMode === "replace") {
      els.editorTextLabel.textContent = "候选正文（整章改写）";
    } else if (state.editMode === "append") {
      els.editorTextLabel.textContent = "续写内容（将追加到正式稿末尾）";
    } else {
      els.editorTextLabel.textContent = "局部替换文本（将替换上方选定区间）";
    }
  } else {
    els.chapterProtectionNotice.hidden = true;
    els.editorTextLabel.textContent = "新章节候选正文";
  }

  updateEditorMeta();
}

function renderOfficialReadback() {
  if (!state.activeBookId || !state.bookData) {
    els.readbackSheet.innerHTML = `<div class="empty-hint">请先选择作品与章节以回读正式稿。</div>`;
    return;
  }

  const ch = getViewedChapter(state.selectedChapterId);
  if (!ch) {
    els.readbackSheet.innerHTML = `<div class="empty-hint">正式版 v${state.viewedVersion} 中尚未选中有效章节。请从左侧章节目录选择。</div>`;
    return;
  }

  const vol = ch.volume ?? 1;
  const title = ch.title || `第${ch.order}章`;
  const paragraphs = String(ch.text || "").split(/\n+/);
  const customKeys = Object.keys(ch).filter(
    (k) => !["id", "type", "volume", "order", "title", "text", "locked", "protected", "refs"].includes(k)
  );

  els.readbackSheet.innerHTML = `
    <div class="readback-header">
      <div class="readback-badges">
        <span class="official-seal">正式稿回读 · v${state.viewedVersion}</span>
        <span class="book-crumb-tag">第${vol}卷 · 第${ch.order}章</span>
        ${ch.locked ? `<span class="badge-lock">已锁定</span>` : ""}
      </div>
      <h1 class="readback-title">${escapeHtml(title)}</h1>
      <div class="readback-submeta">
        <span>记录 ID：<code>${escapeHtml(ch.id)}</code></span>
        <span>正文字数：${(ch.text || "").length} 字</span>
        <span>来源版本：正式版 v${state.viewedVersion}${state.viewedVersion === state.latestVersion ? "（最新）" : "（历史快照）"}</span>
        ${customKeys.length ? `<span>扩展字段：${escapeHtml(customKeys.join(", "))}</span>` : ""}
      </div>
    </div>
    <div class="readback-prose">
      ${paragraphs.map((p) => `<p>${escapeHtml(p)}</p>`).join("")}
    </div>
    <div class="readback-footer-actions">
      <button type="button" class="btn btn-secondary btn-sm" id="btnEditFromReadback">前往编辑此章（生成新提案）</button>
    </div>
  `;

  const editBtn = $("btnEditFromReadback");
  if (editBtn) {
    editBtn.addEventListener("click", () => {
      if (state.viewedVersion !== state.latestVersion) {
        openHistoricalVersion(state.latestVersion).then(() => {
          loadEditorFromSelectedChapter();
          switchCenterTab("editor");
        });
      } else {
        loadEditorFromSelectedChapter();
        switchCenterTab("editor");
      }
    });
  }
}

function renderDraftHistory() {
  els.draftListCount.textContent = String(state.drafts.length);
  if (!state.drafts.length) {
    els.draftHistoryList.innerHTML = `<div class="empty-hint">暂无提案记录，可输入 Draft ID 查询</div>`;
    return;
  }

  els.draftHistoryList.innerHTML = state.drafts
    .map((d) => {
      const active = state.activeDraft?.draft === d.draft;
      const isStale = d.status === "pending" && d.base !== state.latestVersion;
      const badgeClass = d.status || "pending";
      return `
        <button type="button" class="draft-history-item ${active ? "active" : ""}" data-draft-id="${escapeHtml(d.draft)}">
          <span>
            <code>${escapeHtml(shortId(d.draft, 10))}</code>
            <span class="draft-item-ver">v${d.base}${isStale ? " 过期" : ""}</span>
          </span>
          <span class="status-badge ${badgeClass}">${escapeHtml(d.status)}</span>
        </button>
      `;
    })
    .join("");
}

function renderProposal() {
  const draft = state.activeDraft;
  if (!draft) {
    els.proposalEmpty.hidden = false;
    els.proposalDetail.hidden = true;
    return;
  }

  els.proposalEmpty.hidden = true;
  els.proposalDetail.hidden = false;

  const isPending = draft.status === "pending";
  const isStale = isPending && draft.base !== state.latestVersion;
  const confirmEnabled = state.harness?.capabilities?.confirm === true;

  els.propStatusBadge.className = `status-badge ${draft.status}`;
  els.propStatusBadge.textContent = STATUS_LABELS[draft.status] || draft.status;

  els.propBaseTag.className = `proposal-base-tag ${isStale ? "stale" : ""}`;
  els.propBaseTag.textContent = isStale
    ? `基线 v${draft.base} ≠ 当前 v${state.latestVersion}`
    : `基线 v${draft.base}（当前正式版 v${state.latestVersion}）`;

  const bookTitle = state.latestBookData?.title || "";
  els.propBookLabel.innerHTML = `${escapeHtml(bookTitle)} <code>${escapeHtml(shortId(draft.book || state.activeBookId, 8))}</code>`;
  els.propDraftId.textContent = draft.draft;
  els.propPreviewHash.textContent = draft.preview || "";
  els.propPreviewHash.title = draft.preview || "";

  if (draft.parent) {
    els.propParentLabel.hidden = false;
    els.propParentVal.hidden = false;
    els.propParentId.textContent = draft.parent;
  } else {
    els.propParentLabel.hidden = true;
    els.propParentVal.hidden = true;
  }

  const affected = draft.affected || [];
  els.propAffected.innerHTML = affected.length
    ? affected.map((id) => `<code>${escapeHtml(id)}</code>`).join(" ")
    : `<span class="muted-text">无</span>`;

  if (isStale) {
    els.propStaleAlert.hidden = false;
    els.propStaleMsg.textContent = `此提案基于正式版 v${draft.base} 生成，但当前最新正式版已推进至 v${state.latestVersion}。直接批准将被后端以 STALE 阻断；请刷新最新正式稿并重新制稿。`;
  } else {
    els.propStaleAlert.hidden = true;
  }

  // Review Warnings
  const warnings = draft.warnings || [];
  els.propWarningsCount.textContent = String(warnings.length);
  if (warnings.length > 0) {
    els.propWarningsBox.hidden = false;
    els.propWarningsList.innerHTML = warnings
      .map((w) => {
        const verifiedClass = w.verified ? "verified" : "";
        const location = w.paragraph ? `第 ${w.paragraph} 段` : w.conflict ? `偏好冲突: ${w.conflict}` : "";
        const detail = w.fragment
          ? `命中「${w.fragment}」· ${w.advice || ""}`
          : w.conflict
            ? `规则 ${w.rule} 与 ${w.previous} 在「${w.conflict}」上冲突`
            : w.advice || JSON.stringify(w);
        return `
          <li class="warning-item">
            <div class="warning-head">
              <strong>${escapeHtml(w.chapter || "")} ${escapeHtml(location)}</strong>
              <span class="warning-assess ${verifiedClass}">${escapeHtml(w.assessment || "待核实")}</span>
            </div>
            <div>${escapeHtml(detail)}</div>
            <div class="warning-source">
              依据：<code>${escapeHtml(w.rule || "")}</code>
              ${w.sources?.length ? `（正式来源：${w.sources.map((s) => escapeHtml(s)).join(", ")}）` : ""}
            </div>
          </li>
        `;
      })
      .join("");
  } else {
    els.propWarningsBox.hidden = true;
  }

  // Changes Diff Cards
  const changes = draft.changes || [];
  els.propChangesCount.textContent = String(changes.length);
  els.propChangesList.innerHTML = changes.map(renderDiffCard).join("");

  // Explicit Delete Confirmation for Deleted Chapters
  const deletedChapterIds = getDeletedChapterIds(draft);
  if (isPending && deletedChapterIds.length > 0) {
    els.deleteConfirmBox.hidden = false;
    els.deleteConfirmList.innerHTML = deletedChapterIds
      .map((id) => {
        const checked = state.deleteConfirmSet.has(id);
        return `
          <label class="delete-confirm-item">
            <input type="checkbox" data-confirm-delete-id="${escapeHtml(id)}" ${checked ? "checked" : ""}>
            <span>确认永久删除章节 <code>${escapeHtml(id)}</code></span>
          </label>
        `;
      })
      .join("");
  } else {
    els.deleteConfirmBox.hidden = true;
    els.deleteConfirmList.innerHTML = "";
  }

  // Decision Buttons State
  const hasEditableChapter = changes.some((c) => c.after && c.after.type === "chapter");
  const allDeletesConfirmed = deletedChapterIds.every((id) => state.deleteConfirmSet.has(id));
  els.btnApproveDraft.disabled = !isPending || !confirmEnabled || !allDeletesConfirmed;
  els.btnRejectDraft.disabled = !isPending || !confirmEnabled;
  els.btnLoadDraftToEditor.disabled = !hasEditableChapter;

  if (!isPending) {
    els.decisionNote.textContent = `该提案已处于终态（${STATUS_LABELS[draft.status] || draft.status}），不可再次审批。`;
  } else if (!confirmEnabled) {
    els.decisionNote.textContent = "当前 Harness 未启用 confirm 通道，提案停留在待审，不可批准或拒绝。";
  } else if (deletedChapterIds.length > 0 && !allDeletesConfirmed) {
    els.decisionNote.textContent = "请先勾选上方删章二次确认，再执行批准。";
  } else if (isStale) {
    els.decisionNote.textContent = "提示：该提案基线已落后，点击批准将触发后端 STALE 校验保护；建议先刷新最新正式稿。";
  } else {
    els.decisionNote.textContent = "所有变更均需作者核对作品、基线与差异后手动点击批准；系统不会自动审批。";
  }
}

function renderDiffCard(item) {
  const before = item.before;
  const after = item.after;
  const rec = after || before || {};
  const opType = !before ? "add" : !after ? "del" : "mod";
  const opLabel = opType === "add" ? "新增" : opType === "del" ? "删除" : "修改";
  const typeLabel = RECORD_TYPE_LABELS[rec.type] || rec.type || "记录";

  const metaDiffs = [];
  const metaKeys = new Set([
    ...Object.keys(before || {}),
    ...Object.keys(after || {}),
  ]);
  metaKeys.delete("text");
  metaKeys.delete("id");
  metaKeys.delete("type");

  for (const key of Array.from(metaKeys).sort()) {
    const bv = before?.[key];
    const av = after?.[key];
    if (JSON.stringify(bv) !== JSON.stringify(av)) {
      const bStr = bv === undefined ? "无" : JSON.stringify(bv);
      const aStr = av === undefined ? "无" : JSON.stringify(av);
      metaDiffs.push(`<div>字段 <code>${escapeHtml(key)}</code>：${escapeHtml(bStr)} → <strong>${escapeHtml(aStr)}</strong></div>`);
    }
  }

  const lines = computeLineDiff(before?.text ?? null, after?.text ?? null);
  const diffLinesHtml = lines
    .map((line) => {
      const sign = line.type === "add" ? "+" : line.type === "del" ? "-" : " ";
      return `<div class="diff-line ${line.type}"><span class="diff-line-sign">${sign}</span><span>${escapeHtml(line.text || " ")}</span></div>`;
    })
    .join("");

  return `
    <div class="diff-card">
      <div class="diff-card-head">
        <div class="diff-card-id">
          <span class="op-pill ${opType}">${opLabel}</span>
          <code>${escapeHtml(item.id)}</code>
        </div>
        <div class="diff-card-tags">
          <span class="kind-pill">${escapeHtml(typeLabel)}</span>
          ${item.memory ? `<span class="kind-pill memory-pill">记忆</span>` : ""}
        </div>
      </div>
      ${metaDiffs.length ? `<div class="diff-meta-changes">${metaDiffs.join("")}</div>` : ""}
      <div class="diff-lines">${diffLinesHtml || `<div class="diff-line ctx"><span class="diff-line-sign"> </span><span>（正文未变动）</span></div>`}</div>
    </div>
  `;
}

// Event Wiring
function bindEvents() {
  // Top Bar
  els.btnRefreshAll.addEventListener("click", async () => {
    await handshake();
    await loadBooks(true);
    if (state.activeBookId) {
      await selectBook(state.activeBookId, {
        preserveDraftId: state.activeDraft?.draft,
        preserveChapterId: state.selectedChapterId,
      });
    }
    toast("已从后端同步最新书库状态", "info");
  });

  els.versionSelect.addEventListener("change", () => {
    const v = parseInt(els.versionSelect.value, 10);
    if (!Number.isNaN(v)) openHistoricalVersion(v);
  });

  els.btnBackLatest.addEventListener("click", () => {
    openHistoricalVersion(state.latestVersion);
  });

  els.btnToggleLog.addEventListener("click", () => {
    const nextHidden = !els.logDrawer.hidden;
    els.logDrawer.hidden = nextHidden;
    els.btnToggleLog.setAttribute("aria-expanded", String(!nextHidden));
  });

  els.btnCloseLog.addEventListener("click", () => {
    els.logDrawer.hidden = true;
    els.btnToggleLog.setAttribute("aria-expanded", "false");
  });

  els.btnClearLog.addEventListener("click", () => {
    state.logs = [];
    els.logCount.textContent = "0";
    renderLogs();
  });

  // Create Book Modal
  els.btnOpenCreateBook.addEventListener("click", openCreateBookModal);
  els.btnEmptyCreateBook.addEventListener("click", openCreateBookModal);
  els.btnCloseCreateBook.addEventListener("click", closeCreateBookModal);
  els.btnCancelCreateBook.addEventListener("click", closeCreateBookModal);
  els.createBookModal.addEventListener("click", (e) => {
    if (e.target === els.createBookModal) closeCreateBookModal();
  });
  els.createBookForm.addEventListener("submit", handleCreateBookSubmit);

  // Left Rail Book, Chapter & Search
  els.bookList.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-book-id]");
    if (!btn) return;
    selectBook(btn.dataset.bookId);
  });

  els.chapterList.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-chapter-id]");
    if (!btn) return;
    selectChapter(btn.dataset.chapterId);
  });

  els.searchResultList.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-search-chapter-id]");
    if (!btn) return;
    selectChapter(btn.dataset.searchChapterId);
    switchCenterTab("readback");
  });

  els.officialSearchForm.addEventListener("submit", runOfficialSearch);

  els.btnNewChapter.addEventListener("click", startNewChapterMode);

  els.tabNavChapters.addEventListener("click", () => switchNavTab("chapters"));
  els.tabNavSearch.addEventListener("click", () => switchNavTab("search"));

  // Center Workspace Tabs
  els.tabEditor.addEventListener("click", () => switchCenterTab("editor"));
  els.tabReadback.addEventListener("click", () => switchCenterTab("readback"));
  els.tabRenderBook.addEventListener("click", () => switchCenterTab("render"));

  // Conflict Banner Actions
  els.conflictBanner.addEventListener("click", async (e) => {
    const btn = e.target.closest("[data-conflict-action]");
    if (!btn) return;
    const action = btn.dataset.conflictAction;
    if (action === "dismiss") {
      clearConflict();
    } else if (action === "sync-stale") {
      recoverFromStale(state.conflict?.options?.draft || null);
    } else if (action === "retry-idempotent" && state.lastRetryablePayload) {
      const payload = state.lastRetryablePayload;
      const opts = state.conflict?.options || {};
      clearConflict();
      if (payload.op === "propose") {
        await submitProposePayload(payload, opts.chapterId, opts.localTextSnapshot);
      } else if (payload.op === "approve" && opts.draft) {
        await executeApprove(payload, opts.draft);
      } else if (payload.op === "reject" && opts.draft) {
        await executeReject(payload, opts.draft);
      }
    } else if (action === "unlock-chapter") {
      proposeLockToggle(btn.dataset.chapterId, false);
    } else if (action === "refresh-draft" && state.activeBookId) {
      refreshKnownDrafts(state.activeBookId, state.bookSwitchSeq, state.activeDraft?.draft);
      clearConflict();
    }
  });

  // Editor Inputs
  document.querySelectorAll('input[name="editMode"]').forEach((radio) => {
    radio.addEventListener("change", (e) => {
      if (e.target.checked) handleEditModeChange(e.target.value);
    });
  });

  els.inputSpanStart.addEventListener("input", updateRangePreview);
  els.inputSpanEnd.addEventListener("input", updateRangePreview);

  els.btnPickRangeFromOfficial.addEventListener("click", () => {
    const ta = els.officialRangePicker;
    const start = ta.selectionStart ?? 0;
    const end = ta.selectionEnd ?? 0;
    els.inputSpanStart.value = String(start);
    els.inputSpanEnd.value = String(end);
    els.inputChapterText.value = ta.value.slice(start, end);
    updateRangePreview();
    updateEditorMeta();
    els.inputChapterText.focus();
  });

  [els.inputChapterId, els.inputVolume, els.inputOrder, els.inputChapterTitle, els.inputChapterText].forEach((input) => {
    input.addEventListener("input", () => {
      state.editorDirty = true;
      updateEditorMeta();
    });
  });

  els.btnResetEditor.addEventListener("click", () => {
    clearConflict();
    state.staleCompare = null;
    if (state.isCreatingChapter) {
      startNewChapterMode();
    } else {
      loadEditorFromSelectedChapter();
      renderEditorControls();
    }
  });

  els.editorForm.addEventListener("submit", handleSubmitProposal);

  els.btnToggleLock.addEventListener("click", () => {
    const ch = getLatestChapter(state.selectedChapterId);
    if (!ch) return;
    proposeLockToggle(ch.id, !ch.locked);
  });

  els.btnProposeDelete.addEventListener("click", () => {
    const ch = getLatestChapter(state.selectedChapterId);
    if (!ch) return;
    proposeDeleteChapter(ch.id);
  });

  els.btnCloseStaleCompare.addEventListener("click", () => {
    state.staleCompare = null;
    renderEditorControls();
  });

  // Full Book Official Readback Tab
  els.chkRenderMarkdown.addEventListener("change", renderFullBookOfficial);

  // Right Rail: Draft History & Lookup
  els.btnToggleDraftList.addEventListener("click", () => {
    els.draftHistoryPanel.hidden = !els.draftHistoryPanel.hidden;
  });

  els.btnLookupDraft.addEventListener("click", handleLookupDraft);
  els.inputDraftLookup.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      handleLookupDraft();
    }
  });

  els.draftHistoryList.addEventListener("click", async (e) => {
    const btn = e.target.closest("[data-draft-id]");
    if (!btn || !state.activeBookId) return;
    const dId = btn.dataset.draftId;
    const res = await apiCall({ op: "draft", book: state.activeBookId, params: { draft: dId } });
    if (res.status === "error") {
      showConflict(res);
      return;
    }
    state.activeDraft = res;
    state.deleteConfirmSet.clear();
    const idx = state.drafts.findIndex((d) => d.draft === res.draft);
    if (idx >= 0) state.drafts[idx] = res;
    renderDraftHistory();
    renderProposal();
  });

  // Stale recovery inside Proposal
  els.btnStaleRecoverFromProp.addEventListener("click", () => {
    recoverFromStale(state.activeDraft);
  });

  // Delete confirmation checkboxes
  els.deleteConfirmList.addEventListener("change", (e) => {
    const cb = e.target.closest("[data-confirm-delete-id]");
    if (!cb) return;
    const id = cb.dataset.confirmDeleteId;
    if (cb.checked) {
      state.deleteConfirmSet.add(id);
    } else {
      state.deleteConfirmSet.delete(id);
    }
    renderProposal();
  });

  // Explicit Decision Buttons
  els.btnApproveDraft.addEventListener("click", handleApproveDraft);
  els.btnRejectDraft.addEventListener("click", handleRejectDraft);
  els.btnLoadDraftToEditor.addEventListener("click", () => loadDraftToEditor(state.activeDraft));
}

// Bootstrap
async function init() {
  bindEvents();
  const ok = await handshake();
  if (ok) {
    await loadBooks(false);
    if (state.books.length > 0) {
      await selectBook(state.books[0].book);
    } else {
      renderAll();
    }
  } else {
    renderAll();
  }
}

init();
