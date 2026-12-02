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

  const SESSIONS_STORAGE_PATH = "sessions_db.json";
  const WEEKLY_CODE_STORAGE_PATH = "weekly_code_db.json";
  let currentSessionId = localStorage.getItem("disk_session_id") || "";
  let currentDeviceRole = localStorage.getItem("disk_device_role") || "college";
  let selectedLoginRole = localStorage.getItem("disk_is_master_device") === "true" ? "master" : "college";
  let cachedSessionsList = [];

  let lastFoldersSyncCache = "";
  let lastFilesSyncCache = "";

  const MAX_STORAGE_MB = 1000;

  const MASTER_PBKDF2_SALT = "481694462dda5c58bbc003ffd85873195f82e3e57daf997594521d933ac454e1";
  const MASTER_AES_WRAP_SALT = "f91a2c84d0e7b3159a4c6e2f8013d7b4a5e9c210f6d8a3b7";
  const MASTER_PBKDF2_ITERATIONS = 600000;
  const MASTER_PASSWORD_PBKDF2_HASH = "feeb38467ed7e0b27f4795dc8e40f83a9fc088ad5668f2a17681d07fa0559b02";

  let masterAesCryptoKey = null;
  let currentWeeklyCodePlain = null;
  let weeklyCodeDbCache = null;
  let failedPinAttempts = 0;
  let pinLockoutUntil = 0;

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
      s.crossOrigin = "anonymous";
      s.onload = () => resolve();
      s.onerror = (err) => reject(new Error(`Не удалось загрузить модуль: ${src}`));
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
    getHeaders(contentType = null) {
      const headers = {
        "Authorization": `Bearer ${SUPABASE_CONFIG.key}`,
        "apikey": SUPABASE_CONFIG.key
      };
      if (contentType) {
        headers["Content-Type"] = contentType;
      }
      return headers;
    },

    getPublicUrl(path, downloadName = null) {
      const base = `${SUPABASE_CONFIG.url}/storage/v1/object/public/${SUPABASE_CONFIG.bucket}/${path}`;
      if (downloadName) {
        return `${base}?download=${encodeURIComponent(downloadName)}`;
      }
      return base;
    },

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

    async upload(path, fileOrBlob, isJson = false) {
      const url = `${SUPABASE_CONFIG.url}/storage/v1/object/${SUPABASE_CONFIG.bucket}/${path}`;
      const contentType = isJson 
        ? "application/json; charset=utf-8" 
        : (fileOrBlob.type || "application/octet-stream");

      const headers = this.getHeaders(contentType);
      headers["x-upsert"] = "true";

      const fetchOptions = {
        method: "POST",
        headers: headers,
        body: fileOrBlob
      };

      const res = isJson
        ? await this.fetchWithTimeout(url, fetchOptions, 8000)
        : await fetch(url, fetchOptions);

      if (!res.ok) {
        const errText = await res.text();
        throw new Error(`Ошибка загрузки (${res.status}): ${errText}`);
      }
      return await res.json();
    },

    async remove(paths) {
      if (!paths || paths.length === 0) return true;
      const url = `${SUPABASE_CONFIG.url}/storage/v1/object/${SUPABASE_CONFIG.bucket}`;
      const prefixes = Array.isArray(paths) ? paths : [paths];

      try {
        const res = await this.fetchWithTimeout(url, {
          method: "DELETE",
          headers: this.getHeaders("application/json"),
          body: JSON.stringify({ prefixes })
        }, 8000);
        return res.ok;
      } catch (e) {
        console.warn("Storage remove note:", e);
        return false;
      }
    },

    async fetchJson(path) {
      try {
        const url = this.getPublicUrl(path) + "?t=" + Date.now();
        const res = await this.fetchWithTimeout(url, { cache: "no-store" }, 6000);
        if (!res.ok) return null;
        return await res.json();
      } catch (e) {
        console.warn("fetchJson note:", path, e);
        return null;
      }
    },

    async saveJson(path, data) {
      const jsonStr = JSON.stringify(data, null, 2);
      const blob = new Blob([jsonStr], { type: "application/json" });
      return await this.upload(path, blob, true);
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
    setupPinInputs();
    setupDragAndDrop();
    setupGlobalShortcuts();
    updateWeekBadge();

    setDeviceRoleUI(localStorage.getItem("disk_is_master_device") === "true" ? "master" : "college");

    const savedMasterToken = localStorage.getItem("disk_master_token");
    const savedMasterAesJwk = localStorage.getItem("disk_master_aes_jwk");
    const savedCollegeToken = localStorage.getItem("disk_college_token");
    const savedSessionId = localStorage.getItem("disk_session_id");
    const savedRole = localStorage.getItem("disk_device_role") || "college";

    localStorage.removeItem("disk_auth_pin");

    let masterAutoOk = false;
    if (savedRole === "master" && savedMasterToken && savedMasterAesJwk && timingSafeEqualStr(savedMasterToken, MASTER_PASSWORD_PBKDF2_HASH)) {
      const importedKey = await importMasterAesKeyFromJwk(savedMasterAesJwk);
      if (importedKey) {
        masterAesCryptoKey = importedKey;
        currentDeviceRole = "master";
        masterAutoOk = true;
      }
    }

    if (masterAutoOk) {
      registerCurrentSession().catch(() => {});
      await unlockDisk();
    } else if (savedCollegeToken && (await isCollegeTokenValid(savedCollegeToken))) {
      currentDeviceRole = "college";
      localStorage.setItem("disk_device_role", "college");
      localStorage.removeItem("disk_is_master_device");
      localStorage.removeItem("disk_master_token");
      localStorage.removeItem("disk_master_aes_jwk");

      if (savedSessionId) {
        const isRevoked = await isSessionRevokedInCloud(savedSessionId);
        if (isRevoked) {
          localStorage.removeItem("disk_college_token");
          localStorage.removeItem("disk_session_id");
          localStorage.removeItem("disk_device_role");
          showPinScreen();
          customAlert({
            title: "Доступ закрыт",
            message: "Предыдущая сессия на этом ПК была завершена удаленно с вашего основного устройства.",
            type: "warning"
          });
          startBackgroundSync();
          return;
        }
      }
      registerCurrentSession().catch(() => {});
      await unlockDisk();
    } else {
      localStorage.removeItem("disk_college_token");
      localStorage.removeItem("disk_master_token");
      localStorage.removeItem("disk_master_aes_jwk");
      showPinScreen();
    }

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
      if (e.key === "Escape") {
        const previewModal = document.getElementById("previewModal");
        const createModal = document.getElementById("createSubjectModal");
        const renameModal = document.getElementById("renameSubjectModal");
        const uploadSelectModal = document.getElementById("selectUploadSubjectModal");
        const devicesModal = document.getElementById("devicesModal");
        const weeklyCodeModal = document.getElementById("weeklyCodeModal");

        if (previewModal && !previewModal.classList.contains("hidden")) {
          closePreviewModal();
        } else if (createModal && !createModal.classList.contains("hidden")) {
          closeCreateSubjectModal();
        } else if (renameModal && !renameModal.classList.contains("hidden")) {
          closeRenameSubjectModal();
        } else if (uploadSelectModal && !uploadSelectModal.classList.contains("hidden")) {
          closeSelectUploadSubjectModal();
        } else if (devicesModal && !devicesModal.classList.contains("hidden")) {
          closeDevicesModal();
        } else if (weeklyCodeModal && !weeklyCodeModal.classList.contains("hidden")) {
          closeWeeklyCodeModal();
        }
      }
    });
  }

  function sha256Sync(ascii) {
    function rightRotate(value, amount) {
      return (value >>> amount) | (value << (32 - amount));
    }
    const mathPow = Math.pow;
    const lengthProperty = 'length';
    let i, j;
    let result = '';
    const words = [];
    const hash = [
      0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
      0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19
    ];
    const k = [
      0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
      0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
      0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
      0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
      0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
      0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
      0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
      0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
    ];

    const utf8 = unescape(encodeURIComponent(ascii));
    const len = utf8.length;
    for (i = 0; i < len; i++) {
      words[i >> 2] = (words[i >> 2] || 0) | ((utf8.charCodeAt(i) & 0xff) << (24 - (i % 4) * 8));
    }
    words[len >> 2] = (words[len >> 2] || 0) | (0x80 << (24 - (len % 4) * 8));
    const totalWords = (((len + 8) >> 6) + 1) * 16;
    for (i = (len >> 2) + 1; i < totalWords; i++) {
      words[i] = 0;
    }
    words[totalWords - 1] = len * 8;

    for (j = 0; j < totalWords; j += 16) {
      const w = [];
      for (i = 0; i < 16; i++) {
        w[i] = words[j + i] | 0;
      }
      for (i = 16; i < 64; i++) {
        const gamma0 = rightRotate(w[i - 15], 7) ^ rightRotate(w[i - 15], 18) ^ (w[i - 15] >>> 3);
        const gamma1 = rightRotate(w[i - 2], 17) ^ rightRotate(w[i - 2], 19) ^ (w[i - 2] >>> 10);
        w[i] = ((w[i - 16] + gamma0 + w[i - 7] + gamma1) | 0);
      }

      let [a, b, c, d, e, f, g, h] = hash;

      for (i = 0; i < 64; i++) {
        const s1 = rightRotate(e, 6) ^ rightRotate(e, 11) ^ rightRotate(e, 25);
        const ch = (e & f) ^ ((~e) & g);
        const temp1 = ((h + s1 + ch + k[i] + w[i]) | 0);
        const s0 = rightRotate(a, 2) ^ rightRotate(a, 13) ^ rightRotate(a, 22);
        const maj = (a & b) ^ (a & c) ^ (b & c);
        const temp2 = ((s0 + maj) | 0);

        h = g;
        g = f;
        f = e;
        e = ((d + temp1) | 0);
        d = c;
        c = b;
        b = a;
        a = ((temp1 + temp2) | 0);
      }

      hash[0] = (hash[0] + a) | 0;
      hash[1] = (hash[1] + b) | 0;
      hash[2] = (hash[2] + c) | 0;
      hash[3] = (hash[3] + d) | 0;
      hash[4] = (hash[4] + e) | 0;
      hash[5] = (hash[5] + f) | 0;
      hash[6] = (hash[7] ? hash[6] + g : hash[6] + g) | 0;
      hash[7] = (hash[7] + h) | 0;
    }

    for (i = 0; i < 8; i++) {
      result += ('00000000' + (hash[i] >>> 0).toString(16)).slice(-8);
    }
    return result.toLowerCase();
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

  function timingSafeEqualStr(a, b) {
    if (typeof a !== "string" || typeof b !== "string") return false;
    if (a.length !== b.length) return false;
    let diff = 0;
    for (let i = 0; i < a.length; i++) {
      diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
    }
    return diff === 0;
  }

  function bytesToHex(bytes) {
    return Array.from(bytes).map(b => ("0" + b.toString(16)).slice(-2)).join("");
  }

  function bytesToBase64(bytes) {
    let bin = "";
    for (let i = 0; i < bytes.length; i++) {
      bin += String.fromCharCode(bytes[i]);
    }
    return btoa(bin);
  }

  function base64ToBytes(b64) {
    const bin = atob(b64);
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      arr[i] = bin.charCodeAt(i);
    }
    return arr;
  }

  async function derivePbkdf2HashHex(secret, saltStr, iterations = MASTER_PBKDF2_ITERATIONS) {
    if (!secret || !saltStr || !window.crypto || !crypto.subtle || !window.TextEncoder) {
      return null;
    }
    const enc = new TextEncoder();
    const keyMaterial = await crypto.subtle.importKey(
      "raw",
      enc.encode(secret),
      "PBKDF2",
      false,
      ["deriveBits"]
    );
    const derivedBits = await crypto.subtle.deriveBits(
      {
        name: "PBKDF2",
        salt: enc.encode(saltStr),
        iterations: iterations,
        hash: "SHA-256"
      },
      keyMaterial,
      256
    );
    return bytesToHex(new Uint8Array(derivedBits));
  }

  async function deriveMasterHashHex(password) {
    return await derivePbkdf2HashHex(password, MASTER_PBKDF2_SALT, MASTER_PBKDF2_ITERATIONS);
  }

  async function deriveMasterAesKey(password) {
    if (!password || !window.crypto || !crypto.subtle || !window.TextEncoder) {
      return null;
    }
    const enc = new TextEncoder();
    const keyMaterial = await crypto.subtle.importKey(
      "raw",
      enc.encode(password),
      "PBKDF2",
      false,
      ["deriveKey"]
    );
    return await crypto.subtle.deriveKey(
      {
        name: "PBKDF2",
        salt: enc.encode(MASTER_AES_WRAP_SALT),
        iterations: MASTER_PBKDF2_ITERATIONS,
        hash: "SHA-256"
      },
      keyMaterial,
      { name: "AES-GCM", length: 256 },
      true,
      ["encrypt", "decrypt"]
    );
  }

  async function exportMasterAesKeyToJwk(aesKey) {
    if (!aesKey || !window.crypto || !crypto.subtle) return null;
    try {
      return JSON.stringify(await crypto.subtle.exportKey("jwk", aesKey));
    } catch (e) {
      return null;
    }
  }

  async function importMasterAesKeyFromJwk(jwkStr) {
    if (!jwkStr || !window.crypto || !crypto.subtle) return null;
    try {
      const jwk = JSON.parse(jwkStr);
      return await crypto.subtle.importKey(
        "jwk",
        jwk,
        { name: "AES-GCM" },
        true,
        ["encrypt", "decrypt"]
      );
    } catch (e) {
      return null;
    }
  }

  async function encryptWeeklyCodeForMaster(code, weekNum, aesKey) {
    const enc = new TextEncoder();
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const plaintext = enc.encode(JSON.stringify({ code, weekNum }));
    const cipherBuf = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv },
      aesKey,
      plaintext
    );
    return {
      iv: bytesToBase64(iv),
      ciphertext: bytesToBase64(new Uint8Array(cipherBuf))
    };
  }

  async function decryptWeeklyCodeForMaster(encryptedObj, aesKey) {
    if (!encryptedObj || !encryptedObj.iv || !encryptedObj.ciphertext || !aesKey) {
      return null;
    }
    try {
      const iv = base64ToBytes(encryptedObj.iv);
      const data = base64ToBytes(encryptedObj.ciphertext);
      const plainBuf = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv },
        aesKey,
        data
      );
      const dec = new TextDecoder().decode(plainBuf);
      return JSON.parse(dec);
    } catch (e) {
      return null;
    }
  }

  function generateRandom8DigitCode() {
    const max = 100000000;
    const limit = Math.floor(0x100000000 / max) * max;
    const arr = new Uint32Array(1);
    let rand = 0;
    do {
      crypto.getRandomValues(arr);
      rand = arr[0];
    } while (rand >= limit);
    return String(rand % max).padStart(8, "0");
  }

  async function ensureMasterWeeklyCode(forceRotate = false) {
    if (currentDeviceRole !== "master" || !masterAesCryptoKey) return null;
    const { weekNum } = getCurrentWeekMeta();

    try {
      const db = forceRotate ? null : await StorageService.fetchJson(WEEKLY_CODE_STORAGE_PATH);
      if (db && db.weekNum === weekNum && db.encryptedForMaster && db.verifierHash) {
        const decrypted = await decryptWeeklyCodeForMaster(db.encryptedForMaster, masterAesCryptoKey);
        if (decrypted && decrypted.weekNum === weekNum && /^\d{8}$/.test(String(decrypted.code))) {
          currentWeeklyCodePlain = String(decrypted.code);
          weeklyCodeDbCache = db;
          return currentWeeklyCodePlain;
        }
      }

      const newCode = generateRandom8DigitCode();
      const saltBytes = crypto.getRandomValues(new Uint8Array(16));
      const saltHex = bytesToHex(saltBytes);
      const verifierHash = await derivePbkdf2HashHex(newCode, saltHex, MASTER_PBKDF2_ITERATIONS);
      const encryptedForMaster = await encryptWeeklyCodeForMaster(newCode, weekNum, masterAesCryptoKey);

      const payload = {
        weekNum,
        salt: saltHex,
        iterations: MASTER_PBKDF2_ITERATIONS,
        verifierHash,
        encryptedForMaster,
        updatedAt: Date.now()
      };

      await StorageService.saveJson(WEEKLY_CODE_STORAGE_PATH, payload);
      currentWeeklyCodePlain = newCode;
      weeklyCodeDbCache = payload;
      return newCode;
    } catch (e) {
      console.warn("ensureMasterWeeklyCode error:", e);
      return currentWeeklyCodePlain;
    }
  }

  async function rotateWeeklyCode() {
    if (currentDeviceRole !== "master") return;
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

  async function isMasterPinValid(inputPassword) {
    if (!inputPassword) return false;
    const derivedHash = await deriveMasterHashHex(String(inputPassword));
    return timingSafeEqualStr(derivedHash, MASTER_PASSWORD_PBKDF2_HASH);
  }

  async function isWeeklyPinValid(inputPin) {
    if (!inputPin) return { ok: false, reason: "invalid" };
    const trimmed = inputPin.toString().trim();
    if (!/^\d{8}$/.test(trimmed)) return { ok: false, reason: "invalid" };

    const { weekNum } = getCurrentWeekMeta();
    const db = await StorageService.fetchJson(WEEKLY_CODE_STORAGE_PATH);
    if (!db || db.weekNum !== weekNum || !db.salt || !db.verifierHash) {
      return { ok: false, reason: "not_issued" };
    }

    const iterations = Number(db.iterations) || MASTER_PBKDF2_ITERATIONS;
    const computedHash = await derivePbkdf2HashHex(trimmed, db.salt, iterations);
    if (!computedHash || !timingSafeEqualStr(computedHash, db.verifierHash)) {
      return { ok: false, reason: "invalid" };
    }
    return { ok: true, verifierHash: computedHash, weekNum };
  }

  async function isCollegeTokenValid(tokenStr) {
    if (!tokenStr) return false;
    try {
      const parsed = JSON.parse(tokenStr);
      const { weekNum } = getCurrentWeekMeta();
      if (!parsed || parsed.weekNum !== weekNum || !parsed.verifierHash) return false;
      const db = await StorageService.fetchJson(WEEKLY_CODE_STORAGE_PATH);
      if (!db || db.weekNum !== weekNum || !db.verifierHash) return false;
      return timingSafeEqualStr(parsed.verifierHash, db.verifierHash);
    } catch (e) {
      return false;
    }
  }

  function showPinScreen() {
    isUnlocked = false;
    document.getElementById("pinScreen")?.classList.remove("hidden");
    document.getElementById("mainApp")?.classList.add("hidden");
    clearPinInputs();
    setTimeout(() => {
      if (selectedLoginRole === "master") {
        document.getElementById("masterPasswordInput")?.focus();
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

    if (currentDeviceRole === "master") {
      devicesBtn?.classList.remove("hidden");
      devicesBtn?.classList.add("inline-flex");

      weeklyCodeWidget?.classList.remove("hidden");
      weeklyCodeWidget?.classList.add("inline-flex");
      await ensureMasterWeeklyCode(false);
      checkAndNotifyWeeklyCodeOnMaster();
    } else {
      devicesBtn?.classList.add("hidden");
      devicesBtn?.classList.remove("inline-flex");

      weeklyCodeWidget?.classList.add("hidden");
      weeklyCodeWidget?.classList.remove("inline-flex");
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
    masterAesCryptoKey = null;
    currentWeeklyCodePlain = null;
    weeklyCodeDbCache = null;
    isUnlocked = false;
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
      const masterInput = document.getElementById("masterPasswordInput");
      const masterVal = masterInput ? masterInput.value : "";
      if (!masterVal) {
        if (errorEl) {
          errorEl.innerText = "Пожалуйста, введите мастер-пароль.";
          errorEl.classList.remove("hidden");
        }
        if (masterInput) {
          masterInput.classList.add("border-red-500");
          setTimeout(() => masterInput.classList.remove("border-red-500"), 600);
          masterInput.focus();
        }
        return;
      }
      processPinAttempt(masterVal);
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
      const rememberCheckbox = document.getElementById("rememberPinCheckbox");

      if (selectedLoginRole === "master") {
        const derivedHash = await deriveMasterHashHex(String(secret));
        if (!timingSafeEqualStr(derivedHash, MASTER_PASSWORD_PBKDF2_HASH)) {
          failedPinAttempts++;
          if (failedPinAttempts >= 5) {
            pinLockoutUntil = Date.now() + 30000;
          }
          if (errorEl) {
            errorEl.innerText = "Неверный мастер-пароль! Попробуйте снова.";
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
        masterAesCryptoKey = await deriveMasterAesKey(String(secret));
        currentDeviceRole = "master";
        localStorage.setItem("disk_is_master_device", "true");
        localStorage.setItem("disk_device_role", "master");
        localStorage.removeItem("disk_auth_pin");
        localStorage.removeItem("disk_college_token");

        if (rememberCheckbox && rememberCheckbox.checked && derivedHash) {
          localStorage.setItem("disk_master_token", derivedHash);
          const jwkStr = await exportMasterAesKeyToJwk(masterAesCryptoKey);
          if (jwkStr) {
            localStorage.setItem("disk_master_aes_jwk", jwkStr);
          }
        } else {
          localStorage.removeItem("disk_master_token");
          localStorage.removeItem("disk_master_aes_jwk");
        }
      } else {
        const check = await isWeeklyPinValid(secret);
        if (!check.ok) {
          if (check.reason === "not_issued") {
            if (errorEl) {
              errorEl.innerText = "Код на эту неделю ещё не сгенерирован. Войдите сначала с «Основного ПК», чтобы активировать код.";
              errorEl.classList.remove("hidden");
            }
          } else {
            failedPinAttempts++;
            if (failedPinAttempts >= 5) {
              pinLockoutUntil = Date.now() + 30000;
            }
            if (errorEl) {
              errorEl.innerText = "Неверный код доступа! Попробуйте снова.";
              errorEl.classList.remove("hidden");
            }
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

        failedPinAttempts = 0;
        pinLockoutUntil = 0;
        currentDeviceRole = "college";
        localStorage.removeItem("disk_is_master_device");
        localStorage.removeItem("disk_master_token");
        localStorage.removeItem("disk_master_aes_jwk");
        localStorage.removeItem("disk_auth_pin");
        localStorage.setItem("disk_device_role", "college");

        if (rememberCheckbox && rememberCheckbox.checked) {
          localStorage.setItem("disk_college_token", JSON.stringify({
            weekNum: check.weekNum,
            verifierHash: check.verifierHash
          }));
        } else {
          localStorage.removeItem("disk_college_token");
        }
      }

      errorEl?.classList.add("hidden");

      registerCurrentSession().catch(() => {});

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
    return list.map(f => ({
      id: f.id,
      name: f.name,
      createdAt: f.createdAt || new Date().toISOString(),
      subfolders: Array.isArray(f.subfolders) ? f.subfolders.map(s => ({
        id: s.id,
        name: s.name,
        createdAt: s.createdAt || new Date().toISOString()
      })) : []
    }));
  }

  function formatFolderSize(files) {
    const bytes = (files || []).reduce((acc, f) => acc + (f.size || 0), 0);
    if (bytes < 1024) return bytes + " Б";
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " КБ";
    return (bytes / (1024 * 1024)).toFixed(1) + " МБ";
  }

  async function syncFoldersFromCloud() {
    const data = await StorageService.fetchJson("folders_db.json");
    
    if (data === null || data === undefined) {
      return false;
    }

    const dataStr = JSON.stringify(data);
    if (dataStr === lastFoldersSyncCache) {
      return false;
    }
    lastFoldersSyncCache = dataStr;

    if (Array.isArray(data) && data.length > 0) {
      foldersDb = normalizeFolders(data);
      return true;
    }

    if (Array.isArray(data) && data.length === 0 && foldersDb.length === 0 && typeof DEFAULT_SUBJECTS !== "undefined") {
      foldersDb = normalizeFolders(DEFAULT_SUBJECTS);
      await saveFoldersToCloud();
      return true;
    }
    return false;
  }

  async function saveFoldersToCloud() {
    try {
      lastFoldersSyncCache = JSON.stringify(foldersDb);
      await StorageService.saveJson("folders_db.json", foldersDb);
    } catch (e) {
      console.warn("Failed to save folders:", e);
      showToast("Не удалось синхронизировать папки с облаком", "error");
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
        onclick="selectSubject('ALL')"
        onkeydown="if(event.key === 'Enter' || event.key === ' ') { event.preventDefault(); selectSubject('ALL'); }"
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

      html += `
        <div class="space-y-0.5">
          <div 
            role="button"
            tabindex="0"
            aria-current="${isSelected && !currentSubfolderId ? 'true' : 'false'}"
            onclick="selectSubject('${safeFolderId}')"
            onkeydown="if(event.key === 'Enter' || event.key === ' ') { event.preventDefault(); selectSubject('${safeFolderId}'); }"
            class="nav-item ${isSelected && !currentSubfolderId ? 'active' : ''}"
          >
            <i data-lucide="${isSelected ? 'folder-open' : 'folder'}" class="icon" style="color: ${isSelected ? 'var(--accent)' : '#f5a623'}"></i>
            <span class="truncate font-medium">${escapeHtml(folder.name)}</span>
            <span class="nav-count">${count}</span>

            <div class="nav-actions" onclick="event.stopPropagation()">
              <button 
                type="button"
                onclick="event.stopPropagation(); openCreateSubfolderModal('${safeFolderId}')"
                title="Создать подпапку"
                aria-label="Создать подпапку в ${escapeHtml(folder.name)}"
                class="nav-action-btn"
              >
                <i data-lucide="folder-plus" style="width:12px;height:12px"></i>
              </button>
              <button 
                type="button"
                onclick="event.stopPropagation(); openRenameSubjectModal('${safeFolderId}')"
                title="Переименовать предмет"
                aria-label="Переименовать предмет ${escapeHtml(folder.name)}"
                class="nav-action-btn"
              >
                <i data-lucide="pencil" style="width:12px;height:12px"></i>
              </button>
              <button 
                type="button"
                onclick="event.stopPropagation(); deleteSubject('${safeFolderId}')"
                title="Удалить предмет"
                aria-label="Удалить предмет ${escapeHtml(folder.name)}"
                class="nav-action-btn danger"
              >
                <i data-lucide="trash-2" style="width:12px;height:12px"></i>
              </button>
            </div>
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
              onclick="event.stopPropagation(); selectSubjectAndSubfolder('${safeFolderId}', '${safeSubId}')"
              class="nav-item text-xs !py-1 ${isSubSelected ? 'active' : ''}"
            >
              <i data-lucide="corner-down-right" class="icon !w-3.5 !h-3.5" style="color: ${isSubSelected ? 'var(--accent)' : 'var(--text-3)'}"></i>
              <span class="truncate">${escapeHtml(sub.name)}</span>
              <span class="nav-count">${subCount}</span>
              <div class="nav-actions" onclick="event.stopPropagation()">
                <button class="nav-action-btn" onclick="openRenameSubfolderModal('${safeSubId}')" title="Переименовать подпапку">
                  <i data-lucide="pencil" style="width:11px;height:11px"></i>
                </button>
                <button class="nav-action-btn danger" onclick="deleteSubfolder('${safeSubId}')" title="Удалить подпапку">
                  <i data-lucide="trash-2" style="width:11px;height:11px"></i>
                </button>
              </div>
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
        createSubBtn.classList.remove("hidden");
        createSubBtn.classList.add("inline-flex");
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

    foldersDb.push(newSubject);
    await saveFoldersToCloud();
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
      folder.name = newName;
      await saveFoldersToCloud();
      closeRenameSubjectModal();
      updateHeaderBreadcrumbs();
      renderSubjectsNav();
      showToast(`Предмет переименован в «${newName}»`, "success");
    }
  }

  async function deleteSubject(id) {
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

    filesDb = filesDb.filter(f => f.folderId !== id);
    foldersDb = foldersDb.filter(f => f.id !== id);

    await saveFoldersToCloud();
    await saveFilesToCloud();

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

    folder.subfolders.push(newSubfolder);
    await saveFoldersToCloud();
    closeCreateSubfolderModal();
    selectSubjectAndSubfolder(folder.id, newSubfolder.id);
    showToast(`Папка «${name}» успешно создана!`, "success");
  }

  function openRenameSubfolderModal(subId) {
    const folder = foldersDb.find(f => f.id === currentSubjectId);
    if (!folder || !folder.subfolders) return;
    const sub = folder.subfolders.find(s => s.id === subId);
    if (!sub) return;

    const modal = document.getElementById("renameSubfolderModal");
    const input = document.getElementById("renameSubfolderInput");
    const idHolder = document.getElementById("renameSubfolderId");
    if (!modal || !input || !idHolder) return;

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
  }

  async function submitRenameSubfolder() {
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

    const folder = foldersDb.find(f => f.id === currentSubjectId);
    if (!folder || !folder.subfolders) return;
    const sub = folder.subfolders.find(s => s.id === id);
    if (sub) {
      sub.name = newName;
      await saveFoldersToCloud();
      closeRenameSubfolderModal();
      updateHeaderBreadcrumbs();
      renderSubjectsNav();
      renderFiles();
      showToast(`Папка переименована в «${newName}»`, "success");
    }
  }

  async function deleteSubfolder(subId) {
    const folder = foldersDb.find(f => f.id === currentSubjectId);
    if (!folder || !folder.subfolders) return;
    const sub = folder.subfolders.find(s => s.id === subId);
    if (!sub) return;

    const subFiles = filesDb.filter(f => f.folderId === currentSubjectId && f.subfolderId === subId);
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
      filesDb = filesDb.filter(f => !(f.folderId === currentSubjectId && f.subfolderId === subId));
      await saveFilesToCloud();
    }

    folder.subfolders = folder.subfolders.filter(s => s.id !== subId);
    await saveFoldersToCloud();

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
      file.folderId = targetFolderId;
      file.subfolderId = finalSubId;
      await saveFilesToCloud();
      closeMoveFileModal();
      renderSubjectsNav();
      renderFiles();
      showToast(`Файл «${file.name}» перемещён!`, "success");
    }
  }

  async function syncFilesFromCloud() {
    const data = await StorageService.fetchJson("cloud_index.json");
    if (data === null || data === undefined) {
      return false;
    }

    const dataStr = JSON.stringify(data);
    if (dataStr === lastFilesSyncCache) {
      return false;
    }
    lastFilesSyncCache = dataStr;

    if (Array.isArray(data)) {
      filesDb = data;
      return true;
    }
    return false;
  }

  async function saveFilesToCloud() {
    try {
      lastFilesSyncCache = JSON.stringify(filesDb);
      await StorageService.saveJson("cloud_index.json", filesDb);
    } catch (e) {
      console.warn("Failed to save files index:", e);
      showToast("Ошибка сохранения списка файлов", "error");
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
        onclick="selectSubjectAndSubfolder('${safeFolderId}', '${safeSubId}')"
        onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault(); selectSubjectAndSubfolder('${safeFolderId}', '${safeSubId}');}"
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

        <div class="flex items-center space-x-0.5 ml-2 flex-shrink-0 opacity-80 group-hover:opacity-100 transition-opacity" onclick="event.stopPropagation()">
          <button 
            type="button"
            onclick="event.stopPropagation(); openRenameSubfolderModal('${safeSubId}')" 
            title="Переименовать папку"
            aria-label="Переименовать папку ${escapeHtml(sub.name)}"
            class="w-7 h-7 flex items-center justify-center text-[#a3a3a3] hover:text-[#f87171] hover:bg-[#850000]/15 rounded-lg transition-colors"
          >
            <i data-lucide="edit-2" class="w-3.5 h-3.5" aria-hidden="true"></i>
          </button>
          <button 
            type="button"
            onclick="event.stopPropagation(); deleteSubfolder('${safeSubId}')" 
            title="Удалить папку"
            aria-label="Удалить папку ${escapeHtml(sub.name)}"
            class="w-7 h-7 flex items-center justify-center text-[#a3a3a3] hover:text-rose-400 hover:bg-rose-500/15 rounded-lg transition-colors"
          >
            <i data-lucide="trash-2" class="w-3.5 h-3.5" aria-hidden="true"></i>
          </button>
        </div>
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

      let html = `
        <!-- Subfolder Back Navigation Pill -->
        <div class="flex items-center justify-between bg-[#141414] border border-[#242424] rounded-md px-3.5 py-2.5 mb-4 ">
          <button 
            type="button"
            onclick="selectSubfolder(null)" 
            class="inline-flex items-center space-x-2 text-xs font-bold text-[#cccccc] hover:text-[#f87171] transition-colors"
          >
            <i data-lucide="arrow-left" class="w-4 h-4 text-[#ef4444]" aria-hidden="true"></i>
            <span>Назад к предмету «${escapeHtml(folder.name)}»</span>
          </button>
          
          <div class="flex items-center space-x-1.5">
            <button 
              type="button"
              onclick="openRenameSubfolderModal('${safeSubId}')" 
              class="inline-flex items-center space-x-1 px-2.5 py-1 text-xs text-[#a3a3a3] hover:text-white bg-[#1a1a1a] hover:bg-[#222222] rounded-lg border border-[#2a2a2a] transition-colors"
              title="Переименовать эту папку"
            >
              <i data-lucide="edit-2" class="w-3.5 h-3.5" aria-hidden="true"></i>
              <span class="hidden sm:inline">Переименовать</span>
            </button>
            <button 
              type="button"
              onclick="deleteSubfolder('${safeSubId}')" 
              class="inline-flex items-center space-x-1 px-2.5 py-1 text-xs text-rose-400 hover:text-white bg-rose-500/10 hover:bg-rose-500/30 rounded-lg border border-rose-500/20 transition-colors"
              title="Удалить эту папку"
            >
              <i data-lucide="trash-2" class="w-3.5 h-3.5" aria-hidden="true"></i>
              <span class="hidden sm:inline">Удалить папку</span>
            </button>
          </div>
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
                onclick="triggerFileInput()" 
                class="mt-4 px-4 py-2.5 btn-tactile-primary text-white rounded-md text-xs font-bold font-semibold inline-flex items-center space-x-1.5"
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
              <button 
                onclick="openCreateSubfolderModal()" 
                class="px-4 py-2.5 btn-tactile-primary text-white rounded-md text-xs font-bold font-semibold inline-flex items-center space-x-1.5"
              >
                <i data-lucide="folder-plus" class="w-3.5 h-3.5" aria-hidden="true"></i>
                <span>Создать папку</span>
              </button>
              <button 
                onclick="triggerFileInput()" 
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
              <button 
                onclick="openCreateSubfolderModal()" 
                class="inline-flex items-center space-x-1 px-2.5 py-1 text-xs font-bold text-[#f87171] hover:text-white bg-[#850000]/15 hover:bg-[#970000] rounded-lg border border-[#850000]/30 transition-colors"
              >
                <i data-lucide="folder-plus" class="w-3.5 h-3.5" aria-hidden="true"></i>
                <span>Создать папку</span>
              </button>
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
            <button onclick="triggerFileInput()" class="mt-2.5 px-3.5 py-1.5 btn-tactile-secondary text-xs text-[#cccccc] hover:text-white rounded-lg inline-flex items-center space-x-1.5 font-medium">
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
              onclick="triggerFileInput()" 
              class="mt-4 px-4 py-2.5 btn-tactile-primary text-white rounded-md text-xs font-bold font-semibold inline-flex items-center space-x-1.5"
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

    return `
      <div class="file-card group" onclick="openPreview('${safeId}')">
        <div class="file-card-actions" onclick="event.stopPropagation()">
          <button onclick="openPreview('${safeId}')" title="Предпросмотр"><i data-lucide="eye" style="width:12px;height:12px"></i></button>
          <button onclick="openMoveFileModal('${safeId}')" title="Переместить"><i data-lucide="folder-input" style="width:12px;height:12px"></i></button>
          <button onclick="downloadFile('${safeId}')" title="Скачать"><i data-lucide="download" style="width:12px;height:12px"></i></button>
          <button class="danger" onclick="deleteFile('${safeId}')" title="Удалить"><i data-lucide="trash-2" style="width:12px;height:12px"></i></button>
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
      <div class="p-3 flex items-center justify-between hover:bg-[var(--bg-hover)] transition-colors text-xs gap-3 border-b border-[var(--border)] cursor-pointer" onclick="openPreview('${safeId}')">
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

        <div class="flex items-center space-x-3 flex-shrink-0 text-[var(--text-3)]" onclick="event.stopPropagation()">
          <span class="font-mono text-[11px]">${escapeHtml(file.sizeText || '')}</span>
          <span class="text-[11px] hidden sm:inline">${escapeHtml(file.uploadedAt || '')}</span>
          
          <div class="flex items-center space-x-1">
            <button onclick="openPreview('${safeId}')" title="Предпросмотр" class="nav-action-btn">
              <i data-lucide="eye" style="width:13px;height:13px"></i>
            </button>
            <button onclick="openMoveFileModal('${safeId}')" title="Переместить" class="nav-action-btn">
              <i data-lucide="folder-input" style="width:13px;height:13px"></i>
            </button>
            <button onclick="downloadFile('${safeId}')" title="Скачать" class="nav-action-btn">
              <i data-lucide="download" style="width:13px;height:13px"></i>
            </button>
            <button onclick="deleteFile('${safeId}')" title="Удалить" class="nav-action-btn danger">
              <i data-lucide="trash-2" style="width:13px;height:13px"></i>
            </button>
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
      const ext = cleanExt || 'bin';
      const fileId = "f_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8);
      const storageKey = `files/${fileId}.${ext}`;

      try {
        await StorageService.upload(storageKey, file);

        const pubUrl = StorageService.getPublicUrl(storageKey);
        const sizeBytes = file.size || 0;
        let sizeText = (sizeBytes / 1024).toFixed(1) + " КБ";
        if (sizeBytes > 1024 * 1024) {
          sizeText = (sizeBytes / (1024 * 1024)).toFixed(1) + " МБ";
        }

        const fileEntry = {
          id: fileId,
          name: file.name,
          folderId: targetFolderId,
          subfolderId: targetSubfolderId || null,
          size: sizeBytes,
          sizeText: sizeText,
          storageKey: storageKey,
          url: pubUrl,
          uploadedAt: new Date().toLocaleDateString("ru-RU") + " " + new Date().toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" })
        };

        currentTotalBytes += sizeBytes;
        filesDb.unshift(fileEntry);
        successCount++;

        await saveFilesToCloud();
      } catch (err) {
        console.error("Upload failed for file:", file.name, err);
        const isSizeLimit = err.message && (err.message.includes("413") || err.message.includes("Payload too large") || err.message.includes("EntityTooLarge"));
        if (isSizeLimit) {
          showToast(`Файл «${file.name}» превышает лимит хранилища (50 МБ)`, "error");
          await customAlert({
            title: "Превышен лимит облака",
            message: `Не удалось загрузить «${file.name}»: файл превышает максимальный лимит хранилища (50 МБ на файл).`,
            type: "error",
            confirmText: "Закрыть"
          });
        } else {
          const shortErr = (err && err.message) ? err.message.replace(/^Error:\s*/, "") : "сбой сети"; showToast(`Ошибка загрузки: ${file.name} (${shortErr})`, "error");
        }
      }
    }

    await saveFilesToCloud();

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
    const file = filesDb.find(f => f.id === fileId);
    if (!file || !file.url) return;

    showToast(`Скачивание: ${file.name}...`, "info");

    const downloadUrl = file.url.includes("?") 
      ? `${file.url}&download=${encodeURIComponent(file.name)}`
      : `${file.url}?download=${encodeURIComponent(file.name)}`;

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
          loadScript("https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js"),
          loadScript("https://cdnjs.cloudflare.com/ajax/libs/FileSaver.js/2.0.5/FileSaver.min.js")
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
          if (!f.url) continue;

          try {
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), 20000);
            const resp = await fetch(f.url, { signal: controller.signal });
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

    filesDb = filesDb.filter(f => f.id !== fileId);
    await saveFilesToCloud();

    renderSubjectsNav();
    renderFiles();
    showToast(`Файл «${file.name}» удалён`, "info");
  }

  function sanitizeHtml(dirtyHtml) {
    const parser = new DOMParser();
    const doc = parser.parseFromString(dirtyHtml || "", "text/html");

    const allowedTags = new Set([
      "p", "span", "div", "h1", "h2", "h3", "h4", "h5", "h6",
      "b", "strong", "i", "em", "u", "s", "strike", "small", "sub", "sup",
      "table", "thead", "tbody", "tfoot", "tr", "th", "td", "caption", "colgroup", "col",
      "ul", "ol", "li", "dl", "dt", "dd",
      "blockquote", "pre", "code", "br", "hr", "img"
    ]);

    const allowedAttrs = new Set(["class", "style", "title", "alt", "src", "width", "height", "colspan", "rowspan"]);

    function cleanNode(node) {
      if (node.nodeType === 3) return;
      if (node.nodeType !== 1) {
        node.remove();
        return;
      }

      const tagName = node.tagName.toLowerCase();
      if (!allowedTags.has(tagName)) {
        if (["script", "iframe", "object", "embed", "svg", "math", "details", "summary", "style", "link", "meta", "base", "form", "input", "button", "textarea", "select"].includes(tagName)) {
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
          if (!/^https?:\/\/|^blob:|^data:image\/(png|jpe?g|gif|webp);base64,/i.test(val)) {
            node.removeAttribute(attr.name);
          }
        }

        if (name === "style") {
          if (/expression|javascript:|behavior|binding|-moz-binding/i.test(val)) {
            node.removeAttribute(attr.name);
          }
        }
      });

      Array.from(node.childNodes).forEach(child => cleanNode(child));
    }

    Array.from(doc.body.childNodes).forEach(child => cleanNode(child));
    return doc.body.innerHTML;
  }

  async function openPreview(fileId) {
    const file = filesDb.find(f => f.id === fileId);
    if (!file) return;

    const modal = document.getElementById("previewModal");
    const fileNameEl = document.getElementById("previewFileName");
    const fileInfoEl = document.getElementById("previewFileInfo");
    const bodyEl = document.getElementById("previewBody");
    const dlBtn = document.getElementById("previewDownloadBtn");
    const previewIconEl = document.getElementById("previewIcon");

    if (!modal || !fileNameEl || !bodyEl) return;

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
    bodyEl.innerHTML = `<div class="text-xs text-[#a3a3a3] flex items-center space-x-2"><i data-lucide="loader-2" class="w-4 h-4 animate-spin text-[#f87171] mr-2 inline"></i><span>Загрузка предпросмотра...</span></div>`;

    modal.classList.remove("hidden");
    trapFocus(modal);
    initIcons();

    try {

      if (['png', 'jpg', 'jpeg', 'webp', 'gif', 'svg'].includes(ext)) {
        bodyEl.innerHTML = `
          <div class="max-h-[75vh] flex items-center justify-center p-2">
            <img src="${file.url}" alt="${escapeHtml(file.name)}" class="max-h-[70vh] max-w-full rounded-md object-contain " />
          </div>
        `;
        return;
      }

      if (['mp4', 'webm', 'mov', 'mkv', 'avi'].includes(ext)) {
        bodyEl.innerHTML = `
          <div class="w-full max-w-3xl flex flex-col items-center space-y-3">
            <div class="w-full rounded-md overflow-hidden bg-black ">
              <video src="${file.url}" controls playsinline webkit-playsinline class="w-full max-h-[68vh]"></video>
            </div>
            <p class="text-center text-[11px] text-[#a3a3a3]">
              Если видео не воспроизводится в вашем браузере, 
              <a href="${file.url}?download=${encodeURIComponent(file.name)}" class="underline text-[#f87171] hover:text-white transition-colors">скачайте файл напрямую</a>.
            </p>
          </div>
        `;
        return;
      }

      if (['mp3', 'wav', 'ogg', 'm4a', 'flac', 'aac'].includes(ext)) {
        bodyEl.innerHTML = `
          <div class="w-full max-w-lg p-6 bg-[#141414] border border-[#262626] rounded-lg flex flex-col items-center space-y-4 shadow-xl">
            <div class="w-16 h-16 rounded-lg bg-amber-500/10 border border-amber-500/30 text-amber-400 flex items-center justify-center shadow-lg">
              <i data-lucide="headphones" class="w-8 h-8" aria-hidden="true"></i>
            </div>
            <div class="text-center">
              <h4 class="text-sm font-bold text-white">${escapeHtml(file.name)}</h4>
              <p class="text-xs text-[#a3a3a3] mt-1">Аудиозапись лекции / материала</p>
            </div>
            <audio src="${file.url}" controls class="w-full mt-2 focus:outline-none" preload="metadata"></audio>
            <div class="pt-2 text-center">
              <a href="${file.url}?download=${encodeURIComponent(file.name)}" class="text-xs text-[#f87171] hover:text-white underline transition-colors">
                Скачать аудиофайл напрямую
              </a>
            </div>
          </div>
        `;
        initIcons(bodyEl);
        return;
      }

      if (ext === 'pdf') {
        bodyEl.innerHTML = `
          <div class="w-full flex flex-col items-center space-y-2">
            <iframe src="${file.url}" title="Просмотр PDF" class="w-full h-[72vh] rounded-md border border-[#262626] bg-white"></iframe>
            <div class="flex items-center space-x-3 text-xs text-[#a3a3a3]">
              <a href="${file.url}" target="_blank" rel="noopener noreferrer" class="hover:text-[#f87171] underline flex items-center space-x-1">
                <span>Открыть PDF в новой вкладке</span>
                <i data-lucide="external-link" class="w-3.5 h-3.5"></i>
              </a>
            </div>
          </div>
        `;
        initIcons(bodyEl);
        return;
      }

      if (ext === 'docx') {
        if (typeof mammoth === "undefined") {
          bodyEl.innerHTML = `<div class="text-xs text-[#a3a3a3] flex items-center space-x-2"><i data-lucide="loader-2" class="w-4 h-4 animate-spin text-[#f87171] mr-2 inline"></i><span>Загрузка модуля документов Word...</span></div>`;
          await loadScript("https://cdnjs.cloudflare.com/ajax/libs/mammoth/1.6.0/mammoth.browser.min.js");
        }
        const resp = await fetch(file.url);
        const arrayBuffer = await resp.arrayBuffer();
        const result = await mammoth.convertToHtml({ arrayBuffer });
        const cleanHtml = sanitizeHtml(result.value);

        bodyEl.innerHTML = `
          <div class="w-full max-w-3xl p-6 bg-[#141414] border border-[#262626] rounded-md text-xs leading-relaxed text-[#eeeeee] overflow-y-auto max-h-[72vh] docx-preview-content prose prose-invert">
            ${cleanHtml}
          </div>
        `;
        return;
      }

      if (['txt', 'py', 'js', 'html', 'css', 'json', 'sql', 'md', 'ts', 'csv'].includes(ext)) {
        const resp = await fetch(file.url);
        let text = await resp.text();
        
        let notice = "";
        if (text.length > 50000) {
          text = text.slice(0, 50000);
          notice = `\n\n--- [Файл слишком большой для полного отображения в браузере. Показаны первые 50 000 символов. Скачайте файл для полного просмотра] ---`;
        }

        bodyEl.innerHTML = `
          <pre class="w-full max-w-3xl p-5 bg-[#0a0a0a] border border-[#222222] rounded-md text-xs font-mono text-emerald-300 overflow-auto max-h-[72vh] leading-relaxed whitespace-pre-wrap"><code>${escapeHtml(text + notice)}</code></pre>
        `;
        return;
      }

      bodyEl.innerHTML = `
        <div class="text-center py-10 space-y-3">
          <div class="w-14 h-14 mx-auto rounded-md bg-[#850000]/15 text-[#f87171] border border-[#850000]/30 flex items-center justify-center text-xl">
            <i data-lucide="${meta.icon}" class="w-7 h-7" aria-hidden="true"></i>
          </div>
          <p class="text-xs text-[#cccccc]">Предпросмотр формата .${escapeHtml(ext)} в браузере не поддерживается.</p>
          <button 
            onclick="downloadFile('${safeId}')"
            class="px-4 py-2 btn-tactile-primary text-white rounded-md text-xs font-bold font-semibold inline-flex items-center space-x-1.5"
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
          <button onclick="downloadFile('${safeId}')" class="px-3 py-1.5 btn-tactile-secondary text-[#cccccc] rounded-lg">Скачать файл</button>
        </div>
      `;
    }
  }

  function closePreviewModal() {
    releaseFocus();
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

    if (role === "master") {
      btnMaster?.classList.remove("border-[#282828]", "bg-[#181818]", "text-[#a3a3a3]");
      btnMaster?.classList.add("border-[#850000]/70", "bg-[#850000]/25", "text-white");
      btnMaster?.setAttribute("aria-pressed", "true");

      btnCollege?.classList.remove("border-[#850000]/60", "bg-[#850000]/20", "text-white");
      btnCollege?.classList.add("border-[#282828]", "bg-[#181818]", "text-[#a3a3a3]");
      btnCollege?.setAttribute("aria-pressed", "false");

      pinInputsContainer?.classList.add("hidden");
      pinInputsContainer?.classList.remove("flex");
      masterContainer?.classList.remove("hidden");
      masterContainer?.classList.add("flex");
      pinWeekBadge?.classList.add("hidden");

      if (pinScreenTitle) {
        pinScreenTitle.innerText = "Введите мастер-пароль";
      }
      if (badge) {
        badge.innerText = "ВЛАДЕЛЕЦ / МАСТЕР";
        badge.className = "text-[9px] font-mono font-bold px-1.5 py-0.5 rounded bg-[#850000]/25 text-[#f87171] border border-[#850000]/50";
      }
      if (pinScreen && !pinScreen.classList.contains("hidden")) {
        setTimeout(() => document.getElementById("masterPasswordInput")?.focus(), 40);
      }
    } else {
      btnCollege?.classList.remove("border-[#282828]", "bg-[#181818]", "text-[#a3a3a3]");
      btnCollege?.classList.add("border-[#850000]/60", "bg-[#850000]/20", "text-white");
      btnCollege?.setAttribute("aria-pressed", "true");

      btnMaster?.classList.remove("border-[#850000]/70", "bg-[#850000]/25", "text-white");
      btnMaster?.classList.add("border-[#282828]", "bg-[#181818]", "text-[#a3a3a3]");
      btnMaster?.setAttribute("aria-pressed", "false");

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
        badge.className = "text-[9px] font-mono font-bold px-1.5 py-0.5 rounded bg-[#202020] text-[#a3a3a3] border border-[#303030]";
      }
      if (pinScreen && !pinScreen.classList.contains("hidden")) {
        setTimeout(() => document.getElementById("pin0")?.focus(), 40);
      }
    }
    initIcons();
  }

  async function isSessionRevokedInCloud(sessionId) {
    if (!sessionId) return false;
    try {
      const db = await StorageService.fetchJson(SESSIONS_STORAGE_PATH);
      if (!db || !Array.isArray(db.sessions)) return false;
      const target = db.sessions.find(s => s.id === sessionId);
      if (target && target.status === "revoked") return true;
      return false;
    } catch (e) {
      return false;
    }
  }

  async function registerCurrentSession() {
    try {
      const now = Date.now();
      if (!currentSessionId) {
        currentSessionId = "sess_" + now.toString(36) + "_" + Math.random().toString(36).substring(2, 7);
        localStorage.setItem("disk_session_id", currentSessionId);
      }

      const devInfo = detectDeviceInfo();
      const sessionObj = {
        id: currentSessionId,
        role: currentDeviceRole,
        name: currentDeviceRole === "master" ? "Основной ПК (Владелец)" : "ПК в аудитории (Колледж)",
        deviceInfo: devInfo.fullStr,
        deviceType: devInfo.typeStr,
        isMobile: devInfo.isMobile || devInfo.isTablet,
        createdAt: now,
        lastActive: now,
        status: "active"
      };

      let db = await StorageService.fetchJson(SESSIONS_STORAGE_PATH);
      if (!db || !Array.isArray(db.sessions)) {
        db = { updatedAt: now, sessions: [] };
      }

      const twelveHoursAgo = now - 12 * 60 * 60 * 1000;
      const twoDaysAgo = now - 48 * 60 * 60 * 1000;
      db.sessions = db.sessions.filter(s => {
        if (!s || !s.id) return false;
        if (s.id === currentSessionId) return true;
        if (s.status === "revoked" && (s.lastActive || 0) < twelveHoursAgo) return false;
        if ((s.lastActive || 0) < twoDaysAgo) return false;
        return true;
      });

      const existingIdx = db.sessions.findIndex(s => s.id === currentSessionId);
      if (existingIdx >= 0) {
        db.sessions[existingIdx] = { 
          ...db.sessions[existingIdx], 
          ...sessionObj, 
          createdAt: db.sessions[existingIdx].createdAt || now,
          lastActive: now, 
          status: "active" 
        };
      } else {
        db.sessions.push(sessionObj);
      }

      db.updatedAt = now;
      cachedSessionsList = db.sessions;
      await StorageService.saveJson(SESSIONS_STORAGE_PATH, db);
      updateSessionsUI();
    } catch (e) {
      console.warn("registerCurrentSession note:", e);
    }
  }

  async function checkSessionsStatus() {
    if (!isUnlocked || !currentSessionId) return;

    try {
      const db = await StorageService.fetchJson(SESSIONS_STORAGE_PATH);
      if (!db || !Array.isArray(db.sessions)) return;

      cachedSessionsList = db.sessions;
      const mySession = db.sessions.find(s => s.id === currentSessionId);

      if (currentDeviceRole === "college") {
        if (!mySession || mySession.status === "revoked") {
          await handleRemoteRevocation();
          return;
        }

        const now = Date.now();
        if (mySession && now - (mySession.lastActive || 0) > 120000) {
          mySession.lastActive = now;
          await StorageService.saveJson(SESSIONS_STORAGE_PATH, db);
        }
      } else if (currentDeviceRole === "master") {
        updateSessionsUI();
        checkAndNotifyWeeklyCodeOnMaster();

        if (db.lastCodeRequest && db.lastCodeRequest.time) {
          const lastHandledTime = parseInt(localStorage.getItem("disk_last_handled_code_req") || "0", 10);
          const reqTime = db.lastCodeRequest.time;
          if (reqTime > lastHandledTime && (Date.now() - reqTime < 300000)) {
            localStorage.setItem("disk_last_handled_code_req", String(reqTime));
            const reqCode = db.lastCodeRequest.code || getWeeklyCodeInfo().code;
            showToast(`Запрос из колледжа. Код для входа: ${reqCode}`, "info");

            if ("Notification" in window && Notification.permission === "granted") {
              try {
                new Notification("Студенческий Диск: Запрос кода из аудитории", {
                  body: `Компьютер в колледже запросил код доступа: ${reqCode}`,
                  tag: "college-code-request"
                });
              } catch (e) {}
            }
          }
        }

        const modal = document.getElementById("devicesModal");
        if (modal && !modal.classList.contains("hidden")) {
          renderDevicesList(db.sessions);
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
      const db = await StorageService.fetchJson(SESSIONS_STORAGE_PATH);
      if (db && Array.isArray(db.sessions)) {
        cachedSessionsList = db.sessions;
      }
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
                onclick="revokeSession('${escapeHtml(s.id)}')" 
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
              onclick="deleteSessionFromHistory('${escapeHtml(s.id)}')" 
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
    if (currentDeviceRole !== "master") return;
    try {
      let db = await StorageService.fetchJson(SESSIONS_STORAGE_PATH) || { updatedAt: Date.now(), sessions: [] };
      const now = Date.now();
      const cutoff = now - 24 * 60 * 60 * 1000;
      db.sessions = (db.sessions || []).filter(s => {
        if (s.id === currentSessionId) return true;
        if (s.status === "active" && (s.lastActive || 0) > cutoff) return true;
        return false;
      });

      db.updatedAt = now;
      await StorageService.saveJson(SESSIONS_STORAGE_PATH, db);
      cachedSessionsList = db.sessions;
      renderDevicesList(cachedSessionsList);
      updateSessionsUI();
      showToast("История старых сессий очищена", "success");
    } catch (e) {
      console.error("clearInactiveSessions error:", e);
      showToast("Ошибка при очистке истории сессий", "error");
    }
  }

  async function deleteSessionFromHistory(sessionId) {
    if (currentDeviceRole !== "master") return;
    if (sessionId === currentSessionId) {
      showToast("Нельзя удалить текущую сессию", "warning");
      return;
    }
    try {
      let db = await StorageService.fetchJson(SESSIONS_STORAGE_PATH) || { updatedAt: Date.now(), sessions: [] };
      db.sessions = (db.sessions || []).filter(s => s.id !== sessionId);
      db.updatedAt = Date.now();
      await StorageService.saveJson(SESSIONS_STORAGE_PATH, db);
      cachedSessionsList = db.sessions;
      renderDevicesList(cachedSessionsList);
      updateSessionsUI();
      showToast("Запись сессии удалена", "info");
    } catch (e) {
      console.error("deleteSessionFromHistory error:", e);
    }
  }

  async function revokeSession(sessionId) {
    if (currentDeviceRole !== "master") return;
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
      const db = await StorageService.fetchJson(SESSIONS_STORAGE_PATH) || { updatedAt: Date.now(), sessions: [] };
      const target = (db.sessions || []).find(s => s.id === sessionId);
      if (target) {
        target.status = "revoked";
        target.lastActive = Date.now();
        db.updatedAt = Date.now();
        await StorageService.saveJson(SESSIONS_STORAGE_PATH, db);
        cachedSessionsList = db.sessions;
        renderDevicesList(cachedSessionsList);
        updateSessionsUI();
        showToast("Сессия успешно отключена. Компьютер в колледже заблокирован.", "success");
      }
    } catch (e) {
      console.error("revokeSession error:", e);
      showToast("Ошибка при завершении сессии", "error");
    }
  }

  async function revokeAllCollegeSessions() {
    if (currentDeviceRole !== "master") return;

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
      const db = await StorageService.fetchJson(SESSIONS_STORAGE_PATH) || { updatedAt: Date.now(), sessions: [] };
      let revokedCount = 0;
      (db.sessions || []).forEach(s => {
        if (s.role === "college" && s.status === "active") {
          s.status = "revoked";
          s.lastActive = Date.now();
          revokedCount++;
        }
      });

      db.updatedAt = Date.now();
      await StorageService.saveJson(SESSIONS_STORAGE_PATH, db);
      cachedSessionsList = db.sessions;
      renderDevicesList(cachedSessionsList);
      updateSessionsUI();
      showToast(`Успешно завершено сессий колледжа: ${revokedCount}`, "success");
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
