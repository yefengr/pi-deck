/* Pi Deck Chat-First Workspace Prototype Simulation (v2)
 * Only simulates local prototype UI transitions and state.
 */
(function () {
  const THEME_KEY = "pi-deck-proto-theme";
  const COMPUTERS_KEY = "pi-deck-proto-computers-v2";

  const DEFAULT_COMPUTERS = [
    {
      id: "demo-mac",
      name: "Demo Mac",
      online: true,
      projects: [
        { id: "pi-deck", name: "pi-deck" },
        { id: "design-system", name: "design-system" },
      ],
    },
    {
      id: "studio-mac",
      name: "Studio Mac",
      online: true,
      projects: [
        { id: "order-service", name: "order-service" },
        { id: "gateway-api", name: "gateway-api" },
      ],
    },
    {
      id: "travel-mac",
      name: "Travel Mac",
      online: false,
      projects: [
        { id: "notes-cli", name: "notes-cli" },
      ],
    },
  ];

  function loadComputers() {
    try {
      const raw = localStorage.getItem(COMPUTERS_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed) && parsed.length > 0) return parsed;
      }
    } catch {
      /* ignore storage errors */
    }
    return DEFAULT_COMPUTERS.map((c) => ({ ...c, projects: c.projects.map((p) => ({ ...p })) }));
  }

  function saveComputers(list) {
    try {
      localStorage.setItem(COMPUTERS_KEY, JSON.stringify(list));
    } catch {
      /* ignore */
    }
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function applyTheme(theme) {
    const resolved = theme === "dark" ? "dark" : "light";
    document.documentElement.setAttribute("data-theme", resolved);
    try {
      localStorage.setItem(THEME_KEY, resolved);
    } catch {
      /* ignore */
    }
  }

  function initTheme() {
    const params = new URLSearchParams(window.location.search);
    const paramTheme = params.get("theme");
    if (paramTheme === "dark" || paramTheme === "light") {
      applyTheme(paramTheme);
      return paramTheme;
    }
    try {
      const saved = localStorage.getItem(THEME_KEY);
      if (saved === "dark" || saved === "light") {
        applyTheme(saved);
        return saved;
      }
    } catch {
      /* ignore */
    }
    const prefersDark = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
    const initial = prefersDark ? "dark" : "light";
    applyTheme(initial);
    return initial;
  }

  const initialTheme = initTheme();

  /* ==================== Settings Page ==================== */
  if (document.body.dataset.page === "settings") {
    const lightBtn = document.getElementById("theme-light");
    const darkBtn = document.getElementById("theme-dark");

    function syncThemeButtons(current) {
      if (lightBtn) lightBtn.setAttribute("aria-pressed", String(current === "light"));
      if (darkBtn) darkBtn.setAttribute("aria-pressed", String(current === "dark"));
    }

    syncThemeButtons(initialTheme);
    lightBtn?.addEventListener("click", () => { applyTheme("light"); syncThemeButtons("light"); });
    darkBtn?.addEventListener("click", () => { applyTheme("dark"); syncThemeButtons("dark"); });
    return;
  }

  /* ==================== Workspace Page ==================== */
  if (document.body.dataset.page !== "workspace") return;

  let COMPUTERS = loadComputers();

  const MODELS = [
    "Claude Sonnet 4.5 · medium",
    "Claude Opus 4.5 · high",
    "GPT-5.1 Codex · medium",
  ];

  const SESSIONS = [
    {
      id: "s-login-timeout",
      title: "修复登录超时",
      computerId: "demo-mac",
      project: "pi-deck",
      status: "online",
      working: false,
      unread: false,
      updatedLabel: "刚刚",
      model: "Claude Sonnet 4.5 · medium",
      stats: { context: "42.0%", tokens: "84k / 200k", cost: "$0.226", branch: "fix/session-timeout", check: "12 项测试通过" },
      messages: [
        { role: "user", text: "登录接口偶尔会超时，帮我查一下原因并修复。" },
        {
          role: "assistant",
          process: {
            summary: "读取 2 个文件 · 运行 1 条命令",
            steps: [
              { verb: "Read", target: "host/src/auth/refresh.ts" },
              { verb: "Read", target: "host/src/auth/session-lock.ts" },
              { verb: "Run", target: "pnpm test session" },
            ],
          },
          paragraphs: [
            "登录超时已修复。",
            "<strong>原因：</strong>刷新令牌时会等待会话锁，另一个请求长时间持锁就会拖到网关超时。",
            "<strong>改动：</strong>给 <code>refreshSession</code> 的锁等待加上 2 秒上限，超时后返回 <code>409</code> 让客户端重试。",
            "<strong>验证：</strong><code>pnpm test session</code> 12 项全部通过，包含新增的并发刷新用例。",
          ],
          time: "10:13",
        },
      ],
    },
    {
      id: "s-order-export",
      title: "重构订单导出",
      computerId: "studio-mac",
      project: "order-service",
      status: "online",
      working: true,
      unread: false,
      updatedLabel: "运行中",
      model: "Claude Opus 4.5 · high",
      stats: { context: "58.4%", tokens: "116k / 200k", cost: "$0.412", branch: "refactor/stream-export", check: "正在运行基准测试…" },
      messages: [
        { role: "user", text: "把全量订单 CSV 导出改成流式分块写入，避免内存峰值超过 512MB。" },
        {
          role: "assistant",
          streaming: true,
          process: {
            summary: "正在运行 1 条命令…",
            steps: [
              { verb: "Edit", target: "src/export/csv-stream.ts" },
              { verb: "Run", target: "pnpm test:bench export-memory" },
            ],
          },
          paragraphs: [
            "已将导出管道改为背压可控的 <code>TransformStream</code> 分块拉取，每批 500 条游标分页。",
            "正在运行内存压测验证峰值表现，请稍候…",
          ],
          time: "14:40",
        },
      ],
    },
    {
      id: "s-docs-cleanup",
      title: "梳理部署检查清单",
      computerId: "demo-mac",
      project: "design-system",
      status: "online",
      working: false,
      unread: true,
      updatedLabel: "12:30",
      model: "Claude Sonnet 4.5 · medium",
      stats: { context: "19.2%", tokens: "38k / 200k", cost: "$0.084", branch: "main", check: "无未提交改动" },
      messages: [
        { role: "user", text: "检查一下新版发布脚本里还缺哪些前置校验。" },
        {
          role: "assistant",
          process: {
            summary: "读取 1 个文件",
            steps: [{ verb: "Read", target: "scripts/release-check.sh" }],
          },
          paragraphs: [
            "核对完成，建议补充两条前置校验：",
            "1. 检查 <code>packages/protocol</code> 产物是否在当前 commit 后重新构建；",
            "2. 发布前自动核对 <code>CHANGELOG.md</code> 与 <code>package.json</code> 版本一致。",
          ],
          time: "12:30",
        },
      ],
    },
    {
      id: "s-gateway-log",
      title: "整理网关错误日志",
      computerId: "demo-mac",
      project: "pi-deck",
      status: "stopped",
      working: false,
      unread: false,
      updatedLabel: "昨天 18:20",
      model: "Claude Sonnet 4.5 · medium",
      stats: { context: "31.0%", tokens: "62k / 200k", cost: "$0.158", branch: "fix/relay-error-codes", check: "实例已停止（可恢复）" },
      messages: [
        { role: "user", text: "把 Relay 断连错误码统一成白名单映射，不要把底层栈透传到界面。" },
        {
          role: "assistant",
          paragraphs: [
            "已完成 <code>safeFeedbackMessage</code> 的白名单收敛，所有未知错误统一收敛为受控的 <code>transport</code> 提示。",
          ],
          time: "昨天 18:20",
        },
      ],
    },
    {
      id: "s-uncached-slot",
      title: "design-system 345fc5eb",
      computerId: "demo-mac",
      project: "design-system",
      status: "stopped",
      noLocalCache: true,
      working: false,
      unread: false,
      updatedLabel: "12月3日",
      model: "Claude Sonnet 4.5 · medium",
      stats: { context: "—", tokens: "恢复后加载", cost: "—", branch: "main", check: "实例已停止（无本地缓存）" },
      messages: [],
    },
    {
      id: "s-lock-tests",
      title: "补充会话锁的并发测试",
      computerId: "studio-mac",
      project: "order-service",
      status: "stopped",
      working: false,
      unread: false,
      updatedLabel: "12月2日",
      model: "GPT-5.1 Codex · medium",
      stats: { context: "24.5%", tokens: "49k / 200k", cost: "$0.112", branch: "test/lock-race", check: "实例已停止（可恢复）" },
      messages: [
        { role: "user", text: "补 3 个并发抢锁测试，覆盖超时、释放和重入。" },
        {
          role: "assistant",
          paragraphs: [
            "已新增 3 个并发用例并全部通过，验证在双请求争抢时不会破坏租约序号。",
          ],
          time: "12月2日",
        },
      ],
    },
    {
      id: "s-legacy-unknown",
      title: "旧实例异常中断会话",
      computerId: "demo-mac",
      project: "design-system",
      status: "unknown",
      working: false,
      unread: false,
      updatedLabel: "12月1日",
      model: "Claude Sonnet 4.5 · medium",
      stats: { context: "—", tokens: "状态未知", cost: "—", branch: "—", check: "需在电脑端核查" },
      messages: [
        { role: "user", text: "生成 token 对比度检查报告。" },
        {
          role: "assistant",
          paragraphs: [
            "会话进程在上一轮执行期间失去心跳，Host 无法确认原写入者是否已安全退出。",
          ],
          time: "12月1日",
        },
      ],
    },
    {
      id: "s-travel-offline",
      title: "CLI 配置向导调研",
      computerId: "travel-mac",
      project: "notes-cli",
      status: "offline_device",
      working: false,
      unread: false,
      updatedLabel: "11月29日",
      model: "Claude Sonnet 4.5 · medium",
      stats: { context: "14.0%", tokens: "28k / 200k", cost: "$0.061", branch: "main", check: "电脑离线（只读历史）" },
      messages: [
        { role: "user", text: "对比一下交互式命令行初始化配置的最佳实践。" },
        {
          role: "assistant",
          paragraphs: [
            "建议首次运行默认走 3 步精简向导，同时保留 <code>--yes</code> 非交互参数给脚本使用。",
          ],
          time: "11月29日",
        },
      ],
    },
  ];

  const urlParams = new URLSearchParams(window.location.search);
  const initialMode = urlParams.get("mode") === "new" ? "new" : "session";
  // 选择器已定为「居中」；combined 为当前默认，其余居中样式保留用于对比。
  const initialCenterStyle = ["refined", "path", "chips", "card", "sentence", "combined"].includes(urlParams.get("style")) ? urlParams.get("style") : "combined";

  const state = {
    mode: initialMode,
    pickerVariant: "center",
    centerStyle: initialCenterStyle, // "refined" | "path" | "chips" | "card" | "sentence" | "combined"
    activeSessionId: "s-login-timeout",
    draftComputerId: "demo-mac",
    draftProject: "pi-deck",
    sidebarCollapsed: false,
    mobileNavOpen: false,
    devicesPanelOpen: false,
    statusModalOpen: false,
    renameTarget: null, // { kind: "session" | "computer", id: string, currentName: string }
    removeTarget: null,
    simulateUnconfirmed: false,
    operationInFlight: null,
    pendingUnconfirmed: null,
    drafts: new Map(),
    expandedProcess: new Set(),
    menuOpenFor: null, // { sessionId: string, anchor: HTMLElement }
  };

  /* DOM refs */
  const appShell = document.getElementById("app-shell");
  const sidebarSlot = appShell.querySelector(".sidebar-slot");
  const collapsedQuickActions = document.getElementById("collapsed-quick-actions");
  const sidebarCollapseBtn = document.getElementById("sidebar-collapse-btn");
  const sidebarExpandBtn = document.getElementById("sidebar-expand-btn");
  const collapsedNewBtn = document.getElementById("collapsed-new-btn");
  const desktopBrandBar = document.getElementById("desktop-brand-bar");
  const mainTopbar = document.getElementById("main-topbar");
  const messagesScroll = document.getElementById("messages-scroll");
  const readingCol = document.getElementById("reading-col");
  const titleBlock = document.querySelector(".title-block");
  const titleEl = document.getElementById("session-title");
  const statePillEl = document.getElementById("session-state-pill");
  const subtitleEl = document.getElementById("session-subtitle");
  const topbarActions = document.getElementById("topbar-actions");
  const statusTriggerBtn = document.getElementById("status-trigger-btn");
  const sessionMoreBtn = document.getElementById("session-more-btn");
  const actionMenu = document.getElementById("action-menu");
  const composerArea = document.getElementById("composer-area");
  const statusCardWrap = document.getElementById("status-card-wrap");
  const statusCardContent = document.getElementById("status-card-content");
  const desktopNavContainer = document.getElementById("desktop-nav-body");
  const mobileNavContainer = document.getElementById("mobile-nav-body");
  const mobileDrawerBackdrop = document.getElementById("mobile-drawer-backdrop");
  const mobileDrawer = document.getElementById("mobile-drawer");
  const mobileNavBtn = document.getElementById("mobile-nav-btn");
  const mobileCloseBtn = document.getElementById("mobile-close-btn");
  const devicesPanel = document.getElementById("devices-panel");
  const devicesPanelBody = document.getElementById("devices-panel-body");
  const devicesPanelClose = document.getElementById("devices-panel-close");
  const devicesPanelBackdrop = document.getElementById("devices-panel-backdrop");
  const devicesPanelFoot = document.getElementById("devices-panel-foot");
  const statusModal = document.getElementById("status-modal");
  const statusModalBody = document.getElementById("status-modal-body");
  const statusModalClose = document.getElementById("status-modal-close");
  const renameModal = document.getElementById("rename-modal");
  const renameModalTitle = document.getElementById("rename-modal-title");
  const renameForm = document.getElementById("rename-form");
  const renameInput = document.getElementById("rename-input");
  const renameModalClose = document.getElementById("rename-modal-close");
  const renameCancelBtn = document.getElementById("rename-cancel-btn");
  const removeModal = document.getElementById("remove-modal");
  const removeCopy = document.getElementById("remove-modal-copy");
  const removeCancelBtn = document.getElementById("remove-cancel-btn");
  const removeConfirmBtn = document.getElementById("remove-confirm-btn");
  const toastEl = document.getElementById("proto-toast");
  let toastTimer = 0;
  let devicesOpener = null;
  let renameReturn = null;

  function showToast(msg) {
    if (!toastEl) return;
    toastEl.textContent = msg;
    toastEl.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toastEl.hidden = true; }, 2400);
  }

  function getComputer(id) {
    return COMPUTERS.find((c) => c.id === id) || null;
  }

  function draftKey() {
    return state.mode === "new"
      ? JSON.stringify([state.draftComputerId, state.draftProject])
      : state.activeSessionId;
  }

  function leaveComposer() {
    if (state.operationInFlight) state.operationInFlight.allowHandoff = false;
  }

  function selectDraftTarget(computerId, project) {
    if (state.draftComputerId === computerId && state.draftProject === project) return;
    leaveComposer();
    state.draftComputerId = computerId;
    state.draftProject = project;
  }

  function selectSession(session, { closeNav = true } = {}) {
    if (state.mode !== "session" || state.activeSessionId !== session.id) leaveComposer();
    session.unread = false;
    state.mode = "session";
    state.activeSessionId = session.id;
    if (closeNav) state.mobileNavOpen = false;
  }

  function getActiveSession() {
    return SESSIONS.find((s) => s.id === state.activeSessionId) || SESSIONS[0] || null;
  }

  function effectiveStatus(session) {
    const comp = getComputer(session.computerId);
    if (session.status === "unknown") return "unknown";
    if (!comp || !comp.online) return "offline_device";
    return session.status;
  }

  const ICONS = {
    plus: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>',
    bot: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 8V4H8"/><rect width="16" height="12" x="4" y="8" rx="2"/><path d="M2 14h2"/><path d="M20 14h2"/><path d="M15 13v2"/><path d="M9 13v2"/></svg>',
    refresh: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 7v5h-5M4 17v-5h5"/><path d="M6.4 8a6.5 6.5 0 0 1 10.75-2.6L20 9M4 15l2.85 3.6A6.5 6.5 0 0 0 17.6 16"/></svg>',
    history: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l4 2"/></svg>',
    stop: '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>',
    send: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12 7-7 7 7"/><path d="M12 19V5"/></svg>',
    chevronDown: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>',
    chevronRight: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg>',
    paperclip: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>',
    slash: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M16 4 8 20"/></svg>',
    play: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="6 3 20 12 6 21 6 3"/></svg>',
    ellipsis: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/></svg>',
    trash: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"/><path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/></svg>',
    check: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>',
    laptop: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 16V7a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v9"/><path d="M2 16h20l-1.28 2.55a1 1 0 0 1-.9.45H4.18a1 1 0 0 1-.9-.45Z"/></svg>',
    folder: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/></svg>',
    pencil: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z"/></svg>',
    settings: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/></svg>',
  };

  function closeActionMenu() {
    const previousAnchor = state.menuOpenFor?.anchor;
    state.menuOpenFor = null;
    previousAnchor?.setAttribute("aria-expanded", "false");
    actionMenu.hidden = true;
    actionMenu.onkeydown = null;
    actionMenu.style.width = "";
    actionMenu.style.minWidth = "";
    actionMenu.style.maxWidth = "";
    actionMenu.style.maxHeight = "";
    actionMenu.style.overflowY = "";
    actionMenu.style.visibility = "";
    actionMenu.removeAttribute("aria-label");
    actionMenu.classList.remove("popover-menu-target");
    sessionMoreBtn?.setAttribute("aria-expanded", "false");
  }

  function openActionMenu(sessionId, anchorEl, { focusFirst = false } = {}) {
    closeActionMenu();
    const session = SESSIONS.find((s) => s.id === sessionId);
    if (!session) return;
    const eff = effectiveStatus(session);
    const items = [];
    if (eff === "online") {
      items.push(`<button type="button" class="popover-menu-item" role="menuitem" data-menu-action="stop" data-sid="${session.id}" data-danger="true">${ICONS.stop}<span>停止实例</span></button>`);
    } else if (eff === "stopped") {
      items.push(`<button type="button" class="popover-menu-item" role="menuitem" data-menu-action="resume" data-sid="${session.id}">${ICONS.play}<span>恢复会话</span></button>`);
    }

    actionMenu.innerHTML = items.join("");
    actionMenu.hidden = false;
    const rect = anchorEl.getBoundingClientRect();
    const menuWidth = 184;
    const left = Math.min(Math.max(8, rect.right - menuWidth), window.innerWidth - menuWidth - 8);
    const top = Math.min(rect.bottom + 4, window.innerHeight - 120);
    actionMenu.style.left = `${left}px`;
    actionMenu.style.top = `${top}px`;

    state.menuOpenFor = { sessionId, anchor: anchorEl };
    anchorEl.setAttribute("aria-expanded", "true");
    const buttons = [...actionMenu.querySelectorAll("[data-menu-action]")];
    bindMenuKeyboard(anchorEl, buttons);
    if (focusFirst) buttons[0]?.focus();

    buttons.forEach((btn) => {
      btn.addEventListener("click", () => {
        const act = btn.getAttribute("data-menu-action");
        const sid = btn.getAttribute("data-sid");
        const target = SESSIONS.find((s) => s.id === sid);
        closeActionMenu();
        if (!target) return;
        if (act === "rename") {
          openRenameModal({ kind: "session", id: target.id, currentName: target.title }, () => anchorEl);
        } else if (act === "stop") {
          stopSession(target);
        } else if (act === "resume") {
          if (controlBusy()) {
            showToast(controlHint());
            focusAvailable(anchorEl);
            return;
          }
          selectSession(target);
          render();
          focusAvailable(mobileNavBtn, sessionMoreBtn);
          resumeSession(target);
        }
      });
    });
  }

  function openRenameModal(target, returnFocus) {
    state.renameTarget = target;
    renameReturn = returnFocus;
    renameModalTitle.textContent = target.kind === "computer" ? "重命名电脑" : "重命名会话";
    renameInput.value = target.currentName;
    syncOverlays();
    renameInput.focus();
    renameInput.select();
  }

  function enterNewSession() {
    closeActionMenu();
    if (state.mode !== "new") leaveComposer();
    state.mode = "new";
    state.mobileNavOpen = false;
    render();
    focusAvailable(document.getElementById("composer-textarea"), readingCol.querySelector("#target-combined-btn, #empty-open-devices-btn"), mobileNavBtn);
  }

  /* ==================== Sidebar Rendering ==================== */
  function buildNavHTML() {
    const visibleSessions = SESSIONS.filter((s) => getComputer(s.computerId));
    const onlineRank = (session) => session.working ? 1 : session.unread ? 0 : 2;
    const onlineSessions = visibleSessions.filter((s) => effectiveStatus(s) === "online")
      .sort((a, b) => onlineRank(a) - onlineRank(b));
    const offlineSessions = visibleSessions.filter((s) => effectiveStatus(s) !== "online");

    const renderRow = (s) => {
      const comp = getComputer(s.computerId);
      const eff = effectiveStatus(s);
      const active = state.mode === "session" && state.activeSessionId === s.id;
      const isOffline = eff !== "online";
      const meta = isOffline
        ? `${comp.name} · ${s.project} · ${s.updatedLabel}`
        : `${comp.name} · ${s.project}`;

      let rightSlot = "";
      if (eff === "online") {
        if (s.working) rightSlot = `<span class="session-row-slot" role="img" aria-label="运行中" title="运行中"><span class="notice-dot" data-running></span></span>`;
        else if (s.unread) rightSlot = `<span class="session-row-slot" role="img" aria-label="运行已结束，尚未查看" title="运行已结束，尚未查看"><span class="notice-dot"></span></span>`;
        else rightSlot = '<span class="session-row-slot" aria-hidden="true"></span>';
      } else if (eff === "unknown") {
        rightSlot = `<span class="unknown-tag">未知</span>`;
      }

      const moreBtn = eff === "online" || eff === "stopped"
        ? `<button type="button" class="session-row-more" data-row-menu="${s.id}" aria-label="${escapeHtml(s.title)} 更多操作" title="更多操作">${ICONS.ellipsis}</button>`
        : "";

      return `
        <li class="session-row" data-active="${active}" data-offline="${isOffline}">
          <button type="button" class="session-row-btn" data-select-session="${s.id}" aria-current="${active ? "page" : "false"}">
            <span class="session-row-copy">
              <span class="session-row-title">${escapeHtml(s.title)}</span>
              <span class="session-row-meta"><span class="session-row-meta-text">${escapeHtml(meta)}</span></span>
            </span>
            ${rightSlot}
          </button>
          ${moreBtn}
        </li>
      `;
    };

    const onlineCount = COMPUTERS.filter((c) => c.online).length;

    return `
      <div class="sidebar-actions">
        <div class="sidebar-action-row">
          <button type="button" class="new-chat-btn" data-action="new-session" aria-current="${state.mode === "new" ? "page" : "false"}">
            ${ICONS.plus}
            <span>新会话</span>
          </button>
          <button type="button" class="icon-btn" data-action="refresh-sessions" aria-label="刷新会话列表" title="刷新会话列表">${ICONS.refresh}</button>
        </div>
        ${buildPendingOperationHTML()}
      </div>
      <div class="sidebar-scroll" data-nav-scroll="true">
        <section class="nav-group" aria-label="在线会话">
          <div class="nav-group-head">${ICONS.bot}<span>在线会话</span></div>
          ${onlineSessions.length ? `<ul class="session-list">${onlineSessions.map(renderRow).join("")}</ul>` : `<p class="nav-empty">暂无在线会话</p>`}
        </section>
        <section class="nav-group" aria-label="离线会话">
          <div class="nav-group-head">${ICONS.history}<span>离线会话</span></div>
          ${offlineSessions.length ? `<ul class="session-list">${offlineSessions.map(renderRow).join("")}</ul>` : `<p class="nav-empty">暂无离线会话</p>`}
        </section>
      </div>
      <div class="sidebar-foot">
        <button type="button" class="devices-trigger" data-action="open-devices" aria-label="管理已配对电脑" aria-haspopup="dialog" aria-controls="devices-panel" aria-expanded="${state.devicesPanelOpen}">
          <span class="devices-trigger-copy">
            <span class="devices-trigger-label">已配对电脑</span>
            <span class="devices-trigger-sub tabular">${onlineCount} / ${COMPUTERS.length} 台在线</span>
          </span>
          ${ICONS.chevronDown}
        </button>
        <a class="icon-btn" href="./settings.html" aria-label="设置" title="设置">${ICONS.settings}</a>
      </div>
    `;
  }

  function bindNavEvents(container) {
    container.querySelector('[data-action="new-session"]')?.addEventListener("click", enterNewSession);
    container.querySelector('[data-action="refresh-sessions"]')?.addEventListener("click", () => {
      showToast("原型模拟：已刷新会话列表");
    });
    container.querySelector('[data-action="query-operation"]')?.addEventListener("click", resolveUnconfirmedOperation);

    container.querySelectorAll("[data-select-session]").forEach((btn) => {
      btn.addEventListener("click", () => {
        closeActionMenu();
        const sid = btn.getAttribute("data-select-session");
        const target = SESSIONS.find((s) => s.id === sid);
        if (!target) return;
        const fromMobileNav = state.mobileNavOpen;
        selectSession(target);
        render();
        if (fromMobileNav) focusAvailable(mobileNavBtn);
      });
    });

    container.querySelectorAll("[data-row-menu]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        const sid = btn.getAttribute("data-row-menu");
        if (state.menuOpenFor?.sessionId === sid && state.menuOpenFor?.anchor === btn) {
          closeActionMenu();
          return;
        }
        openActionMenu(sid, btn, { focusFirst: e.detail === 0 });
      });
    });

    container.querySelector('[data-action="open-devices"]')?.addEventListener("click", (e) => {
      if (state.devicesPanelOpen) {
        closeDevicesPanel();
        return;
      }
      openDevicesPanel(e.currentTarget);
    });

    const scrollBox = container.querySelector("[data-nav-scroll]");
    scrollBox?.addEventListener("scroll", () => {
      if (desktopBrandBar && container === desktopNavContainer) {
        desktopBrandBar.setAttribute("data-scrolled", String(scrollBox.scrollTop > 4));
      }
    });
  }

  /* ==================== Target Picker Helper (3 Variants) ==================== */
  function buildTargetPickersHTML(selectedComp, styleVariant) {
    const cls = styleVariant === "inside"
      ? "select-pill select-pill-ghost"
      : styleVariant === "above"
        ? "select-pill select-pill-compact"
        : "select-pill";
    const sep = styleVariant === "inside" ? '<span class="picker-sep" aria-hidden="true">/</span>' : "";
    return `
      <div class="select-pill-wrap">
        <select class="${cls}" id="new-computer-select" aria-label="目标电脑">
          ${COMPUTERS.map((c) => `
            <option value="${escapeHtml(c.id)}" ${c.id === selectedComp.id ? "selected" : ""} ${c.online ? "" : "disabled"}>
              ${escapeHtml(c.name)}${c.online ? "" : "（离线）"}
            </option>
          `).join("")}
        </select>
        <svg class="select-pill-chevron" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>
      </div>
      ${sep}
      <div class="select-pill-wrap">
        <select class="${cls}" id="new-project-select" aria-label="工作项目">
          ${selectedComp.projects.map((p) => `
            <option value="${escapeHtml(p.name)}" ${p.name === state.draftProject ? "selected" : ""}>
              ${escapeHtml(p.name)}
            </option>
          `).join("")}
        </select>
        <svg class="select-pill-chevron" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>
      </div>
    `;
  }

  function bindTargetPickers(rootEl) {
    rootEl.querySelector("#new-computer-select")?.addEventListener("change", (e) => {
      const c = getComputer(e.target.value);
      if (!c || !c.online) return;
      selectDraftTarget(c.id, c.projects[0]?.name || "");
      renderWorkspace();
    });
    rootEl.querySelector("#new-project-select")?.addEventListener("change", (e) => {
      selectDraftTarget(state.draftComputerId, e.target.value);
      renderWorkspace();
    });
  }

  /* ==================== Center Stage Styles (sentence / combined) ==================== */
  const BRAND_GLYPH = '<svg width="36" height="36" viewBox="0 0 64 64" aria-hidden="true"><path fill="currentColor" d="M13 17h31c3 0 5 2 5 5v4H13c-1.1 0-2-.9-2-2v-5c0-1.1.9-2 2-2Z"/><path fill="currentColor" d="M17 26h8v22c0 1.1-.9 2-2 2h-4c-1.1 0-2-.9-2-2V26Z"/><path fill="currentColor" d="M40 26h8v17c0 5 2 6 7 5v7c-10 2-15-2-15-11V26Z"/></svg>';

  function inlineSelectHTML(id, label, options, selectedValue) {
    return `
      <span class="inline-field">
        <select class="inline-field-select" id="${id}" aria-label="${label}">
          ${options.map((o) => `<option value="${escapeHtml(o.value)}" ${o.value === selectedValue ? "selected" : ""} ${o.disabled ? "disabled" : ""}>${escapeHtml(o.label)}</option>`).join("")}
        </select>
        <svg class="inline-field-chevron" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>
      </span>`;
  }

  // 样式一「句式」：品牌标识 + 一句话，电脑与项目作为句中可点的下拉词。
  function buildSentenceStageHTML(selectedComp) {
    const compOptions = COMPUTERS.map((c) => ({ value: c.id, label: c.online ? c.name : `${c.name}（离线）`, disabled: !c.online }));
    const projOptions = selectedComp.projects.map((p) => ({ value: p.name, label: p.name }));
    return `
      <div class="new-session-stage">
        <div class="stage-glyph">${BRAND_GLYPH}</div>
        <h1 class="stage-sentence" aria-label="目标电脑与项目">
          <span>在</span>
          ${inlineSelectHTML("new-computer-select", "目标电脑", compOptions, selectedComp.id)}
          <span>的</span>
          ${inlineSelectHTML("new-project-select", "工作项目", projOptions, state.draftProject)}
          <span>开始</span>
        </h1>
      </div>`;
  }

  // 样式二「合并」：品牌标识 + 标题 + 单个目标胶囊，点开按电脑分组的统一菜单。
  function buildCombinedStageHTML(selectedComp) {
    return `
      <div class="new-session-stage new-session-stage-center new-session-stage-combined">
        <div class="stage-mark">${STAGE_MARK}</div>
        <h1 class="stage-title">开始新会话</h1>
        <button type="button" class="target-combined" id="target-combined-btn" aria-haspopup="menu" aria-expanded="false" aria-label="目标：${escapeHtml(selectedComp.name)} · ${escapeHtml(state.draftProject)}，点击更换">
          <span class="target-combined-icon">${ICONS.laptop}</span>
          <span class="target-combined-text">
            <strong class="target-combined-computer">${escapeHtml(selectedComp.name)}</strong>
            <span class="target-combined-sep" aria-hidden="true">·</span>
            <span class="target-combined-project">${escapeHtml(state.draftProject)}</span>
          </span>
          ${ICONS.chevronDown}
        </button>
      </div>`;
  }

  // 样式三「精修」：单句居中，电脑与项目是句中的可点词，静态下不下划线、不染主色。
  const STAGE_MARK = '<svg width="36" height="36" viewBox="0 0 64 64" aria-hidden="true"><path fill="currentColor" d="M13 17h31c3 0 5 2 5 5v4H13c-1.1 0-2-.9-2-2v-5c0-1.1.9-2 2-2Z"/><path fill="currentColor" d="M17 26h8v22c0 1.1-.9 2-2 2h-4c-1.1 0-2-.9-2-2V26Z"/><path fill="currentColor" d="M40 26h8v17c0 5 2 6 7 5v7c-10 2-15-2-15-11V26Z"/></svg>';
  const TOKEN_CHEVRON = '<svg class="stage-token-chevron" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>';

  function buildRefinedStageHTML(selectedComp) {
    return `
      <div class="new-session-stage new-session-stage-center new-session-stage-refined">
        <div class="stage-mark">${STAGE_MARK}</div>
        <h1 class="stage-line" aria-label="在 ${escapeHtml(selectedComp.name)} 的 ${escapeHtml(state.draftProject)} 开始新会话">
          <span class="stage-clause">
            <span class="stage-word">在</span>
            <button type="button" class="stage-token" data-target-token="computer" aria-haspopup="menu" aria-expanded="false" aria-label="目标电脑：${escapeHtml(selectedComp.name)}">
              <span class="stage-token-label">${escapeHtml(selectedComp.name)}</span>${TOKEN_CHEVRON}
            </button>
            <span class="stage-word">的</span>
          </span>
          <span class="stage-clause">
            <button type="button" class="stage-token" data-target-token="project" aria-haspopup="menu" aria-expanded="false" aria-label="工作项目：${escapeHtml(state.draftProject)}">
              <span class="stage-token-label">${escapeHtml(state.draftProject)}</span>${TOKEN_CHEVRON}
            </button>
            <span class="stage-word stage-word-end">开始</span>
          </span>
        </h1>
      </div>`;
  }

  // 鼠标打开时焦点留在触发控件上：按方向键即可进入菜单，不必先点菜单项。
  function bindMenuTriggerKeys(anchorEl) {
    anchorEl.addEventListener("keydown", (e) => {
      if (!state.menuOpenFor || state.menuOpenFor.anchor !== anchorEl) return;
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
      e.preventDefault();
      const items = [...actionMenu.querySelectorAll('[role="menuitemradio"]:not([disabled])')];
      const target = e.key === "ArrowDown" ? items[0] : items[items.length - 1];
      target?.focus();
    });
  }

  function bindMenuKeyboard(anchorEl, items) {
    actionMenu.onkeydown = (e) => {
      const idx = items.indexOf(document.activeElement);
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const delta = e.key === "ArrowDown" ? 1 : -1;
        items[(idx + delta + items.length) % items.length]?.focus();
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeActionMenu();
        anchorEl.focus();
      } else if (e.key === "Tab") {
        const insideOverlay = topModal()?.contains(anchorEl);
        if (insideOverlay) e.preventDefault();
        closeActionMenu();
        if (insideOverlay) focusAvailable(anchorEl);
      }
    };
  }

  function bindTargetTokens(rootEl) {
    rootEl.querySelectorAll("[data-target-token]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        const kind = btn.getAttribute("data-target-token");
        if (state.menuOpenFor?.anchor === btn) { closeActionMenu(); btn.focus(); return; }
        closeActionMenu();
        // 鼠标打开时不抢占焦点，避免选择后给词加上键盘焦点环；键盘（detail === 0）才进入菜单。
        openTargetTokenMenu(btn, kind, { focusFirst: e.detail === 0 });
      });
      bindMenuTriggerKeys(btn);
    });
  }

  // 方案四「路径」：电脑 / 项目 的路径式标题，比句子更像工具，扫读更快。
  function buildPathStageHTML(selectedComp) {
    return `
      <div class="new-session-stage new-session-stage-center new-session-stage-path">
        <div class="stage-mark">${STAGE_MARK}</div>
        <h1 class="stage-path" aria-label="在 ${escapeHtml(selectedComp.name)} 的 ${escapeHtml(state.draftProject)} 开始新会话">
          <span class="path-clause">
            <button type="button" class="stage-token path-token" data-target-token="computer" aria-haspopup="menu" aria-expanded="false" aria-label="目标电脑：${escapeHtml(selectedComp.name)}">
              <span>${escapeHtml(selectedComp.name)}</span>${TOKEN_CHEVRON}
            </button>
            <span class="path-sep" aria-hidden="true">·</span>
          </span>
          <button type="button" class="stage-token path-token" data-target-token="project" aria-haspopup="menu" aria-expanded="false" aria-label="工作项目：${escapeHtml(state.draftProject)}">
            <span>${escapeHtml(state.draftProject)}</span>${TOKEN_CHEVRON}
          </button>
        </h1>
        <p class="stage-kicker">开始新会话</p>
      </div>`;
  }

  // 方案五「双签」：标题 + 两枚带图标的目标胶囊，可发现性最强。
  function buildChipsStageHTML(selectedComp) {
    return `
      <div class="new-session-stage new-session-stage-center new-session-stage-chips">
        <div class="stage-mark">${STAGE_MARK}</div>
        <h1 class="stage-title">开始新会话</h1>
        <div class="stage-chips">
          <button type="button" class="target-chip" data-target-token="computer" aria-haspopup="menu" aria-expanded="false" aria-label="目标电脑：${escapeHtml(selectedComp.name)}">
            <span class="target-chip-icon">${ICONS.laptop}</span>
            <span>${escapeHtml(selectedComp.name)}</span>${TOKEN_CHEVRON}
          </button>
          <button type="button" class="target-chip" data-target-token="project" aria-haspopup="menu" aria-expanded="false" aria-label="工作项目：${escapeHtml(state.draftProject)}">
            <span class="target-chip-icon">${ICONS.folder}</span>
            <span>${escapeHtml(state.draftProject)}</span>${TOKEN_CHEVRON}
          </button>
        </div>
      </div>`;
  }

  // 方案六「卡片」：两行目标卡，最明确，但最接近表单/控制台。
  function buildCardStageHTML(selectedComp) {
    return `
      <div class="new-session-stage new-session-stage-center new-session-stage-card">
        <div class="stage-mark">${STAGE_MARK}</div>
        <h1 class="stage-title">开始新会话</h1>
        <div class="target-card" role="group" aria-label="新会话目标">
          <button type="button" class="target-card-row" data-target-token="computer" aria-haspopup="menu" aria-expanded="false" aria-label="目标电脑：${escapeHtml(selectedComp.name)}">
            <span class="target-card-icon">${ICONS.laptop}</span>
            <span class="target-card-label">电脑</span>
            <span class="target-card-value">${escapeHtml(selectedComp.name)}</span>${TOKEN_CHEVRON}
          </button>
          <button type="button" class="target-card-row" data-target-token="project" aria-haspopup="menu" aria-expanded="false" aria-label="工作项目：${escapeHtml(state.draftProject)}">
            <span class="target-card-icon">${ICONS.folder}</span>
            <span class="target-card-label">项目</span>
            <span class="target-card-value">${escapeHtml(state.draftProject)}</span>${TOKEN_CHEVRON}
          </button>
        </div>
      </div>`;
  }

  function openTargetTokenMenu(anchorEl, kind, { focusFirst = false } = {}) {
    const selectedComp = getComputer(state.draftComputerId);
    if (!selectedComp) return;
    const isComputer = kind === "computer";
    const rows = isComputer
      ? COMPUTERS.map((c) => ({
          value: c.id,
          label: c.name,
          meta: c.online ? "" : "离线",
          disabled: !c.online,
          checked: c.id === selectedComp.id,
        }))
      : selectedComp.projects.map((p) => ({
          value: p.name,
          label: p.name,
          meta: "",
          disabled: false,
          checked: p.name === state.draftProject,
        }));
    actionMenu.classList.add("popover-menu-target");
    actionMenu.setAttribute("aria-label", isComputer ? "选择目标电脑" : "选择工作项目");
    actionMenu.innerHTML = `
      <div class="popover-menu-head">${isComputer ? "目标电脑" : "工作项目"}</div>
      ${rows.length === 0
        ? '<p class="popover-menu-empty">没有可选项目</p>'
        : rows.map((row) => `
          <button type="button" class="popover-menu-item" role="menuitemradio" aria-checked="${row.checked}" data-target-value="${escapeHtml(row.value)}" ${row.disabled ? "disabled" : ""}>
            <span class="popover-menu-label">${escapeHtml(row.label)}</span>
            ${row.meta ? `<span class="popover-menu-meta">${row.meta}</span>` : ""}
            ${row.checked ? `<span class="menu-check">${ICONS.check}</span>` : ""}
          </button>`).join("")}
    `;
    const rect = anchorEl.getBoundingClientRect();
    const menuWidth = Math.min(Math.max(248, Math.ceil(rect.width)), window.innerWidth - 16);
    const menuHeight = Math.min(320, 44 + rows.length * 44);
    actionMenu.hidden = false;
    actionMenu.style.width = `${menuWidth}px`;
    actionMenu.style.maxHeight = `${Math.max(180, Math.min(320, window.innerHeight - 32))}px`;
    actionMenu.style.overflowY = "auto";
    actionMenu.style.left = `${Math.min(Math.max(8, rect.left + rect.width / 2 - menuWidth / 2), window.innerWidth - menuWidth - 8)}px`;
    actionMenu.style.top = `${Math.max(8, Math.min(rect.bottom + 8, window.innerHeight - menuHeight - 16))}px`;
    anchorEl.setAttribute("aria-expanded", "true");
    state.menuOpenFor = { sessionId: null, anchor: anchorEl, kind };

    const items = [...actionMenu.querySelectorAll('[role="menuitemradio"]:not([disabled])')];
    if (focusFirst) {
      const initialFocus = actionMenu.querySelector('[role="menuitemradio"][aria-checked="true"]:not([disabled])') || items[0];
      requestAnimationFrame(() => initialFocus?.focus());
    }

    items.forEach((item) => {
      item.addEventListener("click", () => {
        const value = item.getAttribute("data-target-value");
        if (isComputer) {
          const comp = getComputer(value);
          if (!comp) return;
          selectDraftTarget(comp.id, comp.projects[0]?.name || "");
        } else {
          selectDraftTarget(state.draftComputerId, value);
        }
        closeActionMenu();
        renderWorkspace();
        requestAnimationFrame(() => {
          readingCol.querySelector(`[data-target-token="${kind}"]`)?.focus();
        });
      });
    });

    bindMenuKeyboard(anchorEl, items);
  }

  function openTargetMenu(anchorEl, { focusFirst = false } = {}) {
    closeActionMenu();
    const groups = COMPUTERS.map((c) => `
      <div class="target-menu-group" role="group" aria-label="${escapeHtml(c.name)}">
        <div class="target-menu-head">
          <span class="target-menu-icon">${ICONS.laptop}</span>
          <span>${escapeHtml(c.name)}</span>
          ${c.online ? "" : "<em>离线</em>"}
        </div>
        ${c.projects.map((p) => `
          <button type="button" class="popover-menu-item" role="menuitemradio" aria-checked="${c.id === state.draftComputerId && p.name === state.draftProject}" data-pick-target="${escapeHtml(c.id)}|${escapeHtml(p.name)}" ${c.online ? "" : "disabled"}>
            <span>${escapeHtml(p.name)}</span>
            ${c.id === state.draftComputerId && p.name === state.draftProject ? `<span class="menu-check">${ICONS.check}</span>` : ""}
          </button>`).join("")}
      </div>`).join("");
    actionMenu.classList.add("popover-menu-target");
    actionMenu.setAttribute("aria-label", "选择电脑与项目");
    actionMenu.innerHTML = groups;
    actionMenu.hidden = false;
    actionMenu.style.visibility = "hidden";
    actionMenu.style.maxWidth = "calc(100vw - 16px)";
    actionMenu.style.maxHeight = `${Math.min(360, window.innerHeight - 32)}px`;
    actionMenu.style.overflowY = "auto";

    const rect = anchorEl.getBoundingClientRect();
    const minWidth = Math.max(260, Math.min(Math.ceil(rect.width), window.innerWidth - 16));
    actionMenu.style.minWidth = `${minWidth}px`;
    const menuWidth = Math.max(minWidth, actionMenu.offsetWidth);
    const menuHeight = Math.min(actionMenu.offsetHeight || 320, window.innerHeight - 16);
    const spaceBelow = window.innerHeight - rect.bottom - 16;
    const spaceAbove = rect.top - 16;
    const placeAbove = spaceBelow < menuHeight && spaceAbove > spaceBelow;
    const top = placeAbove
      ? Math.max(8, rect.top - menuHeight - 8)
      : Math.min(rect.bottom + 8, window.innerHeight - menuHeight - 8);
    actionMenu.style.left = `${Math.min(Math.max(8, rect.left + rect.width / 2 - menuWidth / 2), window.innerWidth - menuWidth - 8)}px`;
    actionMenu.style.top = `${top}px`;
    actionMenu.style.visibility = "";
    anchorEl.setAttribute("aria-expanded", "true");
    state.menuOpenFor = { sessionId: null, anchor: anchorEl, kind: "combined" };

    const items = [...actionMenu.querySelectorAll('[role="menuitemradio"]:not([disabled])')];
    if (focusFirst) {
      const initialFocus = actionMenu.querySelector('[role="menuitemradio"][aria-checked="true"]:not([disabled])') || items[0];
      requestAnimationFrame(() => initialFocus?.focus());
    }
    bindMenuKeyboard(anchorEl, items);

    actionMenu.querySelectorAll("[data-pick-target]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const [cid, proj] = btn.getAttribute("data-pick-target").split("|");
        selectDraftTarget(cid, proj);
        closeActionMenu();
        renderWorkspace();
        requestAnimationFrame(() => {
          readingCol.querySelector("#target-combined-btn")?.focus();
        });
      });
    });
  }

  /* ==================== Workspace Rendering ==================== */
  function renderWorkspace() {
    if (state.mode === "new") {
      const onlineComps = COMPUTERS.filter((c) => c.online);
      const hasOnline = onlineComps.length > 0;
      let selectedComp = getComputer(state.draftComputerId);
      if ((!selectedComp || !selectedComp.online) && hasOnline) {
        selectedComp = onlineComps[0];
        selectDraftTarget(selectedComp.id, selectedComp.projects[0]?.name || "");
      }
      if (selectedComp && !selectedComp.projects.some((p) => p.name === state.draftProject)) {
        selectDraftTarget(selectedComp.id, selectedComp.projects[0]?.name || "");
      }

      titleBlock.hidden = true;
      titleEl.textContent = "新会话";
      statePillEl.hidden = true;
      subtitleEl.textContent = "";
      topbarActions.hidden = true;
      statusCardWrap.hidden = true;

      if (!hasOnline) {
        readingCol.innerHTML = `
          <div class="new-session-stage new-session-stage-center new-session-stage-message">
            <div class="stage-mark">${STAGE_MARK}</div>
            <h1 class="stage-message-title">当前没有在线电脑</h1>
            <p class="stage-message-note">请先确认电脑端 Pi Deck 服务在线，或配对一台新电脑。</p>
            <button type="button" class="secondary-btn" id="empty-open-devices-btn">管理已配对电脑</button>
          </div>
        `;
        readingCol.querySelector("#empty-open-devices-btn")?.addEventListener("click", (event) => {
          openDevicesPanel(event.currentTarget);
        });
        renderComposer({
          mode: "readonly",
          hint: "没有可用的在线电脑，无法启动新会话",
          placeholder: "等待电脑上线后发送消息…",
          disabled: true,
          working: false,
        });
        return;
      }

      if (state.centerStyle === "combined") {
        readingCol.innerHTML = buildCombinedStageHTML(selectedComp);
        const combinedBtn = readingCol.querySelector("#target-combined-btn");
        combinedBtn?.addEventListener("click", (e) => {
          if (state.menuOpenFor?.anchor === combinedBtn) { closeActionMenu(); return; }
          closeActionMenu();
          openTargetMenu(combinedBtn, { focusFirst: e.detail === 0 });
        });
        if (combinedBtn) bindMenuTriggerKeys(combinedBtn);
      } else if (state.centerStyle === "sentence") {
        readingCol.innerHTML = buildSentenceStageHTML(selectedComp);
        bindTargetPickers(readingCol);
      } else {
        const stageBuilders = { path: buildPathStageHTML, chips: buildChipsStageHTML, card: buildCardStageHTML };
        readingCol.innerHTML = (stageBuilders[state.centerStyle] || buildRefinedStageHTML)(selectedComp);
        bindTargetTokens(readingCol);
      }

      const startingHere = state.operationInFlight?.key === draftKey();
      renderComposer({
        mode: "new",
        selectedComp,
        pickerVariant: state.pickerVariant,
        hint: startingHere ? `正在启动 ${selectedComp.name} · ${state.draftProject}…` : controlHint(),
        hintTone: state.pendingUnconfirmed ? "warning" : "neutral",
        placeholder: ["refined", "path", "chips", "card", "combined"].includes(state.centerStyle)
          ? "发送第一条消息…"
          : `向 ${selectedComp.name} · ${state.draftProject} 发送消息…`,
        disabled: controlBusy(),
        working: false,
      });
      return;
    }

    /* Existing Session View */
    const session = getActiveSession();
    if (!session) {
      state.mode = "new";
      renderWorkspace();
      return;
    }
    const comp = getComputer(session.computerId) || { name: "已移除电脑", online: false };
    const eff = effectiveStatus(session);
    if (eff === "online") loadDemoHistory(session);

    titleBlock.hidden = false;
    topbarActions.hidden = false;
    sessionMoreBtn.hidden = eff === "unknown" || eff === "offline_device";

    titleEl.textContent = session.title;
    subtitleEl.textContent = `${comp.name} · ${session.project}`;

    // 正常在线不显示冗余胶囊；仅非在线状态轻量标注
    if (eff === "online") {
      statePillEl.hidden = true;
    } else {
      statePillEl.hidden = false;
      statePillEl.setAttribute("data-kind", eff === "unknown" ? "unknown" : "offline");
      statePillEl.textContent = eff === "stopped" ? "已停止" : eff === "unknown" ? "状态未知" : "电脑离线";
    }

    let bodyHtml = "";
    if (eff === "unknown") {
      bodyHtml += `
        <div class="guardrail-banner" role="alert">
          无法确认旧实例已退出；按安全策略禁止自动恢复，请在 ${escapeHtml(comp.name)} 电脑端核查进程状态。
        </div>
      `;
    }

    if (session.noLocalCache && session.messages.length === 0) {
      bodyHtml += `
        <div class="no-cache-stage">
          <h2 class="new-session-title">本地暂无历史缓存</h2>
          <p class="empty-sub-note">该实例已在 ${escapeHtml(comp.name)} 停止，恢复后可加载完整上下文并继续对话。</p>
          ${eff === "stopped" ? `<button type="button" class="primary-btn" id="nocache-resume-btn" ${controlBusy() ? "disabled" : ""}>${ICONS.play}<span>恢复会话</span></button>` : ""}
        </div>
      `;
    } else if (!session.messages.length) {
      bodyHtml += '<div class="no-cache-stage"><p class="empty-sub-note">实例已就绪，尚未发送消息。</p></div>';
    } else {
      bodyHtml += session.messages.map((m, idx) => {
        if (m.role === "user") {
          return `<div class="msg-user-wrap"><div class="msg-user">${escapeHtml(m.text)}</div></div>`;
        }
        const procKey = `${session.id}:${idx}`;
        const isOpen = state.expandedProcess.has(procKey);
        const procHtml = m.process ? `
          <div class="process-group">
            <button type="button" class="process-summary" data-toggle-proc="${procKey}" aria-expanded="${isOpen}">
              ${isOpen ? ICONS.chevronDown : ICONS.chevronRight}
              <span>${escapeHtml(m.process.summary)}</span>
            </button>
            <div class="process-details" ${isOpen ? "" : "hidden"}>
              ${m.process.steps.map((st) => `
                <div class="process-step">
                  <span class="process-verb">${escapeHtml(st.verb)}</span>
                  <span class="process-target">${escapeHtml(st.target)}</span>
                </div>
              `).join("")}
            </div>
          </div>
        ` : "";
        return `
          <article class="msg-assistant">
            ${procHtml}
            ${m.paragraphs.map((p) => `<p>${p}</p>`).join("")}
            <div class="msg-meta">
              <span class="tabular">${escapeHtml(m.time)}</span>
              ${m.streaming ? "<span>· 正在生成…</span>" : ""}
            </div>
          </article>
        `;
      }).join("");
    }

    readingCol.innerHTML = bodyHtml;

    readingCol.querySelectorAll("[data-toggle-proc]").forEach((b) => {
      b.addEventListener("click", () => {
        const key = b.getAttribute("data-toggle-proc");
        if (state.expandedProcess.has(key)) state.expandedProcess.delete(key);
        else state.expandedProcess.add(key);
        renderWorkspace();
      });
    });

    readingCol.querySelector("#nocache-resume-btn")?.addEventListener("click", () => resumeSession(session));

    /* Pure Read-Only Right Status Card */
    statusCardWrap.hidden = false;
    statusCardContent.innerHTML = buildStatusCardHTML(session, comp);

    if (eff === "online") {
      renderComposer({
        mode: "live",
        modelLabel: session.model,
        placeholder: "向 Pi 发送消息…",
        disabled: false,
        working: session.working,
      });
    } else if (eff === "stopped") {
      renderComposer({
        mode: "stopped",
        modelLabel: session.model,
        hint: state.operationInFlight?.key === draftKey()
          ? `正在 ${comp.name} 恢复实例…`
          : controlHint() || "实例已停止 · 发送消息自动恢复",
        hintTone: state.pendingUnconfirmed ? "warning" : "neutral",
        hintAction: controlBusy() ? null : { label: "恢复会话", onClick: () => resumeSession(session) },
        placeholder: `继续向 ${comp.name} · ${session.project} 发送消息…`,
        disabled: controlBusy(),
        working: false,
      });
    } else {
      renderComposer({
        mode: "readonly",
        modelLabel: session.model,
        hint: eff === "unknown" ? "状态未知：仅只读展示，禁止自动恢复" : `${comp.name} 当前离线 · 仅可阅读本地历史`,
        placeholder: "当前会话只读，无法发送消息",
        disabled: true,
        working: false,
      });
    }
  }

  function buildStatusCardHTML(session, comp, { heading = true } = {}) {
    return `
      ${heading ? '<h3 class="status-card-title">会话状态</h3>' : ""}
      <div class="status-kv">
        <div class="status-row"><span>所属电脑</span><strong>${escapeHtml(comp.name)}</strong></div>
        <div class="status-row"><span>工作目录</span><strong>${escapeHtml(session.project)}</strong></div>
        <div class="status-row"><span>上下文</span><strong>${escapeHtml(session.stats.context)}</strong></div>
        <div class="status-row"><span>Token</span><strong>${escapeHtml(session.stats.tokens)}</strong></div>
        <div class="status-row"><span>费用</span><strong>${escapeHtml(session.stats.cost)}</strong></div>
      </div>
      <div class="status-kv">
        <div class="status-row"><span>分支</span><strong>${escapeHtml(session.stats.branch)}</strong></div>
        <div class="status-row"><span>状态</span><strong>${escapeHtml(session.stats.check)}</strong></div>
      </div>
    `;
  }

  function renderComposer({ mode, selectedComp, pickerVariant, modelLabel, hint, hintTone = "neutral", hintAction = null, placeholder, disabled, working }) {
    const key = draftKey();
    const existingText = state.drafts.get(key) || "";
    const isNew = mode === "new";
    const isReadonly = mode === "readonly";

    // 方案 8B：紧贴输入框上方
    const aboveBar = isNew && pickerVariant === "above" && selectedComp
      ? `<div class="composer-above-bar" aria-label="目标电脑与项目">${buildTargetPickersHTML(selectedComp, "above")}</div>`
      : "";

    // 方案 A 协议边界：新会话在 Worker 启动前不展示附件、/ 命令和模型列表；方案 8C 在左侧嵌入目标选择器
    let leftTools = "";
    let rightModel = "";
    if (isNew) {
      if (pickerVariant === "inside" && selectedComp) {
        leftTools = `<div class="composer-tools" aria-label="目标电脑与项目">${buildTargetPickersHTML(selectedComp, "inside")}</div>`;
      } else {
        leftTools = `<div class="composer-tools"></div>`;
      }
    } else if (mode === "live") {
      leftTools = `
        <div class="composer-tools">
          <button type="button" class="icon-btn" id="attach-btn" aria-label="添加附件" title="添加附件">${ICONS.paperclip}</button>
          <button type="button" class="icon-btn" id="slash-btn" aria-label="斜杠命令" title="斜杠命令">${ICONS.slash}</button>
        </div>
      `;
      rightModel = `
        <button type="button" class="inline-select-btn" id="model-cycle-btn" title="切换模型">
          <span>${escapeHtml(modelLabel || MODELS[0])}</span>
          ${ICONS.chevronDown}
        </button>
      `;
    } else {
      leftTools = `<div class="composer-tools"></div>`;
      rightModel = modelLabel
        ? `<span style="font-size:13px;color:var(--pwa-secondary);padding:0 6px;white-space:nowrap;">${escapeHtml(modelLabel)}</span>`
        : "";
    }

    composerArea.innerHTML = `
      ${aboveBar}
      <div class="composer-card" data-disabled="${isReadonly}">
        ${hint ? `
          <div class="composer-hint-row" data-tone="${hintTone}">
            <span>${escapeHtml(hint)}</span>
            ${hintAction ? `<button type="button" class="text-action-btn" id="composer-hint-action" ${hintAction.disabled ? "disabled" : ""}>${escapeHtml(hintAction.label)}</button>` : ""}
          </div>
        ` : ""}
        <textarea id="composer-textarea" class="composer-input" rows="1" placeholder="${escapeHtml(placeholder)}" ${disabled || isReadonly ? "disabled" : ""} aria-label="消息输入框"></textarea>
        <div class="composer-bar">
          ${leftTools}
          <div class="composer-right">
            ${rightModel}
            <button type="button" class="send-btn" id="send-action-btn" data-stopping="${working}" aria-label="${working ? "停止生成" : "发送消息"}">
              <span class="send-btn-circle">${working ? ICONS.stop : ICONS.send}</span>
            </button>
          </div>
        </div>
      </div>
    `;

    if (isNew && (pickerVariant === "above" || pickerVariant === "inside")) {
      bindTargetPickers(composerArea);
    }

    if (hintAction) {
      composerArea.querySelector("#composer-hint-action")?.addEventListener("click", hintAction.onClick);
    }

    const textarea = document.getElementById("composer-textarea");
    const sendBtn = document.getElementById("send-action-btn");
    if (textarea && existingText && !isReadonly) {
      textarea.value = existingText;
    }

    const syncSend = () => {
      if (!sendBtn || !textarea) return;
      if (working) { sendBtn.disabled = false; return; }
      sendBtn.disabled = disabled || isReadonly || textarea.value.trim().length === 0;
    };
    syncSend();

    textarea?.addEventListener("input", () => {
      state.drafts.set(key, textarea.value);
      textarea.style.height = "auto";
      textarea.style.height = `${Math.min(textarea.scrollHeight, 160)}px`;
      syncSend();
    });

    textarea?.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        if (!sendBtn.disabled) handleComposerSubmit();
      }
    });

    sendBtn?.addEventListener("click", () => {
      if (working) {
        const s = getActiveSession();
        if (s) {
          s.working = false;
          const last = s.messages[s.messages.length - 1];
          if (last) last.streaming = false;
          showToast("已中断本轮生成");
          render();
        }
        return;
      }
      handleComposerSubmit();
    });

    document.getElementById("model-cycle-btn")?.addEventListener("click", () => {
      const s = getActiveSession();
      if (!s) return;
      const idx = MODELS.indexOf(s.model);
      s.model = MODELS[(idx + 1) % MODELS.length];
      showToast(`已切换模型：${s.model}`);
      renderWorkspace();
    });

    document.getElementById("attach-btn")?.addEventListener("click", () => {
      showToast("原型提示：正式版支持上传图片与文件附件");
    });

    document.getElementById("slash-btn")?.addEventListener("click", () => {
      if (!textarea || textarea.disabled) return;
      textarea.value = textarea.value ? `${textarea.value} /compact` : "/compact";
      textarea.dispatchEvent(new Event("input"));
      textarea.focus();
    });
  }

  /* ==================== Simulated Operations ==================== */
  function controlBusy() {
    return Boolean(state.pendingUnconfirmed || state.operationInFlight);
  }

  function controlHint() {
    if (state.pendingUnconfirmed) return "结果未确认 · 请在导航查询，草稿未发送";
    return state.operationInFlight ? "正在处理会话操作…" : "";
  }

  function buildPendingOperationHTML() {
    const pending = state.pendingUnconfirmed;
    if (!pending) return "";
    const kind = pending.kind === "start" ? "启动" : "恢复";
    const comp = getComputer(pending.computerId);
    return `
      <div class="pending-operation">
        <div class="pending-operation-copy">
          <strong>待确认操作</strong>
          <span>${kind} · ${escapeHtml(comp?.name || "已移除电脑")} · ${escapeHtml(pending.project)}</span>
        </div>
        <button type="button" class="text-action-btn" data-action="query-operation" aria-disabled="${Boolean(pending.querying)}">
          ${pending.querying ? "查询中…" : "查询结果"}
        </button>
      </div>`;
  }

  // 结算只更新演示槽位；草稿交接由直接回包分支单独决定。
  function settleDemoSlot(operation) {
    const comp = getComputer(operation.computerId);
    if (!comp?.online) return null;
    if (operation.kind === "resume") {
      const session = SESSIONS.find((s) => s.id === operation.sessionId);
      if (!session) return null;
      session.status = "online";
      session.updatedLabel = "刚刚恢复";
      session.stats.check = "实例运行中";
      return session;
    }
    const session = {
      id: `s-${Date.now()}`,
      title: `${operation.project} · 新会话`,
      computerId: comp.id,
      project: operation.project,
      status: "online",
      working: false,
      unread: false,
      updatedLabel: "刚刚",
      model: MODELS[0],
      stats: { context: "—", tokens: "—", cost: "—", branch: "main", check: "实例已就绪" },
      messages: [],
    };
    SESSIONS.unshift(session);
    return session;
  }

  function loadDemoHistory(session) {
    if (!session.noLocalCache) return;
    session.noLocalCache = false;
    session.messages = [
      { role: "user", text: "帮我检查组件 token 对比度是否全部达标。" },
      { role: "assistant", paragraphs: ["已模拟加载会话历史，现在可以继续对话。"], time: "12月3日" },
    ];
    session.stats.tokens = "34k / 200k";
    session.stats.context = "17.0%";
  }

  function resolveUnconfirmedOperation() {
    const pending = state.pendingUnconfirmed;
    if (!pending || pending.querying) return;
    pending.querying = true;
    renderNavigation();
    setTimeout(() => {
      if (state.pendingUnconfirmed !== pending) return;
      pending.querying = false;
      if (!settleDemoSlot(pending)) {
        showToast("原型模拟：暂未查到结果，仍待确认");
        renderNavigation();
        return;
      }
      state.pendingUnconfirmed = null;
      showToast("原型模拟：结果已确认，会话列表已刷新，未发送草稿");
      render();
    }, 550);
  }

  function beginOperation({ kind, computerId, project, sessionId, text }) {
    if (controlBusy()) return;
    const operation = { kind, computerId, project, sessionId, key: draftKey(), allowHandoff: true };
    const unconfirmed = state.simulateUnconfirmed;
    state.operationInFlight = operation;
    renderWorkspace();
    setTimeout(() => {
      if (state.operationInFlight !== operation) return;
      state.operationInFlight = null;
      if (unconfirmed) {
        state.pendingUnconfirmed = operation;
        showToast("模拟弱网：结果未确认，请在导航中查询");
        render();
        return;
      }
      const session = settleDemoSlot(operation);
      if (!session) {
        showToast("原型模拟：目标不可用，草稿未发送");
        render();
        return;
      }
      const actionLabel = kind === "start" ? "启动" : "恢复";
      if (!operation.allowHandoff || draftKey() !== operation.key) {
        showToast(`已${actionLabel}实例，草稿留在原处`);
        render();
        return;
      }
      if (kind === "start") selectSession(session, { closeNav: false });
      showToast(`已${actionLabel}实例`);
      if (text) {
        state.drafts.delete(operation.key);
        appendUserTurn(session, text);
      } else {
        render();
      }
    }, 600);
  }

  function handleComposerSubmit() {
    const textarea = document.getElementById("composer-textarea");
    const text = textarea?.value.trim();
    if (!text || textarea.disabled) return;

    if (state.mode === "new") {
      beginOperation({ kind: "start", computerId: state.draftComputerId, project: state.draftProject, text });
      return;
    }

    const session = getActiveSession();
    if (!session) return;
    const eff = effectiveStatus(session);
    if (eff === "stopped") {
      resumeSession(session, text);
      return;
    }
    if (eff !== "online") return;
    state.drafts.delete(draftKey());
    appendUserTurn(session, text);
  }

  function appendUserTurn(session, text) {
    loadDemoHistory(session);
    if (!session.messages.length) session.title = text.length > 18 ? `${text.slice(0, 18)}…` : text;
    session.messages.push({ role: "user", text });
    session.working = true;
    const reply = {
      role: "assistant",
      streaming: true,
      process: { summary: "正在运行工具…", steps: [{ verb: "Read", target: `${session.project}/README.md` }] },
      paragraphs: ["正在执行请求并等待模型响应…"],
      time: "刚刚",
    };
    session.messages.push(reply);
    render();
    messagesScroll.scrollTop = messagesScroll.scrollHeight;

    setTimeout(() => {
      session.working = false;
      reply.streaming = false;
      reply.process.summary = "读取 1 个文件";
      reply.paragraphs = [`已完成对「${escapeHtml(text.slice(0, 24))}${text.length > 24 ? "…" : ""}」的处理（原型模拟回复）。`];
      if (state.activeSessionId !== session.id) session.unread = true;
      render();
    }, 950);
  }

  function resumeSession(session, text) {
    if (effectiveStatus(session) !== "stopped") return;
    beginOperation({ kind: "resume", computerId: session.computerId, project: session.project, sessionId: session.id, text });
  }

  function stopSession(session) {
    session.status = "stopped";
    session.working = false;
    session.unread = false;
    session.updatedLabel = "刚刚停止";
    session.stats.check = "实例已停止（可恢复）";
    showToast(`已停止「${session.title}」`);
    render();
  }

  /* ==================== Devices Panel & Modals Rendering ==================== */
  function isMobileLayout() {
    return window.matchMedia("(max-width: 767.98px)").matches;
  }

  function isFocusable(element) {
    return element instanceof HTMLElement && !element.matches(":disabled")
      && !element.closest("[inert], [hidden]") && element.getClientRects().length > 0;
  }

  function focusAvailable(...elements) {
    elements.find(isFocusable)?.focus({ preventScroll: true });
  }

  function topModal() {
    if (state.removeTarget) return removeModal;
    if (state.renameTarget) return renameModal;
    if (state.devicesPanelOpen && isMobileLayout()) return devicesPanel;
    if (state.statusModalOpen) return statusModal;
    if (state.mobileNavOpen) return mobileDrawer;
    return null;
  }

  function syncOverlays() {
    const top = topModal();
    appShell.inert = Boolean(top);
    mobileDrawerBackdrop.inert = Boolean(top && top !== mobileDrawer);
    devicesPanel.inert = Boolean(top && top !== devicesPanel);
    mobileDrawerBackdrop.hidden = !state.mobileNavOpen;
    mobileDrawerBackdrop.dataset.covered = String(top !== mobileDrawer);
    devicesPanel.hidden = !state.devicesPanelOpen;
    devicesPanelBackdrop.hidden = top !== devicesPanel;
    statusModal.hidden = !state.statusModalOpen;
    renameModal.hidden = !state.renameTarget;
    removeModal.hidden = !state.removeTarget;
    mobileNavBtn.setAttribute("aria-expanded", String(state.mobileNavOpen));
    statusTriggerBtn.setAttribute("aria-expanded", String(state.statusModalOpen));
  }

  function trapModalTab(e, modal) {
    const stops = [...modal.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')].filter(isFocusable);
    const first = stops[0];
    const last = stops.at(-1);
    if (!modal.contains(document.activeElement) || document.activeElement === (e.shiftKey ? first : last)) {
      e.preventDefault();
      focusAvailable(e.shiftKey ? last : first);
    }
  }

  function focusDevicesReturn(opener) {
    const container = state.mobileNavOpen ? mobileNavContainer : desktopNavContainer;
    focusAvailable(opener, container.querySelector(".devices-trigger"), readingCol.querySelector("#empty-open-devices-btn"), mobileNavBtn, sidebarExpandBtn, titleEl);
  }

  function positionDevicesPanel() {
    if (!state.devicesPanelOpen) return;
    const mobile = isMobileLayout();
    devicesPanel.setAttribute("aria-modal", String(mobile));
    if (mobile) {
      devicesPanel.style.left = "";
      devicesPanel.style.bottom = "";
      devicesPanel.style.maxHeight = "";
      return;
    }
    const trigger = desktopNavContainer?.querySelector(".devices-trigger");
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const width = 340;
    const left = Math.min(Math.max(12, rect.left - 8), window.innerWidth - width - 12);
    devicesPanel.style.left = `${left}px`;
    devicesPanel.style.bottom = `${Math.max(12, window.innerHeight - rect.top + 8)}px`;
    devicesPanel.style.maxHeight = `${Math.max(260, rect.top - 24)}px`;
  }

  function openDevicesPanel(opener) {
    closeActionMenu();
    devicesOpener = opener;
    state.devicesPanelOpen = true;
    renderNavigation();
    syncOverlays();
    renderDevicesPanel();
    focusAvailable(devicesPanelClose);
  }

  function closeDevicesPanel({ restoreFocus = true } = {}) {
    if (!state.devicesPanelOpen) return;
    closeActionMenu();
    state.devicesPanelOpen = false;
    renderNavigation();
    syncOverlays();
    if (restoreFocus) focusDevicesReturn(devicesOpener);
    devicesOpener = null;
  }

  function deviceMore(id) {
    return [...devicesPanelBody.querySelectorAll("[data-device-more]")].find((btn) => btn.dataset.deviceMore === id);
  }

  function openRemoveModal(computer) {
    state.removeTarget = computer;
    removeCopy.textContent = `仅从原型中移除「${computer.name}」的配对，不影响真实电脑。`;
    syncOverlays();
    focusAvailable(removeCancelBtn);
  }

  function closeRemoveModal({ removed = false } = {}) {
    const computer = state.removeTarget;
    if (!computer) return;
    state.removeTarget = null;
    syncOverlays();
    focusAvailable(removed ? devicesPanelClose : deviceMore(computer.id), devicesPanelClose);
  }

  function openDeviceMenu(anchorEl, computerId) {
    const comp = getComputer(computerId);
    if (!comp) return;
    closeActionMenu();
    const items = [
      { action: "rename", label: "重命名", icon: ICONS.pencil },
      { action: "toggle", label: comp.online ? "模拟离线" : "模拟上线", icon: ICONS.laptop },
    ];
    if (COMPUTERS.length > 1) {
      items.push({ action: "remove", label: "删除配对", icon: ICONS.trash, danger: true });
    }
    actionMenu.innerHTML = items.map((item) => `
      <button type="button" class="popover-menu-item" role="menuitem" data-device-action="${item.action}" ${item.danger ? 'data-danger="true"' : ""}>${item.icon}<span>${item.label}</span></button>
    `).join("");
    actionMenu.hidden = false;
    const rect = anchorEl.getBoundingClientRect();
    const menuWidth = 184;
    const menuHeight = items.length * 44 + 8;
    const panelRect = devicesPanel.getBoundingClientRect();
    const boundaryBottom = Math.min(window.innerHeight - 8, panelRect.bottom - 8);
    const spaceBelow = boundaryBottom - rect.bottom;
    const openAbove = spaceBelow < menuHeight && rect.top - menuHeight - 4 > panelRect.top + 8;
    actionMenu.style.minWidth = `${menuWidth}px`;
    actionMenu.style.left = `${Math.min(Math.max(8, rect.right - menuWidth), window.innerWidth - menuWidth - 8)}px`;
    actionMenu.style.top = `${Math.max(8, openAbove ? rect.top - menuHeight - 4 : rect.bottom + 4)}px`;
    state.menuOpenFor = { sessionId: null, anchor: anchorEl, kind: "device" };

    const buttons = [...actionMenu.querySelectorAll("[data-device-action]")];
    requestAnimationFrame(() => buttons[0]?.focus());
    bindMenuKeyboard(anchorEl, buttons);

    buttons.forEach((btn) => {
      btn.addEventListener("click", () => {
        const action = btn.getAttribute("data-device-action");
        closeActionMenu();
        if (action === "rename") {
          openRenameModal({ kind: "computer", id: comp.id, currentName: comp.name }, () => deviceMore(comp.id));
          return;
        }
        if (action === "toggle") {
          comp.online = !comp.online;
          saveComputers(COMPUTERS);
          showToast(`${comp.name} 已模拟${comp.online ? "上线" : "离线"}`);
          render();
          renderDevicesPanel();
          focusAvailable(deviceMore(comp.id));
          return;
        }
        if (action === "remove") openRemoveModal(comp);
      });
    });
  }

  function renderDevicesPanel() {
    if (!state.devicesPanelOpen) return;

    devicesPanelBody.innerHTML = `
      <div class="devices-panel-list">
        ${COMPUTERS.map((c) => `
          <div class="device-panel-row">
            <span class="device-panel-icon">${ICONS.laptop}</span>
            <span class="device-panel-copy">
              <span class="device-panel-name">${escapeHtml(c.name)}</span>
            </span>
            <span class="device-panel-status" data-online="${c.online}">
              <span class="device-panel-status-dot"></span>${c.online ? "在线" : "离线"}
            </span>
            <button type="button" class="icon-btn device-panel-more" data-device-more="${c.id}" aria-label="${escapeHtml(c.name)} 的更多操作" aria-haspopup="menu">${ICONS.ellipsis}</button>
          </div>
        `).join("")}
      </div>
    `;
    devicesPanelFoot.innerHTML = `
      <div class="sim-toggle-row">
        <span>模拟弱网<br>待确认操作和草稿仅留在此页</span>
        <button type="button" class="secondary-btn" id="toggle-unconfirmed-sim" aria-label="模拟弱网" aria-pressed="${state.simulateUnconfirmed}" style="padding:0 12px;font-size:13px;">
          ${state.simulateUnconfirmed ? "已开启" : "已关闭"}
        </button>
      </div>
      <button type="button" class="secondary-btn devices-pair-btn" id="modal-pair-btn">
        ${ICONS.plus}
        <span>配对新电脑</span>
      </button>
    `;

    devicesPanelBody.querySelectorAll("[data-device-more]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        openDeviceMenu(btn, btn.getAttribute("data-device-more"));
      });
    });
    devicesPanelFoot.querySelector("#toggle-unconfirmed-sim")?.addEventListener("click", (e) => {
      state.simulateUnconfirmed = !state.simulateUnconfirmed;
      e.currentTarget.setAttribute("aria-pressed", String(state.simulateUnconfirmed));
      e.currentTarget.textContent = state.simulateUnconfirmed ? "已开启" : "已关闭";
    });
    devicesPanelFoot.querySelector("#modal-pair-btn")?.addEventListener("click", () => {
      showToast("原型提示：正式版将打开配对码 / 扫码对话框");
    });

    positionDevicesPanel();
  }

  function renderStatusOverlay() {
    if (!state.statusModalOpen) return;
    const session = getActiveSession();
    const comp = session ? (getComputer(session.computerId) || { name: "已移除电脑" }) : null;
    statusModalBody.innerHTML = session && comp
      ? buildStatusCardHTML(session, comp, { heading: false })
      : `<p style="margin:0;color:var(--pwa-secondary);">暂无会话状态。</p>`;
  }

  function closeStatusOverlay() {
    state.statusModalOpen = false;
    syncOverlays();
    focusAvailable(statusTriggerBtn, sessionMoreBtn, titleEl);
  }

  function closeMobileNav() {
    closeActionMenu();
    state.mobileNavOpen = false;
    syncOverlays();
    focusAvailable(mobileNavBtn, sidebarExpandBtn, sidebarCollapseBtn);
  }

  /* ==================== Global Events ==================== */
  function setSidebarCollapsed(collapsed) {
    closeActionMenu();
    if (state.devicesPanelOpen) closeDevicesPanel({ restoreFocus: false });
    state.sidebarCollapsed = collapsed;
    appShell.dataset.sidebarCollapsed = String(collapsed);
    sidebarSlot.inert = collapsed;
    collapsedQuickActions.inert = !collapsed;
    focusAvailable(collapsed ? sidebarExpandBtn : sidebarCollapseBtn);
  }

  sidebarCollapseBtn.addEventListener("click", () => setSidebarCollapsed(true));
  sidebarExpandBtn.addEventListener("click", () => setSidebarCollapsed(false));

  collapsedNewBtn?.addEventListener("click", enterNewSession);

  sessionMoreBtn?.addEventListener("click", () => {
    const s = getActiveSession();
    if (!s) return;
    if (state.menuOpenFor?.anchor === sessionMoreBtn) { closeActionMenu(); return; }
    openActionMenu(s.id, sessionMoreBtn, { focusFirst: true });
  });

  statusTriggerBtn.addEventListener("click", () => {
    closeActionMenu();
    state.statusModalOpen = true;
    renderStatusOverlay();
    syncOverlays();
    focusAvailable(statusModalClose);
  });

  mobileNavBtn.addEventListener("click", () => {
    closeActionMenu();
    state.mobileNavOpen = true;
    syncOverlays();
    focusAvailable(mobileCloseBtn);
  });

  mobileCloseBtn.addEventListener("click", closeMobileNav);
  mobileDrawerBackdrop.addEventListener("click", (e) => { if (e.target === mobileDrawerBackdrop) closeMobileNav(); });
  devicesPanelClose.addEventListener("click", () => closeDevicesPanel());
  devicesPanelBackdrop.addEventListener("click", () => closeDevicesPanel());
  statusModalClose.addEventListener("click", closeStatusOverlay);
  statusModal.addEventListener("click", (e) => { if (e.target === statusModal) closeStatusOverlay(); });
  removeCancelBtn.addEventListener("click", () => closeRemoveModal());
  removeModal.addEventListener("click", (e) => { if (e.target === removeModal) closeRemoveModal(); });
  removeConfirmBtn.addEventListener("click", () => {
    const computer = state.removeTarget;
    if (!computer) return;
    COMPUTERS = COMPUTERS.filter((item) => item.id !== computer.id);
    saveComputers(COMPUTERS);
    showToast(`已移除配对：${computer.name}`);
    closeRemoveModal({ removed: true });
    render();
    renderDevicesPanel();
    focusAvailable(devicesPanelClose);
  });

  function closeRename() {
    const opener = renameReturn;
    state.renameTarget = null;
    renameReturn = null;
    syncOverlays();
    focusAvailable(opener?.(), devicesPanelClose, sessionMoreBtn, titleEl);
  }
  renameModalClose?.addEventListener("click", closeRename);
  renameCancelBtn?.addEventListener("click", closeRename);
  renameModal?.addEventListener("click", (e) => { if (e.target === renameModal) closeRename(); });
  renameForm?.addEventListener("submit", (e) => {
    e.preventDefault();
    const val = renameInput.value.trim();
    if (!val || !state.renameTarget) return;
    if (state.renameTarget.kind === "session") {
      const s = SESSIONS.find((item) => item.id === state.renameTarget.id);
      if (s) s.title = val;
      showToast("会话名称已更新");
    } else if (state.renameTarget.kind === "computer") {
      const c = getComputer(state.renameTarget.id);
      if (c) { c.name = val; saveComputers(COMPUTERS); }
      showToast("电脑名称已更新");
    }
    render();
    renderDevicesPanel();
    closeRename();
  });

  document.addEventListener("click", (e) => {
    if (state.menuOpenFor && !actionMenu.contains(e.target) && !state.menuOpenFor.anchor.contains(e.target)) {
      closeActionMenu();
    }
    if (
      state.devicesPanelOpen
      && !devicesPanel.contains(e.target)
      && !actionMenu.contains(e.target)
      && !renameModal.contains(e.target)
      && !removeModal.contains(e.target)
      && !statusModal.contains(e.target)
      && !e.target.closest(".devices-trigger")
    ) {
      closeDevicesPanel({ restoreFocus: false });
    }
  });

  messagesScroll?.addEventListener("scroll", () => {
    mainTopbar?.setAttribute("data-scrolled", String(messagesScroll.scrollTop > 4));
    if (state.menuOpenFor) closeActionMenu();
  });

  window.addEventListener("resize", () => {
    if (state.menuOpenFor) closeActionMenu();
    if (!isMobileLayout() && state.mobileNavOpen) closeMobileNav();
    if (state.statusModalOpen && window.innerWidth > 1280) closeStatusOverlay();
    if (state.devicesPanelOpen) positionDevicesPanel();
    syncOverlays();
  });

  document.addEventListener("keydown", (e) => {
    if (e.defaultPrevented) return;
    if (e.key === "Tab" && state.menuOpenFor && actionMenu.contains(document.activeElement)) {
      const { anchor } = state.menuOpenFor;
      closeActionMenu();
      focusAvailable(anchor);
      return;
    }
    const modal = topModal();
    if (e.key === "Tab" && modal) trapModalTab(e, modal);
    if (e.key !== "Escape") return;
    if (state.removeTarget) closeRemoveModal();
    else if (state.renameTarget) closeRename();
    else if (state.menuOpenFor) {
      const { anchor } = state.menuOpenFor;
      closeActionMenu();
      focusAvailable(anchor);
    } else if (state.devicesPanelOpen) closeDevicesPanel();
    else if (state.statusModalOpen) closeStatusOverlay();
    else if (state.mobileNavOpen) closeMobileNav();
  });

  function renderNavigation() {
    const html = buildNavHTML();
    for (const container of [desktopNavContainer, mobileNavContainer]) {
      const scrollTop = container.querySelector("[data-nav-scroll]")?.scrollTop ?? 0;
      container.innerHTML = html;
      bindNavEvents(container);
      const scroll = container.querySelector("[data-nav-scroll]");
      if (scroll) scroll.scrollTop = scrollTop;
    }
  }

  function render() {
    renderNavigation();
    renderWorkspace();
    renderStatusOverlay();
    syncOverlays();
  }

  render();
})();
