/**
 * SMART ELECTRIC - LÓGICA PRINCIPAL DEL COTIZADOR Y HISTORIAL
 * Incluye Relevamiento Fotográfico (Opción B: 2x2), Compresión de Imágenes en Canvas y Persistencia en IndexedDB.
 */

(function () {
  'use strict';

  // --- CLAVES DE ALMACENAMIENTO ---
  const STORAGE_KEYS = {
    API_TOKEN: 'smartelectric_api_token_v1',
    API_EXPIRES_AT: 'smartelectric_api_expires_at_v1',
    BUDGETS: 'smartelectric_budgets_history_v1',
    LAST_NUMBER: 'smartelectric_last_budget_num_v1'
  };

  const DEFAULT_TERMS = 
`• Los precios cotizados corresponden exclusivamente a Mano de Obra técnica especializada.
• No incluye provisión de materiales eléctricos ni artefactos, salvo expresa aclaración en el detalle.
• Forma de pago: 50% de anticipo al inicio de los trabajos y 50% contra entrega de obra conforme y probada.
• Trabajos adicionales no contemplados en este presupuesto se cotizarán por separado según costo de boca/hora CMO vigente.
• Presupuesto válido por el plazo indicado a partir de su emisión.`;

  // --- ESTADO ACTUAL DE LA COTIZACIÓN ---
  let currentBudget = {
    id: null,
    number: '',
    date: new Date().toISOString().split('T')[0],
    validity: 10,
    status: 'Borrador',
    client: {
      name: '',
      phone: '',
      location: 'Rosario',
      address: ''
    },
    diagnostics: [], // Array de { id, title, criticidad, description, imageDataUrl, origKb, compKb }
    items: [],
    discountPercent: 0,
    materialsAmount: 0,
    notes: DEFAULT_TERMS
  };

  const historySort = {
    key: 'number',
    direction: 'desc'
  };
  const historyCollator = new Intl.Collator('es-AR', {
    numeric: true,
    sensitivity: 'base'
  });

  let activeCloudSyncPromise = null;
  let processingImagesCount = 0;

  // =========================================================================
  // 1. CAPA DE ALMACENAMIENTO INDEXEDDB (CAPACIDAD ILIMITADA PARA FOTOS Y HISTORIAL)
  // =========================================================================
  const StorageDB = {
    DB_NAME: 'SmartElectricDB',
    DB_VERSION: 1,
    STORE_NAME: 'budgets',
    db: null,
    cache: [],

    async init() {
      return new Promise((resolve) => {
        if (!window.indexedDB) {
          this.loadFromLocalStorage();
          resolve();
          return;
        }

        const req = indexedDB.open(this.DB_NAME, this.DB_VERSION);

        req.onupgradeneeded = (e) => {
          const db = e.target.result;
          if (!db.objectStoreNames.contains(this.STORE_NAME)) {
            db.createObjectStore(this.STORE_NAME, { keyPath: 'id' });
          }
        };

        req.onsuccess = async (e) => {
          this.db = e.target.result;
          await this.loadAll();

          // Migración transparente si había presupuestos previos en localStorage
          try {
            const oldData = localStorage.getItem(STORAGE_KEYS.BUDGETS);
            if (oldData) {
              const oldBudgets = JSON.parse(oldData);
              if (Array.isArray(oldBudgets) && oldBudgets.length > 0) {
                for (const b of oldBudgets) {
                  if (!this.cache.some(c => c.id === b.id)) {
                    await this.save(b);
                  }
                }
              }
            }
          } catch (err) {
            console.warn('Error en migración inicial', err);
          }
          resolve();
        };

        req.onerror = () => {
          console.warn('No se pudo abrir IndexedDB, usando fallback LocalStorage');
          this.loadFromLocalStorage();
          resolve();
        };
      });
    },

    loadFromLocalStorage() {
      try {
        const raw = localStorage.getItem(STORAGE_KEYS.BUDGETS);
        this.cache = raw ? JSON.parse(raw) : [];
      } catch (e) {
        this.cache = [];
      }
    },

    async loadAll() {
      if (!this.db) {
        this.loadFromLocalStorage();
        return this.cache;
      }
      return new Promise((resolve) => {
        const tx = this.db.transaction(this.STORE_NAME, 'readonly');
        const store = tx.objectStore(this.STORE_NAME);
        const req = store.getAll();
        req.onsuccess = () => {
          this.cache = req.result || [];
          // Ordenar por fecha descendente
          this.cache.sort((a, b) => (b.date || '').localeCompare(a.date || ''));
          resolve(this.cache);
        };
        req.onerror = () => {
          this.loadFromLocalStorage();
          resolve(this.cache);
        };
      });
    },

    async save(budget) {
      const idx = this.cache.findIndex(b => b.id === budget.id);
      if (idx !== -1) {
        this.cache[idx] = budget;
      } else {
        this.cache.unshift(budget);
      }

      if (this.db) {
        return new Promise((resolve) => {
          const tx = this.db.transaction(this.STORE_NAME, 'readwrite');
          const store = tx.objectStore(this.STORE_NAME);
          store.put(budget);
          tx.oncomplete = () => resolve(true);
          tx.onerror = () => resolve(false);
        });
      } else {
        try {
          localStorage.setItem(STORAGE_KEYS.BUDGETS, JSON.stringify(this.cache));
        } catch (e) {
          console.warn('LocalStorage excedido de memoria', e);
        }
        return true;
      }
    },

    async delete(id) {
      this.cache = this.cache.filter(b => b.id !== id);
      if (this.db) {
        return new Promise((resolve) => {
          const tx = this.db.transaction(this.STORE_NAME, 'readwrite');
          const store = tx.objectStore(this.STORE_NAME);
          store.delete(id);
          tx.oncomplete = () => resolve(true);
          tx.onerror = () => resolve(false);
        });
      } else {
        try {
          localStorage.setItem(STORAGE_KEYS.BUDGETS, JSON.stringify(this.cache));
        } catch (e) {}
        return true;
      }
    },

    getAll() {
      return this.cache;
    }
  };

  function getSavedBudgets() {
    return StorageDB.getAll();
  }

  function getApiToken() {
    const token = sessionStorage.getItem(STORAGE_KEYS.API_TOKEN);
    const expiresAt = sessionStorage.getItem(STORAGE_KEYS.API_EXPIRES_AT);
    const expiryTime = Date.parse(expiresAt || '');

    if (!token || !Number.isFinite(expiryTime) || expiryTime <= Date.now()) {
      sessionStorage.removeItem(STORAGE_KEYS.API_TOKEN);
      sessionStorage.removeItem(STORAGE_KEYS.API_EXPIRES_AT);
      return null;
    }

    return token;
  }

  function clearApiSession() {
    sessionStorage.removeItem(STORAGE_KEYS.API_TOKEN);
    sessionStorage.removeItem(STORAGE_KEYS.API_EXPIRES_AT);
  }

  // =========================================================================
  // 1.B. CLIENTE API DE CLOUDFLARE D1 (SINCRONIZACIÓN EN LA NUBE)
  // =========================================================================
  const CloudAPI = {
    ENDPOINT: '/api/budgets',

    headers(extra = {}) {
      const token = getApiToken();
      return token ? { ...extra, Authorization: `Bearer ${token}` } : extra;
    },

    handleUnauthorized(response) {
      if (response.status === 401) {
        clearApiSession();
        window.dispatchEvent(new Event('smartelectric-session-expired'));
      }
    },

    async fetchAll() {
      if (window.location.protocol === 'file:' || !getApiToken()) return null;
      try {
        const res = await fetch(this.ENDPOINT, {
          cache: 'no-store',
          headers: this.headers()
        });
        this.handleUnauthorized(res);
        if (res.ok) {
          return await res.json();
        }
        return null;
      } catch (e) {
        console.warn('API D1 fuera de línea', e);
        return null;
      }
    },

    async fetchOne(id) {
      if (window.location.protocol === 'file:' || !getApiToken()) return null;
      try {
        const res = await fetch(`${this.ENDPOINT}/${encodeURIComponent(id)}`, {
          cache: 'no-store',
          headers: this.headers()
        });
        this.handleUnauthorized(res);
        if (res.ok) {
          return await res.json();
        }
        return null;
      } catch (e) {
        console.warn('Error al cargar detalle de D1', e);
        return null;
      }
    },

    async save(budget) {
      if (window.location.protocol === 'file:') {
        return { ok: false, status: 0, error: 'Abrí el cotizador desde el sitio web para sincronizar con D1.' };
      }
      if (!getApiToken()) {
        return { ok: false, status: 401, error: 'La sesión venció. Volvé a ingresar con tu PIN.' };
      }
      try {
        const res = await fetch(this.ENDPOINT, {
          method: 'POST',
          headers: this.headers({ 'Content-Type': 'application/json' }),
          body: JSON.stringify(budget)
        });
        this.handleUnauthorized(res);
        if (res.ok) return { ok: true, status: res.status, error: '' };

        let error = `D1 respondió con error ${res.status}.`;
        try {
          const body = await res.json();
          if (body?.error) error = body.error;
        } catch {}
        return { ok: false, status: res.status, error };
      } catch (e) {
        console.warn('Falla al enviar a D1', e);
        return { ok: false, status: 0, error: 'No se pudo conectar con D1. Verificá tu conexión e intentá nuevamente.' };
      }
    },

    async delete(id) {
      if (window.location.protocol === 'file:' || !getApiToken()) return false;
      try {
        const res = await fetch(`${this.ENDPOINT}/${encodeURIComponent(id)}`, {
          method: 'DELETE',
          headers: this.headers()
        });
        this.handleUnauthorized(res);
        return res.ok;
      } catch (e) {
        console.warn('Falla al eliminar de D1', e);
        return false;
      }
    }
  };

  async function saveToCloudWithRetry(budget, retries = 2) {
    let result = { ok: false, status: 0, error: 'No se pudo sincronizar con D1.' };

    for (let attempt = 0; attempt <= retries; attempt += 1) {
      result = await CloudAPI.save(budget);
      if (result.ok || [400, 401, 403].includes(result.status)) return result;
      if (attempt < retries) {
        await new Promise(resolve => setTimeout(resolve, 700 * (attempt + 1)));
      }
    }

    return result;
  }

  function updateCloudStatusBadge(isOnline, customText) {
    const badge = document.getElementById('cloudStatusBadge');
    if (!badge) return;
    if (customText) {
      badge.innerHTML = customText;
      return;
    }
    if (isOnline) {
      badge.style.background = 'rgba(29, 187, 98, 0.2)';
      badge.style.color = '#79f2af';
      badge.style.border = '1px solid rgba(29, 187, 98, 0.4)';
      badge.innerHTML = '🟢 Nube D1 Activa';
      badge.title = 'Sincronizado con Cloudflare D1 en tiempo real';
    } else {
      badge.style.background = 'rgba(255, 123, 0, 0.2)';
      badge.style.color = '#ffc078';
      badge.style.border = '1px solid rgba(255, 123, 0, 0.4)';
      badge.innerHTML = '🟠 Modo Local';
      badge.title = 'Trabajando sin conexión o en vista local (IndexedDB)';
    }
  }

  function isBudgetDetailIncomplete(budget) {
    if (!budget) return true;
    if (!Array.isArray(budget.items) || budget.items.length === 0) return true;
    const expectedDiag = Number(budget.diagnosticsCount) || 0;
    const diags = Array.isArray(budget.diagnostics) ? budget.diagnostics : [];
    if (diags.length < expectedDiag) return true;
    if (diags.some(d => !d.imageDataUrl)) return true;
    return false;
  }

  function applyCloudSummaryToLocal(local, cb) {
    local.number = cb.number;
    local.date = cb.date;
    local.validity = cb.validity;
    local.status = cb.status;
    local.discountPercent = cb.discountPercent;
    local.materialsAmount = cb.materialsAmount;
    local.grandTotal = cb.grandTotal;
    local.notes = cb.notes;
    local.client = cb.client;
    local.diagnosticsCount = cb.diagnosticsCount;
    local.createdAt = cb.createdAt;
    local._syncedFromCloud = true;
    local._pendingCloudSync = false;
    local._needsCloudDetail = true;
  }

  async function resolveFullBudget(id, { showLoadingToast = true } = {}) {
    const local = getSavedBudgets().find(x => x.id === id) || null;
    const canFetchCloud = window.location.protocol !== 'file:' && Boolean(getApiToken());

    if (canFetchCloud && !local?._pendingCloudSync) {
      if (showLoadingToast) {
        showToast('Cargando detalle e imágenes desde Cloudflare D1...');
      }
      const full = await CloudAPI.fetchOne(id);
      if (full) {
        full.diagnosticsCount = Array.isArray(full.diagnostics) ? full.diagnostics.length : 0;
        full._syncedFromCloud = true;
        full._pendingCloudSync = false;
        full._needsCloudDetail = false;
        await StorageDB.save(full);
        return full;
      }
    }

    if (!local) {
      alert('No se encontró el presupuesto solicitado.');
      return null;
    }

    if (isBudgetDetailIncomplete(local)) {
      alert('No se pudo descargar el detalle completo (ítems o imágenes) desde Cloudflare D1.\n\nVerificá tu conexión a internet o presioná "🔄 Actualizar" e intentá nuevamente.');
      return null;
    }

    return local;
  }

  async function performCloudSync() {
    if (window.location.protocol === 'file:' || !getApiToken()) {
      updateCloudStatusBadge(false);
      return false;
    }

    updateCloudStatusBadge(false, '☁️ Conectando...');
    const cloudBudgets = await CloudAPI.fetchAll();

    if (!Array.isArray(cloudBudgets)) {
      updateCloudStatusBadge(false);
      return false;
    }

    const cloudIds = new Set(cloudBudgets.map(cb => cb.id));

    // 1. Integrar presupuestos de la nube al almacenamiento local
    for (const cb of cloudBudgets) {
      const local = StorageDB.cache.find(l => l.id === cb.id);
      if (!local) {
        await StorageDB.save({
          ...cb,
          _syncedFromCloud: true,
          _pendingCloudSync: false,
          _needsCloudDetail: true
        });
      } else if (!local._pendingCloudSync) {
        applyCloudSummaryToLocal(local, cb);
        await StorageDB.save(local);
      }
    }

    // 2. Subir pendientes offline o limpiar presupuestos eliminados en otro dispositivo
    let pendingUploadFailed = false;
    for (const lb of [...StorageDB.cache]) {
      const existsInCloud = cloudIds.has(lb.id);
      if (!existsInCloud && lb._syncedFromCloud && !lb._pendingCloudSync) {
        await StorageDB.delete(lb.id);
        continue;
      }

      if (!existsInCloud || lb._pendingCloudSync) {
        const result = await saveToCloudWithRetry(lb);
        if (result.ok) {
          lb._syncedFromCloud = true;
          lb._pendingCloudSync = false;
          lb._needsCloudDetail = false;
          await StorageDB.save(lb);
        } else {
          pendingUploadFailed = true;
        }
      }
    }

    updateCloudStatusBadge(!pendingUploadFailed);
    renderHistoryTable();
    updateHistoryCounter();
    return !pendingUploadFailed;
  }

  async function syncWithCloud({ force = false } = {}) {
    if (activeCloudSyncPromise) {
      if (!force) return activeCloudSyncPromise;
      await activeCloudSyncPromise;
    }
    activeCloudSyncPromise = performCloudSync().finally(() => {
      activeCloudSyncPromise = null;
    });
    return activeCloudSyncPromise;
  }

  // =========================================================================
  // 2. SISTEMA DE SEGURIDAD Y BLOQUEO POR PIN
  // =========================================================================
  function initPinSecurity() {
    const pinOverlay = document.getElementById('pinLockScreen');
    const pinInputs = document.querySelectorAll('.pin-digit');
    const btnUnlock = document.getElementById('btnUnlock');
    const btnLockApp = document.getElementById('btnLockApp');
    const pinErrorMsg = document.getElementById('pinErrorMsg');
    const btnChangePin = document.getElementById('btnChangePin');
    const newPinInput = document.getElementById('newPinInput');

    // El bloqueo anterior era local y no debe conservarse como vía de acceso.
    localStorage.removeItem('smartelectric_app_pin_v1');
    sessionStorage.removeItem('smartelectric_session_unlocked');

    if (getApiToken()) {
      pinOverlay.style.display = 'none';
    } else {
      pinOverlay.style.display = 'flex';
      if (pinInputs[0]) pinInputs[0].focus();
    }

    pinInputs.forEach((input, index) => {
      input.addEventListener('input', (e) => {
        if (e.target.value.length === 1 && index < pinInputs.length - 1) {
          pinInputs[index + 1].focus();
        }
      });

      input.addEventListener('keydown', (e) => {
        if (e.key === 'Backspace' && !e.target.value && index > 0) {
          pinInputs[index - 1].focus();
        }
        if (e.key === 'Enter') {
          attemptUnlock();
        }
      });
    });

    btnUnlock.addEventListener('click', attemptUnlock);

    async function attemptUnlock() {
      const enteredPin = Array.from(pinInputs).map(i => i.value).join('');
      if (!/^\d{4}$/.test(enteredPin)) {
        pinErrorMsg.style.display = 'block';
        return;
      }

      btnUnlock.disabled = true;
      try {
        const response = await fetch('/api/auth', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pin: enteredPin }),
          credentials: 'same-origin'
        });

        if (!response.ok) throw new Error('PIN inválido');

        const session = await response.json();
        if (!session.token || !session.expiresAt) throw new Error('Respuesta de sesión inválida');

        sessionStorage.setItem(STORAGE_KEYS.API_TOKEN, session.token);
        sessionStorage.setItem(
          STORAGE_KEYS.API_EXPIRES_AT,
          `${session.expiresAt.replace(' ', 'T')}Z`
        );
        pinOverlay.style.display = 'none';
        pinErrorMsg.style.display = 'none';
        showToast('Bienvenido al cotizador de Smart Electric');
        await syncWithCloud();
      } catch {
        pinErrorMsg.style.display = 'block';
      } finally {
        btnUnlock.disabled = false;
        pinInputs.forEach(i => i.value = '');
        if (pinOverlay.style.display !== 'none' && pinInputs[0]) pinInputs[0].focus();
      }
    }

    btnLockApp.addEventListener('click', () => {
      clearApiSession();
      pinOverlay.style.display = 'flex';
      pinInputs.forEach(i => i.value = '');
      if (pinInputs[0]) pinInputs[0].focus();
    });

    btnChangePin.addEventListener('click', async () => {
      const val = newPinInput.value.trim();
      if (!/^\d{4}$/.test(val)) {
        alert('El PIN debe contener exactamente 4 números dígitos.');
        return;
      }

      const token = getApiToken();
      if (!token) {
        alert('Tu sesión expiró. Ingresá nuevamente para actualizar el PIN.');
        return;
      }

      try {
        const response = await fetch('/api/auth/pin', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`
          },
          body: JSON.stringify({ newPin: val }),
          credentials: 'same-origin'
        });
        if (!response.ok) throw new Error('No se pudo actualizar el PIN');
        newPinInput.value = '';
        showToast('PIN actualizado con éxito.');
      } catch {
        alert('No se pudo actualizar el PIN. Intentá iniciar sesión nuevamente.');
      }
    });

    window.addEventListener('smartelectric-session-expired', () => {
      clearApiSession();
      pinOverlay.style.display = 'flex';
      pinErrorMsg.style.display = 'block';
      pinInputs.forEach(i => i.value = '');
      if (pinInputs[0]) pinInputs[0].focus();
    });
  }

  // =========================================================================
  // 3. NAVEGACIÓN POR PESTAÑAS
  // =========================================================================
  function initTabs() {
    const tabButtons = document.querySelectorAll('.tab-btn');
    const tabPanels = document.querySelectorAll('.tab-panel');

    tabButtons.forEach(btn => {
      btn.addEventListener('click', () => {
        const targetId = btn.getAttribute('data-tab');

        tabButtons.forEach(b => b.classList.remove('active'));
        tabPanels.forEach(p => p.classList.remove('active'));

        btn.classList.add('active');
        const targetPanel = document.getElementById(targetId);
        if (targetPanel) {
          targetPanel.classList.add('active');
        }

        if (targetId === 'tab-history') {
          renderHistoryTable();
          if (getApiToken()) {
            syncWithCloud();
          }
        } else if (targetId === 'tab-master') {
          renderMasterCmoTable();
        }
      });
    });
  }

  // =========================================================================
  // 4. UTILIDADES DE FORMATO Y MONEDA
  // =========================================================================
  function formatMoney(amount) {
    const val = Number(amount) || 0;
    return '$ ' + val.toLocaleString('es-AR', {
      minimumFractionDigits: 0,
      maximumFractionDigits: 0
    });
  }

  function generateNextBudgetNumber() {
    const year = new Date().getFullYear();
    const savedSequence = parseInt(localStorage.getItem(STORAGE_KEYS.LAST_NUMBER) || '0', 10) || 0;
    const currentYearPattern = new RegExp(`^SE-${year}-(\\d+)$`, 'i');
    const highestKnownSequence = getSavedBudgets().reduce((highest, budget) => {
      const match = String(budget.number || '').match(currentYearPattern);
      return match ? Math.max(highest, parseInt(match[1], 10)) : highest;
    }, 0);
    const nextSequence = Math.max(savedSequence, highestKnownSequence) + 1;
    localStorage.setItem(STORAGE_KEYS.LAST_NUMBER, String(nextSequence));
    const seqStr = String(nextSequence).padStart(3, '0');
    return `SE-${year}-${seqStr}`;
  }

  function showToast(message) {
    const container = document.getElementById('toastContainer');
    if (!container) return;
    const toast = document.createElement('div');
    toast.className = 'toast';
    toast.innerHTML = `<span>⚡</span><span>${message}</span>`;
    container.appendChild(toast);
    setTimeout(() => {
      toast.style.opacity = '0';
      toast.style.transform = 'translateY(10px)';
      toast.style.transition = 'all 0.3s ease';
      setTimeout(() => toast.remove(), 300);
    }, 3200);
  }

  // =========================================================================
  // 5. MOTOR DE COMPRESIÓN Y REESCALADO DE IMÁGENES (HTML5 CANVAS)
  // =========================================================================
  function compressImageFile(file, maxDimension = 960, quality = 0.72) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.readAsDataURL(file);
      reader.onload = (e) => {
        const img = new Image();
        img.src = e.target.result;
        img.onload = () => {
          let width = img.width;
          let height = img.height;

          // Reescalar proporcionalmente al tamaño óptimo para impresión A4
          if (width > height) {
            if (width > maxDimension) {
              height = Math.round((height * maxDimension) / width);
              width = maxDimension;
            }
          } else {
            if (height > maxDimension) {
              width = Math.round((width * maxDimension) / height);
              height = maxDimension;
            }
          }

          const canvas = document.createElement('canvas');
          canvas.width = width;
          canvas.height = height;
          const ctx = canvas.getContext('2d');
          ctx.drawImage(img, 0, 0, width, height);

          // Compresión a JPEG
          const dataUrl = canvas.toDataURL('image/jpeg', quality);
          const origKb = Math.round(file.size / 1024);
          const compKb = Math.round((dataUrl.length * 3 / 4) / 1024);

          resolve({
            dataUrl,
            width,
            height,
            origKb,
            compKb
          });
        };
        img.onerror = (err) => reject(err);
      };
      reader.onerror = (err) => reject(err);
    });
  }

  // =========================================================================
  // 6. GESTIÓN DEL RELEVAMIENTO FOTOGRÁFICO Y DIAGNÓSTICO
  // =========================================================================
  function initDiagnosticControls() {
    const fileInput = document.getElementById('diagnosticFileInput');
    const cameraInput = document.getElementById('diagnosticCameraInput');

    const processFiles = async (files, inputElement) => {
      const fileList = Array.from(files || []);
      if (fileList.length === 0) return;

      processingImagesCount += 1;
      showToast(`Procesando ${fileList.length} imagen(es)...`);

      try {
        for (let i = 0; i < fileList.length; i++) {
          const file = fileList[i];
          try {
            const comp = await compressImageFile(file);
            const diagItem = {
              id: 'diag-' + Date.now().toString(36) + Math.random().toString(36).substr(2, 4),
              title: `Hallazgo #${currentBudget.diagnostics.length + 1}`,
              criticidad: '',
              description: '',
              imageDataUrl: comp.dataUrl,
              origKb: comp.origKb,
              compKb: comp.compKb
            };
            currentBudget.diagnostics.push(diagItem);
          } catch (err) {
            console.error('Error al procesar foto', err);
            alert('Hubo un problema al procesar la imagen ' + file.name);
          }
        }

        renderDiagnosticCards();
        if (inputElement) inputElement.value = '';
        showToast('Fotografías optimizadas y agregadas al presupuesto.');
      } finally {
        processingImagesCount = Math.max(0, processingImagesCount - 1);
      }
    };

    if (fileInput) {
      fileInput.addEventListener('change', (e) => processFiles(e.target.files, fileInput));
    }
    if (cameraInput) {
      cameraInput.addEventListener('change', (e) => processFiles(e.target.files, cameraInput));
    }
  }

  function renderDiagnosticCards() {
    const container = document.getElementById('diagnosticCardsContainer');
    const emptyNotice = document.getElementById('diagnosticEmptyNotice');
    if (!container || !emptyNotice) return;

    container.innerHTML = '';

    if (!currentBudget.diagnostics || currentBudget.diagnostics.length === 0) {
      emptyNotice.style.display = 'block';
      return;
    }

    emptyNotice.style.display = 'none';

    currentBudget.diagnostics.forEach((diag, index) => {
      const card = document.createElement('div');
      card.className = 'diagnostic-card-editor';

      const estimatedKb = diag.compKb || (diag.imageDataUrl ? Math.round((diag.imageDataUrl.length * 3 / 4) / 1024) : 0);
      const ratioSaved = (diag.origKb > 0 && estimatedKb > 0)
        ? Math.round((1 - (estimatedKb / diag.origKb)) * 100)
        : 0;
      const sizeText = (diag.origKb > 0 && estimatedKb > 0)
        ? `${diag.origKb} KB ➔ ${estimatedKb} KB (-${ratioSaved}%)`
        : `${estimatedKb} KB`;

      card.innerHTML = `
        <div class="diag-thumb-box">
          <img src="${diag.imageDataUrl}" alt="Diagnóstico">
          <span class="diag-size-badge" title="Optimización automática">${sizeText}</span>
          <button class="diag-delete-btn" data-delete-diag="${index}" title="Eliminar foto">✕</button>
        </div>

        <div class="diag-fields">
          <div class="form-group">
            <label style="font-size: 0.76rem;">Título del Hallazgo / Ubicación</label>
            <input type="text" class="form-control" value="${escapeHtml(diag.title)}" data-diag-field="title" data-index="${index}" placeholder="Ej: Tablero Principal - Cables recalentados">
          </div>

          <div class="form-group">
            <label style="font-size: 0.76rem;">Nivel de Criticidad (Opcional)</label>
            <select class="form-control" data-diag-field="criticidad" data-index="${index}">
              <option value="" ${diag.criticidad === '' ? 'selected' : ''}>Sin especificar (General)</option>
              <option value="🔴 Riesgo Eléctrico Alto" ${diag.criticidad === '🔴 Riesgo Eléctrico Alto' ? 'selected' : ''}>🔴 Riesgo Eléctrico Alto / Peligro Inminente</option>
              <option value="⚠️ Fuera de Norma AEA" ${diag.criticidad === '⚠️ Fuera de Norma AEA' ? 'selected' : ''}>⚠️ Fuera de Norma AEA / Observación Crítica</option>
              <option value="ℹ️ Recomendación de Mejora" ${diag.criticidad === 'ℹ️ Recomendación de Mejora' ? 'selected' : ''}>ℹ️ Recomendación de Mejora / Preventivo</option>
              <option value="✅ Trabajo / Adecuación Prevista" ${diag.criticidad === '✅ Trabajo / Adecuación Prevista' ? 'selected' : ''}>✅ Trabajo / Adecuación Prevista</option>
            </select>
          </div>

          <div class="form-group">
            <label style="font-size: 0.76rem;">Diagnóstico Técnico / Observación Libre</label>
            <textarea class="form-control" rows="2" data-diag-field="description" data-index="${index}" placeholder="Descripción del problema, riesgo y acción recomendada...">${escapeHtml(diag.description || '')}</textarea>
          </div>
        </div>
      `;

      container.appendChild(card);
    });

    // Listeners de edición en línea
    container.querySelectorAll('[data-diag-field]').forEach(input => {
      input.addEventListener('input', (e) => {
        const idx = parseInt(e.target.getAttribute('data-index'), 10);
        const field = e.target.getAttribute('data-diag-field');
        if (currentBudget.diagnostics[idx]) {
          currentBudget.diagnostics[idx][field] = e.target.value;
        }
      });
    });

    // Listeners para eliminar foto
    container.querySelectorAll('[data-delete-diag]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        const idx = parseInt(e.currentTarget.getAttribute('data-delete-diag'), 10);
        currentBudget.diagnostics.splice(idx, 1);
        renderDiagnosticCards();
        showToast('Foto eliminada del presupuesto.');
      });
    });
  }

  // =========================================================================
  // 7. GESTIÓN DEL FORMULARIO Y TABLA DE ÍTEMS
  // =========================================================================
  function initBudgetForm() {
    document.getElementById('budgetDate').value = currentBudget.date;
    document.getElementById('budgetValidity').value = currentBudget.validity;
    document.getElementById('budgetNumber').value = generateNextBudgetNumber();
    document.getElementById('budgetNotes').value = DEFAULT_TERMS;

    populateCmoSelectors();
    initDiagnosticControls();

    document.getElementById('discountPercent').addEventListener('input', recalculateTotals);
    document.getElementById('materialsAmount').addEventListener('input', recalculateTotals);

    document.getElementById('btnResetTerms').addEventListener('click', () => {
      if (confirm('¿Restablecer las condiciones al texto estándar?')) {
        document.getElementById('budgetNotes').value = DEFAULT_TERMS;
      }
    });

    // --- ENTRADA PRINCIPAL: ÍTEM PERSONALIZADO DIRECTO (PRIORIDAD POR DEFECTO) ---
    const quickAddBtn = document.getElementById('btnQuickAddCustomItem');
    const quickDesc = document.getElementById('quickItemDesc');
    const quickQty = document.getElementById('quickItemQty');
    const quickUnit = document.getElementById('quickItemUnit');
    const quickPrice = document.getElementById('quickItemPrice');
    const quickCat = document.getElementById('quickItemCat');

    function handleQuickAddCustom() {
      const desc = quickDesc ? quickDesc.value.trim() : '';
      const qty = quickQty ? (parseFloat(quickQty.value) || 1) : 1;
      const unit = quickUnit ? quickUnit.value : 'Global';
      const price = quickPrice ? (parseFloat(quickPrice.value) || 0) : 0;
      const cat = (quickCat && quickCat.value.trim()) ? quickCat.value.trim() : 'Mano de Obra';

      if (!desc) {
        alert('Por favor ingresá la descripción del ítem o tarea.');
        if (quickDesc) quickDesc.focus();
        return;
      }

      addItemToBudget({
        id: 'cust-' + Date.now().toString(36) + Math.random().toString(36).substr(2, 4),
        categoria: cat,
        descripcion: desc,
        cantidad: qty,
        unidad: unit,
        precioUnitario: price,
        subtotal: qty * price
      });

      // Limpiar y reenfocar para carga rápida consecutiva
      if (quickDesc) {
        quickDesc.value = '';
        quickDesc.focus();
      }
      if (quickPrice) quickPrice.value = '';
      if (quickQty) quickQty.value = '1';

      showToast('Ítem agregado al presupuesto.');
    }

    if (quickAddBtn) {
      quickAddBtn.addEventListener('click', handleQuickAddCustom);
    }

    // Permitir agregar con la tecla Enter desde el precio o la descripción
    if (quickPrice) {
      quickPrice.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          handleQuickAddCustom();
        }
      });
    }

    // --- TOGGLE DEL CAJÓN SECUNDARIO: CATÁLOGO CMO ---
    const btnToggleCmo = document.getElementById('btnToggleCmoHelper');
    const cmoSection = document.getElementById('cmoHelperSection');
    if (btnToggleCmo && cmoSection) {
      btnToggleCmo.addEventListener('click', () => {
        const isHidden = cmoSection.style.display === 'none';
        cmoSection.style.display = isHidden ? 'block' : 'none';
        btnToggleCmo.textContent = isHidden ? '✕ Ocultar Catálogo CMO' : '📖 Consultar Catálogo CMO de Referencia';
        btnToggleCmo.classList.toggle('active', isHidden);
      });
    }

    // Botón agregar ítem del CMO (secundario)
    document.getElementById('btnAddCmoItem').addEventListener('click', () => {
      const select = document.getElementById('cmoItemSelect');
      const itemId = select.value;
      if (!itemId) {
        alert('Por favor seleccioná una tarea del catálogo.');
        return;
      }

      const catalog = CMOManager.getCatalog();
      const item = catalog.find(i => i.id === itemId);
      if (!item) return;

      addItemToBudget({
        id: 'item-' + Date.now().toString(36) + Math.random().toString(36).substr(2, 4),
        categoria: item.categoria,
        descripcion: item.descripcion,
        cantidad: 1,
        unidad: item.unidad,
        precioUnitario: item.precio,
        subtotal: item.precio
      });

      showToast(`Agregado del CMO: ${item.descripcion.substring(0, 30)}...`);
    });

    // Modal alternativo (si se usa)
    const customModal = document.getElementById('customItemModal');
    const openModalBtn = document.getElementById('btnOpenCustomItemModal');
    if (openModalBtn && customModal) {
      openModalBtn.addEventListener('click', () => {
        document.getElementById('customItemDesc').value = '';
        document.getElementById('customItemQty').value = '1';
        document.getElementById('customItemPrice').value = '';
        customModal.classList.add('open');
        document.getElementById('customItemDesc').focus();
      });
    }

    const confirmModalBtn = document.getElementById('btnConfirmCustomItem');
    if (confirmModalBtn && customModal) {
      confirmModalBtn.addEventListener('click', () => {
        const desc = document.getElementById('customItemDesc').value.trim();
        const cat = document.getElementById('customItemCategory').value.trim() || 'Varios';
        const qty = parseFloat(document.getElementById('customItemQty').value) || 1;
        const unit = document.getElementById('customItemUnit').value.trim() || 'Global';
        const price = parseFloat(document.getElementById('customItemPrice').value) || 0;

        if (!desc) {
          alert('Por favor ingresá la descripción de la tarea.');
          return;
        }

        addItemToBudget({
          id: 'cust-' + Date.now().toString(36),
          categoria: cat,
          descripcion: desc,
          cantidad: qty,
          unidad: unit,
          precioUnitario: price,
          subtotal: qty * price
        });

        customModal.classList.remove('open');
        showToast('Ítem personalizado agregado.');
      });
    }

    document.getElementById('btnSaveBudget').addEventListener('click', saveCurrentBudget);
    document.getElementById('btnNewBudget').addEventListener('click', resetBudgetForm);
    document.getElementById('btnPrintPdf').addEventListener('click', triggerPrintPreview);
    document.getElementById('btnSendWhatsapp').addEventListener('click', shareViaWhatsapp);
  }

  function populateCmoSelectors() {
    const catSelect = document.getElementById('cmoCategoryFilter');
    const itemSelect = document.getElementById('cmoItemSelect');
    const categories = CMOManager.getCategories();
    const catalog = CMOManager.getCatalog();

    catSelect.innerHTML = '<option value="ALL">Todas las categorías</option>';
    categories.forEach(cat => {
      const opt = document.createElement('option');
      opt.value = cat;
      opt.textContent = cat;
      catSelect.appendChild(opt);
    });

    function updateItemOptions() {
      const selectedCat = catSelect.value;
      itemSelect.innerHTML = '<option value="">Seleccione una tarea...</option>';

      const filtered = selectedCat === 'ALL'
        ? catalog
        : catalog.filter(i => i.categoria === selectedCat);

      filtered.forEach(i => {
        const opt = document.createElement('option');
        opt.value = i.id;
        opt.textContent = `${i.descripcion} (${i.unidad}) — ${formatMoney(i.precio)}`;
        itemSelect.appendChild(opt);
      });
    }

    catSelect.addEventListener('change', updateItemOptions);
    updateItemOptions();
  }

  function addItemToBudget(item) {
    currentBudget.items.push(item);
    renderBudgetTable();
    recalculateTotals();
  }

  function renderBudgetTable() {
    const tbody = document.getElementById('budgetItemsBody');
    const emptyMsg = document.getElementById('emptyTableMessage');
    tbody.innerHTML = '';

    if (currentBudget.items.length === 0) {
      emptyMsg.style.display = 'block';
      return;
    }

    emptyMsg.style.display = 'none';

    currentBudget.items.forEach((item, index) => {
      const tr = document.createElement('tr');

      tr.innerHTML = `
        <td>
          <input type="text" class="inline-input" value="${escapeHtml(item.categoria)}" data-field="categoria" data-index="${index}">
        </td>
        <td>
          <input type="text" class="inline-input" value="${escapeHtml(item.descripcion)}" data-field="descripcion" data-index="${index}" style="font-weight: 500;">
        </td>
        <td style="text-align: center;">
          <input type="number" class="inline-input inline-num" value="${item.cantidad}" min="0.1" step="any" data-field="cantidad" data-index="${index}">
        </td>
        <td>
          <input type="text" class="inline-input" value="${escapeHtml(item.unidad)}" data-field="unidad" data-index="${index}" style="width: 75px;">
        </td>
        <td>
          <input type="number" class="inline-input inline-num" value="${item.precioUnitario}" step="500" data-field="precioUnitario" data-index="${index}">
        </td>
        <td style="text-align: right; font-weight: 700; color: var(--navy);">
          ${formatMoney(item.subtotal)}
        </td>
        <td class="col-actions">
          <button class="btn-icon" data-delete-index="${index}" title="Eliminar ítem">🗑️</button>
        </td>
      `;

      tbody.appendChild(tr);
    });

    tbody.querySelectorAll('.inline-input').forEach(input => {
      input.addEventListener('change', (e) => {
        const idx = parseInt(e.target.getAttribute('data-index'), 10);
        const field = e.target.getAttribute('data-field');
        let val = e.target.value;

        if (field === 'cantidad' || field === 'precioUnitario') {
          val = parseFloat(val) || 0;
        }

        currentBudget.items[idx][field] = val;
        currentBudget.items[idx].subtotal = currentBudget.items[idx].cantidad * currentBudget.items[idx].precioUnitario;
        
        renderBudgetTable();
        recalculateTotals();
      });
    });

    tbody.querySelectorAll('[data-delete-index]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        const idx = parseInt(e.currentTarget.getAttribute('data-delete-index'), 10);
        currentBudget.items.splice(idx, 1);
        renderBudgetTable();
        recalculateTotals();
      });
    });
  }

  function recalculateTotals() {
    const subtotal = currentBudget.items.reduce((sum, item) => sum + (item.subtotal || 0), 0);
    const discountPercent = parseFloat(document.getElementById('discountPercent').value) || 0;
    const discountAmount = Math.round(subtotal * (discountPercent / 100));
    const materialsAmount = parseFloat(document.getElementById('materialsAmount').value) || 0;

    const grandTotal = Math.max(0, (subtotal - discountAmount) + materialsAmount);

    document.getElementById('summarySubtotal').textContent = formatMoney(subtotal);
    document.getElementById('summaryDiscount').textContent = discountPercent > 0 ? `-${formatMoney(discountAmount)} (${discountPercent}%)` : '$ 0';
    document.getElementById('summaryMaterials').textContent = formatMoney(materialsAmount);
    document.getElementById('summaryGrandTotal').textContent = formatMoney(grandTotal);

    currentBudget.discountPercent = discountPercent;
    currentBudget.materialsAmount = materialsAmount;
  }

  function resetBudgetForm() {
    if ((currentBudget.items.length > 0 || currentBudget.diagnostics.length > 0) && !confirm('¿Deseás iniciar un nuevo presupuesto y limpiar los datos actuales?')) {
      return;
    }

    currentBudget = {
      id: null,
      number: generateNextBudgetNumber(),
      date: new Date().toISOString().split('T')[0],
      validity: 10,
      status: 'Borrador',
      client: {
        name: '',
        phone: '',
        location: 'Rosario',
        address: ''
      },
      diagnostics: [],
      items: [],
      discountPercent: 0,
      materialsAmount: 0,
      notes: DEFAULT_TERMS
    };

    document.getElementById('budgetNumber').value = currentBudget.number;
    document.getElementById('budgetDate').value = currentBudget.date;
    document.getElementById('budgetValidity').value = currentBudget.validity;
    document.getElementById('budgetStatus').value = currentBudget.status;
    document.getElementById('clientName').value = '';
    document.getElementById('clientPhone').value = '';
    document.getElementById('clientLocation').value = 'Rosario';
    document.getElementById('clientAddress').value = '';
    document.getElementById('discountPercent').value = 0;
    document.getElementById('materialsAmount').value = 0;
    document.getElementById('budgetNotes').value = DEFAULT_TERMS;

    renderDiagnosticCards();
    renderBudgetTable();
    recalculateTotals();
    showToast('Formulario reiniciado para una nueva cotización.');
  }

  // =========================================================================
  // 8. GUARDAR Y GESTIONAR HISTORIAL (INDEXEDDB)
  // =========================================================================
  async function saveCurrentBudget() {
    if (processingImagesCount > 0) {
      alert('Todavía se están optimizando las imágenes adjuntas. Esperá un segundo e intentá guardar nuevamente.');
      return;
    }

    const clientName = document.getElementById('clientName').value.trim();
    if (!clientName) {
      alert('Por favor ingresá el nombre del cliente o empresa.');
      document.getElementById('clientName').focus();
      return;
    }

    if (currentBudget.items.length === 0) {
      alert('Agregá al menos una tarea o ítem a la cotización.');
      return;
    }

    currentBudget.number = document.getElementById('budgetNumber').value.trim() || generateNextBudgetNumber();
    currentBudget.date = document.getElementById('budgetDate').value;
    currentBudget.validity = parseInt(document.getElementById('budgetValidity').value, 10) || 10;
    currentBudget.status = document.getElementById('budgetStatus').value;
    currentBudget.client = {
      name: clientName,
      phone: document.getElementById('clientPhone').value.trim(),
      location: document.getElementById('clientLocation').value.trim() || 'Rosario',
      address: document.getElementById('clientAddress').value.trim()
    };
    currentBudget.notes = document.getElementById('budgetNotes').value;

    const subtotal = currentBudget.items.reduce((s, i) => s + (i.subtotal || 0), 0);
    const disc = Math.round(subtotal * (currentBudget.discountPercent / 100));
    currentBudget.grandTotal = Math.max(0, (subtotal - disc) + currentBudget.materialsAmount);

    if (!currentBudget.id) {
      currentBudget.id = 'bud-' + Date.now().toString(36);
    }

    // Clonar para conservar una copia local de seguridad mientras D1 confirma la escritura.
    const toSave = JSON.parse(JSON.stringify(currentBudget));
    toSave.diagnosticsCount = Array.isArray(toSave.diagnostics) ? toSave.diagnostics.length : 0;
    toSave._pendingCloudSync = true;
    await StorageDB.save(toSave);
    updateHistoryCounter();
    renderHistoryTable();

    const saveButton = document.getElementById('btnSaveBudget');
    saveButton.disabled = true;
    updateCloudStatusBadge(false, '☁️ Sincronizando con D1...');
    try {
      const result = await saveToCloudWithRetry(toSave);
      if (result.ok) {
        toSave._pendingCloudSync = false;
        toSave._syncedFromCloud = true;
        toSave._needsCloudDetail = false;
        await StorageDB.save(toSave);
        updateCloudStatusBadge(true);
        renderHistoryTable();
        showToast(`Presupuesto ${currentBudget.number} guardado y sincronizado en Cloudflare D1.`);
      } else {
        updateCloudStatusBadge(false);
        alert(`El presupuesto quedó pendiente de sincronización y no se confirmó en D1.\n\nMotivo: ${result.error}\n\nNo cierres esta pestaña. Corregí el problema y presioná “Guardar Presupuesto” nuevamente.`);
      }
    } finally {
      saveButton.disabled = false;
    }
  }

  function updateHistoryCounter() {
    const counter = document.getElementById('historyCounter');
    const budgets = getSavedBudgets();
    if (counter) counter.textContent = budgets.length;
  }

  function getHistorySortValue(budget, key) {
    switch (key) {
      case 'date':
        return Date.parse(budget.date || '') || 0;
      case 'grandTotal':
        return Number(budget.grandTotal) || 0;
      case 'client':
        return budget.client?.name || '';
      case 'location':
        return budget.client?.location || '';
      case 'status':
        return budget.status || '';
      case 'number':
      default:
        return budget.number || '';
    }
  }

  function sortBudgetHistory(budgets) {
    return [...budgets].sort((a, b) => {
      const aValue = getHistorySortValue(a, historySort.key);
      const bValue = getHistorySortValue(b, historySort.key);
      let comparison;

      if (typeof aValue === 'number' && typeof bValue === 'number') {
        comparison = aValue - bValue;
      } else {
        comparison = historyCollator.compare(String(aValue), String(bValue));
      }

      if (comparison === 0 && historySort.key !== 'number') {
        comparison = historyCollator.compare(String(a.number || ''), String(b.number || ''));
        return -comparison; // Desempate consistente: número de presupuesto más alto primero.
      }

      return historySort.direction === 'asc' ? comparison : -comparison;
    });
  }

  function updateHistorySortControls() {
    document.querySelectorAll('#historyTable .history-sort').forEach(button => {
      const active = button.dataset.sortKey === historySort.key;
      const direction = active ? historySort.direction : 'none';
      const indicator = button.querySelector('.sort-indicator');
      const header = button.closest('th');

      header?.setAttribute('aria-sort', direction === 'none' ? 'none' : direction === 'asc' ? 'ascending' : 'descending');
      button.setAttribute('aria-pressed', String(active));
      if (indicator) indicator.textContent = !active ? '↕' : direction === 'asc' ? '↑' : '↓';
    });
  }

  function initHistorySorting() {
    document.querySelectorAll('#historyTable .history-sort').forEach(button => {
      button.addEventListener('click', () => {
        const key = button.dataset.sortKey;
        if (key === historySort.key) {
          historySort.direction = historySort.direction === 'asc' ? 'desc' : 'asc';
        } else {
          historySort.key = key;
          historySort.direction = ['number', 'date', 'grandTotal'].includes(key) ? 'desc' : 'asc';
        }
        updateHistorySortControls();
        renderHistoryTable();
      });
    });
    updateHistorySortControls();
  }

  function renderHistoryTable() {
    const tbody = document.getElementById('historyTableBody');
    const emptyMsg = document.getElementById('emptyHistoryMessage');
    const searchText = (document.getElementById('searchHistoryInput').value || '').toLowerCase();
    const filterStatus = document.getElementById('filterStatusSelect').value;

    const budgets = getSavedBudgets();
    tbody.innerHTML = '';

    const filtered = budgets.filter(b => {
      const matchStatus = filterStatus === 'ALL' || b.status === filterStatus;
      const matchText = (b.number || '').toLowerCase().includes(searchText) ||
                        (b.client?.name || '').toLowerCase().includes(searchText) ||
                        (b.client?.address || '').toLowerCase().includes(searchText) ||
                        (b.client?.location || '').toLowerCase().includes(searchText);
      return matchStatus && matchText;
    });

    const sorted = sortBudgetHistory(filtered);

    if (sorted.length === 0) {
      emptyMsg.style.display = 'block';
      return;
    }

    emptyMsg.style.display = 'none';

    sorted.forEach(b => {
      const tr = document.createElement('tr');
      const statusClass = 'status-' + (b.status || 'borrador').toLowerCase();
      const countPhotos = (b.diagnostics && b.diagnostics.length) || b.diagnosticsCount || 0;

      tr.innerHTML = `
        <td>
          <button type="button" class="history-budget-number" data-print-id="${b.id}" title="Ver / Abrir PDF (${escapeHtml(b.number)})">
            ${escapeHtml(b.number)}
          </button>
          ${countPhotos > 0 ? `<span title="${countPhotos} foto(s) de diagnóstico" style="font-size: 0.8rem; margin-left: 6px;">📸(${countPhotos})</span>` : ''}
        </td>
        <td>${b.date || '--'}</td>
        <td><strong>${escapeHtml(b.client?.name || 'Sin nombre')}</strong></td>
        <td>${escapeHtml(b.client?.location || '-')}</td>
        <td style="text-align: right; font-weight: 700; color: #0b7038;">
          ${formatMoney(b.grandTotal)}
        </td>
        <td style="text-align: center;">
          <span class="status-pill ${statusClass}">${b.status || 'Borrador'}</span>
        </td>
        <td style="text-align: center;">
          <div style="display: flex; gap: 4px; justify-content: center; flex-wrap: wrap;">
            <button class="btn btn-secondary btn-sm" data-load-id="${b.id}" title="Editar / Cargar">✏️</button>
            <button class="btn btn-yellow btn-sm" data-print-id="${b.id}" title="Imprimir / PDF">🖨️</button>
            <button class="btn btn-secondary btn-sm" data-duplicate-id="${b.id}" title="Duplicar">📋</button>
            <button class="btn btn-green btn-sm" data-wa-id="${b.id}" title="Enviar WhatsApp">📲</button>
            <button class="btn-icon" data-del-id="${b.id}" title="Eliminar">🗑️</button>
          </div>
        </td>
      `;

      tbody.appendChild(tr);
    });

    tbody.querySelectorAll('[data-load-id]').forEach(btn => {
      btn.addEventListener('click', (e) => loadBudgetToEditor(e.currentTarget.getAttribute('data-load-id')));
    });

    tbody.querySelectorAll('[data-print-id]').forEach(btn => {
      btn.addEventListener('click', async (e) => {
        const id = e.currentTarget.getAttribute('data-print-id');
        const b = await resolveFullBudget(id);
        if (!b) return;
        await printBudget(b);
      });
    });

    tbody.querySelectorAll('[data-duplicate-id]').forEach(btn => {
      btn.addEventListener('click', (e) => duplicateBudget(e.currentTarget.getAttribute('data-duplicate-id')));
    });

    tbody.querySelectorAll('[data-wa-id]').forEach(btn => {
      btn.addEventListener('click', async (e) => {
        const id = e.currentTarget.getAttribute('data-wa-id');
        const b = await resolveFullBudget(id);
        if (!b) return;
        openWhatsappBudget(b);
      });
    });

    tbody.querySelectorAll('[data-del-id]').forEach(btn => {
      btn.addEventListener('click', (e) => deleteBudget(e.currentTarget.getAttribute('data-del-id')));
    });
  }

  async function loadBudgetToEditor(id) {
    const b = await resolveFullBudget(id);
    if (!b) return;

    currentBudget = JSON.parse(JSON.stringify(b));
    delete currentBudget._syncedFromCloud;
    delete currentBudget._pendingCloudSync;
    delete currentBudget._needsCloudDetail;
    if (!Array.isArray(currentBudget.diagnostics)) {
      currentBudget.diagnostics = [];
    }
    if (!Array.isArray(currentBudget.items)) {
      currentBudget.items = [];
    }

    document.getElementById('budgetNumber').value = currentBudget.number || '';
    document.getElementById('budgetDate').value = currentBudget.date || '';
    document.getElementById('budgetValidity').value = currentBudget.validity || 10;
    document.getElementById('budgetStatus').value = currentBudget.status || 'Borrador';
    document.getElementById('clientName').value = currentBudget.client?.name || '';
    document.getElementById('clientPhone').value = currentBudget.client?.phone || '';
    document.getElementById('clientLocation').value = currentBudget.client?.location || 'Rosario';
    document.getElementById('clientAddress').value = currentBudget.client?.address || '';
    document.getElementById('discountPercent').value = currentBudget.discountPercent || 0;
    document.getElementById('materialsAmount').value = currentBudget.materialsAmount || 0;
    document.getElementById('budgetNotes').value = currentBudget.notes || DEFAULT_TERMS;

    renderDiagnosticCards();
    renderBudgetTable();
    recalculateTotals();

    document.querySelector('[data-tab="tab-editor"]').click();
    showToast(`Presupuesto ${currentBudget.number} cargado en el editor.`);
  }

  async function duplicateBudget(id) {
    const b = await resolveFullBudget(id);
    if (!b) return;

    const copy = JSON.parse(JSON.stringify(b));
    copy.id = null;
    delete copy._syncedFromCloud;
    delete copy._pendingCloudSync;
    delete copy._needsCloudDetail;
    // Los IDs de ítems y diagnósticos son únicos en D1. La copia debe recibir
    // IDs nuevos al guardarse; de lo contrario D1 rechaza el lote por duplicados.
    copy.items = (copy.items || []).map(item => ({ ...item, id: null }));
    copy.diagnostics = (copy.diagnostics || []).map(diagnostic => ({ ...diagnostic, id: null }));
    copy.number = generateNextBudgetNumber();
    copy.date = new Date().toISOString().split('T')[0];
    copy.status = 'Borrador';

    currentBudget = copy;
    if (!Array.isArray(currentBudget.diagnostics)) {
      currentBudget.diagnostics = [];
    }

    document.getElementById('budgetNumber').value = currentBudget.number;
    document.getElementById('budgetDate').value = currentBudget.date;
    document.getElementById('budgetStatus').value = 'Borrador';
    document.getElementById('clientName').value = (currentBudget.client?.name || '') + ' (Copia)';
    document.getElementById('clientPhone').value = currentBudget.client?.phone || '';
    document.getElementById('clientLocation').value = currentBudget.client?.location || 'Rosario';
    document.getElementById('clientAddress').value = currentBudget.client?.address || '';

    renderDiagnosticCards();
    renderBudgetTable();
    recalculateTotals();

    document.querySelector('[data-tab="tab-editor"]').click();
    showToast(`Copia creada como ${currentBudget.number}. Revisala y presioná “Guardar Presupuesto” para confirmarla en D1.`);
  }

  async function deleteBudget(id) {
    if (!confirm('¿Estás seguro de eliminar este presupuesto del historial? Esta acción no se puede deshacer.')) {
      return;
    }
    await StorageDB.delete(id);
    updateHistoryCounter();
    renderHistoryTable();

    // Eliminar también de Cloudflare D1
    if (window.location.protocol !== 'file:' && getApiToken()) {
      const cloudDeleted = await CloudAPI.delete(id);
      if (cloudDeleted) {
        showToast('Presupuesto eliminado de tu dispositivo y de Cloudflare D1.');
      } else {
        showToast('Eliminado localmente, pero no se pudo confirmar en Cloudflare D1.');
      }
    } else {
      showToast('Presupuesto eliminado de tu dispositivo.');
    }
  }

  async function refreshHistoryGrid() {
    const btnRefresh = document.getElementById('btnRefreshHistory');
    if (btnRefresh) {
      btnRefresh.disabled = true;
      btnRefresh.textContent = '⏳ Actualizando...';
    }
    try {
      const ok = await syncWithCloud({ force: true });
      renderHistoryTable();
      updateHistoryCounter();
      if (ok) {
        showToast('Grilla de presupuestos actualizada desde Cloudflare D1.');
      } else {
        showToast('No se pudo conectar con la nube. Mostrando datos locales.');
      }
    } finally {
      if (btnRefresh) {
        btnRefresh.disabled = false;
        btnRefresh.textContent = '🔄 Actualizar';
      }
    }
  }

  // =========================================================================
  // 9. RESPALDO Y RESTAURACIÓN (JSON BACKUP)
  // =========================================================================
  function initBackupControls() {
    const btnExport = document.getElementById('btnExportBackup');
    const btnImport = document.getElementById('btnImportBackup');
    const fileInput = document.getElementById('importBackupInput');

    btnExport.addEventListener('click', () => {
      const data = {
        app: 'SmartElectricCotizador',
        exportDate: new Date().toISOString(),
        budgets: getSavedBudgets(),
        cmoCatalog: CMOManager.getCatalog()
      };

      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `smart_electric_backup_${new Date().toISOString().split('T')[0]}.json`;
      a.click();
      URL.revokeObjectURL(url);
      showToast('Copia de seguridad descargada.');
    });

    btnImport.addEventListener('click', () => fileInput.click());

    fileInput.addEventListener('change', (e) => {
      const file = e.target.files[0];
      if (!file) return;

      const reader = new FileReader();
      reader.onload = async (event) => {
        try {
          const parsed = JSON.parse(event.target.result);
          if (Array.isArray(parsed.budgets)) {
            for (const b of parsed.budgets) {
              await StorageDB.save(b);
            }
          }
          if (Array.isArray(parsed.cmoCatalog)) {
            CMOManager.saveCatalog(parsed.cmoCatalog);
          }
          updateHistoryCounter();
          renderHistoryTable();
          populateCmoSelectors();
          showToast('Copia de seguridad restaurada correctamente.');
        } catch (err) {
          alert('El archivo no tiene un formato JSON válido.');
        }
      };
      reader.readAsText(file);
      fileInput.value = '';
    });

    document.getElementById('searchHistoryInput').addEventListener('input', renderHistoryTable);
    document.getElementById('filterStatusSelect').addEventListener('change', renderHistoryTable);
    const btnRefreshHistory = document.getElementById('btnRefreshHistory');
    if (btnRefreshHistory) {
      btnRefreshHistory.addEventListener('click', refreshHistoryGrid);
    }
  }

  // =========================================================================
  // 10. GESTIÓN DEL CATÁLOGO MAESTRO (CMO)
  // =========================================================================
  function initMasterCmoPanel() {
    const filterCat = document.getElementById('filterMasterCategory');
    const searchInput = document.getElementById('searchMasterCmo');
    const btnApplyInflation = document.getElementById('btnApplyInflation');
    const btnReset = document.getElementById('btnResetMasterCmo');

    btnApplyInflation.addEventListener('click', () => {
      const percent = parseFloat(document.getElementById('inflationPercent').value);
      if (isNaN(percent) || percent === 0) {
        alert('Ingresá un porcentaje de ajuste válido (ej: 10 o 15).');
        return;
      }

      if (confirm(`¿Aplicar un ajuste de +${percent}% a TODOS los precios base del catálogo?`)) {
        CMOManager.adjustAllPercentages(percent);
        renderMasterCmoTable();
        populateCmoSelectors();
        showToast(`Se aplicó +${percent}% de ajuste al catálogo.`);
      }
    });

    btnReset.addEventListener('click', () => {
      if (confirm('¿Restablecer el catálogo completo a los valores iniciales de Electroinstalador?')) {
        CMOManager.resetToDefault();
        renderMasterCmoTable();
        populateCmoSelectors();
        showToast('Catálogo restablecido de fábrica.');
      }
    });

    filterCat.addEventListener('change', renderMasterCmoTable);
    searchInput.addEventListener('input', renderMasterCmoTable);

    const masterModal = document.getElementById('masterItemModal');
    document.getElementById('btnOpenNewMasterItemModal').addEventListener('click', () => {
      document.getElementById('masterNewDesc').value = '';
      document.getElementById('masterNewPrice').value = '';
      masterModal.classList.add('open');
    });

    document.getElementById('btnConfirmMasterItem').addEventListener('click', () => {
      const cat = document.getElementById('masterNewCategory').value.trim() || 'Varios';
      const desc = document.getElementById('masterNewDesc').value.trim();
      const unit = document.getElementById('masterNewUnit').value.trim() || 'Unidad';
      const price = parseFloat(document.getElementById('masterNewPrice').value) || 0;

      if (!desc) {
        alert('Ingresá la descripción de la tarea.');
        return;
      }

      CMOManager.addItem({ categoria: cat, descripcion: desc, unidad: unit, precio: price });
      masterModal.classList.remove('open');
      renderMasterCmoTable();
      populateCmoSelectors();
      showToast('Ítem agregado al catálogo maestro.');
    });
  }

  function renderMasterCmoTable() {
    const tbody = document.getElementById('masterCmoTableBody');
    const filterCat = document.getElementById('filterMasterCategory');
    const searchText = (document.getElementById('searchMasterCmo').value || '').toLowerCase();
    const selectedCat = filterCat.value;

    const catalog = CMOManager.getCatalog();
    const categories = CMOManager.getCategories();

    if (filterCat.options.length <= 1) {
      filterCat.innerHTML = '<option value="ALL">Todas las categorías</option>';
      categories.forEach(c => {
        const opt = document.createElement('option');
        opt.value = c;
        opt.textContent = c;
        filterCat.appendChild(opt);
      });
      filterCat.value = selectedCat || 'ALL';
    }

    const filtered = catalog.filter(i => {
      const matchCat = selectedCat === 'ALL' || i.categoria === selectedCat;
      const matchText = (i.descripcion || '').toLowerCase().includes(searchText) ||
                        (i.categoria || '').toLowerCase().includes(searchText);
      return matchCat && matchText;
    });

    tbody.innerHTML = '';

    filtered.forEach(item => {
      const tr = document.createElement('tr');

      tr.innerHTML = `
        <td><span style="font-size: 0.8rem; font-weight: 700; color: var(--navy);">${escapeHtml(item.categoria)}</span></td>
        <td><strong>${escapeHtml(item.descripcion)}</strong></td>
        <td><span style="font-size: 0.82rem; color: var(--ink-light);">${escapeHtml(item.unidad)}</span></td>
        <td style="text-align: right;">
          <input type="number" class="inline-input inline-num master-price-input" value="${item.precio}" step="500" data-item-id="${item.id}" style="width: 140px;">
        </td>
        <td class="col-actions">
          <button class="btn-icon" data-del-master-id="${item.id}" title="Eliminar del catálogo">🗑️</button>
        </td>
      `;

      tbody.appendChild(tr);
    });

    tbody.querySelectorAll('.master-price-input').forEach(input => {
      input.addEventListener('change', (e) => {
        const id = e.target.getAttribute('data-item-id');
        const newPrice = parseFloat(e.target.value) || 0;
        CMOManager.updateItem(id, { precio: newPrice });
        populateCmoSelectors();
        showToast('Precio base actualizado.');
      });
    });

    tbody.querySelectorAll('[data-del-master-id]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        const id = e.currentTarget.getAttribute('data-del-master-id');
        if (confirm('¿Eliminar este ítem del catálogo maestro?')) {
          CMOManager.deleteItem(id);
          renderMasterCmoTable();
          populateCmoSelectors();
          showToast('Ítem eliminado del catálogo.');
        }
      });
    });
  }

  // =========================================================================
  // 11. GENERACIÓN DE FORMATO IMPRIMIBLE (PDF HOJA A4) - PROPUESTA B (2x2)
  // =========================================================================
  function getBadgeClassForCriticidad(criticidad) {
    if (!criticidad) return '';
    if (criticidad.includes('Riesgo')) return 'print-badge-danger';
    if (criticidad.includes('Norma')) return 'print-badge-warning';
    if (criticidad.includes('Recomendación')) return 'print-badge-info';
    if (criticidad.includes('Trabajo')) return 'print-badge-success';
    return 'print-badge-info';
  }

  function fillPrintTemplate(budget) {
    document.getElementById('printNumber').textContent = budget.number || '#SE-000';
    document.getElementById('printDate').textContent = formatDateDisplay(budget.date);
    document.getElementById('printValidity').textContent = (budget.validity || 10) + ' días corridos';

    document.getElementById('printClientName').textContent = budget.client?.name || 'Cliente';
    document.getElementById('printClientPhone').textContent = budget.client?.phone || 'No especificado';
    document.getElementById('printClientLocation').textContent = budget.client?.location || 'Rosario';
    document.getElementById('printClientAddress').textContent = budget.client?.address || 'A convenir';

    // RENDER DEL DIAGNÓSTICO FOTOGRÁFICO (PROPUESTA B: 2x2)
    // REGLA: Si no hay fotos, la sección desaparece por completo
    const diagSection = document.getElementById('printDiagnosticSection');
    const diagGrid = document.getElementById('printDiagnosticGrid');

    if (budget.diagnostics && budget.diagnostics.length > 0) {
      diagSection.style.display = 'block';
      diagGrid.innerHTML = '';

      budget.diagnostics.forEach(diag => {
        const card = document.createElement('div');
        card.className = 'print-diagnostic-card';

        const badgeClass = getBadgeClassForCriticidad(diag.criticidad);
        const badgeHtml = diag.criticidad 
          ? `<span class="print-diag-badge ${badgeClass}">${escapeHtml(diag.criticidad)}</span>` 
          : '';

        const descHtml = diag.description 
          ? `<div class="print-diag-desc">${escapeHtml(diag.description)}</div>` 
          : '';

        const imgHtml = diag.imageDataUrl
          ? `<img src="${diag.imageDataUrl}" alt="Diagnóstico">`
          : `<div style="font-size: 8pt; color: #7b8a97; text-align: center; padding: 12px;">Sin imagen disponible</div>`;

        card.innerHTML = `
          <div class="print-diag-img-wrap">
            ${imgHtml}
          </div>
          <div class="print-diag-body">
            ${badgeHtml}
            <div class="print-diag-title">${escapeHtml(diag.title || 'Hallazgo Técnico')}</div>
            ${descHtml}
          </div>
        `;
        diagGrid.appendChild(card);
      });
    } else {
      diagSection.style.display = 'none';
      diagGrid.innerHTML = '';
    }

    // RENDER DE TABLA DE ÍTEMS DE MANO DE OBRA
    const tbody = document.getElementById('printItemsTableBody');
    tbody.innerHTML = '';

    (budget.items || []).forEach(item => {
      const tr = document.createElement('tr');
      tr.innerHTML = `
        <td>
          <strong>${escapeHtml(item.descripcion)}</strong>
          <div style="font-size: 8pt; color: #666;">${escapeHtml(item.categoria || '')}</div>
        </td>
        <td style="text-align: center;">${item.cantidad}</td>
        <td style="text-align: center;">${escapeHtml(item.unidad)}</td>
        <td style="text-align: right;">${formatMoney(item.precioUnitario)}</td>
        <td style="text-align: right; font-weight: 700;">${formatMoney(item.subtotal)}</td>
      `;
      tbody.appendChild(tr);
    });

    const subtotal = (budget.items || []).reduce((s, i) => s + (i.subtotal || 0), 0);
    const discPercent = budget.discountPercent || 0;
    const discAmount = Math.round(subtotal * (discPercent / 100));
    const matAmount = budget.materialsAmount || 0;
    const grandTotal = Math.max(0, (subtotal - discAmount) + matAmount);

    document.getElementById('printSubtotal').textContent = formatMoney(subtotal);

    const rowDisc = document.getElementById('printRowDiscount');
    if (discPercent > 0) {
      rowDisc.style.display = 'table-row';
      document.getElementById('printDiscount').textContent = `-${formatMoney(discAmount)} (${discPercent}%)`;
    } else {
      rowDisc.style.display = 'none';
    }

    const rowMat = document.getElementById('printRowMaterials');
    if (matAmount > 0) {
      rowMat.style.display = 'table-row';
      document.getElementById('printMaterials').textContent = formatMoney(matAmount);
    } else {
      rowMat.style.display = 'none';
    }

    document.getElementById('printGrandTotal').textContent = formatMoney(grandTotal);
    document.getElementById('printTermsText').textContent = budget.notes || DEFAULT_TERMS;
  }

  async function waitForPrintImages() {
    const printSection = document.getElementById('printSection');
    if (!printSection) return;
    const images = Array.from(printSection.querySelectorAll('img'));

    await Promise.all(images.map(img => {
      if (!img.getAttribute('src')) return Promise.resolve();
      const loadAndDecode = async () => {
        if (!img.complete) {
          await new Promise(resolve => {
            img.addEventListener('load', resolve, { once: true });
            img.addEventListener('error', resolve, { once: true });
          });
        }
        if (typeof img.decode === 'function') {
          try {
            await img.decode();
          } catch {}
        }
      };
      return Promise.race([
        loadAndDecode(),
        new Promise(resolve => setTimeout(resolve, 3000))
      ]);
    }));

    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  }

  async function printBudget(budget) {
    const previousTitle = document.title;
    const number = String(budget.number || 'Sin número').trim();
    document.title = `Smart Electric Presupuesto ${number}`;

    // El navegador usa document.title como nombre sugerido al guardar el PDF.
    window.addEventListener('afterprint', () => {
      document.title = previousTitle;
    }, { once: true });

    fillPrintTemplate(budget);
    await waitForPrintImages();
    window.print();
  }

  async function triggerPrintPreview() {
    if (currentBudget.items.length === 0) {
      alert('Agregá al menos un ítem al presupuesto para generar la vista imprimible.');
      return;
    }

    currentBudget.number = document.getElementById('budgetNumber').value.trim();
    currentBudget.date = document.getElementById('budgetDate').value;
    currentBudget.validity = parseInt(document.getElementById('budgetValidity').value, 10) || 10;
    currentBudget.client = {
      name: document.getElementById('clientName').value.trim() || 'Cliente',
      phone: document.getElementById('clientPhone').value.trim(),
      location: document.getElementById('clientLocation').value.trim() || 'Rosario',
      address: document.getElementById('clientAddress').value.trim()
    };
    currentBudget.notes = document.getElementById('budgetNotes').value;

    await printBudget(currentBudget);
  }

  // =========================================================================
  // 12. COMPARTIR POR WHATSAPP
  // =========================================================================
  function shareViaWhatsapp() {
    if (currentBudget.items.length === 0) {
      alert('El presupuesto debe tener ítems para poder compartirlo.');
      return;
    }

    currentBudget.number = document.getElementById('budgetNumber').value.trim() || generateNextBudgetNumber();
    currentBudget.client = {
      name: document.getElementById('clientName').value.trim() || 'Estimado/a',
      phone: document.getElementById('clientPhone').value.trim(),
      location: document.getElementById('clientLocation').value.trim() || 'Rosario',
      address: document.getElementById('clientAddress').value.trim()
    };

    openWhatsappBudget(currentBudget);
  }

  function openWhatsappBudget(b) {
    const subtotal = (b.items || []).reduce((s, i) => s + (i.subtotal || 0), 0);
    const discPercent = b.discountPercent || 0;
    const discAmount = Math.round(subtotal * (discPercent / 100));
    const matAmount = b.materialsAmount || 0;
    const grandTotal = Math.max(0, (subtotal - discAmount) + matAmount);

    let msg = `⚡ *SMART ELECTRIC*\n`;
    msg += `📄 *Presupuesto:* ${b.number}\n`;
    msg += `👤 *Cliente:* ${b.client?.name || 'Cliente'}\n`;
    if (b.client?.address) {
      msg += `📍 *Ubicación:* ${b.client.address} (${b.client.location || 'Rosario'})\n`;
    }
    msg += `📅 *Fecha:* ${formatDateDisplay(b.date)} · *Validez:* ${b.validity || 10} días\n\n`;

    // Mención a diagnóstico fotográfico si existe
    if (b.diagnostics && b.diagnostics.length > 0) {
      msg += `📸 *Relevamiento Fotográfico:* Se adjuntan ${b.diagnostics.length} fotografía(s) de diagnóstico en el informe.\n\n`;
    }

    msg += `🔧 *DETALLE DE TRABAJOS Y MANO DE OBRA:*\n`;
    b.items.forEach((item, i) => {
      msg += `${i + 1}. ${item.descripcion} (${item.cantidad} ${item.unidad}) → ${formatMoney(item.subtotal)}\n`;
    });

    msg += `\n`;
    if (matAmount > 0) {
      msg += `📦 *Materiales / Adicionales:* ${formatMoney(matAmount)}\n`;
    }
    if (discPercent > 0) {
      msg += `🏷️ *Descuento aplicado:* -${formatMoney(discAmount)} (${discPercent}%)\n`;
    }
    msg += `💰 *TOTAL ESTIMADO:* ${formatMoney(grandTotal)}\n\n`;

    msg += `📝 *Condiciones:* Mano de obra garantizada según normativa AEA. Pago: 50% anticipo / 50% fin de obra.\n\n`;
    msg += `Quedo a tu entera disposición ante cualquier duda o para coordinar fecha de inicio.\n`;
    msg += `*Smart Electric* · +54 341 621-9609`;

    let phone = (b.client?.phone || '').replace(/\D/g, '');
    if (phone.length === 10) {
      phone = '549' + phone;
    } else if (phone.length > 0 && !phone.startsWith('54')) {
      phone = '54' + phone;
    }

    const waUrl = phone
      ? `https://wa.me/${phone}?text=${encodeURIComponent(msg)}`
      : `https://wa.me/?text=${encodeURIComponent(msg)}`;

    window.open(waUrl, '_blank', 'noopener,noreferrer');
  }

  // =========================================================================
  // 13. UTILIDADES GENERALES
  // =========================================================================
  function formatDateDisplay(isoDateStr) {
    if (!isoDateStr) return '--/--/----';
    const parts = isoDateStr.split('-');
    if (parts.length === 3) {
      return `${parts[2]}/${parts[1]}/${parts[0]}`;
    }
    return isoDateStr;
  }

  function escapeHtml(str) {
    if (!str) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  // =========================================================================
  // 14. INICIALIZACIÓN
  // =========================================================================
  document.addEventListener('DOMContentLoaded', async () => {
    initPinSecurity();
    initTabs();
    initBudgetForm();
    initBackupControls();
    initMasterCmoPanel();
    initHistorySorting();

    // 1. Inicializar almacenamiento local (IndexedDB) para respuesta inmediata
    await StorageDB.init();
    updateHistoryCounter();

    // 2. Sincronizar únicamente con una sesión validada por D1.
    if (getApiToken()) {
      await syncWithCloud();
    } else {
      updateCloudStatusBadge(false);
    }
  });

})();
