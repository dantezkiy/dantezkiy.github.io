(function(window, document) {
  'use strict';

  let foldersDb = typeof DEFAULT_SUBJECTS !== "undefined" ? [...DEFAULT_SUBJECTS] : [];
  let filesDb = [];
  let currentSubjectId = "ALL";
  let currentSubfolderId = null;
  let createSubfolderTargetSubjId = null;
  let viewMode = localStorage.getItem("disk_view_mode") || "grid";
  let currentSortMode = localStorage.getItem("disk_sort_mode") || "date_desc";
  let searchQuery = "";
  let isUnlocked = false;
  let isAuthenticating = false;
  let isPinMasked = true;
  let isMasterPasswordMasked = true;
  let pendingUploadFiles = null;
  let syncIntervalId = null;
  let activeFocusTrap = null;

  let currentSessionId = "";
  let currentDeviceRole = localStorage.getItem("disk_device_role") || "college";
  let selectedLoginRole = localStorage.getItem("disk_is_master_device") === "true" ? "master" : "college";
  let cachedSessionsList = [];

  let lastFoldersSyncCache = "";
  let lastFilesSyncCache = "";

  const MAX_STORAGE_MB = 1000;

  let currentWeeklyCodePlain = null;
  let failedPinAttempts = parseInt(sessionStorage.getItem("disk_failed_attempts") || "0", 10) || 0;
  let pinLockoutUntil = parseInt(sessionStorage.getItem("disk_lockout_until") || "0", 10) || 0;
  let activePreviewBlobUrls = [];
  let supabaseClientInstance = null;

  function getSupabase() {
    if (supabaseClientInstance) return supabaseClientInstance;
    if (!window.supabase || typeof window.supabase.createClient !== "function") {
      throw new Error("Клиент Supabase не загружен");
    }
    supabaseClientInstance = window.supabase.createClient(SUPABASE_CONFIG.url, SUPABASE_CONFIG.key, {
      auth: {
        persistSession: false,
        autoRefreshToken: true
      }
    });
    return supabaseClientInstance;
  }

  async function callDiskApi(payload) {
    const sb = getSupabase();
    const { data: sessionData } = await sb.auth.getSession();
    const accessToken = sessionData?.session?.access_token;
    const headers = {
      "Content-Type": "application/json",
      "apikey": SUPABASE_CONFIG.key,
      "Authorization": `Bearer ${accessToken || SUPABASE_CONFIG.key}`
    };

    const res = await StorageService.fetchWithTimeout(
      `${SUPABASE_CONFIG.url}/functions/v1/disk-api`,
      {
        method: "POST",
        headers,
        body: JSON.stringify(payload)
      },
      12000
    );

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data?.error || `Ошибка сервера (${res.status})`);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  const BLOCKED_UPLOAD_EXTENSIONS = new Set([
    "html", "htm", "xhtml", "shtml", "svg", "svgz", "xml", "xsl", "xslt",
    "hta", "exe", "dll", "bat", "cmd", "ps1", "psm1", "vbs", "vbe", "jse",
    "wsf", "wsh", "msi", "msp", "scr", "com", "pif", "jar", "swf",
    "php", "phtml", "jsp", "jspx", "asp", "aspx", "cgi", "pl"
  ]);

  const ALLOWED_UPLOAD_EXTENSIONS = new Set([
    "pdf", "doc", "docx", "xls", "xlsx", "csv", "ppt", "pptx", "odt", "ods", "odp", "rtf", "txt", "md",
    "png", "jpg", "jpeg", "webp", "gif", "bmp", "ico", "psd",
    "mp3", "wav", "ogg", "m4a", "flac", "aac",
    "mp4", "mov", "webm", "mkv", "avi",
    "zip", "rar", "7z", "tar", "gz",
    "py", "js", "ts", "css", "json", "sql", "c", "cpp", "h", "hpp", "cs", "java", "go", "rs", "sh", "yaml", "yml"
  ]);

  const SAFE_TEXT_MIME_EXTS = new Set([
    "py", "js", "ts", "css", "json", "sql", "c", "cpp", "h", "hpp", "cs", "java", "go", "rs", "sh", "yaml", "yml", "md", "txt", "csv"
  ]);

  function isDangerousUploadMime(mime) {
    if (!mime) return false;
    const base = String(mime).split(";")[0].trim().toLowerCase();
    if (
      base.startsWith("application/vnd.openxmlformats-officedocument.") ||
      base.startsWith("application/vnd.oasis.opendocument.")
    ) {
      return false;
    }
    return /^(text\/html|application\/xhtml\+xml|image\/svg\+xml|text\/xml|application\/xml)$/.test(base) ||
      /(html|svg|javascript|ecmascript|x-msdownload|executable)/i.test(base);
  }

  function getSafeSupabaseUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== "string") return null;
    try {
      const parsed = new URL(rawUrl);
      const expectedOrigin = new URL(SUPABASE_CONFIG.url).origin;
      if (parsed.protocol === "https:" && parsed.origin === expectedOrigin) {
        return parsed.toString();
      }
    } catch (_) {}
    return null;
  }

  function trapFocus(modalEl) {
    if (!modalEl) return;
    releaseFocus();

    const focusableSelectors = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
    const rawElements = Array.from(modalEl.querySelectorAll(focusableSelectors));
    const focusableElements = rawElements.filter(el => {
      return el.offsetParent !== null && !el.classList.contains('hidden') && getComputedStyle(el).display !== 'none' && getComputedStyle(el).visibility !== 'hidden';
    });
    if (focusableElements.length === 0) return;

    const firstElement = focusableElements[0];
    const lastElement = focusableElements[focusableElements.length - 1];

    function handleTabKey(e) {
      if (e.key !== 'Tab') return;

      if (e.shiftKey) {
        if (document.activeElement === firstElement) {
          lastElement.focus();
          e.preventDefault();
        }
      } else {
        if (document.activeElement === lastElement) {
          firstElement.focus();
          e.preventDefault();
        }
      }
    }

    modalEl.addEventListener('keydown', handleTabKey);
    activeFocusTrap = { modalEl, handleTabKey };
  }

  function releaseFocus() {
    if (activeFocusTrap) {
      activeFocusTrap.modalEl.removeEventListener('keydown', activeFocusTrap.handleTabKey);
      activeFocusTrap = null;
    }
  }

  const loadedScriptsCache = new Map();
  function loadScript(src) {
    if (typeof src !== "string" || !/^vendor\/[a-zA-Z0-9._-]+\.js$/.test(src)) {
      return Promise.reject(new Error("Неразрешённый путь к модулю"));
    }
    if (loadedScriptsCache.has(src)) return loadedScriptsCache.get(src);
    const existing = document.querySelector(`script[src="${src}"]`);
    if (existing) {
      const p = Promise.resolve();
      loadedScriptsCache.set(src, p);
      return p;
    }
    const p = new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = src;
      s.onload = () => resolve();
      s.onerror = () => reject(new Error(`Не удалось загрузить модуль: ${src}`));
      document.head.appendChild(s);
    });
    loadedScriptsCache.set(src, p);
    return p;
  }

  function debounce(func, wait = 180) {
    let timeout;
    return function(...args) {
      clearTimeout(timeout);
      timeout = setTimeout(() => func.apply(this, args), wait);
    };
  }

  const StorageService = {
    async fetchWithTimeout(url, options = {}, timeoutMs = 8000) {
      if (typeof AbortController === "undefined") {
        return await fetch(url, options);
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        return await fetch(url, { ...options, signal: controller.signal });
      } finally {
        clearTimeout(timer);
      }
    },

    async upload(path, fileOrBlob) {
      if (!path || typeof path !== "string" || path.includes("..") || path.startsWith("/")) {
        throw new Error("Некорректный путь хранения файла");
      }
      const ext = (path.split(".").pop() || "").toLowerCase();
      const rawType = (fileOrBlob && fileOrBlob.type ? String(fileOrBlob.type) : "").toLowerCase();
      let contentType = "application/octet-stream";
      if (SAFE_TEXT_MIME_EXTS.has(ext)) {
        contentType = "text/plain; charset=utf-8";
      } else if (rawType && !isDangerousUploadMime(rawType)) {
        contentType = rawType;
      }

      const { data, error } = await getSupabase()
        .storage
        .from(SUPABASE_CONFIG.bucket)
        .upload(path, fileOrBlob, { contentType, upsert: false });

      if (error) {
        throw new Error(`Ошибка загрузки: ${error.message}`);
      }
      return data;
    },

    async remove(paths) {
      if (!paths || paths.length === 0) return true;
      const prefixes = Array.isArray(paths) ? paths : [paths];
      try {
        const { error } = await getSupabase()
          .storage
          .from(SUPABASE_CONFIG.bucket)
          .remove(prefixes);
        if (error) {
          console.warn("Storage remove note:", error);
          return false;
        }
        return true;
      } catch (e) {
        console.warn("Storage remove note:", e);
        return false;
      }
    },

    async getSignedUrl(path, downloadName = null, expiresIn = 120) {
      if (!path || typeof path !== "string" || path.includes("..") || path.startsWith("/")) {
        return null;
      }
      try {
        const options = downloadName ? { download: downloadName } : undefined;
        const { data, error } = await getSupabase()
          .storage
          .from(SUPABASE_CONFIG.bucket)
          .createSignedUrl(path, expiresIn, options);
        if (error || !data?.signedUrl) {
          return null;
        }
        return getSafeSupabaseUrl(data.signedUrl);
      } catch (e) {
        console.warn("getSignedUrl note:", e);
        return null;
      }
    }
  };

  function showToast(message, type = "info") {
    const container = document.getElementById("toastContainer");
    if (!container) return;

    const toast = document.createElement("div");
    toast.className = `toast ${type || ''}`;
    toast.innerHTML = `
      <span class="toast-dot"></span>
      <span class="truncate">${escapeHtml(message)}</span>
    `;

    container.appendChild(toast);

    setTimeout(() => {
      toast.classList.add("hiding");
      setTimeout(() => toast.remove(), 250);
    }, 3800);
  }

  function customAlert({ title = "Уведомление", message = "", type = "info", confirmText = "Понятно" }) {
    return new Promise((resolve) => {
      const modal = document.getElementById("customDialogModal");
      const box = document.getElementById("customDialogBox");
      const titleEl = document.getElementById("dialogTitle");
      const msgEl = document.getElementById("dialogMessage");
      const iconContainer = document.getElementById("dialogIconContainer");
      const confirmBtn = document.getElementById("dialogConfirmBtn");
      const cancelBtn = document.getElementById("dialogCancelBtn");

      if (!modal || !box) {
        showToast(message, type);
        resolve();
        return;
      }

      titleEl.innerText = title;
      msgEl.innerText = message;
      confirmBtn.innerText = confirmText;
      cancelBtn?.classList.add("hidden");

      if (type === "warning") {
        iconContainer.className = "w-10 h-10 rounded-md flex items-center justify-center flex-shrink-0 bg-amber-500/10 border-amber-500/30 text-amber-400";
        iconContainer.innerHTML = '<i data-lucide="alert-triangle" class="w-5 h-5" aria-hidden="true"></i>';
      } else if (type === "error") {
        iconContainer.className = "w-10 h-10 rounded-md flex items-center justify-center flex-shrink-0 bg-rose-500/10 border-rose-500/30 text-rose-400";
        iconContainer.innerHTML = '<i data-lucide="alert-circle" class="w-5 h-5" aria-hidden="true"></i>';
      } else if (type === "success") {
        iconContainer.className = "w-10 h-10 rounded-md flex items-center justify-center flex-shrink-0 bg-emerald-500/10 border-emerald-500/30 text-emerald-400";
        iconContainer.innerHTML = '<i data-lucide="check-circle-2" class="w-5 h-5" aria-hidden="true"></i>';
      } else {
        iconContainer.className = "w-10 h-10 rounded-md flex items-center justify-center flex-shrink-0 bg-[#850000]/15 border-[#850000]/30 text-[#f87171]";
        iconContainer.innerHTML = '<i data-lucide="info" class="w-5 h-5" aria-hidden="true"></i>';
      }

      initIcons();

      function cleanup() {
        releaseFocus();
        box.classList.remove("scale-100", "opacity-100");
        box.classList.add("scale-95", "opacity-0");
        setTimeout(() => modal.classList.add("hidden"), 180);
        confirmBtn.onclick = null;
        document.removeEventListener("keydown", keyHandler);
      }

      function keyHandler(e) {
        if (e.key === "Enter" || e.key === "Escape") {
          cleanup();
          resolve();
        }
      }

      confirmBtn.onclick = () => {
        cleanup();
        resolve();
      };

      document.addEventListener("keydown", keyHandler);

      modal.classList.remove("hidden");
      trapFocus(modal);
      requestAnimationFrame(() => {
        box.classList.remove("scale-95", "opacity-0");
        box.classList.add("scale-100", "opacity-100");
        confirmBtn.focus();
      });
    });
  }

  function customConfirm({ title = "Подтверждение", message = "", type = "warning", confirmText = "Да, подтвердить", cancelText = "Отмена" }) {
    return new Promise((resolve) => {
      const modal = document.getElementById("customDialogModal");
      const box = document.getElementById("customDialogBox");
      const titleEl = document.getElementById("dialogTitle");
      const msgEl = document.getElementById("dialogMessage");
      const iconContainer = document.getElementById("dialogIconContainer");
      const confirmBtn = document.getElementById("dialogConfirmBtn");
      const cancelBtn = document.getElementById("dialogCancelBtn");

      if (!modal || !box) {
        resolve(confirm(message));
        return;
      }

      titleEl.innerText = title;
      msgEl.innerText = message;
      confirmBtn.innerText = confirmText;
      if (cancelBtn) {
        cancelBtn.innerText = cancelText;
        cancelBtn.classList.remove("hidden");
      }

      iconContainer.className = "w-10 h-10 rounded-md flex items-center justify-center flex-shrink-0 bg-[#850000]/15 border-[#850000]/30 text-[#f87171]";
      iconContainer.innerHTML = '<i data-lucide="help-circle" class="w-5 h-5" aria-hidden="true"></i>';
      initIcons();

      function cleanup(res) {
        releaseFocus();
        box.classList.remove("scale-100", "opacity-100");
        box.classList.add("scale-95", "opacity-0");
        setTimeout(() => modal.classList.add("hidden"), 180);
        confirmBtn.onclick = null;
        if (cancelBtn) cancelBtn.onclick = null;
        document.removeEventListener("keydown", keyHandler);
        resolve(res);
      }

      function keyHandler(e) {
        if (e.key === "Escape") {
          cleanup(false);
        } else if (e.key === "Enter") {
          cleanup(true);
        }
      }

      confirmBtn.onclick = () => cleanup(true);
      if (cancelBtn) cancelBtn.onclick = () => cleanup(false);
      document.addEventListener("keydown", keyHandler);

      modal.classList.remove("hidden");
      trapFocus(modal);
      requestAnimationFrame(() => {
        box.classList.remove("scale-95", "opacity-0");
        box.classList.add("scale-100", "opacity-100");
        confirmBtn.focus();
      });
    });
  }

  window.alert = (msg) => customAlert({ message: String(msg) });

  window.addEventListener("DOMContentLoaded", async () => {
    document.documentElement.removeAttribute("data-theme");
    localStorage.removeItem("disk_theme");
    setupDelegatedEvents();
    setupInputHandlers();
    setupCustomDialogBackdrop();
    setupPinInputs();
    setupDragAndDrop();
    setupGlobalShortcuts();
    updateWeekBadge();

    setDeviceRoleUI(localStorage.getItem("disk_is_master_device") === "true" ? "master" : "college");

    // Purge any legacy persisted credentials/keys from localStorage
    localStorage.removeItem("disk_auth_pin");
    localStorage.removeItem("disk_college_token");
    localStorage.removeItem("disk_master_token");
    localStorage.removeItem("disk_master_aes_jwk");

    showPinScreen();
    startBackgroundSync();
  });

  function startBackgroundSync() {
    if (syncIntervalId) clearInterval(syncIntervalId);
    
    syncIntervalId = setInterval(async () => {
      if (isUnlocked && !document.hidden) {
        const foldersChanged = await syncFoldersFromCloud();
        const filesChanged = await syncFilesFromCloud();
        if (foldersChanged) renderSubjectsNav();
        if (filesChanged || foldersChanged) renderFiles();
        await checkSessionsStatus();
      }
    }, 30000);
  }

  document.addEventListener("visibilitychange", async () => {
    if (!document.hidden && isUnlocked) {
      const foldersChanged = await syncFoldersFromCloud();
      const filesChanged = await syncFilesFromCloud();
      if (foldersChanged) renderSubjectsNav();
      if (filesChanged || foldersChanged) renderFiles();
      await checkSessionsStatus();
    }
  });

  function initIcons(root = document) {
    if (window.lucide) {
      window.lucide.createIcons({ root });
    }
  }

  function setupGlobalShortcuts() {
    document.addEventListener("keydown", (e) => {
      if (e.key === "/" && isUnlocked) {
        const active = document.activeElement;
        const isTyping = active && (active.tagName === "INPUT" || active.tagName === "TEXTAREA" || active.tagName === "SELECT" || active.isContentEditable);
        if (!isTyping) {
          e.preventDefault();
          document.getElementById("fileSearchInput")?.focus();
          return;
        }
      }
      if (e.key === "Escape") {
        const modals = [
          ["previewModal", closePreviewModal],
          ["createSubjectModal", closeCreateSubjectModal],
          ["renameSubjectModal", closeRenameSubjectModal],
          ["createSubfolderModal", closeCreateSubfolderModal],
          ["renameSubfolderModal", closeRenameSubfolderModal],
          ["moveFileModal", closeMoveFileModal],
          ["selectUploadSubjectModal", closeSelectUploadSubjectModal],
          ["devicesModal", closeDevicesModal],
          ["weeklyCodeModal", closeWeeklyCodeModal]
        ];
        for (const [id, closeFn] of modals) {
          const el = document.getElementById(id);
          if (el && !el.classList.contains("hidden")) {
            closeFn();
            break;
          }
        }
      }
    });
  }

  function getCurrentWeekMeta() {
    const now = new Date();
    const localYear = now.getFullYear();
    const localMonth = now.getMonth();
    const localDate = now.getDate();
    const localDay = now.getDay();

    const diffToMonday = (localDay === 0 ? -6 : 1) - localDay;
    const currentMonday = new Date(localYear, localMonth, localDate + diffToMonday, 0, 0, 0, 0);

    const baseEpoch = new Date(2026, 0, 5, 0, 0, 0, 0).getTime();
    const diffWeeks = Math.max(0, Math.floor((currentMonday.getTime() - baseEpoch) / (7 * 24 * 60 * 60 * 1000)));
    const weekNum = diffWeeks + 1;

    const daysUntilNextMon = ((8 - localDay) % 7) || 7;
    const nextMonday = new Date(localYear, localMonth, localDate + daysUntilNextMon);
    const nextMonFormatted = nextMonday.toLocaleDateString("ru-RU", { day: "numeric", month: "long" });

    return { weekNum, nextMonFormatted };
  }

  function getWeeklyCodeInfo() {
    const meta = getCurrentWeekMeta();
    return {
      weekNum: meta.weekNum,
      code: currentWeeklyCodePlain || "",
      nextMonFormatted: meta.nextMonFormatted
    };
  }

  function updateWeekBadge() {
    const badge = document.getElementById("pinWeekBadge");
    if (!badge) return;
    const info = getCurrentWeekMeta();
    badge.innerText = `НЕДЕЛЯ ${info.weekNum} • ДО ${info.nextMonFormatted.toUpperCase()}`;
  }

  async function ensureMasterWeeklyCode(forceRotate = false) {
    if (!isUnlocked || currentDeviceRole !== "master") return null;
    try {
      const res = await callDiskApi({
        action: "master_weekly_code",
        forceRotate: Boolean(forceRotate)
      });
      if (res && /^\d{8}$/.test(String(res.code || ""))) {
        currentWeeklyCodePlain = String(res.code);
        return currentWeeklyCodePlain;
      }
      return currentWeeklyCodePlain;
    } catch (e) {
      console.warn("ensureMasterWeeklyCode error:", e);
      return currentWeeklyCodePlain;
    }
  }

  async function rotateWeeklyCode() {
    if (!isUnlocked || currentDeviceRole !== "master") return;
    const btn = document.getElementById("btnRotateWeeklyCode");
    const origHtml = btn ? btn.innerHTML : "";
    if (btn) {
      btn.disabled = true;
      btn.innerHTML = `<i data-lucide="loader-2" class="w-3.5 h-3.5 animate-spin"></i><span>Генерация...</span>`;
      initIcons(btn);
    }
    try {
      const newCode = await ensureMasterWeeklyCode(true);
      if (newCode) {
        isWeeklyCodeRevealed = true;
        updateWeeklyCodeUIElements();
        showToast("Сгенерирован новый 8-значный код доступа", "success");
      } else {
        showToast("Не удалось обновить недельный код", "error");
      }
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.innerHTML = origHtml;
        initIcons(btn);
      }
    }
  }

  function showPinScreen() {
    isUnlocked = false;
    document.getElementById("pinScreen")?.classList.remove("hidden");
    document.getElementById("mainApp")?.classList.add("hidden");
    clearPinInputs();
    setTimeout(() => {
      if (selectedLoginRole === "master") {
        const emailEl = document.getElementById("masterEmailInput");
        const passEl = document.getElementById("masterPasswordInput");
        if (emailEl && !emailEl.value.trim()) emailEl.focus();
        else passEl?.focus();
      } else {
        document.getElementById("pin0")?.focus();
      }
    }, 100);
  }

  function renderFilesSkeleton() {
    const container = document.getElementById("filesContainer");
    if (!container) return;
    const cards = Array.from({ length: 6 }, () => `
      <div class="bg-[#17181b] border border-[#27292e] rounded-md p-4 space-y-3">
        <div class="flex items-center justify-between">
          <div class="w-9 h-9 rounded bg-[#222429]"></div>
          <div class="w-12 h-3 rounded bg-[#222429]"></div>
        </div>
        <div class="w-3/4 h-3.5 rounded bg-[#222429]"></div>
        <div class="w-1/2 h-3 rounded bg-[#1e2024]"></div>
      </div>
    `).join("");
    container.innerHTML = `<div class="file-grid">${cards}</div>`;
  }

  async function unlockDisk() {
    isUnlocked = true;
    document.getElementById("pinScreen")?.classList.add("hidden");
    document.getElementById("mainApp")?.classList.remove("hidden");
    
    const devicesBtn = document.getElementById("devicesManagerBtn");
    const weeklyCodeWidget = document.getElementById("masterWeeklyCodeWidget");
    const createSubjBtn = document.getElementById("btnCreateSubject");

    if (currentDeviceRole === "master") {
      devicesBtn?.classList.remove("hidden");
      devicesBtn?.classList.add("inline-flex");

      weeklyCodeWidget?.classList.remove("hidden");
      weeklyCodeWidget?.classList.add("inline-flex");

      createSubjBtn?.classList.remove("hidden");
      await ensureMasterWeeklyCode(false);
      checkAndNotifyWeeklyCodeOnMaster();
      await checkSessionsStatus();
    } else {
      devicesBtn?.classList.add("hidden");
      devicesBtn?.classList.remove("inline-flex");

      weeklyCodeWidget?.classList.add("hidden");
      weeklyCodeWidget?.classList.remove("inline-flex");

      createSubjBtn?.classList.add("hidden");
    }

    initIcons();
    renderFilesSkeleton();

    await syncFoldersFromCloud();
    await syncFilesFromCloud();
    updateZipButtonVisibility();
    renderSubjectsNav();
    renderFiles();
    updateSessionsUI();
  }

  function handleLock() {
    localStorage.removeItem("disk_auth_pin");
    localStorage.removeItem("disk_college_token");
    localStorage.removeItem("disk_master_token");
    localStorage.removeItem("disk_master_aes_jwk");
    localStorage.removeItem("disk_session_id");
    currentSessionId = "";
    currentWeeklyCodePlain = null;
    isUnlocked = false;
    try { getSupabase().auth.signOut().catch(() => {}); } catch (_) {}
    if (syncIntervalId) {
      clearInterval(syncIntervalId);
      syncIntervalId = null;
    }
    filesDb = [];
    lastFilesSyncCache = "";
    lastFoldersSyncCache = "";
    searchQuery = "";
    const filesContainer = document.getElementById("filesContainer");
    if (filesContainer) filesContainer.innerHTML = "";
    const previewBody = document.getElementById("previewBody");
    if (previewBody) previewBody.innerHTML = "";
    closePreviewModal();
    closeCreateSubjectModal();
    closeRenameSubjectModal();
    closeSelectUploadSubjectModal();
    closeDevicesModal();
    closeWeeklyCodeModal();
    isWeeklyCodeRevealed = false;
    if (weeklyCodeAutoHideTimer) {
      clearTimeout(weeklyCodeAutoHideTimer);
      weeklyCodeAutoHideTimer = null;
    }
    showPinScreen();
    showToast("Хранилище заблокировано", "info");
  }

  function togglePinVisibility() {
    isPinMasked = !isPinMasked;
    for (let i = 0; i < 8; i++) {
      const input = document.getElementById(`pin${i}`);
      if (input) {
        input.type = isPinMasked ? "password" : "text";
        if (isPinMasked) {
          input.classList.add("pin-masked");
        } else {
          input.classList.remove("pin-masked");
        }
      }
    }

    const eyeIcon = document.getElementById("pinEyeIcon");
    if (eyeIcon) {
      eyeIcon.setAttribute("data-lucide", isPinMasked ? "eye" : "eye-off");
      initIcons(eyeIcon.parentElement);
    }
  }

  function toggleMasterPasswordVisibility() {
    isMasterPasswordMasked = !isMasterPasswordMasked;
    const input = document.getElementById("masterPasswordInput");
    if (input) {
      input.type = isMasterPasswordMasked ? "password" : "text";
    }
    const eyeIcon = document.getElementById("masterEyeIcon");
    if (eyeIcon) {
      eyeIcon.setAttribute("data-lucide", isMasterPasswordMasked ? "eye" : "eye-off");
      initIcons(eyeIcon.parentElement);
    }
  }

  function setupPinInputs() {
    const inputs = [];
    for (let i = 0; i < 8; i++) {
      inputs.push(document.getElementById(`pin${i}`));
    }

    inputs.forEach((input, index) => {
      if (!input) return;

      input.addEventListener("input", (e) => {
        document.getElementById("pinError")?.classList.add("hidden");

        const val = e.target.value.replace(/[^0-9]/g, "");
        e.target.value = val ? val[val.length - 1] : "";

        if (val && index < inputs.length - 1) {
          inputs[index + 1]?.focus();
        } else if (val && index === inputs.length - 1) {
          const full = inputs.map(inp => inp?.value || "").join("");
          if (full.length === 8) {
            setTimeout(() => handlePinSubmit(), 60);
          }
        }
      });

      input.addEventListener("keydown", (e) => {
        if (e.key === "Backspace" || e.keyCode === 8) {
          if (!input.value && index > 0) {
            inputs[index - 1]?.focus();
            if (inputs[index - 1]) inputs[index - 1].value = "";
            e.preventDefault();
          }
        } else if (e.key === "Enter") {
          e.preventDefault();
          handlePinSubmit(e);
        }
      });

      input.addEventListener("beforeinput", (e) => {
        if (e.inputType === "deleteContentBackward" && !input.value && index > 0) {
          inputs[index - 1]?.focus();
          if (inputs[index - 1]) inputs[index - 1].value = "";
          e.preventDefault();
        }
      });

      input.addEventListener("paste", (e) => {
        e.preventDefault();
        document.getElementById("pinError")?.classList.add("hidden");
        const paste = (e.clipboardData || window.clipboardData).getData("text").replace(/[^0-9]/g, "");
        if (paste.length > 0) {
          for (let i = 0; i < 8; i++) {
            if (i < paste.length && inputs[i]) {
              inputs[i].value = paste[i];
            }
          }
          if (paste.length >= 8) {
            inputs[7]?.focus();
            setTimeout(() => handlePinSubmit(), 60);
          } else {
            inputs[Math.min(7, paste.length)]?.focus();
          }
        }
      });
    });

    const form = document.getElementById("pinForm");
    if (form && !form.dataset.bound) {
      form.dataset.bound = "1";
      form.addEventListener("submit", (e) => {
        if (e && typeof e.preventDefault === "function") e.preventDefault();
        handlePinSubmit(e);
      });
    }

    const toggleBtn = document.getElementById("btnTogglePinVisibility");
    if (toggleBtn && !toggleBtn.dataset.bound) {
      toggleBtn.dataset.bound = "1";
      toggleBtn.addEventListener("click", (e) => {
        if (e && typeof e.preventDefault === "function") e.preventDefault();
        togglePinVisibility();
      });
    }

    const masterEmailInput = document.getElementById("masterEmailInput");
    if (masterEmailInput && !masterEmailInput.dataset.bound) {
      masterEmailInput.dataset.bound = "1";
      const savedEmail = localStorage.getItem("disk_master_email") || "";
      if (savedEmail && !masterEmailInput.value) masterEmailInput.value = savedEmail;
      masterEmailInput.addEventListener("input", () => {
        document.getElementById("pinError")?.classList.add("hidden");
      });
      masterEmailInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          document.getElementById("masterPasswordInput")?.focus();
        }
      });
    }

    const masterInput = document.getElementById("masterPasswordInput");
    if (masterInput && !masterInput.dataset.bound) {
      masterInput.dataset.bound = "1";
      masterInput.addEventListener("input", () => {
        document.getElementById("pinError")?.classList.add("hidden");
      });
      masterInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          handlePinSubmit(e);
        }
      });
    }

    const toggleMasterBtn = document.getElementById("btnToggleMasterVisibility");
    if (toggleMasterBtn && !toggleMasterBtn.dataset.bound) {
      toggleMasterBtn.dataset.bound = "1";
      toggleMasterBtn.addEventListener("click", (e) => {
        if (e && typeof e.preventDefault === "function") e.preventDefault();
        toggleMasterPasswordVisibility();
      });
    }
  }

  function clearPinInputs() {
    for (let i = 0; i < 8; i++) {
      const el = document.getElementById(`pin${i}`);
      if (el) el.value = "";
    }
    const masterInput = document.getElementById("masterPasswordInput");
    if (masterInput) masterInput.value = "";
  }

  function handlePinSubmit(e) {
    if (e && typeof e.preventDefault === "function") e.preventDefault();
    const errorEl = document.getElementById("pinError");

    if (Date.now() < pinLockoutUntil) {
      const waitSec = Math.ceil((pinLockoutUntil - Date.now()) / 1000);
      if (errorEl) {
        errorEl.innerText = `Слишком много попыток. Повторите через ${waitSec} сек.`;
        errorEl.classList.remove("hidden");
      }
      return;
    }

    if (selectedLoginRole === "master") {
      const emailInput = document.getElementById("masterEmailInput");
      const masterInput = document.getElementById("masterPasswordInput");
      const emailVal = emailInput ? emailInput.value.trim() : "";
      const masterVal = masterInput ? masterInput.value : "";

      if (!emailVal || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailVal)) {
        if (errorEl) {
          errorEl.innerText = "Пожалуйста, введите корректный email владельца.";
          errorEl.classList.remove("hidden");
        }
        emailInput?.focus();
        return;
      }
      if (!masterVal) {
        if (errorEl) {
          errorEl.innerText = "Пожалуйста, введите пароль владельца.";
          errorEl.classList.remove("hidden");
        }
        if (masterInput) {
          masterInput.classList.add("border-red-500");
          setTimeout(() => masterInput.classList.remove("border-red-500"), 600);
          masterInput.focus();
        }
        return;
      }
      processPinAttempt({ email: emailVal, password: masterVal });
      return;
    }

    const inputs = [];
    for (let i = 0; i < 8; i++) {
      inputs.push(document.getElementById(`pin${i}`)?.value || "");
    }
    const fullPin = inputs.join("");

    if (fullPin.length < 8) {
      if (errorEl) {
        errorEl.innerText = "Пожалуйста, введите все 8 цифр кода доступа.";
        errorEl.classList.remove("hidden");
      }
      const container = document.getElementById("pinInputsContainer");
      if (container) {
        container.classList.add("border-red-500");
        setTimeout(() => container.classList.remove("border-red-500"), 600);
      }
      const emptyIdx = inputs.findIndex(v => !v);
      if (emptyIdx >= 0) {
        document.getElementById(`pin${emptyIdx}`)?.focus();
      }
      return;
    }

    processPinAttempt(fullPin);
  }

  async function processPinAttempt(secret) {
    if (isAuthenticating) return;
    isAuthenticating = true;

    const submitBtn = document.getElementById("pinSubmitBtn");
    if (submitBtn && !submitBtn.dataset.origHtml) {
      submitBtn.dataset.origHtml = submitBtn.innerHTML;
    }
    const originalBtnHtml = (submitBtn && submitBtn.dataset.origHtml)
      ? submitBtn.dataset.origHtml
      : `<i data-lucide="key" class="w-4 h-4"></i><span>Открыть хранилище</span>`;

    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.innerHTML = `<i data-lucide="loader-2" class="w-4 h-4 animate-spin text-white mr-2 inline"></i><span>Проверка доступа...</span>`;
    }

    try {
      const errorEl = document.getElementById("pinError");
      const devInfo = detectDeviceInfo();

      if (selectedLoginRole === "master") {
        const sb = getSupabase();
        const { data: authData, error: authErr } = await sb.auth.signInWithPassword({
          email: String(secret.email || ""),
          password: String(secret.password || "")
        });

        const userRole = authData?.user?.app_metadata?.role;
        if (authErr || !authData?.session || userRole !== "master") {
          if (authErr) {
            console.warn("Supabase master signIn error:", authErr.message || authErr);
          }
          if (authData?.session && userRole !== "master") {
            await sb.auth.signOut().catch(() => {});
          }
          failedPinAttempts++;
          sessionStorage.setItem("disk_failed_attempts", String(failedPinAttempts));
          if (failedPinAttempts >= 5) {
            pinLockoutUntil = Date.now() + 30000;
            sessionStorage.setItem("disk_lockout_until", String(pinLockoutUntil));
          }
          if (errorEl) {
            const msg = String(authErr?.message || "");
            if (authData?.session && userRole !== "master") {
              errorEl.innerText = "Эта учётная запись не имеет прав владельца (master).";
            } else if (/email not confirmed/i.test(msg)) {
              errorEl.innerText = "Email не подтверждён в Supabase Auth (откройте Users → Confirm user).";
            } else if (/invalid login credentials/i.test(msg)) {
              errorEl.innerText = "Неверный email или пароль учётной записи Supabase Auth.";
            } else if (msg) {
              errorEl.innerText = `Ошибка входа: ${msg}`;
            } else {
              errorEl.innerText = "Неверный email или пароль! Попробуйте снова.";
            }
            errorEl.classList.remove("hidden");
          }
          const masterInput = document.getElementById("masterPasswordInput");
          if (masterInput) {
            masterInput.classList.add("border-red-500");
            setTimeout(() => masterInput.classList.remove("border-red-500"), 600);
          }
          clearPinInputs();
          masterInput?.focus();
          return;
        }

        failedPinAttempts = 0;
        pinLockoutUntil = 0;
        sessionStorage.removeItem("disk_failed_attempts");
        sessionStorage.removeItem("disk_lockout_until");
        currentDeviceRole = "master";
        localStorage.setItem("disk_master_email", String(secret.email || ""));
        localStorage.setItem("disk_is_master_device", "true");
        localStorage.setItem("disk_device_role", "master");
        localStorage.removeItem("disk_auth_pin");
        localStorage.removeItem("disk_college_token");
        localStorage.removeItem("disk_master_token");
        localStorage.removeItem("disk_master_aes_jwk");
        localStorage.removeItem("disk_session_id");

        try {
          const sessRes = await callDiskApi({
            action: "register_master_session",
            deviceInfo: devInfo.fullStr,
            deviceType: devInfo.typeStr,
            isMobile: devInfo.isMobile || devInfo.isTablet
          });
          currentSessionId = sessRes?.sessionId || "";
        } catch (e) {
          console.warn("register_master_session note:", e);
        }
      } else {
        let loginRes = null;
        try {
          loginRes = await callDiskApi({
            action: "college_login",
            code: String(secret || "").trim(),
            deviceInfo: devInfo.fullStr,
            deviceType: devInfo.typeStr,
            isMobile: devInfo.isMobile || devInfo.isTablet
          });
        } catch (apiErr) {
          failedPinAttempts++;
          sessionStorage.setItem("disk_failed_attempts", String(failedPinAttempts));
          if (failedPinAttempts >= 5 || apiErr.status === 429) {
            pinLockoutUntil = Date.now() + 30000;
            sessionStorage.setItem("disk_lockout_until", String(pinLockoutUntil));
          }
          if (errorEl) {
            errorEl.innerText = apiErr.message || "Неверный код доступа! Попробуйте снова.";
            errorEl.classList.remove("hidden");
          }
          const container = document.getElementById("pinInputsContainer");
          if (container) {
            container.classList.add("border-red-500");
            setTimeout(() => container.classList.remove("border-red-500"), 600);
          }
          clearPinInputs();
          document.getElementById("pin0")?.focus();
          return;
        }

        if (!loginRes?.session?.access_token || !loginRes?.session?.refresh_token) {
          throw new Error("Сервер не вернул токен сессии");
        }

        const { error: setSessErr } = await getSupabase().auth.setSession({
          access_token: loginRes.session.access_token,
          refresh_token: loginRes.session.refresh_token
        });
        if (setSessErr) throw setSessErr;

        failedPinAttempts = 0;
        pinLockoutUntil = 0;
        sessionStorage.removeItem("disk_failed_attempts");
        sessionStorage.removeItem("disk_lockout_until");
        currentDeviceRole = "college";
        currentSessionId = loginRes.sessionId || "";
        localStorage.removeItem("disk_is_master_device");
        localStorage.removeItem("disk_master_token");
        localStorage.removeItem("disk_master_aes_jwk");
        localStorage.removeItem("disk_auth_pin");
        localStorage.removeItem("disk_college_token");
        localStorage.removeItem("disk_session_id");
        localStorage.setItem("disk_device_role", "college");
      }

      errorEl?.classList.add("hidden");

      await unlockDisk();
      showToast(currentDeviceRole === "master" ? "Вход выполнен: Основное устройство (Владелец)" : "Вход выполнен: ПК в колледже (Учебная сессия)", "success");
    } catch (err) {
      console.error("Auth error:", err);
      showToast("Ошибка при проверке доступа", "error");
    } finally {
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.innerHTML = originalBtnHtml;
        initIcons(submitBtn);
      }
      isAuthenticating = false;
    }
  }

  function normalizeFolders(list) {
    if (!Array.isArray(list)) return [];
    return list
      .filter(f => f && typeof f.id === "string" && typeof f.name === "string")
      .map(f => ({
        id: String(f.id),
        name: String(f.name),
        createdAt: String(f.createdAt || new Date().toISOString()),
        subfolders: Array.isArray(f.subfolders)
          ? f.subfolders
              .filter(s => s && typeof s.id === "string" && typeof s.name === "string")
              .map(s => ({
                id: String(s.id),
                name: String(s.name),
                createdAt: String(s.createdAt || new Date().toISOString())
              }))
          : []
      }));
  }

  function formatFolderSize(files) {
    const bytes = (files || []).reduce((acc, f) => acc + (f.size || 0), 0);
    if (bytes < 1024) return bytes + " Б";
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " КБ";
    return (bytes / (1024 * 1024)).toFixed(1) + " МБ";
  }

  async function syncFoldersFromCloud() {
    try {
      const { data, error } = await getSupabase()
        .from("subjects")
        .select("*")
        .order("created_at", { ascending: true });

      if (error) {
        console.warn("syncFoldersFromCloud error:", error);
        return false;
      }

      const rows = Array.isArray(data) ? data : [];
      if (rows.length === 0 && currentDeviceRole === "master" && typeof DEFAULT_SUBJECTS !== "undefined" && DEFAULT_SUBJECTS.length > 0) {
        const seeded = normalizeFolders(DEFAULT_SUBJECTS);
        const { error: seedErr } = await getSupabase()
          .from("subjects")
          .upsert(seeded.map(f => ({
            id: f.id,
            name: f.name,
            subfolders: f.subfolders,
            created_at: f.createdAt
          })));
        if (!seedErr) {
          foldersDb = seeded;
          lastFoldersSyncCache = JSON.stringify(foldersDb);
          return true;
        }
      }

      const normalized = normalizeFolders(rows.map(r => ({
        id: r.id,
        name: r.name,
        createdAt: r.created_at,
        subfolders: r.subfolders
      })));
      const dataStr = JSON.stringify(normalized);
      if (dataStr === lastFoldersSyncCache) {
        return false;
      }
      lastFoldersSyncCache = dataStr;
      foldersDb = normalized;
      return true;
    } catch (e) {
      console.warn("syncFoldersFromCloud exception:", e);
      return false;
    }
  }

  function renderSubjectsNav() {
    const container = document.getElementById("subjectsNavList");
    if (!container) return;

    const totalFiles = filesDb.length;
    const isAllSelected = currentSubjectId === 'ALL';

    let html = `
      <div 
        role="button"
        tabindex="0"
        aria-current="${isAllSelected ? 'true' : 'false'}"
        data-action="select-subject"
        data-subject-id="ALL"
        class="nav-item ${isAllSelected ? 'active' : ''}"
      >
        <i data-lucide="layout-dashboard" class="icon"></i>
        <span class="truncate">Все предметы</span>
        <span class="nav-count">${totalFiles}</span>
      </div>
    `;

    foldersDb.forEach(folder => {
      const folderFiles = filesDb.filter(f => f.folderId === folder.id);
      const count = folderFiles.length;
      const isSelected = currentSubjectId === folder.id;
      const safeFolderId = escapeHtml(folder.id);
      const subfolders = folder.subfolders || [];
      const hasSubfolders = subfolders.length > 0;

      const isMaster = currentDeviceRole === "master";
      html += `
        <div class="space-y-0.5">
          <div 
            role="button"
            tabindex="0"
            aria-current="${isSelected && !currentSubfolderId ? 'true' : 'false'}"
            data-action="select-subject"
            data-subject-id="${safeFolderId}"
            class="nav-item ${isSelected && !currentSubfolderId ? 'active' : ''}"
          >
            <i data-lucide="${isSelected ? 'folder-open' : 'folder'}" class="icon" style="color: ${isSelected ? 'var(--accent)' : '#f5a623'}"></i>
            <span class="truncate font-medium">${escapeHtml(folder.name)}</span>
            <span class="nav-count">${count}</span>

            ${isMaster ? `
            <div class="nav-actions">
              <button 
                type="button"
                data-action="open-create-subfolder"
                data-subject-id="${safeFolderId}"
                title="Создать подпапку"
                aria-label="Создать подпапку в ${escapeHtml(folder.name)}"
                class="nav-action-btn"
              >
                <i data-lucide="folder-plus" style="width:12px;height:12px"></i>
              </button>
              <button 
                type="button"
                data-action="open-rename-subject"
                data-subject-id="${safeFolderId}"
                title="Переименовать предмет"
                aria-label="Переименовать предмет ${escapeHtml(folder.name)}"
                class="nav-action-btn"
              >
                <i data-lucide="pencil" style="width:12px;height:12px"></i>
              </button>
              <button 
                type="button"
                data-action="delete-subject"
                data-subject-id="${safeFolderId}"
                title="Удалить предмет"
                aria-label="Удалить предмет ${escapeHtml(folder.name)}"
                class="nav-action-btn danger"
              >
                <i data-lucide="trash-2" style="width:12px;height:12px"></i>
              </button>
            </div>` : ""}
          </div>
      `;

      if (hasSubfolders) {
        html += `<div class="ml-4 pl-2.5 border-l border-[var(--border)] my-1 space-y-0.5">`;
        subfolders.forEach(sub => {
          const subCount = filesDb.filter(f => f.folderId === folder.id && f.subfolderId === sub.id).length;
          const isSubSelected = isSelected && currentSubfolderId === sub.id;
          const safeSubId = escapeHtml(sub.id);

          html += `
            <div 
              role="button"
              tabindex="0"
              data-action="select-subject-subfolder"
              data-subject-id="${safeFolderId}"
              data-subfolder-id="${safeSubId}"
              class="nav-item text-xs !py-1 ${isSubSelected ? 'active' : ''}"
            >
              <i data-lucide="corner-down-right" class="icon !w-3.5 !h-3.5" style="color: ${isSubSelected ? 'var(--accent)' : 'var(--text-3)'}"></i>
              <span class="truncate">${escapeHtml(sub.name)}</span>
              <span class="nav-count">${subCount}</span>
              ${isMaster ? `
              <div class="nav-actions">
                <button type="button" class="nav-action-btn" data-action="open-rename-subfolder" data-subject-id="${safeFolderId}" data-subfolder-id="${safeSubId}" title="Переименовать подпапку">
                  <i data-lucide="pencil" style="width:11px;height:11px"></i>
                </button>
                <button type="button" class="nav-action-btn danger" data-action="delete-subfolder" data-subject-id="${safeFolderId}" data-subfolder-id="${safeSubId}" title="Удалить подпапку">
                  <i data-lucide="trash-2" style="width:11px;height:11px"></i>
                </button>
              </div>` : ""}
            </div>
          `;
        });
        html += `</div>`;
      }

      html += `</div>`;
    });

    container.innerHTML = html;
    initIcons(container);
  }

  function selectSubject(id) {
    currentSubjectId = String(id || "ALL");
    currentSubfolderId = null;
    updateHeaderBreadcrumbs();
    updateZipButtonVisibility();
    updateDropZonePrompt();
    renderSubjectsNav();
    renderFiles();
  }

  function selectSubfolder(subId) {
    currentSubfolderId = subId ? String(subId) : null;
    updateHeaderBreadcrumbs();
    updateZipButtonVisibility();
    updateDropZonePrompt();
    renderSubjectsNav();
    renderFiles();
  }

  function selectSubjectAndSubfolder(subjId, subId) {
    currentSubjectId = String(subjId || "ALL");
    currentSubfolderId = subId ? String(subId) : null;
    updateHeaderBreadcrumbs();
    updateZipButtonVisibility();
    updateDropZonePrompt();
    renderSubjectsNav();
    renderFiles();
  }

  function updateDropZonePrompt() {
    const promptEl = document.getElementById("dropZoneTextPrompt");
    if (!promptEl) return;
    if (currentSubjectId === "ALL") {
      promptEl.innerText = "Перетащите файлы сюда или нажмите для выбора";
    } else {
      const folder = foldersDb.find(f => f.id === currentSubjectId);
      const folderName = folder ? folder.name : "Предмет";
      if (currentSubfolderId) {
        const sub = folder?.subfolders?.find(s => s.id === currentSubfolderId);
        const subName = sub ? sub.name : "Папка";
        promptEl.innerText = `Перетащите файлы для загрузки в папку «${subName}»`;
      } else {
        promptEl.innerText = `Перетащите файлы для загрузки в «${folderName}»`;
      }
    }
  }

  function updateZipButtonVisibility() {
    const zipBtn = document.getElementById("btnDownloadZip");
    const zipBtnText = document.getElementById("btnDownloadZipText");
    const createSubBtn = document.getElementById("btnCreateSubfolder");

    if (currentSubjectId === "ALL") {
      if (zipBtn) {
        zipBtn.classList.add("hidden");
        zipBtn.classList.remove("inline-flex");
      }
      if (createSubBtn) {
        createSubBtn.classList.add("hidden");
        createSubBtn.classList.remove("inline-flex");
      }
    } else {
      if (zipBtn) {
        zipBtn.classList.remove("hidden");
        zipBtn.classList.add("inline-flex");
        if (zipBtnText) {
          if (currentSubfolderId) {
            zipBtnText.innerText = "Скачать папку (ZIP)";
          } else {
            zipBtnText.innerText = "Скачать предмет (ZIP)";
          }
        }
      }
      if (createSubBtn) {
        if (currentDeviceRole === "master") {
          createSubBtn.classList.remove("hidden");
          createSubBtn.classList.add("inline-flex");
        } else {
          createSubBtn.classList.add("hidden");
          createSubBtn.classList.remove("inline-flex");
        }
      }
    }
  }

  function updateHeaderBreadcrumbs() {
    const slash1 = document.getElementById("breadcrumbSlash1");
    const subjBreadcrumb = document.getElementById("breadcrumbSubject");
    const slash2 = document.getElementById("breadcrumbSlash2");
    const titleEl = document.getElementById("currentSubjectTitle");
    const subEl = document.getElementById("currentSubjectSubtitle");

    if (!titleEl || !subEl) return;

    if (currentSubjectId === "ALL") {
      if (slash1) slash1.classList.remove("hidden");
      if (subjBreadcrumb) subjBreadcrumb.classList.add("hidden");
      if (slash2) slash2.classList.add("hidden");
      titleEl.innerText = "Все предметы";
      subEl.innerText = "Отображаются все сохранённые файлы диска";
    } else {
      const folder = foldersDb.find(f => f.id === currentSubjectId);
      const folderName = folder ? folder.name : "Предмет";

      if (currentSubfolderId) {
        const sub = folder?.subfolders?.find(s => s.id === currentSubfolderId);
        const subName = sub ? sub.name : "Подпапка";

        if (slash1) slash1.classList.remove("hidden");
        if (subjBreadcrumb) {
          subjBreadcrumb.classList.remove("hidden");
          subjBreadcrumb.innerText = folderName;
        }
        if (slash2) slash2.classList.remove("hidden");
        titleEl.innerText = subName;

        const filesCount = filesDb.filter(f => f.folderId === currentSubjectId && f.subfolderId === currentSubfolderId).length;
        subEl.innerText = `Подпапка предмета «${folderName}» • ${formatFilesCount(filesCount)}`;
      } else {
        if (slash1) slash1.classList.remove("hidden");
        if (subjBreadcrumb) subjBreadcrumb.classList.add("hidden");
        if (slash2) slash2.classList.add("hidden");
        titleEl.innerText = folderName;
        const subCount = (folder?.subfolders || []).length;
        const fileCount = filesDb.filter(f => f.folderId === currentSubjectId).length;
        subEl.innerText = `Папок: ${subCount} • Всего файлов: ${fileCount}`;
      }
    }
  }

  function openCreateSubjectModal() {
    const modal = document.getElementById("createSubjectModal");
    const input = document.getElementById("newSubjectNameInput");
    if (!modal || !input) return;
    input.value = "";
    modal.classList.remove("hidden");
    trapFocus(modal);
    setTimeout(() => input.focus(), 50);
    initIcons(modal);
  }

  function closeCreateSubjectModal() {
    releaseFocus();
    document.getElementById("createSubjectModal")?.classList.add("hidden");
  }

  async function submitCreateSubject() {
    if (!isUnlocked || currentDeviceRole !== "master") return;
    const input = document.getElementById("newSubjectNameInput");
    const name = (input ? input.value : "").trim();
    
    if (!name) {
      showToast("Введите название предмета", "error");
      input?.focus();
      return;
    }

    if (name.length > 60) {
      showToast("Название предмета не должно превышать 60 символов", "error");
      input?.focus();
      return;
    }

    const exists = foldersDb.some(f => f.name.toLowerCase() === name.toLowerCase());
    if (exists) {
      showToast(`Предмет «${name}» уже существует`, "error");
      input?.focus();
      return;
    }

    const newSubject = {
      id: "subj_" + Date.now() + "_" + Math.random().toString(36).slice(2, 7),
      name: name,
      createdAt: new Date().toISOString(),
      subfolders: []
    };

    const { error } = await getSupabase().from("subjects").insert({
      id: newSubject.id,
      name: newSubject.name,
      subfolders: newSubject.subfolders,
      created_at: newSubject.createdAt
    });
    if (error) {
      showToast("Не удалось создать предмет: " + error.message, "error");
      return;
    }

    foldersDb.push(newSubject);
    lastFoldersSyncCache = JSON.stringify(foldersDb);
    closeCreateSubjectModal();
    selectSubject(newSubject.id);
    showToast(`Предмет «${name}» успешно создан!`, "success");
  }

  function openRenameSubjectModal(id) {
    const folder = foldersDb.find(f => f.id === id);
    if (!folder) return;
    const modal = document.getElementById("renameSubjectModal");
    const input = document.getElementById("renameSubjectInput");
    const idHolder = document.getElementById("renameSubjectId");
    if (!modal || !input || !idHolder) return;

    idHolder.value = id;
    input.value = folder.name;
    modal.classList.remove("hidden");
    trapFocus(modal);
    setTimeout(() => input.focus(), 50);
    initIcons(modal);
  }

  function closeRenameSubjectModal() {
    releaseFocus();
    document.getElementById("renameSubjectModal")?.classList.add("hidden");
  }

  async function submitRenameSubject() {
    if (!isUnlocked || currentDeviceRole !== "master") return;
    const id = document.getElementById("renameSubjectId")?.value;
    const input = document.getElementById("renameSubjectInput");
    const newName = (input ? input.value : "").trim();
    
    if (!newName) {
      showToast("Название предмета не может быть пустым", "error");
      input?.focus();
      return;
    }

    if (newName.length > 60) {
      showToast("Название предмета не должно превышать 60 символов", "error");
      input?.focus();
      return;
    }

    const folder = foldersDb.find(f => f.id === id);
    if (folder) {
      const { error } = await getSupabase().from("subjects").update({ name: newName }).eq("id", id);
      if (error) {
        showToast("Не удалось переименовать предмет: " + error.message, "error");
        return;
      }
      folder.name = newName;
      lastFoldersSyncCache = JSON.stringify(foldersDb);
      closeRenameSubjectModal();
      updateHeaderBreadcrumbs();
      renderSubjectsNav();
      showToast(`Предмет переименован в «${newName}»`, "success");
    }
  }

  async function deleteSubject(id) {
    if (!isUnlocked || currentDeviceRole !== "master") return;
    const folder = foldersDb.find(f => f.id === id);
    if (!folder) return;

    const count = filesDb.filter(f => f.folderId === id).length;
    let confirmMsg = `Вы действительно хотите удалить предмет «${folder.name}»?`;
    if (count > 0) {
      confirmMsg += `\n\nВнимание: Все находящиеся в нём файлы (${count} шт.) также будут безвозвратно удалены из облака!`;
    }

    const confirmed = await customConfirm({
      title: "Удаление предмета",
      message: confirmMsg,
      type: "warning",
      confirmText: "Удалить предмет",
      cancelText: "Отмена"
    });
    if (!confirmed) return;

    const subjectFiles = filesDb.filter(f => f.folderId === id);
    const keys = subjectFiles.map(f => f.storageKey).filter(Boolean);
    if (keys.length > 0) {
      const ok = await StorageService.remove(keys);
      if (!ok) {
        showToast("Предупреждение: некоторые файлы предмета не удалось удалить из бакета", "warning");
      }
    }

    const { error } = await getSupabase().from("subjects").delete().eq("id", id);
    if (error) {
      showToast("Не удалось удалить предмет: " + error.message, "error");
      return;
    }

    filesDb = filesDb.filter(f => f.folderId !== id);
    foldersDb = foldersDb.filter(f => f.id !== id);
    lastFoldersSyncCache = JSON.stringify(foldersDb);
    lastFilesSyncCache = JSON.stringify(filesDb);

    if (currentSubjectId === id) {
      selectSubject("ALL");
    } else {
      renderSubjectsNav();
      renderFiles();
    }

    showToast(`Предмет «${folder.name}» удалён`, "info");
  }

  function openCreateSubfolderModal(targetSubjectId = null) {
    const subjId = targetSubjectId || (currentSubjectId !== "ALL" ? currentSubjectId : null);
    if (!subjId) {
      showToast("Сначала выберите предмет, в котором хотите создать папку", "info");
      return;
    }
    const folder = foldersDb.find(f => f.id === subjId);
    if (!folder) return;

    createSubfolderTargetSubjId = subjId;
    const modal = document.getElementById("createSubfolderModal");
    const input = document.getElementById("newSubfolderNameInput");
    const parentNameEl = document.getElementById("createSubfolderParentName");
    if (!modal || !input) return;

    if (parentNameEl) {
      parentNameEl.innerText = `В предмете: «${folder.name}»`;
    }
    input.value = "";
    modal.classList.remove("hidden");
    trapFocus(modal);
    setTimeout(() => input.focus(), 50);
    initIcons(modal);
  }

  function closeCreateSubfolderModal() {
    releaseFocus();
    document.getElementById("createSubfolderModal")?.classList.add("hidden");
    createSubfolderTargetSubjId = null;
  }

  async function submitCreateSubfolder() {
    if (!isUnlocked || currentDeviceRole !== "master") return;
    const subjId = createSubfolderTargetSubjId || (currentSubjectId !== "ALL" ? currentSubjectId : null);
    const folder = foldersDb.find(f => f.id === subjId);
    if (!folder) return;

    const input = document.getElementById("newSubfolderNameInput");
    const name = (input ? input.value : "").trim();

    if (!name) {
      showToast("Введите название папки", "error");
      input?.focus();
      return;
    }

    if (name.length > 60) {
      showToast("Название папки не должно превышать 60 символов", "error");
      input?.focus();
      return;
    }

    folder.subfolders = folder.subfolders || [];
    const exists = folder.subfolders.some(s => s.name.toLowerCase() === name.toLowerCase());
    if (exists) {
      showToast(`Папка «${name}» уже существует в этом предмете`, "error");
      input?.focus();
      return;
    }

    const newSubfolder = {
      id: "sub_" + Date.now() + "_" + Math.random().toString(36).slice(2, 7),
      name: name,
      createdAt: new Date().toISOString()
    };

    const nextSubfolders = [...folder.subfolders, newSubfolder];
    const { error } = await getSupabase().from("subjects").update({ subfolders: nextSubfolders }).eq("id", folder.id);
    if (error) {
      showToast("Не удалось создать папку: " + error.message, "error");
      return;
    }

    folder.subfolders = nextSubfolders;
    lastFoldersSyncCache = JSON.stringify(foldersDb);
    closeCreateSubfolderModal();
    selectSubjectAndSubfolder(folder.id, newSubfolder.id);
    showToast(`Папка «${name}» успешно создана!`, "success");
  }

  let renameSubfolderTargetSubjId = null;

  function openRenameSubfolderModal(subId, subjId = null) {
    const targetSubjId = subjId || currentSubjectId;
    const folder = foldersDb.find(f => f.id === targetSubjId);
    if (!folder || !folder.subfolders) return;
    const sub = folder.subfolders.find(s => s.id === subId);
    if (!sub) return;

    const modal = document.getElementById("renameSubfolderModal");
    const input = document.getElementById("renameSubfolderInput");
    const idHolder = document.getElementById("renameSubfolderId");
    if (!modal || !input || !idHolder) return;

    renameSubfolderTargetSubjId = targetSubjId;
    idHolder.value = subId;
    input.value = sub.name;
    modal.classList.remove("hidden");
    trapFocus(modal);
    setTimeout(() => input.focus(), 50);
    initIcons(modal);
  }

  function closeRenameSubfolderModal() {
    releaseFocus();
    document.getElementById("renameSubfolderModal")?.classList.add("hidden");
    renameSubfolderTargetSubjId = null;
  }

  async function submitRenameSubfolder() {
    if (!isUnlocked || currentDeviceRole !== "master") return;
    const id = document.getElementById("renameSubfolderId")?.value;
    const input = document.getElementById("renameSubfolderInput");
    const newName = (input ? input.value : "").trim();

    if (!newName) {
      showToast("Название папки не может быть пустым", "error");
      input?.focus();
      return;
    }

    if (newName.length > 60) {
      showToast("Название папки не должно превышать 60 символов", "error");
      input?.focus();
      return;
    }

    const folder = foldersDb.find(f => f.id === (renameSubfolderTargetSubjId || currentSubjectId));
    if (!folder || !folder.subfolders) return;
    const sub = folder.subfolders.find(s => s.id === id);
    if (sub) {
      const nextSubfolders = folder.subfolders.map(s => s.id === id ? { ...s, name: newName } : s);
      const { error } = await getSupabase().from("subjects").update({ subfolders: nextSubfolders }).eq("id", folder.id);
      if (error) {
        showToast("Не удалось переименовать папку: " + error.message, "error");
        return;
      }
      folder.subfolders = nextSubfolders;
      lastFoldersSyncCache = JSON.stringify(foldersDb);
      closeRenameSubfolderModal();
      updateHeaderBreadcrumbs();
      renderSubjectsNav();
      renderFiles();
      showToast(`Папка переименована в «${newName}»`, "success");
    }
  }

  async function deleteSubfolder(subId, subjId = null) {
    if (!isUnlocked || currentDeviceRole !== "master") return;
    const targetSubjId = subjId || currentSubjectId;
    const folder = foldersDb.find(f => f.id === targetSubjId);
    if (!folder || !folder.subfolders) return;
    const sub = folder.subfolders.find(s => s.id === subId);
    if (!sub) return;

    const subFiles = filesDb.filter(f => f.folderId === targetSubjId && f.subfolderId === subId);
    const count = subFiles.length;

    let confirmMsg = `Вы действительно хотите удалить папку «${sub.name}»?`;
    if (count > 0) {
      confirmMsg += `\n\nВнимание: Все находящиеся в ней файлы (${count} шт.) также будут безвозвратно удалены из облака!`;
    }

    const confirmed = await customConfirm({
      title: "Удаление папки",
      message: confirmMsg,
      type: "warning",
      confirmText: "Удалить папку",
      cancelText: "Отмена"
    });
    if (!confirmed) return;

    if (count > 0) {
      const keys = subFiles.map(f => f.storageKey).filter(Boolean);
      if (keys.length > 0) {
        await StorageService.remove(keys);
      }
      const ids = subFiles.map(f => f.id);
      const { error: delFilesErr } = await getSupabase().from("files_index").delete().in("id", ids);
      if (delFilesErr) {
        showToast("Не удалось удалить записи файлов папки: " + delFilesErr.message, "error");
        return;
      }
      filesDb = filesDb.filter(f => !(f.folderId === targetSubjId && f.subfolderId === subId));
      lastFilesSyncCache = JSON.stringify(filesDb);
    }

    const nextSubfolders = folder.subfolders.filter(s => s.id !== subId);
    const { error: updErr } = await getSupabase().from("subjects").update({ subfolders: nextSubfolders }).eq("id", folder.id);
    if (updErr) {
      showToast("Не удалось удалить папку: " + updErr.message, "error");
      return;
    }

    folder.subfolders = nextSubfolders;
    lastFoldersSyncCache = JSON.stringify(foldersDb);

    if (currentSubfolderId === subId) {
      selectSubfolder(null);
    } else {
      renderSubjectsNav();
      renderFiles();
    }

    showToast(`Папка «${sub.name}» удалена`, "info");
  }

  function openMoveFileModal(fileId) {
    const file = filesDb.find(f => f.id === fileId);
    if (!file) return;

    const modal = document.getElementById("moveFileModal");
    const fileNameDisplay = document.getElementById("moveFileNameDisplay");
    const targetIdInput = document.getElementById("moveFileTargetFileId");
    const listContainer = document.getElementById("moveFileDestinationsList");
    if (!modal || !listContainer) return;

    targetIdInput.value = fileId;
    fileNameDisplay.innerText = file.name;

    let html = "";
    foldersDb.forEach((folder) => {
      const isSubject = file.folderId === folder.id;
      const isRoot = isSubject && (!file.subfolderId || file.subfolderId === null);
      const folderSafeId = escapeHtml(folder.id);

      html += `
        <div class="p-2.5 rounded-md bg-[#161616] border border-[#262626] space-y-1.5">
          <label class="flex items-center space-x-2.5 cursor-pointer">
            <input type="radio" name="moveTargetRadio" value="${folderSafeId}:ROOT" ${isRoot ? 'checked' : ''} class="text-[#ef4444] focus:ring-0">
            <i data-lucide="folder" class="w-4 h-4 text-amber-500/80" aria-hidden="true"></i>
            <span class="text-xs font-bold text-white truncate">${escapeHtml(folder.name)} (Корень)</span>
          </label>
      `;

      if (folder.subfolders && folder.subfolders.length > 0) {
        html += `<div class="ml-6 space-y-1 border-l border-[#262626] pl-2.5">`;
        folder.subfolders.forEach(sub => {
          const isSub = isSubject && file.subfolderId === sub.id;
          html += `
            <label class="flex items-center space-x-2.5 cursor-pointer py-1 text-[#a3a3a3] hover:text-white transition-colors">
              <input type="radio" name="moveTargetRadio" value="${folderSafeId}:${escapeHtml(sub.id)}" ${isSub ? 'checked' : ''} class="text-[#ef4444] focus:ring-0">
              <i data-lucide="corner-down-right" class="w-3.5 h-3.5 text-[#ef4444]" aria-hidden="true"></i>
              <span class="text-xs truncate">${escapeHtml(sub.name)}</span>
            </label>
          `;
        });
        html += `</div>`;
      }

      html += `</div>`;
    });

    listContainer.innerHTML = html;
    modal.classList.remove("hidden");
    trapFocus(modal);
    initIcons(modal);
  }

  function closeMoveFileModal() {
    releaseFocus();
    document.getElementById("moveFileModal")?.classList.add("hidden");
  }

  async function submitMoveFile() {
    if (!isUnlocked || currentDeviceRole !== "master") return;
    const fileId = document.getElementById("moveFileTargetFileId")?.value;
    const radios = document.getElementsByName("moveTargetRadio");
    let selectedVal = null;
    for (const r of radios) {
      if (r.checked) {
        selectedVal = r.value;
        break;
      }
    }

    if (!fileId || !selectedVal) {
      closeMoveFileModal();
      return;
    }

    const [targetFolderId, targetSubId] = selectedVal.split(":");
    const finalSubId = targetSubId === "ROOT" ? null : targetSubId;

    const file = filesDb.find(f => f.id === fileId);
    if (file) {
      const { error } = await getSupabase()
        .from("files_index")
        .update({ folder_id: targetFolderId, subfolder_id: finalSubId })
        .eq("id", fileId);
      if (error) {
        showToast("Не удалось переместить файл: " + error.message, "error");
        return;
      }
      file.folderId = targetFolderId;
      file.subfolderId = finalSubId;
      lastFilesSyncCache = JSON.stringify(filesDb);
      closeMoveFileModal();
      renderSubjectsNav();
      renderFiles();
      showToast(`Файл «${file.name}» перемещён!`, "success");
    }
  }

  async function syncFilesFromCloud() {
    try {
      const { data, error } = await getSupabase()
        .from("files_index")
        .select("*")
        .order("created_at", { ascending: false });

      if (error) {
        console.warn("syncFilesFromCloud error:", error);
        return false;
      }

      const mapped = (Array.isArray(data) ? data : [])
        .filter(f => f && typeof f.id === "string" && typeof f.name === "string")
        .map(f => ({
          id: String(f.id),
          name: String(f.name),
          folderId: String(f.folder_id || ""),
          subfolderId: f.subfolder_id ? String(f.subfolder_id) : null,
          size: Number(f.size_bytes) || 0,
          sizeText: String(f.size_text || ""),
          storageKey: typeof f.storage_key === "string" ? f.storage_key : "",
          uploadedAt: String(f.uploaded_at || "")
        }));

      const dataStr = JSON.stringify(mapped);
      if (dataStr === lastFilesSyncCache) {
        return false;
      }
      lastFilesSyncCache = dataStr;
      filesDb = mapped;
      return true;
    } catch (e) {
      console.warn("syncFilesFromCloud exception:", e);
      return false;
    }
  }

  const debouncedRenderFiles = debounce(() => {
    renderFiles();
  }, 180);

  function handleSearchInput(e) {
    searchQuery = (e.target.value || "").trim().toLowerCase();
    
    const mobileInput = document.getElementById("mobileFileSearchInput");
    if (mobileInput && mobileInput.value !== e.target.value) {
      mobileInput.value = e.target.value;
    }

    const clearBtn = document.getElementById("clearSearchBtn");
    if (clearBtn) {
      if (searchQuery) clearBtn.classList.remove("hidden");
      else clearBtn.classList.add("hidden");
    }
    debouncedRenderFiles();
  }

  function handleMobileSearchInput(e) {
    searchQuery = (e.target.value || "").trim().toLowerCase();

    const desktopInput = document.getElementById("fileSearchInput");
    if (desktopInput && desktopInput.value !== e.target.value) {
      desktopInput.value = e.target.value;
    }

    const clearMobileBtn = document.getElementById("clearMobileSearchBtn");
    if (clearMobileBtn) {
      if (searchQuery) clearMobileBtn.classList.remove("hidden");
      else clearMobileBtn.classList.add("hidden");
    }
    debouncedRenderFiles();
  }

  function toggleMobileSearch() {
    const container = document.getElementById("mobileSearchContainer");
    const input = document.getElementById("mobileFileSearchInput");
    if (!container) return;

    const isHidden = container.classList.contains("hidden");
    if (isHidden) {
      container.classList.remove("hidden");
      setTimeout(() => input?.focus(), 50);
    } else {
      container.classList.add("hidden");
    }
  }

  function clearSearch() {
    const input = document.getElementById("fileSearchInput");
    const mobileInput = document.getElementById("mobileFileSearchInput");
    if (input) input.value = "";
    if (mobileInput) mobileInput.value = "";
    searchQuery = "";
    document.getElementById("clearSearchBtn")?.classList.add("hidden");
    document.getElementById("clearMobileSearchBtn")?.classList.add("hidden");
    renderFiles();
  }

  function clearMobileSearch() {
    clearSearch();
  }

  function switchViewMode(mode) {
    viewMode = mode;
    localStorage.setItem("disk_view_mode", mode);

    const btnGrid = document.getElementById("viewBtnGrid");
    const btnList = document.getElementById("viewBtnList");

    if (mode === "grid") {
      if (btnGrid) btnGrid.className = "h-7 w-7 flex items-center justify-center rounded text-[#f87171] bg-[#222222] transition-colors";
      if (btnList) btnList.className = "h-7 w-7 flex items-center justify-center rounded text-[#a3a3a3] hover:text-white transition-colors ml-0.5";
    } else {
      if (btnList) btnList.className = "h-7 w-7 flex items-center justify-center rounded text-[#f87171] bg-[#222222] transition-colors ml-0.5";
      if (btnGrid) btnGrid.className = "h-7 w-7 flex items-center justify-center rounded text-[#a3a3a3] hover:text-white transition-colors";
    }

    renderFiles();
  }

  function changeSortMode(mode) {
    currentSortMode = mode || "date_desc";
    localStorage.setItem("disk_sort_mode", currentSortMode);
    renderFiles();
  }

  function sortFileList(list) {
    return [...list].sort((a, b) => {
      if (currentSortMode === "name_asc") {
        return a.name.localeCompare(b.name, "ru", { numeric: true, sensitivity: "base" });
      }
      if (currentSortMode === "name_desc") {
        return b.name.localeCompare(a.name, "ru", { numeric: true, sensitivity: "base" });
      }
      if (currentSortMode === "size_desc") {
        return (b.size || 0) - (a.size || 0);
      }
      if (currentSortMode === "size_asc") {
        return (a.size || 0) - (b.size || 0);
      }
      if (currentSortMode === "date_asc") {
        return (a.id || "").localeCompare(b.id || "");
      }

      return (b.id || "").localeCompare(a.id || "");
    });
  }

  function renderSubfolderCard(folder, sub) {
    const subFiles = filesDb.filter(f => f.folderId === folder.id && f.subfolderId === sub.id);
    const safeSubId = escapeHtml(sub.id);
    const safeFolderId = escapeHtml(folder.id);

    return `
      <div 
        role="button"
        tabindex="0"
        data-action="select-subject-subfolder"
        data-subject-id="${safeFolderId}"
        data-subfolder-id="${safeSubId}"
        class="vault-card rounded-md p-3.5 flex items-center justify-between cursor-pointer group transition-colors select-none hover:border-[#850000]/60"
      >
        <div class="flex items-center space-x-3 min-w-0 flex-1 pointer-events-none">
          <div class="w-10 h-10 rounded-lg bg-white/5 border border-white/10 flex items-center justify-center flex-shrink-0 text-amber-400 group-hover:text-[#ef4444] group-hover:bg-[#850000]/20 group-hover:border-[#850000]/40 transition-colors">
            <i data-lucide="folder" class="w-5 h-5" aria-hidden="true"></i>
          </div>
          <div class="min-w-0 flex-1">
            <h4 class="text-xs font-bold text-white truncate group-hover:text-[#f87171] transition-colors">${escapeHtml(sub.name)}</h4>
            <p class="text-[10px] text-[#a3a3a3] mt-0.5 truncate">${formatFilesCount(subFiles.length)} • ${formatFolderSize(subFiles)}</p>
          </div>
        </div>

        ${currentDeviceRole === "master" ? `
        <div class="flex items-center space-x-0.5 ml-2 flex-shrink-0 opacity-80 group-hover:opacity-100 transition-opacity">
          <button 
            type="button"
            data-action="open-rename-subfolder"
            data-subject-id="${safeFolderId}"
            data-subfolder-id="${safeSubId}"
            title="Переименовать папку"
            aria-label="Переименовать папку ${escapeHtml(sub.name)}"
            class="w-7 h-7 flex items-center justify-center text-[#a3a3a3] hover:text-[#f87171] hover:bg-[#850000]/15 rounded-lg transition-colors"
          >
            <i data-lucide="edit-2" class="w-3.5 h-3.5" aria-hidden="true"></i>
          </button>
          <button 
            type="button"
            data-action="delete-subfolder"
            data-subject-id="${safeFolderId}"
            data-subfolder-id="${safeSubId}"
            title="Удалить папку"
            aria-label="Удалить папку ${escapeHtml(sub.name)}"
            class="w-7 h-7 flex items-center justify-center text-[#a3a3a3] hover:text-rose-400 hover:bg-rose-500/15 rounded-lg transition-colors"
          >
            <i data-lucide="trash-2" class="w-3.5 h-3.5" aria-hidden="true"></i>
          </button>
        </div>` : ""}
      </div>
    `;
  }

  function renderFiles() {
    const container = document.getElementById("filesContainer");
    if (!container) return;

    updateStorageMetrics();

    const sortSelect = document.getElementById("fileSortSelect");
    if (sortSelect && sortSelect.value !== currentSortMode) {
      sortSelect.value = currentSortMode;
    }

    if (currentSubjectId !== "ALL" && currentSubfolderId) {
      const folder = foldersDb.find(f => f.id === currentSubjectId);
      const sub = folder?.subfolders?.find(s => s.id === currentSubfolderId);

      if (!folder || !sub) {
        currentSubfolderId = null;
        renderFiles();
        return;
      }

      let subFiles = filesDb.filter(f => f.folderId === currentSubjectId && f.subfolderId === currentSubfolderId);
      if (searchQuery) {
        subFiles = subFiles.filter(f => f.name.toLowerCase().includes(searchQuery));
      }
      subFiles = sortFileList(subFiles);

      const safeSubId = escapeHtml(sub.id);
      const safeFolderId = escapeHtml(folder.id);

      let html = `
        <!-- Subfolder Back Navigation Pill -->
        <div class="flex items-center justify-between bg-[#141414] border border-[#242424] rounded-md px-3.5 py-2.5 mb-4 ">
          <button 
            type="button"
            data-action="select-subfolder"
            data-subfolder-id=""
            class="inline-flex items-center space-x-2 text-xs font-bold text-[#cccccc] hover:text-[#f87171] transition-colors"
          >
            <i data-lucide="arrow-left" class="w-4 h-4 text-[#ef4444]" aria-hidden="true"></i>
            <span>Назад к предмету «${escapeHtml(folder.name)}»</span>
          </button>
          
          ${currentDeviceRole === "master" ? `
          <div class="flex items-center space-x-1.5">
            <button 
              type="button"
              data-action="open-rename-subfolder"
              data-subject-id="${safeFolderId}"
              data-subfolder-id="${safeSubId}"
              class="inline-flex items-center space-x-1 px-2.5 py-1 text-xs text-[#a3a3a3] hover:text-white bg-[#1a1a1a] hover:bg-[#222222] rounded-lg border border-[#2a2a2a] transition-colors"
              title="Переименовать эту папку"
            >
              <i data-lucide="edit-2" class="w-3.5 h-3.5" aria-hidden="true"></i>
              <span class="hidden sm:inline">Переименовать</span>
            </button>
            <button 
              type="button"
              data-action="delete-subfolder"
              data-subject-id="${safeFolderId}"
              data-subfolder-id="${safeSubId}"
              class="inline-flex items-center space-x-1 px-2.5 py-1 text-xs text-rose-400 hover:text-white bg-rose-500/10 hover:bg-rose-500/30 rounded-lg border border-rose-500/20 transition-colors"
              title="Удалить эту папку"
            >
              <i data-lucide="trash-2" class="w-3.5 h-3.5" aria-hidden="true"></i>
              <span class="hidden sm:inline">Удалить папку</span>
            </button>
          </div>` : ""}
        </div>
      `;

      if (subFiles.length === 0) {
        html += `
          <div class="py-14 px-4 text-center border-2 border-dashed border-[#222222] rounded-lg bg-[#101010]/60">
            <div class="w-14 h-14 mx-auto rounded-lg bg-[#161616] border border-[#242424] text-[#a3a3a3] flex items-center justify-center mb-3">
              <i data-lucide="folder-open" class="w-7 h-7 text-amber-500" aria-hidden="true"></i>
            </div>
            <h3 class="text-sm font-bold text-white font-semibold">Папка «${escapeHtml(sub.name)}» пуста</h3>
            <p class="text-xs text-[#a3a3a3] mt-1 max-w-sm mx-auto leading-relaxed">
              ${searchQuery ? 'Ничего не найдено по вашему запросу.' : `В этой папке пока нет файлов. Нажмите «Загрузить» или просто перетащите файлы сюда.`}
            </p>
            ${!searchQuery ? `
              <button 
                type="button"
                data-action="trigger-upload"
                class="mt-4 px-4 py-2.5 btn-tactile-primary text-black rounded-md text-xs font-bold font-semibold inline-flex items-center space-x-1.5"
              >
                <i data-lucide="upload" class="w-3.5 h-3.5" aria-hidden="true"></i>
                <span>Загрузить файлы в «${escapeHtml(sub.name)}»</span>
              </button>
            ` : ''}
          </div>
        `;
      } else {
        if (viewMode === "grid") {
          html += `
            <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-5 gap-3.5">
              ${subFiles.map(file => renderFileCard(file)).join("")}
            </div>
          `;
        } else {
          html += `
            <div class="bg-[#121212] border border-[#222222] rounded-md overflow-hidden divide-y divide-[#1e1e1e]">
              ${subFiles.map(file => renderFileRow(file)).join("")}
            </div>
          `;
        }
      }

      container.innerHTML = html;
      initIcons(container);
      return;
    }

    if (currentSubjectId !== "ALL") {
      const folder = foldersDb.find(f => f.id === currentSubjectId);
      const subfolders = (folder && folder.subfolders) || [];

      if (searchQuery) {
        let searchedFiles = filesDb.filter(f => f.folderId === currentSubjectId && f.name.toLowerCase().includes(searchQuery));
        searchedFiles = sortFileList(searchedFiles);

        if (searchedFiles.length === 0) {
          container.innerHTML = `
            <div class="py-14 px-4 text-center border-2 border-dashed border-[#222222] rounded-lg bg-[#101010]/60">
              <div class="w-14 h-14 mx-auto rounded-lg bg-[#161616] border border-[#242424] text-[#a3a3a3] flex items-center justify-center mb-3">
                <i data-lucide="search" class="w-7 h-7 text-[#f87171]" aria-hidden="true"></i>
              </div>
              <h3 class="text-sm font-bold text-white font-semibold">Ничего не найдено</h3>
              <p class="text-xs text-[#a3a3a3] mt-1 max-w-sm mx-auto">
                По запросу «${escapeHtml(searchQuery)}» в предмете «${escapeHtml(folder ? folder.name : '')}» файлов не найдено.
              </p>
            </div>
          `;
          initIcons(container);
          return;
        }

        container.innerHTML = viewMode === "grid"
          ? `<div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-5 gap-3.5">${searchedFiles.map(file => renderFileCard(file)).join("")}</div>`
          : `<div class="bg-[#121212] border border-[#222222] rounded-md overflow-hidden divide-y divide-[#1e1e1e]">${searchedFiles.map(file => renderFileRow(file)).join("")}</div>`;
        initIcons(container);
        return;
      }

      const rootFiles = sortFileList(filesDb.filter(f => f.folderId === currentSubjectId && (!f.subfolderId || f.subfolderId === null)));
      const hasSubfolders = subfolders.length > 0;
      const hasRootFiles = rootFiles.length > 0;

      if (!hasSubfolders && !hasRootFiles) {
        container.innerHTML = `
          <div class="py-16 px-4 text-center border-2 border-dashed border-[#222222] rounded-lg bg-[#101010]/60">
            <div class="w-16 h-16 mx-auto rounded-lg bg-[#161616] border border-[#242424] text-[#a3a3a3] flex items-center justify-center mb-4">
              <i data-lucide="folder-open" class="w-8 h-8 text-[#f87171]" aria-hidden="true"></i>
            </div>
            <h3 class="text-sm font-bold text-white font-semibold">Предмет пока пуст</h3>
            <p class="text-xs text-[#a3a3a3] mt-1 max-w-sm mx-auto leading-relaxed">
              Создайте подпапку (например, «1 практическая») или сразу загрузите материалы.
            </p>
            <div class="mt-4 flex items-center justify-center gap-2.5 flex-wrap">
              ${currentDeviceRole === "master" ? `
              <button 
                type="button"
                data-action="open-create-subfolder"
                class="px-4 py-2.5 btn-tactile-primary text-black rounded-md text-xs font-bold font-semibold inline-flex items-center space-x-1.5"
              >
                <i data-lucide="folder-plus" class="w-3.5 h-3.5" aria-hidden="true"></i>
                <span>Создать папку</span>
              </button>` : ""}
              <button 
                type="button"
                data-action="trigger-upload"
                class="px-4 py-2.5 btn-tactile-secondary text-[#cccccc] hover:text-white rounded-md text-xs font-bold font-semibold inline-flex items-center space-x-1.5"
              >
                <i data-lucide="upload" class="w-3.5 h-3.5" aria-hidden="true"></i>
                <span>Загрузить файл</span>
              </button>
            </div>
          </div>
        `;
        initIcons(container);
        return;
      }

      let html = "";

      if (hasSubfolders) {
        html += `
          <div class="mb-6">
            <div class="flex items-center justify-between mb-3">
              <div class="flex items-center space-x-2">
                <i data-lucide="folder-tree" class="w-4 h-4 text-amber-500" aria-hidden="true"></i>
                <h3 class="text-xs font-bold text-white font-semibold">Подпапки</h3>
                <span class="px-2 py-0.5 rounded text-[11px] font-mono text-[#a3a3a3] bg-[#161616] border border-[#262626]">${subfolders.length}</span>
              </div>
              ${currentDeviceRole === "master" ? `
              <button 
                type="button"
                data-action="open-create-subfolder"
                class="inline-flex items-center space-x-1 px-2.5 py-1 text-xs font-bold text-[#f87171] hover:text-white bg-[#850000]/15 hover:bg-[#970000] rounded-lg border border-[#850000]/30 transition-colors"
              >
                <i data-lucide="folder-plus" class="w-3.5 h-3.5" aria-hidden="true"></i>
                <span>Создать папку</span>
              </button>` : ""}
            </div>
            <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3">
              ${subfolders.map(sub => renderSubfolderCard(folder, sub)).join("")}
            </div>
          </div>
        `;
      }

      if (hasRootFiles) {
        html += `
          <div>
            <div class="flex items-center justify-between mb-3 ${hasSubfolders ? 'pt-4 border-t border-[#1e1e1e]' : ''}">
              <div class="flex items-center space-x-2">
                <i data-lucide="files" class="w-4 h-4 text-[#a3a3a3]" aria-hidden="true"></i>
                <h3 class="text-xs font-bold text-white font-semibold">${hasSubfolders ? 'Файлы без подпапки' : 'Файлы предмета'}</h3>
                <span class="px-2 py-0.5 rounded text-[11px] font-mono text-[#a3a3a3] bg-[#161616] border border-[#262626]">${rootFiles.length}</span>
              </div>
            </div>
            ${viewMode === "grid" 
              ? `<div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-5 gap-3.5">${rootFiles.map(file => renderFileCard(file)).join("")}</div>`
              : `<div class="bg-[#121212] border border-[#222222] rounded-md overflow-hidden divide-y divide-[#1e1e1e]">${rootFiles.map(file => renderFileRow(file)).join("")}</div>`
            }
          </div>
        `;
      } else if (hasSubfolders) {
        html += `
          <div class="p-5 text-center border border-dashed border-[#242424] rounded-md bg-[#121212]/50 mt-2">
            <p class="text-xs text-[#a3a3a3]">В корне предмета нет отдельных файлов , все материалы распределены по папкам выше.</p>
            <button type="button" data-action="trigger-upload" class="mt-2.5 px-3.5 py-1.5 btn-tactile-secondary text-xs text-[#cccccc] hover:text-white rounded-lg inline-flex items-center space-x-1.5 font-medium">
              <i data-lucide="upload" class="w-3.5 h-3.5" aria-hidden="true"></i>
              <span>Загрузить файл в корень</span>
            </button>
          </div>
        `;
      }

      container.innerHTML = html;
      initIcons(container);
      return;
    }

    let filtered = [...filesDb];
    if (searchQuery) {
      filtered = filtered.filter(f => f.name.toLowerCase().includes(searchQuery));
    }
    filtered = sortFileList(filtered);

    if (filtered.length === 0) {
      container.innerHTML = `
        <div class="py-16 px-4 text-center border-2 border-dashed border-[#222222] rounded-lg bg-[#101010]/60">
          <div class="w-16 h-16 mx-auto rounded-lg bg-[#161616] border border-[#242424] text-[#a3a3a3] flex items-center justify-center mb-4">
            <i data-lucide="folder-open" class="w-8 h-8 text-[#f87171]" aria-hidden="true"></i>
          </div>
          <h3 class="text-sm font-bold text-white font-semibold">Файлов пока нет</h3>
          <p class="text-xs text-[#a3a3a3] mt-1 max-w-sm mx-auto leading-relaxed">
            ${searchQuery ? 'Ничего не найдено по вашему поисковому запросу.' : 'Здесь пока пусто. Нажмите кнопку «Загрузить» или просто перетащите файлы на диск.'}
          </p>
          ${!searchQuery ? `
            <button 
              type="button"
              data-action="trigger-upload"
              class="mt-4 px-4 py-2.5 btn-tactile-primary text-black rounded-md text-xs font-bold font-semibold inline-flex items-center space-x-1.5"
            >
              <i data-lucide="upload" class="w-3.5 h-3.5" aria-hidden="true"></i>
              <span>Загрузить первый файл</span>
            </button>
          ` : ''}
        </div>
      `;
      initIcons(container);
      return;
    }

    if (viewMode === "grid") {
      container.innerHTML = `
        <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-5 gap-3.5">
          ${filtered.map(file => renderFileCard(file)).join("")}
        </div>
      `;
    } else {
      container.innerHTML = `
        <div class="bg-[#121212] border border-[#222222] rounded-md overflow-hidden divide-y divide-[#1e1e1e]">
          ${filtered.map(file => renderFileRow(file)).join("")}
        </div>
      `;
    }

    initIcons(container);
  }

  function getFileMeta(fileName) {
    const ext = (fileName.split('.').pop() || '').toLowerCase();
    
    if (['doc', 'docx'].includes(ext)) {
      return { type: 'DOC', cls: 'doc', badge: 'bg-blue-500/10 text-blue-400 border-blue-500/30', icon: 'file-text' };
    }
    if (['pdf'].includes(ext)) {
      return { type: 'PDF', cls: 'pdf', badge: 'bg-rose-500/10 text-rose-400 border-rose-500/30', icon: 'file-text' };
    }
    if (['psd'].includes(ext)) {
      return { type: 'PSD', cls: 'psd', badge: 'bg-sky-500/10 text-sky-400 border-sky-500/30', icon: 'image' };
    }
    if (['xls', 'xlsx', 'csv'].includes(ext)) {
      return { type: 'XLS', cls: 'table', badge: 'bg-emerald-500/10 text-emerald-400 border-emerald-500/30', icon: 'table' };
    }
    if (['ppt', 'pptx'].includes(ext)) {
      return { type: 'PPT', cls: 'presentation', badge: 'bg-amber-500/10 text-amber-400 border-amber-500/30', icon: 'presentation' };
    }
    if (['zip', 'rar', '7z', 'tar', 'gz'].includes(ext)) {
      return { type: 'ZIP', cls: 'zip', badge: 'bg-yellow-500/10 text-yellow-400 border-yellow-500/30', icon: 'archive' };
    }
    if (['png', 'jpg', 'jpeg', 'webp', 'gif', 'svg'].includes(ext)) {
      return { type: 'IMG', cls: 'img', badge: 'bg-emerald-500/10 text-emerald-400 border-emerald-500/30', icon: 'image' };
    }
    if (['mp3', 'wav', 'ogg', 'm4a', 'flac', 'aac'].includes(ext)) {
      return { type: 'AUDIO', cls: 'audio', badge: 'bg-amber-500/10 text-amber-400 border-amber-500/30', icon: 'headphones' };
    }
    if (['mp4', 'mov', 'webm', 'mkv', 'avi'].includes(ext)) {
      return { type: 'VIDEO', cls: 'video', badge: 'bg-pink-500/10 text-pink-400 border-pink-500/30', icon: 'video' };
    }
    if (['py', 'js', 'html', 'css', 'cs', 'cpp', 'java', 'json', 'sql', 'md', 'ts'].includes(ext)) {
      return { type: 'CODE', cls: 'code', badge: 'bg-cyan-500/10 text-cyan-400 border-cyan-500/30', icon: 'code' };
    }
    return { type: 'FILE', cls: 'file', badge: 'bg-[#181818] text-[#cccccc] border-[#292929]', icon: 'file' };
  }

  function renderFileCard(file) {
    const meta = getFileMeta(file.name);
    const folder = foldersDb.find(f => f.id === file.folderId);
    const subjectName = folder ? folder.name : "Общие";
    const sub = file.subfolderId && folder?.subfolders ? folder.subfolders.find(s => s.id === file.subfolderId) : null;
    const subfolderName = sub ? sub.name : "";
    const safeId = escapeHtml(file.id);

    const isMaster = currentDeviceRole === "master";
    return `
      <div class="file-card group" role="button" tabindex="0" data-action="open-preview" data-file-id="${safeId}">
        <div class="file-card-actions">
          <button type="button" data-action="open-preview" data-file-id="${safeId}" title="Предпросмотр"><i data-lucide="eye" style="width:12px;height:12px"></i></button>
          ${isMaster ? `<button type="button" data-action="open-move-file" data-file-id="${safeId}" title="Переместить"><i data-lucide="folder-input" style="width:12px;height:12px"></i></button>` : ""}
          <button type="button" data-action="download-file" data-file-id="${safeId}" title="Скачать"><i data-lucide="download" style="width:12px;height:12px"></i></button>
          ${isMaster ? `<button type="button" class="danger" data-action="delete-file" data-file-id="${safeId}" title="Удалить"><i data-lucide="trash-2" style="width:12px;height:12px"></i></button>` : ""}
        </div>
        <div class="file-card-icon ${meta.cls || 'doc'}">${meta.type}</div>
        <div class="file-card-name" title="${escapeHtml(file.name)}">${escapeHtml(file.name)}</div>
        <div class="file-card-meta">
          <span><i data-lucide="hard-drive" style="width:11px;height:11px"></i> ${escapeHtml(file.sizeText || '0 КБ')}</span>
          <span><i data-lucide="calendar" style="width:11px;height:11px"></i> ${escapeHtml(file.uploadedAt || '')}</span>
        </div>
        <div class="text-[10px] text-[var(--text-3)] truncate mt-1">
          <i data-lucide="folder" class="w-3 h-3 inline-block mr-1 opacity-60"></i>${escapeHtml(subjectName)}${subfolderName ? ' › ' + escapeHtml(subfolderName) : ''}
        </div>
      </div>
    `;
  }

  function renderFileRow(file) {
    const meta = getFileMeta(file.name);
    const folder = foldersDb.find(f => f.id === file.folderId);
    const subjectName = folder ? folder.name : "Общие";
    const sub = file.subfolderId && folder?.subfolders ? folder.subfolders.find(s => s.id === file.subfolderId) : null;
    const subfolderName = sub ? sub.name : "";
    const safeId = escapeHtml(file.id);

    return `
      <div class="p-3 flex items-center justify-between hover:bg-[var(--bg-hover)] transition-colors text-xs gap-3 border-b border-[var(--border)] cursor-pointer" role="button" tabindex="0" data-action="open-preview" data-file-id="${safeId}">
        <div class="flex items-center space-x-3 min-w-0 flex-1">
          <div class="file-card-icon ${meta.cls || 'doc'} !w-8 !h-8 !text-[10px] !mb-0 flex-shrink-0">${meta.type}</div>
          <div class="min-w-0 flex-1">
            <h3 class="font-medium text-[var(--text-1)] truncate cursor-pointer hover:text-[var(--accent)] transition-colors" title="${escapeHtml(file.name)}">
              ${escapeHtml(file.name)}
            </h3>
            <p class="text-[10px] text-[var(--text-3)] mt-0.5 truncate flex items-center space-x-1">
              <i data-lucide="folder" class="w-3 h-3 opacity-60 flex-shrink-0"></i>
              <span class="truncate">${escapeHtml(subjectName)}${subfolderName ? ' › ' + escapeHtml(subfolderName) : ''}</span>
            </p>
          </div>
        </div>

        <div class="flex items-center space-x-3 flex-shrink-0 text-[var(--text-3)]">
          <span class="font-mono text-[11px]">${escapeHtml(file.sizeText || '')}</span>
          <span class="text-[11px] hidden sm:inline">${escapeHtml(file.uploadedAt || '')}</span>
          
          <div class="flex items-center space-x-1">
            <button type="button" data-action="open-preview" data-file-id="${safeId}" title="Предпросмотр" class="nav-action-btn">
              <i data-lucide="eye" style="width:13px;height:13px"></i>
            </button>
            ${currentDeviceRole === "master" ? `
            <button type="button" data-action="open-move-file" data-file-id="${safeId}" title="Переместить" class="nav-action-btn">
              <i data-lucide="folder-input" style="width:13px;height:13px"></i>
            </button>` : ""}
            <button type="button" data-action="download-file" data-file-id="${safeId}" title="Скачать" class="nav-action-btn">
              <i data-lucide="download" style="width:13px;height:13px"></i>
            </button>
            ${currentDeviceRole === "master" ? `
            <button type="button" data-action="delete-file" data-file-id="${safeId}" title="Удалить" class="nav-action-btn danger">
              <i data-lucide="trash-2" style="width:13px;height:13px"></i>
            </button>` : ""}
          </div>
        </div>
      </div>
    `;
  }

  function formatFilesCount(count) {
    const n = Math.abs(count) % 100;
    const n1 = n % 10;
    let word = "файлов";
    if (n > 10 && n < 20) word = "файлов";
    else if (n1 > 1 && n1 < 5) word = "файла";
    else if (n1 === 1) word = "файл";
    return `${count} ${word}`;
  }

  function updateStorageMetrics() {
    const totalBytes = filesDb.reduce((acc, f) => acc + (f.size || 0), 0);
    const totalMb = (totalBytes / (1024 * 1024)).toFixed(1);
    const percent = Math.min(100, ((totalMb / MAX_STORAGE_MB) * 100)).toFixed(1);

    const usageText = document.getElementById("storageUsageText");
    const percentText = document.getElementById("storagePercentText");
    const progressBar = document.getElementById("storageProgressBar");
    const totalFilesText = document.getElementById("filesCountTotal");

    if (usageText) usageText.innerText = `${totalMb} МБ / 1 000 МБ`;
    if (percentText) percentText.innerText = `${percent}%`;
    if (progressBar) progressBar.style.width = `${percent}%`;
    if (totalFilesText) totalFilesText.innerText = formatFilesCount(filesDb.length);
  }

  function triggerFileInput() {
    document.getElementById("filePickerInput")?.click();
  }

  function setupDragAndDrop() {
    const dropZone = document.getElementById("dropZone");
    if (!dropZone) return;

    ['dragenter', 'dragover'].forEach(name => {
      dropZone.addEventListener(name, (e) => {
        e.preventDefault();
        e.stopPropagation();
        dropZone.classList.add("border-[#ef4444]", "bg-[#850000]/10");
      });
    });

    ['dragleave', 'drop'].forEach(name => {
      dropZone.addEventListener(name, (e) => {
        e.preventDefault();
        e.stopPropagation();
        dropZone.classList.remove("border-[#ef4444]", "bg-[#850000]/10");
      });
    });

    dropZone.addEventListener("drop", (e) => {
      const files = e.dataTransfer?.files;
      if (files && files.length > 0) {
        handleFilesForUpload(files);
      }
    });
  }

  function handleFileInputChange(e) {
    const files = e.target.files ? Array.from(e.target.files) : [];
    e.target.value = "";
    if (files.length > 0) {
      handleFilesForUpload(files);
    }
  }

  function handleFilesForUpload(fileList) {
    if (!fileList || fileList.length === 0) return;
    const files = Array.from(fileList);
    if (files.length === 0) return;

    if (currentSubjectId !== "ALL" && currentSubfolderId) {
      executeUploadFilesList(files, currentSubjectId, currentSubfolderId);
      return;
    }

    if (currentSubjectId !== "ALL") {
      const folder = foldersDb.find(f => f.id === currentSubjectId);
      if (folder && folder.subfolders && folder.subfolders.length > 0) {
        openSelectUploadSubjectModal(files, currentSubjectId);
        return;
      }
      executeUploadFilesList(files, currentSubjectId, null);
      return;
    }

    if (foldersDb.length > 0) {
      openSelectUploadSubjectModal(files, null);
    } else {
      const fallbackId = (foldersDb[0] && foldersDb[0].id) || "subj_applied_dev";
      executeUploadFilesList(files, fallbackId, null);
    }
  }

  function openSelectUploadSubjectModal(fileList, preselectedSubjectId = null) {
    pendingUploadFiles = Array.from(fileList);
    const modal = document.getElementById("selectUploadSubjectModal");
    const listContainer = document.getElementById("uploadSubjectOptionsList");
    if (!modal || !listContainer) {
      const targetId = preselectedSubjectId || (foldersDb[0] && foldersDb[0].id) || "subj_applied_dev";
      executeUploadFilesList(fileList, targetId, null);
      return;
    }

    let targetSubjects = foldersDb;
    if (preselectedSubjectId) {
      targetSubjects = foldersDb.filter(f => f.id === preselectedSubjectId);
    }

    let html = "";
    targetSubjects.forEach((folder, idx) => {
      const isDefault = idx === 0;
      const folderSafeId = escapeHtml(folder.id);

      html += `
        <div class="p-2.5 rounded-md bg-[#161616] border border-[#262626] space-y-1.5">
          <label class="flex items-center space-x-2.5 cursor-pointer">
            <input type="radio" name="uploadTargetRadio" value="${folderSafeId}:ROOT" ${isDefault ? 'checked' : ''} class="text-[#ef4444] focus:ring-0">
            <i data-lucide="folder" class="w-4 h-4 text-amber-500/80" aria-hidden="true"></i>
            <span class="text-xs font-bold text-white truncate">${escapeHtml(folder.name)} (Корень)</span>
          </label>
      `;

      if (folder.subfolders && folder.subfolders.length > 0) {
        html += `<div class="ml-6 space-y-1 border-l border-[#262626] pl-2.5">`;
        folder.subfolders.forEach(sub => {
          html += `
            <label class="flex items-center space-x-2.5 cursor-pointer py-1 text-[#a3a3a3] hover:text-white transition-colors">
              <input type="radio" name="uploadTargetRadio" value="${folderSafeId}:${escapeHtml(sub.id)}" class="text-[#ef4444] focus:ring-0">
              <i data-lucide="corner-down-right" class="w-3.5 h-3.5 text-[#ef4444]" aria-hidden="true"></i>
              <span class="text-xs truncate">${escapeHtml(sub.name)}</span>
            </label>
          `;
        });
        html += `</div>`;
      }

      html += `</div>`;
    });

    listContainer.innerHTML = html;
    modal.classList.remove("hidden");
    trapFocus(modal);
    initIcons(modal);
  }

  function closeSelectUploadSubjectModal() {
    releaseFocus();
    document.getElementById("selectUploadSubjectModal")?.classList.add("hidden");
    pendingUploadFiles = null;
  }

  function confirmUploadWithSelectedSubject() {
    const radios = document.getElementsByName("uploadTargetRadio");
    let selectedVal = null;
    for (const r of radios) {
      if (r.checked) {
        selectedVal = r.value;
        break;
      }
    }

    if (!selectedVal && foldersDb.length > 0) {
      selectedVal = `${foldersDb[0].id}:ROOT`;
    }

    const files = pendingUploadFiles ? Array.from(pendingUploadFiles) : [];
    closeSelectUploadSubjectModal();

    if (files && files.length > 0 && selectedVal) {
      const [targetFolderId, targetSubId] = selectedVal.split(":");
      const finalSubId = targetSubId === "ROOT" ? null : targetSubId;
      executeUploadFilesList(files, targetFolderId, finalSubId);
    }
  }

  async function executeUploadFilesList(fileList, targetFolderId, targetSubfolderId = null) {
    if (!isUnlocked) return;
    if (!fileList || fileList.length === 0) return;

    const currentFolder = foldersDb.find(f => f.id === targetFolderId);
    let targetFolderName = currentFolder ? currentFolder.name : "Общие";
    if (targetSubfolderId && currentFolder?.subfolders) {
      const sub = currentFolder.subfolders.find(s => s.id === targetSubfolderId);
      if (sub) targetFolderName += ` › ${sub.name}`;
    }

    let currentTotalBytes = filesDb.reduce((acc, f) => acc + (f.size || 0), 0);
    const maxStorageBytes = MAX_STORAGE_MB * 1024 * 1024;

    const banner = document.getElementById("uploadProgressBanner");
    const progressText = document.getElementById("uploadProgressText");
    const progressBar = document.getElementById("uploadProgressBar");
    const progressPercent = document.getElementById("uploadProgressPercent");

    if (banner) banner.classList.remove("hidden");

    const filesArray = Array.from(fileList);
    const totalCount = filesArray.length;
    let successCount = 0;

    for (let i = 0; i < totalCount; i++) {
      const file = filesArray[i];
      const pct = Math.round(((i + 1) / totalCount) * 100);

      if (progressText) {
        progressText.innerHTML = `<i data-lucide="loader-2" class="w-4 h-4 animate-spin text-[#f87171] mr-2 inline"></i><span>Загрузка в «${escapeHtml(targetFolderName)}»: ${escapeHtml(file.name)} (${i + 1}/${totalCount})...</span>`;
      }
      if (progressBar) progressBar.style.width = `${pct}%`;
      if (progressPercent) progressPercent.innerText = `${pct}%`;

      if (currentTotalBytes + file.size > maxStorageBytes) {
        showToast(`Превышена квота диска (1 000 МБ)! Пропущен «${file.name}»`, "error");
        await customAlert({
          title: "Память диска заполнена",
          message: `Файл «${file.name}» не может быть загружен: достигнут общий лимит хранилища в 1 000 МБ.\n\nПожалуйста, удалите ненужные файлы для освобождения места.`,
          type: "warning",
          confirmText: "Понятно"
        });
        continue;
      }

      const MAX_FILE_SIZE_BYTES = 50 * 1024 * 1024;
      if (file.size > MAX_FILE_SIZE_BYTES) {
        const mb = (file.size / (1024 * 1024)).toFixed(1);
        showToast(`Файл «${file.name}» (${mb} МБ) превышает лимит 50 МБ!`, "error");
        await customAlert({
          title: "Превышен лимит размера файла",
          message: `Файл «${file.name}» весит ${mb} МБ.\n\nВ облаке установлен лимит: до 50 МБ на один файл.\n\nРекомендация:\n1. Разбейте файл на части через архиватор (ZIP по 45 МБ).\n2. Либо сожмите файл перед загрузкой.`,
          type: "warning",
          confirmText: "Понятно"
        });
        continue;
      }

      const lastDot = file.name.lastIndexOf('.');
      const rawExt = lastDot > 0 ? file.name.slice(lastDot + 1) : '';
      const cleanExt = rawExt.toLowerCase().replace(/[^a-z0-9]/g, '');
      const rawMime = (file.type || "").toLowerCase();

      if (BLOCKED_UPLOAD_EXTENSIONS.has(cleanExt) || isDangerousUploadMime(rawMime)) {
        showToast(`Загрузка активного/исполняемого файла «${file.name}» запрещена политикой безопасности`, "error");
        await customAlert({
          title: "Запрещённый тип файла",
          message: `Файл «${file.name}» содержит активный или исполняемый формат (.${cleanExt || 'unknown'}), загрузка которого заблокирована.\n\nЕсли это веб-проект или скрипт для сдачи лабораторной, упакуйте его в ZIP-архив.`,
          type: "warning",
          confirmText: "Понятно"
        });
        continue;
      }

      if (cleanExt && !ALLOWED_UPLOAD_EXTENSIONS.has(cleanExt)) {
        showToast(`Формат .${cleanExt} не входит в белый список разрешённых типов`, "error");
        continue;
      }

      const ext = cleanExt || 'bin';
      const fileId = "f_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8);
      const storageKey = `files/${fileId}.${ext}`;

      try {
        await StorageService.upload(storageKey, file);

        const sizeBytes = file.size || 0;
        let sizeText = (sizeBytes / 1024).toFixed(1) + " КБ";
        if (sizeBytes > 1024 * 1024) {
          sizeText = (sizeBytes / (1024 * 1024)).toFixed(1) + " МБ";
        }

        const uploadedAt = new Date().toLocaleDateString("ru-RU") + " " + new Date().toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
        const { error: dbErr } = await getSupabase().from("files_index").insert({
          id: fileId,
          name: file.name,
          folder_id: targetFolderId,
          subfolder_id: targetSubfolderId || null,
          size_bytes: sizeBytes,
          size_text: sizeText,
          storage_key: storageKey,
          uploaded_at: uploadedAt
        });

        if (dbErr) {
          if (currentDeviceRole === "master") {
            await StorageService.remove([storageKey]).catch(() => {});
          }
          throw new Error(dbErr.message);
        }

        const fileEntry = {
          id: fileId,
          name: file.name,
          folderId: targetFolderId,
          subfolderId: targetSubfolderId || null,
          size: sizeBytes,
          sizeText: sizeText,
          storageKey: storageKey,
          uploadedAt: uploadedAt
        };

        currentTotalBytes += sizeBytes;
        filesDb.unshift(fileEntry);
        lastFilesSyncCache = JSON.stringify(filesDb);
        successCount++;
      } catch (err) {
        console.error("Upload failed for file:", file.name, err);
        const isSizeLimit = err.message && (err.message.includes("413") || err.message.includes("Payload too large") || err.message.includes("EntityTooLarge") || err.message.includes("quota exceeded"));
        if (isSizeLimit) {
          showToast(`Файл «${file.name}» превышает лимит хранилища`, "error");
          await customAlert({
            title: "Превышен лимит облака",
            message: `Не удалось загрузить «${file.name}»: файл превышает лимит (50 МБ на файл или 1 000 МБ всего).`,
            type: "error",
            confirmText: "Закрыть"
          });
        } else {
          const shortErr = (err && err.message) ? err.message.replace(/^Error:\s*/, "") : "сбой сети"; showToast(`Ошибка загрузки: ${file.name} (${shortErr})`, "error");
        }
      }
    }

    if (banner) {
      if (progressText) {
        progressText.innerHTML = `<span>Готово! Загружено в «${escapeHtml(targetFolderName)}»: ${successCount} из ${totalCount} файлов.</span>`;
      }
      setTimeout(() => {
        banner.classList.add("hidden");
      }, 2200);
    }

    renderSubjectsNav();
    renderFiles();
    if (successCount > 0) {
      showToast(`Загружено в «${targetFolderName}»: ${formatFilesCount(successCount)}`, "success");
    }
  }

  async function downloadFile(fileId) {
    if (!isUnlocked) return;
    const file = filesDb.find(f => f.id === fileId);
    if (!file || !file.storageKey) {
      showToast("Файл не найден", "error");
      return;
    }

    showToast(`Скачивание: ${file.name}...`, "info");

    const downloadUrl = await StorageService.getSignedUrl(file.storageKey, file.name, 120);
    if (!downloadUrl) {
      showToast("Не удалось получить ссылку на скачивание", "error");
      return;
    }

    try {
      const resp = await fetch(downloadUrl);
      if (!resp.ok) throw new Error("HTTP " + resp.status);
      const blob = await resp.blob();

      if (window.saveAs) {
        window.saveAs(blob, file.name);
      } else {
        const blobUrl = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = blobUrl;
        a.download = file.name;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
      }
    } catch (err) {
      const a = document.createElement("a");
      a.href = downloadUrl;
      a.download = file.name;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
    }
  }

  async function downloadCurrentSubjectZip() {
    if (currentSubjectId === "ALL") {
      showToast("Скачивание всех файлов сразу отключено. Выберите конкретный предмет для скачивания архива.", "warning");
      return;
    }

    let targetFiles = filesDb.filter(f => f.folderId === currentSubjectId);
    const folder = foldersDb.find(f => f.id === currentSubjectId);
    let zipName = "Архив.zip";

    if (currentSubfolderId) {
      targetFiles = targetFiles.filter(f => f.subfolderId === currentSubfolderId);
      const sub = folder?.subfolders?.find(s => s.id === currentSubfolderId);
      const safeSubName = sub ? sub.name.replace(/[^\w\s\u0400-\u04FF-]/g, "_") : "Папка";
      zipName = `${safeSubName}.zip`;
    } else {
      const safeSubjName = folder ? folder.name.replace(/[^\w\s\u0400-\u04FF-]/g, "_") : "Предмет";
      zipName = `${safeSubjName}.zip`;
    }

    if (targetFiles.length === 0) {
      showToast("В этой папке нет файлов для создания архива", "error");
      return;
    }

    const totalZipBytes = targetFiles.reduce((acc, f) => acc + (f.size || 0), 0);
    if (totalZipBytes > 150 * 1024 * 1024) {
      const mb = (totalZipBytes / (1024 * 1024)).toFixed(0);
      const ok = await customConfirm({
        title: "Большой размер архива",
        message: `Общий размер файлов для создания ZIP составляет ${mb} МБ.\n\nАрхивация в браузере может занять некоторое время и задействовать память устройства. Продолжить?`,
        type: "warning",
        confirmText: "Да, создать архив",
        cancelText: "Отмена"
      });
      if (!ok) return;
    }

    const btn = document.getElementById("btnDownloadZip");
    const btnText = document.getElementById("btnDownloadZipText");
    const origHtml = btn ? btn.innerHTML : "";
    if (btn) {
      btn.disabled = true;
    }

    if (typeof JSZip === "undefined" || !window.saveAs) {
      if (btnText) btnText.innerText = "Загрузка архиватора...";
      try {
        await Promise.all([
          loadScript("vendor/jszip.min.js"),
          loadScript("vendor/FileSaver.min.js")
        ]);
      } catch (err) {
        showToast("Не удалось загрузить модуль архивации", "error");
        if (btn) {
          btn.disabled = false;
          btn.innerHTML = origHtml;
          initIcons(btn);
        }
        return;
      }
    }

    try {
      const zip = new JSZip();
      const nameOccurrences = new Map();
      let completedCount = 0;
      const totalCount = targetFiles.length;

      const CONCURRENCY = 4;
      let currentIndex = 0;

      async function worker() {
        while (currentIndex < totalCount) {
          const idx = currentIndex++;
          const f = targetFiles[idx];
          const safeFileUrl = f?.storageKey ? await StorageService.getSignedUrl(f.storageKey, null, 180) : null;
          if (!safeFileUrl) {
            completedCount++;
            continue;
          }

          try {
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), 20000);
            const resp = await fetch(safeFileUrl, { signal: controller.signal });
            clearTimeout(timeoutId);

            if (resp.ok) {
              const blob = await resp.blob();
              let archiveFileName = f.name;
              const count = nameOccurrences.get(archiveFileName) || 0;
              nameOccurrences.set(archiveFileName, count + 1);

              if (count > 0) {
                const dotIdx = archiveFileName.lastIndexOf(".");
                if (dotIdx > 0) {
                  archiveFileName = `${archiveFileName.slice(0, dotIdx)} (${count})${archiveFileName.slice(dotIdx)}`;
                } else {
                  archiveFileName = `${archiveFileName} (${count})`;
                }
              }

              if (!currentSubfolderId && f.subfolderId) {
                const fileSub = folder?.subfolders?.find(s => s.id === f.subfolderId);
                if (fileSub) {
                  const safeSubDir = fileSub.name.replace(/[^\w\s\u0400-\u04FF-]/g, "_");
                  zip.folder(safeSubDir).file(archiveFileName, blob);
                } else {
                  zip.file(archiveFileName, blob);
                }
              } else {
                zip.file(archiveFileName, blob);
              }
            }
          } catch (e) {
            console.warn("Could not fetch file for zip:", f.name, e);
          } finally {
            completedCount++;
            if (btnText) {
              btnText.innerText = `Сжатие (${completedCount}/${totalCount})...`;
            }
          }
        }
      }

      const workers = [];
      for (let w = 0; w < Math.min(CONCURRENCY, totalCount); w++) {
        workers.push(worker());
      }
      await Promise.all(workers);

      if (btnText) {
        btnText.innerText = "Формирование ZIP...";
      }

      const zipBlob = await zip.generateAsync({ type: "blob" });
      if (window.saveAs) {
        window.saveAs(zipBlob, zipName);
      } else {
        const url = URL.createObjectURL(zipBlob);
        const a = document.createElement("a");
        a.href = url;
        a.download = zipName;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
      showToast(`Архив «${zipName}» успешно сформирован!`, "success");
    } catch (err) {
      showToast("Ошибка создания архива: " + err.message, "error");
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.innerHTML = origHtml;
        initIcons();
      }
    }
  }

  async function deleteFile(fileId) {
    if (!isUnlocked || currentDeviceRole !== "master") return;
    const file = filesDb.find(f => f.id === fileId);
    if (!file) return;

    const confirmed = await customConfirm({
      title: "Удаление файла",
      message: `Вы действительно хотите безвозвратно удалить файл «${file.name}» из хранилища?`,
      type: "warning",
      confirmText: "Да, удалить",
      cancelText: "Отмена"
    });
    if (!confirmed) return;

    if (file.storageKey) {
      const removed = await StorageService.remove([file.storageKey]);
      if (!removed) {
        showToast("Не удалось удалить файл из облачного бакета", "error");
        return;
      }
    }

    const { error } = await getSupabase().from("files_index").delete().eq("id", fileId);
    if (error) {
      showToast("Не удалось удалить запись файла: " + error.message, "error");
      return;
    }

    filesDb = filesDb.filter(f => f.id !== fileId);
    lastFilesSyncCache = JSON.stringify(filesDb);

    renderSubjectsNav();
    renderFiles();
    showToast(`Файл «${file.name}» удалён`, "info");
  }

  function sanitizeHtml(dirtyHtml) {
    if (window.DOMPurify && typeof window.DOMPurify.sanitize === "function") {
      return window.DOMPurify.sanitize(dirtyHtml || "", {
        ALLOWED_TAGS: [
          "p", "span", "div", "h1", "h2", "h3", "h4", "h5", "h6",
          "b", "strong", "i", "em", "u", "s", "strike", "small", "sub", "sup",
          "table", "thead", "tbody", "tfoot", "tr", "th", "td", "caption", "colgroup", "col",
          "ul", "ol", "li", "dl", "dt", "dd",
          "blockquote", "pre", "code", "br", "hr", "img"
        ],
        ALLOWED_ATTR: ["class", "title", "alt", "src", "width", "height", "colspan", "rowspan"],
        FORBID_ATTR: ["style"],
        ALLOW_DATA_ATTR: false,
        ALLOWED_URI_REGEXP: /^(?:https:\/\/|blob:|data:image\/(?:png|jpe?g|gif|webp);base64,)/i
      });
    }

    const parser = new DOMParser();
    const doc = parser.parseFromString(dirtyHtml || "", "text/html");

    const allowedTags = new Set([
      "p", "span", "div", "h1", "h2", "h3", "h4", "h5", "h6",
      "b", "strong", "i", "em", "u", "s", "strike", "small", "sub", "sup",
      "table", "thead", "tbody", "tfoot", "tr", "th", "td", "caption", "colgroup", "col",
      "ul", "ol", "li", "dl", "dt", "dd",
      "blockquote", "pre", "code", "br", "hr", "img"
    ]);

    const allowedAttrs = new Set(["class", "title", "alt", "src", "width", "height", "colspan", "rowspan"]);
    const dropTags = new Set([
      "script", "iframe", "object", "embed", "svg", "math", "details", "summary",
      "style", "link", "meta", "base", "form", "input", "button", "textarea", "select",
      "xmp", "noembed", "noframes", "title", "plaintext", "template", "noscript"
    ]);

    function cleanNode(node) {
      if (node.nodeType === 3) return;
      if (node.nodeType !== 1) {
        node.remove();
        return;
      }

      const tagName = node.tagName.toLowerCase();
      if (!allowedTags.has(tagName)) {
        if (dropTags.has(tagName)) {
          node.remove();
          return;
        } else {
          while (node.firstChild) {
            node.parentNode.insertBefore(node.firstChild, node);
          }
          node.remove();
          return;
        }
      }

      Array.from(node.attributes).forEach(attr => {
        const name = attr.name.toLowerCase();
        const val = attr.value.trim().toLowerCase();

        if (!allowedAttrs.has(name) || name.startsWith("on")) {
          node.removeAttribute(attr.name);
          return;
        }

        if (name === "src") {
          if (!/^https:\/\/|^blob:|^data:image\/(png|jpe?g|gif|webp);base64,/i.test(val)) {
            node.removeAttribute(attr.name);
          }
        }
      });

      Array.from(node.childNodes).forEach(child => cleanNode(child));
    }

    Array.from(doc.body.childNodes).forEach(child => cleanNode(child));
    return doc.body.innerHTML;
  }

  function revokeActivePreviewBlobs() {
    while (activePreviewBlobUrls.length > 0) {
      const u = activePreviewBlobUrls.pop();
      try { URL.revokeObjectURL(u); } catch (_) {}
    }
  }

  async function openPreview(fileId) {
    if (!isUnlocked) return;
    const file = filesDb.find(f => f.id === fileId);
    if (!file) return;

    const modal = document.getElementById("previewModal");
    const fileNameEl = document.getElementById("previewFileName");
    const fileInfoEl = document.getElementById("previewFileInfo");
    const bodyEl = document.getElementById("previewBody");
    const dlBtn = document.getElementById("previewDownloadBtn");
    const previewIconEl = document.getElementById("previewIcon");

    if (!modal || !fileNameEl || !bodyEl) return;

    revokeActivePreviewBlobs();

    const meta = getFileMeta(file.name);
    fileNameEl.innerText = file.name;
    const folder = foldersDb.find(f => f.id === file.folderId);
    fileInfoEl.innerText = `${file.sizeText || ''} • ${folder ? folder.name : 'Раздел'}`;

    if (previewIconEl) {
      previewIconEl.className = `w-8 h-8 rounded-lg border flex items-center justify-center flex-shrink-0 ${meta.badge}`;
      previewIconEl.innerHTML = `<i data-lucide="${meta.icon}" class="w-4 h-4" aria-hidden="true"></i>`;
    }

    if (dlBtn) {
      dlBtn.onclick = () => downloadFile(file.id);
    }

    const ext = (file.name.split('.').pop() || '').toLowerCase();
    const safeId = escapeHtml(file.id);
    bodyEl.innerHTML = `<div class="text-xs text-[#a3a3a3] flex items-center space-x-2"><i data-lucide="loader-2" class="w-4 h-4 animate-spin text-[#f87171] mr-2 inline"></i><span>Загрузка предпросмотра...</span></div>`;

    modal.classList.remove("hidden");
    trapFocus(modal);
    initIcons();

    try {
      const safeFileUrl = file.storageKey ? await StorageService.getSignedUrl(file.storageKey, null, 180) : null;
      if (!safeFileUrl) {
        throw new Error("Не удалось получить временную ссылку на файл");
      }

      if (['png', 'jpg', 'jpeg', 'webp', 'gif'].includes(ext)) {
        const wrap = document.createElement("div");
        wrap.className = "max-h-[75vh] flex items-center justify-center p-2";
        const img = document.createElement("img");
        img.src = safeFileUrl;
        img.alt = file.name || "";
        img.className = "max-h-[70vh] max-w-full rounded-md object-contain";
        wrap.appendChild(img);
        bodyEl.replaceChildren(wrap);
        return;
      }

      if (['mp4', 'webm', 'mov', 'mkv', 'avi'].includes(ext)) {
        const wrap = document.createElement("div");
        wrap.className = "w-full max-w-3xl flex flex-col items-center space-y-3";
        const videoBox = document.createElement("div");
        videoBox.className = "w-full rounded-md overflow-hidden bg-black";
        const video = document.createElement("video");
        video.src = safeFileUrl;
        video.controls = true;
        video.playsInline = true;
        video.className = "w-full max-h-[68vh]";
        videoBox.appendChild(video);

        const hint = document.createElement("p");
        hint.className = "text-center text-[11px] text-[#a3a3a3]";
        hint.appendChild(document.createTextNode("Если видео не воспроизводится в вашем браузере, "));
        const dlLink = document.createElement("button");
        dlLink.type = "button";
        dlLink.dataset.action = "download-file";
        dlLink.dataset.fileId = file.id;
        dlLink.className = "underline text-[#f87171] hover:text-white transition-colors";
        dlLink.textContent = "скачайте файл напрямую";
        hint.appendChild(dlLink);
        hint.appendChild(document.createTextNode("."));

        wrap.appendChild(videoBox);
        wrap.appendChild(hint);
        bodyEl.replaceChildren(wrap);
        return;
      }

      if (['mp3', 'wav', 'ogg', 'm4a', 'flac', 'aac'].includes(ext)) {
        const card = document.createElement("div");
        card.className = "w-full max-w-lg p-6 bg-[#141414] border border-[#262626] rounded-lg flex flex-col items-center space-y-4 shadow-xl";
        card.innerHTML = `
          <div class="w-16 h-16 rounded-lg bg-amber-500/10 border border-amber-500/30 text-amber-400 flex items-center justify-center shadow-lg">
            <i data-lucide="headphones" class="w-8 h-8" aria-hidden="true"></i>
          </div>
          <div class="text-center">
            <h4 class="text-sm font-bold text-white">${escapeHtml(file.name)}</h4>
            <p class="text-xs text-[#a3a3a3] mt-1">Аудиозапись лекции / материала</p>
          </div>
        `;
        const audio = document.createElement("audio");
        audio.src = safeFileUrl;
        audio.controls = true;
        audio.preload = "metadata";
        audio.className = "w-full mt-2 focus:outline-none";

        const dlWrap = document.createElement("div");
        dlWrap.className = "pt-2 text-center";
        const dlLink = document.createElement("button");
        dlLink.type = "button";
        dlLink.dataset.action = "download-file";
        dlLink.dataset.fileId = file.id;
        dlLink.className = "text-xs text-[#f87171] hover:text-white underline transition-colors";
        dlLink.textContent = "Скачать аудиофайл напрямую";
        dlWrap.appendChild(dlLink);

        card.appendChild(audio);
        card.appendChild(dlWrap);
        bodyEl.replaceChildren(card);
        initIcons(bodyEl);
        return;
      }

      if (ext === 'pdf') {
        const resp = await fetch(safeFileUrl);
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const serverType = (resp.headers.get("content-type") || "").toLowerCase();
        if (/html|svg|xml|javascript/.test(serverType)) {
          throw new Error("Недопустимый MIME-тип содержимого для PDF");
        }
        const pdfBuf = await resp.arrayBuffer();
        const pdfBlob = new Blob([pdfBuf], { type: "application/pdf" });
        const pdfBlobUrl = URL.createObjectURL(pdfBlob);
        activePreviewBlobUrls.push(pdfBlobUrl);

        const wrap = document.createElement("div");
        wrap.className = "w-full flex flex-col items-center space-y-2";

        const iframe = document.createElement("iframe");
        iframe.src = pdfBlobUrl;
        iframe.title = "Просмотр PDF";
        iframe.className = "w-full h-[72vh] rounded-md border border-[#262626] bg-white";

        const actions = document.createElement("div");
        actions.className = "flex items-center space-x-3 text-xs text-[#a3a3a3]";
        const openLink = document.createElement("button");
        openLink.type = "button";
        openLink.dataset.action = "download-file";
        openLink.dataset.fileId = file.id;
        openLink.className = "hover:text-[#f87171] underline flex items-center space-x-1";
        openLink.innerHTML = `<span>Скачать PDF</span><i data-lucide="download" class="w-3.5 h-3.5"></i>`;
        actions.appendChild(openLink);

        wrap.appendChild(iframe);
        wrap.appendChild(actions);
        bodyEl.replaceChildren(wrap);
        initIcons(bodyEl);
        return;
      }

      if (ext === 'docx') {
        if (typeof mammoth === "undefined") {
          bodyEl.innerHTML = `<div class="text-xs text-[#a3a3a3] flex items-center space-x-2"><i data-lucide="loader-2" class="w-4 h-4 animate-spin text-[#f87171] mr-2 inline"></i><span>Загрузка модуля документов Word...</span></div>`;
          await loadScript("vendor/mammoth.browser.min.js");
        }
        const resp = await fetch(safeFileUrl);
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const arrayBuffer = await resp.arrayBuffer();
        const result = await mammoth.convertToHtml({ arrayBuffer });
        const cleanHtml = sanitizeHtml(result.value);

        const docBox = document.createElement("div");
        docBox.className = "w-full max-w-3xl p-6 bg-[#141414] border border-[#262626] rounded-md text-xs leading-relaxed text-[#eeeeee] overflow-y-auto max-h-[72vh] docx-preview-content prose prose-invert";
        docBox.innerHTML = cleanHtml;
        bodyEl.replaceChildren(docBox);
        return;
      }

      if (['txt', 'py', 'js', 'css', 'json', 'sql', 'md', 'ts', 'csv', 'yaml', 'yml', 'sh', 'c', 'cpp', 'h', 'cs', 'java'].includes(ext)) {
        const resp = await fetch(safeFileUrl);
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        let text = await resp.text();
        
        let notice = "";
        if (text.length > 50000) {
          text = text.slice(0, 50000);
          notice = `\n\n--- [Файл слишком большой для полного отображения в браузере. Показаны первые 50 000 символов. Скачайте файл для полного просмотра] ---`;
        }

        const pre = document.createElement("pre");
        pre.className = "w-full max-w-3xl p-5 bg-[#0a0a0a] border border-[#222222] rounded-md text-xs font-mono text-emerald-300 overflow-auto max-h-[72vh] leading-relaxed whitespace-pre-wrap";
        const code = document.createElement("code");
        code.textContent = text + notice;
        pre.appendChild(code);
        bodyEl.replaceChildren(pre);
        return;
      }

      bodyEl.innerHTML = `
        <div class="text-center py-10 space-y-3">
          <div class="w-14 h-14 mx-auto rounded-md bg-[#850000]/15 text-[#f87171] border border-[#850000]/30 flex items-center justify-center text-xl">
            <i data-lucide="${meta.icon}" class="w-7 h-7" aria-hidden="true"></i>
          </div>
          <p class="text-xs text-[#cccccc]">Предпросмотр формата .${escapeHtml(ext)} в браузере не поддерживается.</p>
          <button 
            type="button"
            data-action="download-file"
            data-file-id="${safeId}"
            class="px-4 py-2 btn-tactile-primary text-black rounded-md text-xs font-bold font-semibold inline-flex items-center space-x-1.5"
          >
            <i data-lucide="download" class="w-3.5 h-3.5" aria-hidden="true"></i>
            <span>Скачать файл</span>
          </button>
        </div>
      `;
      initIcons();
    } catch (err) {
      bodyEl.innerHTML = `
        <div class="text-center py-8 text-xs text-rose-400 space-y-2">
          <p>Не удалось отобразить файл: ${escapeHtml(err.message)}</p>
          <button type="button" data-action="download-file" data-file-id="${safeId}" class="px-3 py-1.5 btn-tactile-secondary text-[#cccccc] rounded-lg">Скачать файл</button>
        </div>
      `;
    }
  }

  function closePreviewModal() {
    releaseFocus();
    revokeActivePreviewBlobs();
    document.getElementById("previewModal")?.classList.add("hidden");
    const bodyEl = document.getElementById("previewBody");
    if (bodyEl) bodyEl.innerHTML = "";
  }

  function escapeHtml(str) {
    if (str === null || str === undefined) return "";
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#039;");
  }

  function detectDeviceInfo() {
    const ua = navigator.userAgent || "";
    let os = "Windows";
    if (/iPhone/i.test(ua)) os = "iOS (iPhone)";
    else if (/iPad/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) os = "iPadOS (Планшет)";
    else if (/Android/i.test(ua)) os = "Android";
    else if (/Mac OS X|Macintosh/i.test(ua)) os = "macOS";
    else if (/Linux/i.test(ua)) os = "Linux";
    else if (/Windows NT 10.0/i.test(ua)) os = "Windows 10/11";

    let browser = "Браузер";
    if (/YaBrowser/i.test(ua)) browser = "Яндекс Браузер";
    else if (navigator.brave && typeof navigator.brave.isBrave === "function") browser = "Brave";
    else if (/Edg\//i.test(ua)) browser = "Microsoft Edge";
    else if (/OPR\//i.test(ua) || /Opera/i.test(ua)) browser = "Opera";
    else if (/Chrome\//i.test(ua)) browser = "Google Chrome";
    else if (/Firefox\//i.test(ua)) browser = "Mozilla Firefox";
    else if (/Safari\//i.test(ua) && !/Chrome\//i.test(ua)) browser = "Safari";

    const isMobile = /Android|iPhone|iPod/i.test(ua);
    const isTablet = /iPad/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

    let typeStr = "ПК / Ноутбук";
    if (isMobile) typeStr = "Смартфон";
    else if (isTablet) typeStr = "Планшет";

    return { os, browser, isMobile, isTablet, typeStr, fullStr: `${os} • ${browser}` };
  }

  function formatTimeAgo(diffMs) {
    if (!diffMs || diffMs < 45000) return "только что";
    const minutes = Math.floor(diffMs / 60000);
    if (minutes < 60) return `${minutes} мин. назад`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours} ч. назад`;
    const days = Math.floor(hours / 24);
    return `${days} дн. назад`;
  }

  function setDeviceRoleUI(role) {
    selectedLoginRole = role;
    const btnCollege = document.getElementById("btnRoleCollege");
    const btnMaster = document.getElementById("btnRoleMaster");
    const badge = document.getElementById("deviceTypeBadge");
    const pinInputsContainer = document.getElementById("pinInputsContainer");
    const masterContainer = document.getElementById("masterPasswordContainer");
    const pinScreenTitle = document.getElementById("pinScreenTitle");
    const pinWeekBadge = document.getElementById("pinWeekBadge");
    const pinError = document.getElementById("pinError");
    const pinScreen = document.getElementById("pinScreen");

    pinError?.classList.add("hidden");

    const activeBtnCls = "flex items-center space-x-2 p-2 rounded-lg border border-[var(--accent-border)] bg-[var(--accent-muted)] text-[var(--text-1)] text-[11px] font-semibold transition-colors";
    const inactiveBtnCls = "flex items-center space-x-2 p-2 rounded-lg border border-[var(--border)] bg-[var(--bg-raised)] text-[var(--text-3)] hover:text-[var(--text-1)] text-[11px] font-semibold transition-colors";

    if (role === "master") {
      if (btnMaster) {
        btnMaster.className = activeBtnCls;
        btnMaster.setAttribute("aria-pressed", "true");
        btnMaster.querySelector("svg, i")?.classList.add("text-[var(--accent)]");
      }
      if (btnCollege) {
        btnCollege.className = inactiveBtnCls;
        btnCollege.setAttribute("aria-pressed", "false");
        btnCollege.querySelector("svg, i")?.classList.remove("text-[var(--accent)]");
      }

      pinInputsContainer?.classList.add("hidden");
      pinInputsContainer?.classList.remove("flex");
      masterContainer?.classList.remove("hidden");
      masterContainer?.classList.add("flex");
      pinWeekBadge?.classList.add("hidden");

      if (pinScreenTitle) {
        pinScreenTitle.innerText = "Вход владельца";
      }
      if (badge) {
        badge.innerText = "ВЛАДЕЛЕЦ / МАСТЕР";
        badge.className = "text-[9px] font-mono font-bold px-1.5 py-0.5 rounded bg-[var(--accent-muted)] text-[var(--text-1)] border border-[var(--accent-border)]";
      }
      if (pinScreen && !pinScreen.classList.contains("hidden")) {
        setTimeout(() => {
          const emailEl = document.getElementById("masterEmailInput");
          const passEl = document.getElementById("masterPasswordInput");
          if (emailEl && !emailEl.value.trim()) emailEl.focus();
          else passEl?.focus();
        }, 40);
      }
    } else {
      if (btnCollege) {
        btnCollege.className = activeBtnCls;
        btnCollege.setAttribute("aria-pressed", "true");
        btnCollege.querySelector("svg, i")?.classList.add("text-[var(--accent)]");
      }
      if (btnMaster) {
        btnMaster.className = inactiveBtnCls;
        btnMaster.setAttribute("aria-pressed", "false");
        btnMaster.querySelector("svg, i")?.classList.remove("text-[var(--accent)]");
      }

      masterContainer?.classList.add("hidden");
      masterContainer?.classList.remove("flex");
      pinInputsContainer?.classList.remove("hidden");
      pinInputsContainer?.classList.add("flex");
      pinWeekBadge?.classList.remove("hidden");

      if (pinScreenTitle) {
        pinScreenTitle.innerText = "Введите код доступа";
      }
      if (badge) {
        badge.innerText = "УЧЕБНЫЙ ПК";
        badge.className = "text-[9px] font-mono font-bold px-1.5 py-0.5 rounded bg-[var(--bg-raised)] text-[var(--accent)] border border-[var(--border)]";
      }
      if (pinScreen && !pinScreen.classList.contains("hidden")) {
        setTimeout(() => document.getElementById("pin0")?.focus(), 40);
      }
    }
    initIcons();
  }

  function mapSessionRow(row) {
    return {
      id: String(row.id || ""),
      role: String(row.role || "college"),
      name: String(row.name || ""),
      deviceInfo: String(row.device_info || ""),
      deviceType: String(row.device_type || ""),
      isMobile: Boolean(row.is_mobile),
      status: String(row.status || "active"),
      createdAt: Number(row.created_at) || Date.now(),
      lastActive: Number(row.last_active) || Date.now()
    };
  }

  async function fetchSessionsFromDb() {
    const { data, error } = await getSupabase()
      .from("device_sessions")
      .select("*")
      .order("last_active", { ascending: false });
    if (error) throw error;
    return (Array.isArray(data) ? data : []).map(mapSessionRow);
  }

  async function checkSessionsStatus() {
    if (!isUnlocked || !currentSessionId) return;

    try {
      if (currentDeviceRole === "college") {
        const res = await callDiskApi({
          action: "college_heartbeat",
          sessionId: currentSessionId
        });
        if (!res || !res.active) {
          await handleRemoteRevocation();
        }
      } else if (currentDeviceRole === "master") {
        cachedSessionsList = await fetchSessionsFromDb();
        updateSessionsUI();
        checkAndNotifyWeeklyCodeOnMaster();

        const modal = document.getElementById("devicesModal");
        if (modal && !modal.classList.contains("hidden")) {
          renderDevicesList(cachedSessionsList);
        }
      }
    } catch (e) {
      console.warn("checkSessionsStatus note:", e);
    }
  }

  async function handleRemoteRevocation() {
    localStorage.removeItem("disk_auth_pin");
    localStorage.removeItem("disk_college_token");
    localStorage.removeItem("disk_session_id");
    localStorage.removeItem("disk_device_role");
    currentSessionId = "";
    currentDeviceRole = "college";

    handleLock();

    await customAlert({
      title: "Сессия завершена",
      message: "Ваша сессия на этом компьютере была завершена удаленно с основного устройства (ПК дома).\n\nВсе локальные данные и ключи стерты. Доступ к диску заблокирован.",
      type: "warning"
    });
  }

  function updateSessionsUI() {
    const badge = document.getElementById("activeSessionsCountBadge");
    const summary = document.getElementById("devicesStatusSummary");

    const collegeActiveCount = cachedSessionsList.filter(s => s.role === "college" && s.status === "active").length;
    const totalActiveCount = cachedSessionsList.filter(s => s.status === "active").length;

    if (badge) {
      badge.innerText = Math.max(1, totalActiveCount);
    }
    if (summary) {
      if (collegeActiveCount === 0) {
        summary.innerText = "Нет активных сессий в колледже. Только ваш ПК.";
      } else {
        summary.innerHTML = `Активных входов в колледже: <span class="text-amber-400 font-bold">${collegeActiveCount}</span>`;
      }
    }
  }

  async function openDevicesModal() {
    if (currentDeviceRole !== "master") {
      showToast("Управление сессиями доступно только с основного устройства", "warning");
      return;
    }

    const modal = document.getElementById("devicesModal");
    if (!modal) return;

    modal.classList.remove("hidden");
    trapFocus(modal);

    const { code, nextMonFormatted } = getWeeklyCodeInfo();
    const modalCodeVal = document.getElementById("modalWeeklyCodeValue");
    const modalExpires = document.getElementById("modalWeeklyCodeExpires");
    if (modalCodeVal) modalCodeVal.innerText = isWeeklyCodeRevealed ? (code || "********") : "********";
    if (modalExpires) modalExpires.innerText = `До ${nextMonFormatted}`;
    updateNotificationBtnUI();

    initIcons(modal);

    const listContainer = document.getElementById("devicesListContainer");
    if (listContainer) {
      listContainer.innerHTML = `
        <div class="py-8 text-center text-xs text-[#8c8c8c]">
          <i data-lucide="loader-2" class="w-5 h-5 mx-auto animate-spin text-[#f87171] mb-2" aria-hidden="true"></i>
          <span>Загрузка списка подключенных устройств...</span>
        </div>
      `;
      initIcons(listContainer);
    }

    try {
      cachedSessionsList = await fetchSessionsFromDb();
      renderDevicesList(cachedSessionsList);
      updateSessionsUI();
    } catch (e) {
      console.warn("openDevicesModal fetch error:", e);
      renderDevicesList(cachedSessionsList);
    }
  }

  function closeDevicesModal() {
    releaseFocus();
    document.getElementById("devicesModal")?.classList.add("hidden");
  }

  function renderDevicesList(sessions = []) {
    const container = document.getElementById("devicesListContainer");
    if (!container) return;

    if (!sessions || sessions.length === 0) {
      container.innerHTML = `
        <div class="py-8 text-center text-xs text-[#8c8c8c]">
          <i data-lucide="shield-check" class="w-6 h-6 mx-auto text-emerald-400 mb-2" aria-hidden="true"></i>
          <p class="font-bold text-white">Все сессии в безопасности</p>
          <p class="text-[11px] text-[#8c8c8c] mt-0.5">Внешних подключений не обнаружено</p>
        </div>
      `;
      initIcons(container);
      return;
    }

    const now = Date.now();
    const ONLINE_THRESHOLD = 5 * 60 * 1000;

    const currentSession = sessions.find(s => s.id === currentSessionId);
    const otherActiveSessions = sessions.filter(s => s.id !== currentSessionId && s.status === "active");
    const inactiveSessions = sessions.filter(s => s.id !== currentSessionId && s.status !== "active");

    let html = "";

    if (currentSession) {
      const devIcon = currentSession.isMobile ? "smartphone" : "monitor";
      const createdDateStr = new Date(currentSession.createdAt || now).toLocaleDateString("ru-RU", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

      html += `
        <div class="mb-4">
          <div class="text-[10px] font-mono font-semibold text-[#a3a3a3] font-bold px-1 mb-1.5 flex items-center justify-between">
            <span>Текущее устройство (Этот сеанс)</span>
            <span class="text-emerald-400 font-bold flex items-center space-x-1">
              <span class="inline-flex text-[10px] text-emerald-400 font-mono">АКТИВНА</span>
              <span>В СЕТИ</span>
            </span>
          </div>
          <div class="p-3.5 sm:p-4 rounded-md border border-emerald-500/40 bg-[#181818]  flex items-center justify-between gap-3">
            <div class="flex items-center space-x-3.5 min-w-0 flex-1">
              <div class="w-10 h-10 rounded-md flex items-center justify-center flex-shrink-0 bg-white/5 border border-white/10 text-emerald-400 ">
                <i data-lucide="${devIcon}" class="w-5 h-5" aria-hidden="true"></i>
              </div>
              <div class="min-w-0 flex-1">
                <div class="flex items-center space-x-2 flex-wrap">
                  <span class="text-xs font-bold text-white truncate">${escapeHtml(currentSession.name || "Основной ПК")}</span>
                  <span class="px-2 py-0.5 rounded text-[10px] font-mono font-bold bg-emerald-500/20 text-emerald-300 border border-emerald-500/40">ЭТОТ ПК</span>
                </div>
                <div class="text-[11px] text-[#cccccc] font-medium mt-1 truncate">
                  ${escapeHtml(currentSession.deviceInfo || "Браузер")}
                </div>
                <div class="text-[10px] text-[#8c8c8c] mt-0.5 flex items-center space-x-2">
                  <span>Вход: ${createdDateStr}</span>
                  <span>•</span>
                  <span class="text-emerald-400">Активно прямо сейчас</span>
                </div>
              </div>
            </div>
          </div>
        </div>
      `;
    }

    html += `
      <div class="mb-3">
        <div class="text-[10px] font-mono font-semibold text-[#a3a3a3] font-bold px-1 mb-1.5 flex items-center justify-between">
          <span>Подключенные устройства колледжа (${otherActiveSessions.length})</span>
          ${otherActiveSessions.length > 0 ? `<span class="text-amber-400 text-[10px] font-mono">Требуют внимания</span>` : ''}
        </div>
    `;

    if (otherActiveSessions.length === 0) {
      html += `
        <div class="p-4 rounded-md border border-[#222222] bg-[#121212]/60 text-center py-5">
          <p class="text-xs font-semibold text-[#cccccc]">Нет активных сессий в колледже</p>
          <p class="text-[10px] text-[#8c8c8c] mt-0.5">Вход выполнен только с вашего текущего компьютера</p>
        </div>
      `;
    } else {
      html += `<div class="space-y-2">`;
      otherActiveSessions.forEach(s => {
        const isOnline = now - (s.lastActive || 0) < ONLINE_THRESHOLD;
        const timeAgoStr = formatTimeAgo(now - (s.lastActive || s.createdAt || now));
        const createdDateStr = new Date(s.createdAt || now).toLocaleDateString("ru-RU", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
        const devIcon = s.isMobile ? "smartphone" : "monitor";

        html += `
          <div class="p-3.5 rounded-md border border-amber-500/30 bg-[#161413] hover:bg-[#1a1715] transition-colors flex items-center justify-between gap-3 ">
            <div class="flex items-center space-x-3 min-w-0 flex-1">
              <div class="w-9 h-9 rounded-md flex items-center justify-center flex-shrink-0 bg-white/5 border border-white/10 text-amber-400">
                <i data-lucide="${devIcon}" class="w-4 h-4" aria-hidden="true"></i>
              </div>
              <div class="min-w-0 flex-1">
                <div class="flex items-center space-x-2 flex-wrap">
                  <span class="text-xs font-bold text-white truncate">${escapeHtml(s.name || "ПК в аудитории")}</span>
                  ${isOnline 
                    ? `<span class="px-2 py-0.5 rounded text-[10px] font-mono font-bold bg-emerald-500/15 text-emerald-400 border border-emerald-500/30 flex items-center space-x-1"><span class="inline-flex text-[10px] text-emerald-400 font-mono">АКТИВНА</span><span>В СЕТИ</span></span>`
                    : `<span class="px-2 py-0.5 rounded text-[10px] font-mono font-bold bg-amber-500/15 text-amber-300 border border-amber-500/30">СЕССИЯ АКТИВНА</span>`}
                </div>
                <div class="text-[11px] text-[#cccccc] font-medium mt-0.5 truncate">
                  ${escapeHtml(s.deviceInfo || "Браузер")}
                </div>
                <div class="text-[10px] text-[#8c8c8c] mt-0.5 flex items-center space-x-2">
                  <span>Вход: ${createdDateStr}</span>
                  <span>•</span>
                  <span>Активность: ${timeAgoStr}</span>
                </div>
              </div>
            </div>
            <div class="flex-shrink-0">
              <button 
                type="button" 
                data-action="revoke-session"
                data-session-id="${escapeHtml(s.id)}"
                class="px-2.5 py-1.5 text-xs font-semibold text-rose-300 hover:text-white bg-rose-950/50 hover:bg-rose-900 border border-rose-800/50 hover:border-rose-600 rounded-lg flex items-center space-x-1.5 transition-colors "
                title="Принудительно заблокировать этот компьютер"
              >
                <i data-lucide="power" class="w-3.5 h-3.5 text-rose-400" aria-hidden="true"></i>
                <span>Отключить</span>
              </button>
            </div>
          </div>
        `;
      });
      html += `</div>`;
    }
    html += `</div>`;

    if (inactiveSessions.length > 0) {
      html += `
        <div class="mt-4 pt-3 border-t border-[#202020]">
          <div class="text-[10px] font-mono font-semibold text-[#8c8c8c] font-bold px-1 mb-2 flex items-center justify-between">
            <span>История завершенных сессий (${inactiveSessions.length})</span>
            <span class="text-[10px] text-[#777777]">Отключенные</span>
          </div>
          <div class="space-y-1.5 max-h-40 overflow-y-auto pr-1">
      `;
      inactiveSessions.forEach(s => {
        const timeAgoStr = formatTimeAgo(now - (s.lastActive || s.createdAt || now));
        const devIcon = s.isMobile ? "smartphone" : "monitor";

        html += `
          <div class="p-2.5 rounded-lg border border-[#222222] bg-[#0e0e0e] opacity-75 hover:opacity-100 transition-opacity flex items-center justify-between gap-2 text-xs">
            <div class="flex items-center space-x-2.5 min-w-0 flex-1">
              <i data-lucide="${devIcon}" class="w-4 h-4 text-[#8c8c8c] flex-shrink-0" aria-hidden="true"></i>
              <div class="min-w-0 flex-1">
                <div class="text-[11px] font-semibold text-[#aaaaaa] truncate">${escapeHtml(s.name || "Устройство")} (${escapeHtml(s.deviceInfo || "Браузер")})</div>
                <div class="text-[10px] text-[#777777] font-mono">Завершено: ${timeAgoStr}</div>
              </div>
            </div>
            <button 
              type="button" 
              data-action="delete-session-history"
              data-session-id="${escapeHtml(s.id)}"
              class="p-1.5 text-[#777777] hover:text-rose-400 hover:bg-rose-950/30 rounded-lg transition-colors flex-shrink-0"
              title="Удалить запись из истории"
              aria-label="Удалить запись из истории"
            >
              <i data-lucide="trash-2" class="w-3.5 h-3.5" aria-hidden="true"></i>
            </button>
          </div>
        `;
      });
      html += `
          </div>
        </div>
      `;
    }

    container.innerHTML = html;
    initIcons(container);
  }

  async function clearInactiveSessions() {
    if (!isUnlocked || currentDeviceRole !== "master") return;
    try {
      const { error } = await getSupabase()
        .from("device_sessions")
        .delete()
        .neq("id", currentSessionId)
        .eq("status", "revoked");
      if (error) throw error;

      cachedSessionsList = await fetchSessionsFromDb();
      renderDevicesList(cachedSessionsList);
      updateSessionsUI();
      showToast("История завершённых сессий очищена", "success");
    } catch (e) {
      console.error("clearInactiveSessions error:", e);
      showToast("Ошибка при очистке истории сессий", "error");
    }
  }

  async function deleteSessionFromHistory(sessionId) {
    if (!isUnlocked || currentDeviceRole !== "master") return;
    if (sessionId === currentSessionId) {
      showToast("Нельзя удалить текущую сессию", "warning");
      return;
    }
    try {
      const { error } = await getSupabase()
        .from("device_sessions")
        .delete()
        .eq("id", sessionId);
      if (error) throw error;

      cachedSessionsList = await fetchSessionsFromDb();
      renderDevicesList(cachedSessionsList);
      updateSessionsUI();
      showToast("Запись сессии удалена", "info");
    } catch (e) {
      console.error("deleteSessionFromHistory error:", e);
    }
  }

  async function revokeSession(sessionId) {
    if (!isUnlocked || currentDeviceRole !== "master") return;
    if (sessionId === currentSessionId) {
      showToast("Нельзя отключить текущую сессию Master-устройства", "warning");
      return;
    }

    const sessionToKill = cachedSessionsList.find(s => s.id === sessionId);
    const sessionName = sessionToKill?.name || "это устройство";

    const confirmed = await customConfirm({
      title: "Завершить сессию?",
      message: `Вы уверены, что хотите завершить сессию «${sessionName}»?\n\nКомпьютер в колледже будет моментально заблокирован, а ключи удалены.`,
      confirmText: "Да, отключить",
      type: "warning"
    });

    if (!confirmed) return;

    try {
      const { error } = await getSupabase()
        .from("device_sessions")
        .update({ status: "revoked", last_active: Date.now() })
        .eq("id", sessionId);
      if (error) throw error;

      cachedSessionsList = await fetchSessionsFromDb();
      renderDevicesList(cachedSessionsList);
      updateSessionsUI();
      showToast("Сессия успешно отключена. Компьютер в колледже заблокирован.", "success");
    } catch (e) {
      console.error("revokeSession error:", e);
      showToast("Ошибка при завершении сессии", "error");
    }
  }

  async function revokeAllCollegeSessions() {
    if (!isUnlocked || currentDeviceRole !== "master") return;

    const collegeActiveCount = cachedSessionsList.filter(s => s.role === "college" && s.status === "active").length;
    if (collegeActiveCount === 0) {
      showToast("Нет активных сессий в колледже", "info");
      return;
    }

    const confirmed = await customConfirm({
      title: "Завершить ВСЕ сессии в колледже?",
      message: `Будет принудительно заблокировано компьютеров: ${collegeActiveCount}.\n\nВсе открытые вкладки в аудиториях потеряют доступ. Ваш домашний ПК продолжит работу без изменений.`,
      confirmText: "Отключить все ПК в колледже",
      type: "warning"
    });

    if (!confirmed) return;

    try {
      const { error } = await getSupabase()
        .from("device_sessions")
        .update({ status: "revoked", last_active: Date.now() })
        .eq("role", "college")
        .eq("status", "active");
      if (error) throw error;

      cachedSessionsList = await fetchSessionsFromDb();
      renderDevicesList(cachedSessionsList);
      updateSessionsUI();
      showToast(`Успешно завершено сессий колледжа: ${collegeActiveCount}`, "success");
    } catch (e) {
      console.error("revokeAllCollegeSessions error:", e);
      showToast("Ошибка при завершении сессий", "error");
    }
  }

  let isWeeklyCodeRevealed = false;
  let weeklyCodeAutoHideTimer = null;

  function updateWeeklyCodeUIElements() {
    const { code, nextMonFormatted } = getWeeklyCodeInfo();
    const hasCode = Boolean(code && /^\d{8}$/.test(code));

    const headerCodeText = document.getElementById("headerWeeklyCodeText");
    const headerEye = document.getElementById("headerCodeEyeIcon");
    if (headerCodeText) {
      headerCodeText.innerText = (isWeeklyCodeRevealed && hasCode) ? code : "********";
      if (isWeeklyCodeRevealed && hasCode) {
        headerCodeText.classList.remove("text-[#a3a3a3]");
        headerCodeText.classList.add("text-emerald-400");
      } else {
        headerCodeText.classList.remove("text-emerald-400");
        headerCodeText.classList.add("text-[#a3a3a3]");
      }
    }
    if (headerEye) {
      headerEye.setAttribute("data-lucide", isWeeklyCodeRevealed ? "eye-off" : "eye");
    }

    const modalCodeVal = document.getElementById("modalWeeklyCodeValue");
    const modalBtnText = document.getElementById("modalCodeRevealBtnText");
    const modalEye = document.getElementById("modalCodeEyeIcon");
    const modalExpires = document.getElementById("modalWeeklyCodeExpires");
    if (modalCodeVal) {
      modalCodeVal.innerText = (isWeeklyCodeRevealed && hasCode) ? code : "********";
      if (isWeeklyCodeRevealed && hasCode) {
        modalCodeVal.classList.remove("text-[#888888]");
        modalCodeVal.classList.add("text-emerald-300", "border-emerald-500/50");
      } else {
        modalCodeVal.classList.remove("text-emerald-300", "border-emerald-500/50");
        modalCodeVal.classList.add("text-[#888888]", "border-[#850000]/50");
      }
    }
    if (modalBtnText) {
      modalBtnText.innerText = isWeeklyCodeRevealed ? "Скрыть" : "Показать";
    }
    if (modalEye) {
      modalEye.setAttribute("data-lucide", isWeeklyCodeRevealed ? "eye-off" : "eye");
    }
    if (modalExpires) {
      modalExpires.innerText = `До ${nextMonFormatted}`;
    }

    for (let i = 0; i < 8; i++) {
      const digitEl = document.getElementById(`revealDigit${i}`);
      if (digitEl) {
        if (isWeeklyCodeRevealed && hasCode) {
          digitEl.innerText = code[i] || "";
          digitEl.className = "flex-1 max-w-[34px] h-11 flex items-center justify-center font-mono text-lg font-bold bg-[#161616] text-white border border-emerald-500/60 rounded-lg  transition-colors";
        } else {
          digitEl.innerText = "*";
          digitEl.className = "flex-1 max-w-[34px] h-11 flex items-center justify-center font-mono text-lg font-bold bg-[#161616] text-[#8c8c8c] border border-[#252525] rounded-lg  transition-colors";
        }
      }
    }

    const revealStatusText = document.getElementById("revealStatusText");
    const revealStatusIcon = document.getElementById("revealStatusIcon");
    const dialogToggleMaskText = document.getElementById("dialogToggleMaskText");
    const dialogEyeIcon = document.getElementById("dialogEyeIcon");
    const revealExpiresText = document.getElementById("revealExpiresText");

    if (revealStatusText) {
      revealStatusText.innerText = isWeeklyCodeRevealed 
        ? "Код открыт (скроется через 30 сек)" 
        : "Скрыто для безопасности";
      revealStatusText.className = isWeeklyCodeRevealed 
        ? "text-emerald-400 font-semibold transition-colors" 
        : "text-[#8c8c8c] group-hover:text-white transition-colors";
    }
    if (revealStatusIcon) {
      revealStatusIcon.setAttribute("data-lucide", isWeeklyCodeRevealed ? "eye-off" : "eye");
      revealStatusIcon.setAttribute("class", isWeeklyCodeRevealed 
        ? "w-3 h-3 text-emerald-400 transition-colors" 
        : "w-3 h-3 text-[#a3a3a3] group-hover:text-[#f87171] transition-colors");
    }
    if (dialogToggleMaskText) {
      dialogToggleMaskText.innerText = isWeeklyCodeRevealed ? "Скрыть код" : "Показать код";
    }
    if (dialogEyeIcon) {
      dialogEyeIcon.setAttribute("data-lucide", isWeeklyCodeRevealed ? "eye-off" : "eye");
    }
    if (revealExpiresText) {
      revealExpiresText.innerText = `Действует до ${nextMonFormatted}`;
    }

    initIcons();
  }

  function toggleWeeklyCodeMask() {
    isWeeklyCodeRevealed = !isWeeklyCodeRevealed;
    if (weeklyCodeAutoHideTimer) {
      clearTimeout(weeklyCodeAutoHideTimer);
      weeklyCodeAutoHideTimer = null;
    }

    if (isWeeklyCodeRevealed) {

      weeklyCodeAutoHideTimer = setTimeout(() => {
        isWeeklyCodeRevealed = false;
        updateWeeklyCodeUIElements();
      }, 30000);
    }

    updateWeeklyCodeUIElements();
  }

  async function openWeeklyCodeModal() {
    if (currentDeviceRole !== "master") return;
    if (!currentWeeklyCodePlain) {
      await ensureMasterWeeklyCode(false);
    }
    const modal = document.getElementById("weeklyCodeModal");
    if (!modal) return;
    updateWeeklyCodeUIElements();
    modal.classList.remove("hidden");
    trapFocus(modal);
    initIcons(modal);
  }

  function closeWeeklyCodeModal() {
    releaseFocus();
    document.getElementById("weeklyCodeModal")?.classList.add("hidden");
  }

  async function copyWeeklyCodeToClipboard() {
    if (!currentWeeklyCodePlain) {
      await ensureMasterWeeklyCode(false);
    }
    const { code } = getWeeklyCodeInfo();
    if (!code) {
      showToast("Код еще не загружен. Повторите через секунду.", "warning");
      return;
    }
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(code);
      } else {
        const textarea = document.createElement("textarea");
        textarea.value = code;
        textarea.style.position = "fixed";
        textarea.style.opacity = "0";
        document.body.appendChild(textarea);
        textarea.select();
        document.execCommand("copy");
        document.body.removeChild(textarea);
      }
      showToast(`Код для пар (${code}) скопирован в буфер!`, "success");
    } catch (e) {
      showToast(`Код для пар: ${code}`, "info");
    }
  }

  function updateNotificationBtnUI() {
    const btnText = document.getElementById("notificationBtnText");
    const bellIcon = document.getElementById("bellIcon");
    if (!btnText) return;

    if ("Notification" in window && Notification.permission === "granted") {
      btnText.innerText = "Уведомления включены";
      bellIcon?.setAttribute("data-lucide", "bell-ring");
      bellIcon?.classList.remove("text-[#a3a3a3]");
      bellIcon?.classList.add("text-emerald-400");
    } else {
      btnText.innerText = "Уведомления на ПК";
      bellIcon?.setAttribute("data-lucide", "bell");
      bellIcon?.classList.remove("text-emerald-400");
      bellIcon?.classList.add("text-[#a3a3a3]");
    }
    initIcons();
  }

  async function toggleDesktopNotifications() {
    if (!("Notification" in window)) {
      showToast("Ваш браузер не поддерживает системные уведомления", "warning");
      return;
    }

    if (Notification.permission === "granted") {
      const { code, nextMonFormatted } = getWeeklyCodeInfo();
      if (!code) return;
      try {
        new Notification("Студенческий Диск: Код для пар", {
          body: `Актуальный код на эту неделю: ${code}\nДействует до: ${nextMonFormatted}`,
          tag: "weekly-code-test"
        });
        showToast("Уведомления на ПК активны! Тестовое уведомление отправлено.", "success");
      } catch (e) {
        showToast(`Уведомления активны. Код на неделю: ${code}`, "info");
      }
      return;
    }

    if (Notification.permission !== "denied") {
      const permission = await Notification.requestPermission();
      if (permission === "granted") {
        const { code, nextMonFormatted } = getWeeklyCodeInfo();
        if (code) {
          try {
            new Notification("Уведомления на ПК включены", {
              body: `Код для пар на эту неделю: ${code}\nДействует до: ${nextMonFormatted}`
            });
          } catch (e) {}
        }
        showToast("Системные уведомления на этот ПК успешно включены!", "success");
        updateNotificationBtnUI();
      } else {
        showToast("Разрешение на уведомления отклонено в браузере", "warning");
      }
    } else {
      showToast("Уведомления заблокированы в настройках браузера", "warning");
    }
  }

  function checkAndNotifyWeeklyCodeOnMaster() {
    if (currentDeviceRole !== "master") return;

    const { weekNum, code, nextMonFormatted } = getWeeklyCodeInfo();
    const lastNotified = localStorage.getItem("disk_last_notified_week");

    updateWeeklyCodeUIElements();
    updateNotificationBtnUI();

    if (code && lastNotified !== String(weekNum)) {
      localStorage.setItem("disk_last_notified_week", String(weekNum));

      showToast(`Новый 8-значный код для колледжа на эту неделю: ${code} (до ${nextMonFormatted})`, "info");

      if ("Notification" in window && Notification.permission === "granted") {
        try {
          new Notification("Новый код для пар на эту неделю", {
            body: `Код доступа в колледже: ${code}\nДействует до: ${nextMonFormatted}`,
            tag: `weekly-code-${weekNum}`
          });
        } catch (e) {
          console.warn("Notification error:", e);
        }
      }
    }
  }

  function dispatchUiAction(actionEl) {
    if (!actionEl) return;
    const action = actionEl.dataset.action;
    if (!action) return;

    switch (action) {
      case "set-device-role":
        setDeviceRoleUI(actionEl.dataset.role || "college");
        break;
      case "select-subject":
        selectSubject(actionEl.dataset.subjectId || "ALL");
        break;
      case "select-subfolder":
        selectSubfolder(actionEl.dataset.subfolderId || null);
        break;
      case "select-subject-subfolder":
        selectSubjectAndSubfolder(actionEl.dataset.subjectId || "ALL", actionEl.dataset.subfolderId || null);
        break;
      case "open-create-subject":
        openCreateSubjectModal();
        break;
      case "close-create-subject":
        closeCreateSubjectModal();
        break;
      case "submit-create-subject":
        submitCreateSubject();
        break;
      case "open-rename-subject":
        openRenameSubjectModal(actionEl.dataset.subjectId);
        break;
      case "close-rename-subject":
        closeRenameSubjectModal();
        break;
      case "submit-rename-subject":
        submitRenameSubject();
        break;
      case "delete-subject":
        deleteSubject(actionEl.dataset.subjectId);
        break;
      case "open-create-subfolder":
        openCreateSubfolderModal(actionEl.dataset.subjectId || null);
        break;
      case "close-create-subfolder":
        closeCreateSubfolderModal();
        break;
      case "submit-create-subfolder":
        submitCreateSubfolder();
        break;
      case "open-rename-subfolder":
        openRenameSubfolderModal(actionEl.dataset.subfolderId, actionEl.dataset.subjectId || null);
        break;
      case "close-rename-subfolder":
        closeRenameSubfolderModal();
        break;
      case "submit-rename-subfolder":
        submitRenameSubfolder();
        break;
      case "delete-subfolder":
        deleteSubfolder(actionEl.dataset.subfolderId, actionEl.dataset.subjectId || null);
        break;
      case "open-preview":
        openPreview(actionEl.dataset.fileId);
        break;
      case "close-preview":
        closePreviewModal();
        break;
      case "open-move-file":
        openMoveFileModal(actionEl.dataset.fileId);
        break;
      case "close-move-file":
        closeMoveFileModal();
        break;
      case "submit-move-file":
        submitMoveFile();
        break;
      case "download-file":
        downloadFile(actionEl.dataset.fileId);
        break;
      case "delete-file":
        deleteFile(actionEl.dataset.fileId);
        break;
      case "download-zip":
        downloadCurrentSubjectZip();
        break;
      case "trigger-upload":
        triggerFileInput();
        break;
      case "close-select-upload-modal":
        closeSelectUploadSubjectModal();
        break;
      case "confirm-upload-subject":
        confirmUploadWithSelectedSubject();
        break;
      case "clear-search":
        clearSearch();
        break;
      case "clear-mobile-search":
        clearMobileSearch();
        break;
      case "toggle-mobile-search":
        toggleMobileSearch();
        break;
      case "switch-view":
        switchViewMode(actionEl.dataset.mode || "grid");
        break;
      case "lock-disk":
        handleLock();
        break;
      case "open-devices":
        openDevicesModal();
        break;
      case "close-devices":
        closeDevicesModal();
        break;
      case "clear-inactive-sessions":
        clearInactiveSessions();
        break;
      case "revoke-all-college":
        revokeAllCollegeSessions();
        break;
      case "revoke-session":
        revokeSession(actionEl.dataset.sessionId);
        break;
      case "delete-session-history":
        deleteSessionFromHistory(actionEl.dataset.sessionId);
        break;
      case "open-weekly-code":
        openWeeklyCodeModal();
        break;
      case "close-weekly-code":
        closeWeeklyCodeModal();
        break;
      case "toggle-weekly-code":
        toggleWeeklyCodeMask();
        break;
      case "copy-weekly-code":
        copyWeeklyCodeToClipboard();
        break;
      case "rotate-weekly-code":
        rotateWeeklyCode();
        break;
      case "toggle-notifications":
        toggleDesktopNotifications();
        break;
      default:
        break;
    }
  }

  function setupDelegatedEvents() {
    if (document.body.dataset.delegatedBound) return;
    document.body.dataset.delegatedBound = "1";

    const backdropClosers = {
      selectUploadSubjectModal: closeSelectUploadSubjectModal,
      createSubjectModal: closeCreateSubjectModal,
      renameSubjectModal: closeRenameSubjectModal,
      createSubfolderModal: closeCreateSubfolderModal,
      renameSubfolderModal: closeRenameSubfolderModal,
      moveFileModal: closeMoveFileModal,
      previewModal: closePreviewModal,
      devicesModal: closeDevicesModal,
      weeklyCodeModal: closeWeeklyCodeModal
    };

    document.addEventListener("click", (e) => {
      const backdropTarget = e.target;
      if (backdropTarget && backdropTarget.dataset && backdropTarget.dataset.backdropClose) {
        const closeFn = backdropClosers[backdropTarget.dataset.backdropClose];
        if (closeFn) {
          closeFn();
          return;
        }
      }

      const actionEl = e.target.closest("[data-action]");
      if (actionEl) {
        if (actionEl.closest(".nav-actions") || actionEl.closest(".file-card-actions") || actionEl.dataset.action !== "open-preview") {
          e.stopPropagation();
        }
        dispatchUiAction(actionEl);
      }
    });

    document.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      const actionEl = e.target.closest("[data-action]");
      if (!actionEl) return;
      if (actionEl.tagName === "BUTTON" || actionEl.tagName === "A" || actionEl.tagName === "INPUT") return;
      e.preventDefault();
      dispatchUiAction(actionEl);
    });
  }

  function setupInputHandlers() {
    const searchInput = document.getElementById("fileSearchInput");
    if (searchInput && !searchInput.dataset.bound) {
      searchInput.dataset.bound = "1";
      searchInput.addEventListener("input", handleSearchInput);
    }

    const mobileSearchInput = document.getElementById("mobileFileSearchInput");
    if (mobileSearchInput && !mobileSearchInput.dataset.bound) {
      mobileSearchInput.dataset.bound = "1";
      mobileSearchInput.addEventListener("input", handleMobileSearchInput);
    }

    const sortSelect = document.getElementById("fileSortSelect");
    if (sortSelect && !sortSelect.dataset.bound) {
      sortSelect.dataset.bound = "1";
      sortSelect.addEventListener("change", (e) => changeSortMode(e.target.value));
    }

    const filePicker = document.getElementById("filePickerInput");
    if (filePicker && !filePicker.dataset.bound) {
      filePicker.dataset.bound = "1";
      filePicker.addEventListener("change", handleFileInputChange);
    }

    const enterBindings = [
      ["newSubjectNameInput", submitCreateSubject],
      ["renameSubjectInput", submitRenameSubject],
      ["newSubfolderNameInput", submitCreateSubfolder],
      ["renameSubfolderInput", submitRenameSubfolder]
    ];
    enterBindings.forEach(([id, handler]) => {
      const el = document.getElementById(id);
      if (el && !el.dataset.enterBound) {
        el.dataset.enterBound = "1";
        el.addEventListener("keydown", (e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            handler();
          }
        });
      }
    });
  }

  function setupCustomDialogBackdrop() {
    const dialogModal = document.getElementById("customDialogModal");
    if (dialogModal && !dialogModal.dataset.backdropBound) {
      dialogModal.dataset.backdropBound = "1";
      dialogModal.addEventListener("click", (e) => {
        if (e.target === dialogModal) {
          const cancel = document.getElementById("dialogCancelBtn");
          if (cancel && !cancel.classList.contains("hidden")) cancel.click();
          else document.getElementById("dialogConfirmBtn")?.click();
        }
      });
    }
  }

  window.handlePinSubmit = handlePinSubmit;
  window.handleLock = handleLock;
  window.togglePinVisibility = togglePinVisibility;
  window.toggleMasterPasswordVisibility = toggleMasterPasswordVisibility;
  window.rotateWeeklyCode = rotateWeeklyCode;
  window.selectSubject = selectSubject;
  window.selectSubfolder = selectSubfolder;
  window.selectSubjectAndSubfolder = selectSubjectAndSubfolder;
  window.openCreateSubjectModal = openCreateSubjectModal;
  window.closeCreateSubjectModal = closeCreateSubjectModal;
  window.submitCreateSubject = submitCreateSubject;
  window.openRenameSubjectModal = openRenameSubjectModal;
  window.closeRenameSubjectModal = closeRenameSubjectModal;
  window.submitRenameSubject = submitRenameSubject;
  window.deleteSubject = deleteSubject;
  window.openCreateSubfolderModal = openCreateSubfolderModal;
  window.closeCreateSubfolderModal = closeCreateSubfolderModal;
  window.submitCreateSubfolder = submitCreateSubfolder;
  window.openRenameSubfolderModal = openRenameSubfolderModal;
  window.closeRenameSubfolderModal = closeRenameSubfolderModal;
  window.submitRenameSubfolder = submitRenameSubfolder;
  window.deleteSubfolder = deleteSubfolder;
  window.openMoveFileModal = openMoveFileModal;
  window.closeMoveFileModal = closeMoveFileModal;
  window.submitMoveFile = submitMoveFile;
  window.openPreview = openPreview;
  window.closePreviewModal = closePreviewModal;
  window.downloadFile = downloadFile;
  window.downloadCurrentSubjectZip = downloadCurrentSubjectZip;
  window.deleteFile = deleteFile;
  window.handleSearchInput = handleSearchInput;
  window.handleMobileSearchInput = handleMobileSearchInput;
  window.clearSearch = clearSearch;
  window.clearMobileSearch = clearMobileSearch;
  window.toggleMobileSearch = toggleMobileSearch;
  window.switchViewMode = switchViewMode;
  window.changeSortMode = changeSortMode;
  window.triggerFileInput = triggerFileInput;
  window.handleFileInputChange = handleFileInputChange;
  window.openSelectUploadSubjectModal = openSelectUploadSubjectModal;
  window.closeSelectUploadSubjectModal = closeSelectUploadSubjectModal;
  window.confirmUploadWithSelectedSubject = confirmUploadWithSelectedSubject;

  window.openDevicesModal = openDevicesModal;
  window.closeDevicesModal = closeDevicesModal;
  window.revokeSession = revokeSession;
  window.revokeAllCollegeSessions = revokeAllCollegeSessions;
  window.clearInactiveSessions = clearInactiveSessions;
  window.deleteSessionFromHistory = deleteSessionFromHistory;
  window.setDeviceRoleUI = setDeviceRoleUI;

  window.openWeeklyCodeModal = openWeeklyCodeModal;
  window.closeWeeklyCodeModal = closeWeeklyCodeModal;
  window.toggleWeeklyCodeMask = toggleWeeklyCodeMask;
  window.copyWeeklyCodeToClipboard = copyWeeklyCodeToClipboard;
  window.toggleDesktopNotifications = toggleDesktopNotifications;

})(window, document);
