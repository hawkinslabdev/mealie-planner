const RECIPES_STALE_MS = 5 * 60 * 1000;
const PLAN_CACHE_TTL_MS = 5 * 60 * 1000;

/* For adding a new locale: add the translation (/assets/locales/<locale>.json) and add it to SUPPORTED_LOCALES and LOCALE_NAMES in `app.js` and update SUPPORTED_LOCALES in `main.py` */
const SUPPORTED_LOCALES = [
  "en",
  "de",
  "nl",
  "es",
  "fr",
  "it",
  "pl",
  "ru",
  "cs",
  "sv",
  "da",
  "no",
  "pt_BR",
  "pt_PT",
  "zh_CN",
  "hu",
];
const LOCALE_NAMES = {
  en: "English",
  de: "Deutsch",
  nl: "Nederlands",
  es: "Español",
  fr: "Français",
  it: "Italiano",
  pl: "Polski",
  ru: "Русский",
  cs: "Čeština",
  sv: "Svenska",
  da: "Dansk",
  no: "Norsk",
  pt_BR: "Português (Brasil)",
  pt_PT: "Português (Portugal)",
  zh_CN: "简体中文",
  hu: "Magyar",
};

function planner() {
  return {
    /* state */
    days: [],
    dayOffset: 0,
    pastDays: Math.min(
      14,
      Math.max(0, parseInt(localStorage.getItem("pastDays") ?? "0", 10)),
    ),
    futureDays: Math.min(
      14,
      Math.max(0, parseInt(localStorage.getItem("futureDays") ?? "5", 10)),
    ),
    colorTheme: localStorage.getItem("colorTheme") || "system",
    accentTheme: localStorage.getItem("accentTheme") || "lavender",
    themeMenuOpen: false,
    planLoading: false,
    planRefreshing: false,
    planError: null,
    _slots: {},

    allRecipes: [],
    recipesLoadedAt: null,
    recipesRefreshing: false,
    recipesError: false,

    modalOpen: false,
    modalDate: null,
    modalMt: null,
    modalSearch: "",
    modalLimit: 24,
    modalMode: "add", // 'add' | 'replace'
    modalReplaceEntry: null,

    initialized: false,
    configured: false,
    mode: "haos",
    mealieReachable: true, // assume fine until the probe says otherwise; the badge is a warning, not a status light
    mealieVersion: null,
    appVersion: window._MP_VERSION || "",

    settingsOpen: false,
    settingsForm: { mealie_url: "", api_token: "" },
    settingsSaving: false,
    settingsError: null,
    settingsErrorField: null,
    editingConnection: false,
    savedMealieUrl: "",

    cacheRefreshing: false,
    cacheCount: null,

    sparkling: {}, // "date:mt" → true
    draggedSlot: null,
    toasts: [],

    tooltipRecipe: null,
    tooltipX: 0,
    tooltipY: 0,

    /* cook / preview mode */
    cookOpen: false,
    cookRecipe: null, // full detail {name, ingredients[], steps[], ...}
    cookLoading: false,
    cookError: false,
    _checkedIngredients: {},
    _checkedSteps: {},
    _cookSlug: null,
    _cookReturnFocus: null,
    cookKeepAwake: localStorage.getItem("cookKeepAwake") !== "false",
    showRating: localStorage.getItem("showRating") !== "false",
    _wakeLock: null,
    _wakeLockActive: false,
    _keepAwakeVideo: null,
    _keepAwakeTimer: null,

    undoBar: false,
    undoMessage: "",
    pendingActions: [],
    _scrollY: 0,

    showQuickAdd: localStorage.getItem("showQuickAdd") !== "false", // pill in Settings → Options
    aiImportEnabled: false,
    imageImportEnabled: false,
    videoInstructionsEnabled: true,
    translateRecipe: false,
    createNewOrganizers: false,
    quickAddOpen: false,
    quickAddDate: null,
    quickAddMt: null,
    quickAddTab: localStorage.getItem("quickAddTab") || null,
    quickAddUrl: "",
    quickAddName: "",
    quickAddImageFile: null,
    quickAddImagePreview: null,
    quickAddScanFiles: [],
    quickAddScanPreview: null,
    quickAddText: "",
    quickAddAiUrl: "",
    quickAddLoading: false,
    quickAddSlow: false,
    quickAddIsVideo: false,
    _quickAddSlowTimer: null,
    quickAddError: null,
    quickAddDone: null,
    quickAddAiFallback: false,
    quickAddMinHeight: null,

    activeCell: null,

    langMenuOpen: false,
    langSearch: "",

    recipeActions: [],
    actionMenuOpen: false,
    actionMenuRecipe: null,
    actionMenuCtx: null,
    actionMenuX: 0,
    actionMenuY: 0,
    actionLoading: null,

    mobileDays: [],
    mobileLoadingMore: false,
    mobileHasMore: true,
    _mobileObserver: null,

    navbarCollapsed: false,
    _navbarScrollBound: false,
    _navbarScrollRaf: null,
    _navbarScrollHandler: null,
    _mobileMq: null,
    _scrollLocked: false,
    _lastScrollY: 0,
    _scrollAnchorY: 0,
    _scrollDir: 0,

    enabledMealTypes: JSON.parse(
      localStorage.getItem("enabledMealTypes") || '["dinner"]',
    ),
    _recentRecipes: (() => {
      const raw = JSON.parse(localStorage.getItem("recentRecipes") || "[]");
      if (raw.length && typeof raw[0] === "string")
        return raw.map((id) => ({ id, addedAt: 0 }));
      return raw;
    })(),

    locale: window._MP_LOCALE || "en",
    get intlLocale() {
      return this.locale.replace("_", "-");
    },

    /* computed */
    get filteredRecipes() {
      if (!this.modalSearch) return this.allRecipes;
      const q = this.modalSearch.toLowerCase();
      return this.allRecipes.filter((r) => r.name.toLowerCase().includes(q));
    },

    get weekRangeLabel() {
      if (!this.days.length) return "";
      const parse = (s) => {
        const [y, m, d] = s.split("-").map(Number);
        return new Date(y, m - 1, d);
      };
      const a = parse(this.days[0].date),
        b = parse(this.days[this.days.length - 1].date);
      if (a.getMonth() === b.getMonth()) {
        return `${a.getDate()}–${b.getDate()} ${a.toLocaleDateString(this.intlLocale, { month: "long" })} ${a.getFullYear()}`;
      }
      return `${a.toLocaleDateString(this.intlLocale, { day: "numeric", month: "short" })} – ${b.toLocaleDateString(this.intlLocale, { day: "numeric", month: "short", year: "numeric" })}`;
    },

    get gridItems() {
      const items = [{ t: "corner" }];
      for (const d of this.days)
        items.push({
          t: "dh",
          date: d.date,
          wd: d.wd,
          dn: d.dn,
          today: d.isToday,
        });
      for (const mt of this.enabledMealTypes) {
        items.push({ t: "ml", mt });
        for (const d of this.days)
          items.push({ t: "cell", date: d.date, mt, today: d.isToday });
      }
      return items;
    },

    get recentRecipeObjects() {
      return this._recentRecipes
        .map((r) => {
          const rec = this.allRecipes.find((rec) => rec.id === r.id);
          return rec && { ...rec, _isNew: !!r.isNew };
        })
        .filter(Boolean)
        .slice(0, 4);
    },

    get visibleRecipes() {
      return this.filteredRecipes.slice(0, this.modalLimit);
    },

    get hasMoreRecipes() {
      return this.modalLimit < this.filteredRecipes.length;
    },

    /* i18n */
    t(key, vars = {}) {
      const dict = window._MP_I18N || {};
      const val = key.split(".").reduce((o, k) => o?.[k], dict);
      if (val == null) return key;
      return String(val).replace(/\{(\w+)\}/g, (_, k) =>
        vars[k] != null ? String(vars[k]) : `{${k}}`,
      );
    },

    setLocale(lang) {
      if (!SUPPORTED_LOCALES.includes(lang)) return;
      document.cookie = `mp_locale=${lang};path=/;max-age=${60 * 60 * 24 * 365};SameSite=Lax`;
      location.reload();
    },
    slotKey(date, mt) {
      return date + ":" + mt;
    },
    getSlot(date, mt) {
      return date ? this._slots[this.slotKey(date, mt)] || [] : [];
    },
    hasSlot(date, mt) {
      return this.getSlot(date, mt).length > 0;
    },
    setSlot(date, mt, arr) {
      this._slots = { ...this._slots, [this.slotKey(date, mt)]: arr };
    },
    isSparkle(date, mt) {
      return !!(date && this.sparkling[this.slotKey(date, mt)]);
    },

    /* cell class */
    cellClass(item) {
      if (item.t === "corner") return "g-corner";
      if (item.t === "dh")
        return item.today ? "g-day-hdr g-day-hdr--today" : "g-day-hdr";
      if (item.t === "ml") return "g-meal-lbl g-meal-lbl--" + item.mt;
      if (item.t === "cell")
        return (
          (item.today ? "g-cell g-cell--today" : "g-cell") +
          " g-cell--" +
          item.mt
        );
    },

    /* theme */
    applyTheme() {
      const el = document.documentElement;
      if (this.colorTheme === "system") el.removeAttribute("data-theme");
      else el.setAttribute("data-theme", this.colorTheme);
    },
    setTheme(mode) {
      this.colorTheme = mode;
      this.themeMenuOpen = false;
      localStorage.setItem("colorTheme", mode);
      this.applyTheme();
    },
    applyAccent() {
      const el = document.documentElement;
      if (this.accentTheme === "amber") el.removeAttribute("data-accent");
      else el.setAttribute("data-accent", this.accentTheme);
    },
    setAccentTheme(name) {
      this.accentTheme = name;
      localStorage.setItem("accentTheme", name);
      this.applyAccent();
    },

    /* init */
    async init() {
      this.applyTheme();
      this.applyAccent();
      this._initNavbarScroll();
      this.buildDays();

      const _s = this.days[0]?.date,
        _e = this.days.at(-1)?.date;
      if (_s && !this._loadPlanCache(_s, _e)) this.planLoading = true;
      try {
        const cfg = await this._fetch("/api/config");
        this.configured = cfg.configured;
        this.mode = cfg.mode;
        this.settingsForm.mealie_url = cfg.mealie_url;
        this.savedMealieUrl = cfg.mealie_url;
        if (!this.configured) {
          this.settingsOpen = true;
          return;
        }
        // Not awaited: only feeds the "unreachable" badge, and Promise.all would wait on it too
        this._fetch("/api/status")
          .then((status) => {
            this.mealieReachable = status.mealie_reachable !== false;
            this.mealieVersion = status.version;
          })
          .catch(() => {
            this.mealieReachable = false;
          });
        const [, , , settings, capabilities] = await Promise.all([
          this.loadMealPlan(),
          this.loadRecipes(),
          this.loadRecipeActions(),
          this._fetch("/api/settings").catch(() => ({})),
          this._fetch("/api/capabilities").catch(() => ({})),
        ]);
        if (typeof settings.show_quick_add === "boolean")
          this.showQuickAdd = settings.show_quick_add;
        if (typeof settings.translate_recipe === "boolean")
          this.translateRecipe = settings.translate_recipe;
        if (typeof settings.create_new_organizers === "boolean")
          this.createNewOrganizers = settings.create_new_organizers;
        if (typeof settings.quick_add_tab === "string")
          this.quickAddTab = settings.quick_add_tab;
        this.imageImportEnabled = capabilities.image_import_enabled === true;
        this.aiImportEnabled = capabilities.ai_import_enabled === true;
        this.videoInstructionsEnabled =
          capabilities.video_instructions_enabled !== false;
        // If image tab was saved but AI is now disabled, fall back to url
        if (!this.aiImportEnabled && this.quickAddTab === "image")
          this.quickAddTab = "url";
        // No saved preference yet: default to AI tab when it's configured, else Link
        if (!this.quickAddTab)
          this.quickAddTab = this.aiImportEnabled ? "image" : "url";
        await this.initMobileScroll();
        document.addEventListener("visibilitychange", () => {
          if (document.visibilityState !== "visible") return;
          if (this.cookOpen && this.cookKeepAwake) this._acquireWakeLock();
          if (!this.days.length) return;
          const s = this.days[0].date,
            e = this.days.at(-1).date;
          if (!this._loadPlanCache(s, e)) this.loadMealPlan();
        });
      } catch (e) {
        this.toast(this.t("error.backend"));
      } finally {
        this.initialized = true;
      }
    },

    buildDays() {
      const now = new Date();
      const todayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
      const anchor = new Date(now);
      anchor.setDate(now.getDate() + this.dayOffset);
      this.days = [];
      for (let i = -this.pastDays; i <= this.futureDays; i++) {
        const d = new Date(anchor);
        d.setDate(anchor.getDate() + i);
        const date = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
        this.days.push({
          date,
          isToday: date === todayStr,
          label:
            date === todayStr
              ? this.t("planner.today")
              : d.toLocaleDateString(this.intlLocale, { weekday: "long" }),
          wd: d.toLocaleDateString(this.intlLocale, { weekday: "short" }),
          dn: d.getDate(),
        });
      }
    },

    async rebuildAndReload() {
      localStorage.setItem("pastDays", String(this.pastDays));
      localStorage.setItem("futureDays", String(this.futureDays));
      this.buildDays();
      await this.loadMealPlan();
    },

    /* loading */
    async loadMealPlan() {
      if (!this.days.length) return;
      const start = this.days[0].date,
        end = this.days.at(-1).date;
      this.planError = null;

      const cached = this._loadPlanCache(start, end);
      if (cached) {
        this._applyPlanEntries(cached);
        this.planRefreshing = true;
      } else {
        this.planLoading = true;
      }

      try {
        const entries = await this._fetch(
          `/api/mealplan?start_date=${start}&end_date=${end}`,
        );
        this._applyPlanEntries(entries);
        this._savePlanCache(start, end, entries);
      } catch (e) {
        this.planError = this.t("error.loadPlan");
      } finally {
        this.planLoading = false;
        this.planRefreshing = false;
      }
    },

    _applyPlanEntries(entries) {
      const next = { ...this._slots };
      for (const d of this.days)
        for (const mt of ["breakfast", "lunch", "dinner", "side", "dessert"])
          next[this.slotKey(d.date, mt)] = [];
      for (const e of entries) {
        const key = this.slotKey(e.date, e.meal_type);
        next[key] = [...(next[key] || []), this._prefixImg(e)];
      }
      this._slots = next;
    },

    _savePlanCache(start, end, entries) {
      try {
        localStorage.setItem(
          "mp_plan",
          JSON.stringify({ start, end, entries, ts: Date.now() }),
        );
      } catch {}
    },

    _loadPlanCache(start, end) {
      try {
        const raw = localStorage.getItem("mp_plan");
        if (!raw) return null;
        const c = JSON.parse(raw);
        if (c.start !== start || c.end !== end) return null;
        if (Date.now() - (c.ts || 0) > PLAN_CACHE_TTL_MS) return null;
        return c.entries;
      } catch {
        return null;
      }
    },

    async loadRecipes() {
      if (this.recipesRefreshing) return;
      this.recipesRefreshing = true;
      this.recipesError = false;
      try {
        this.allRecipes = (await this._fetch("/api/recipes")).map((r) =>
          this._prefixImg(r),
        );
        this.cacheCount = this.allRecipes.length;
        this.recipesLoadedAt = Date.now();
      } catch (e) {
        this.recipesError = true;
        if (this.recipesLoadedAt === null) this.recipesLoadedAt = Date.now();
      } finally {
        this.recipesRefreshing = false;
      }
    },

    /* nav */
    async shiftPage(delta) {
      this.dayOffset += delta;
      this.buildDays();
      await this.loadMealPlan();
      this.scrollToToday();
    },
    async shiftPeriod(dir) {
      this.dayOffset += dir * this.days.length;
      this.buildDays();
      await this.loadMealPlan();
      this.scrollToToday();
    },
    async goToToday() {
      this.dayOffset = 0;
      this.buildDays();
      await this.loadMealPlan();
      this.scrollToToday();
    },
    scrollToToday() {
      if (this.dayOffset !== 0) return;
      this.navbarCollapsed = false;
      this.$nextTick(() => {
        document
          .querySelector(".mobile-week-day--today")
          ?.scrollIntoView({ behavior: "smooth", block: "start" });
      });
    },

    _onSettingsToggle(open) {
      if (open) this.navbarCollapsed = false;
      if (window.matchMedia("(max-width: 719px)").matches) {
        open ? this._lockBodyScroll() : this._unlockBodyScroll();
      }
      if (open) {
        const el = this.$refs.settingsPanel;
        if (el) {
          el.style.transform = "";
          el.style.transition = "";
          el.style.animation = "";
        }
      }
    },

    _onSheetTouchStart(e, el, closeFn, breakpoint) {
      if (!window.matchMedia(`(max-width: ${breakpoint}px)`).matches) return;
      if (!el) return;
      // reset residue from previous gesture, safe even if element is display:none
      el.style.transition = "none";
      el.style.transform = "";
      el.style.animation = "none"; // suppress CSS animation fill (settings panel)
      el.style.willChange = "transform";

      const startY = e.touches[0].clientY;
      let lastDy = 0,
        rafId = null;
      let recentY = startY,
        recentT = Date.now();
      let handled = false; // guard: touchcancel must not race touchend

      const onMove = (ev) => {
        const now = Date.now(),
          y = ev.touches[0].clientY;
        if (now - recentT > 100) {
          recentY = y;
          recentT = now;
        }
        lastDy = y - startY;
        if (rafId) return;
        rafId = requestAnimationFrame(() => {
          rafId = null;
          el.style.transform = `translateY(${lastDy > 0 ? lastDy : lastDy * 0.12}px)`;
        });
      };
      const cleanup = () => {
        if (rafId) {
          cancelAnimationFrame(rafId);
          rafId = null;
        }
        document.removeEventListener("touchmove", onMove);
        document.removeEventListener("touchend", onEnd);
        document.removeEventListener("touchcancel", onCancel);
        el.style.willChange = "";
      };
      const dismiss = (reduced) => {
        if (reduced) {
          el.style.transform = "";
          el.style.animation = "";
          closeFn();
          return;
        }
        el.style.transition = "transform 0.26s cubic-bezier(0.4, 0, 1, 1)";
        el.style.transform = "translateY(110%)";
        // styles cleaned at next open, avoids race with Alpine leave transition
        setTimeout(closeFn, 260);
      };
      const springBack = (reduced) => {
        if (reduced) {
          el.style.transform = "";
          el.style.animation = "";
          return;
        }
        el.style.transition = "transform 0.4s cubic-bezier(0.16, 1, 0.3, 1)";
        el.style.transform = "";
        setTimeout(() => {
          el.style.transition = "";
          el.style.animation = "";
        }, 400);
      };
      const onEnd = (ev) => {
        if (handled) return;
        handled = true;
        cleanup();
        const velocity =
          (ev.changedTouches[0]?.clientY - recentY) /
          Math.max(1, Date.now() - recentT);
        const reduced = window.matchMedia(
          "(prefers-reduced-motion: reduce)",
        ).matches;
        if (lastDy > 80 || velocity > 0.5) dismiss(reduced);
        else springBack(reduced);
      };
      const onCancel = () => {
        if (handled) return;
        handled = true;
        cleanup();
        springBack(false);
      };
      document.addEventListener("touchmove", onMove, { passive: true });
      document.addEventListener("touchend", onEnd);
      document.addEventListener("touchcancel", onCancel);
    },

    _measureQuickAddHeight() {
      if (!window.matchMedia("(max-width: 579px)").matches) return;
      const modal = this.$refs.quickAddModal;
      if (!modal) return;
      const bodies = [...modal.querySelectorAll(".qa-body")];
      const modalW = modal.offsetWidth; // read once before writes
      // batch writes: all out-of-flow at once → single reflow deferred
      const origs = bodies.map((el) => ({
        d: el.style.display,
        p: el.style.position,
        v: el.style.visibility,
        w: el.style.width,
      }));
      bodies.forEach((el) => {
        el.style.display = "flex";
        el.style.position = "absolute";
        el.style.visibility = "hidden";
        el.style.width = modalW + "px";
      });
      // batch reads: one forced reflow total
      const maxBodyH = Math.max(...bodies.map((el) => el.scrollHeight));
      // batch restores
      bodies.forEach((el, i) => {
        el.style.display = origs[i].d;
        el.style.position = origs[i].p;
        el.style.visibility = origs[i].v;
        el.style.width = origs[i].w;
      });
      const fixed =
        (modal.querySelector(".drag-handle")?.offsetHeight || 0) +
        (modal.querySelector(".modal-header")?.offsetHeight || 0) +
        (modal.querySelector(".qa-tabs")?.offsetHeight || 0) +
        (modal.querySelector(".qa-footer")?.offsetHeight || 0);
      this.quickAddMinHeight = fixed + maxBodyH;
    },

    _scrollLangMenuIntoView() {
      if (!window.matchMedia("(max-width: 719px)").matches) return;
      const menu = this.$refs.langMenu;
      if (!menu) return;
      const scrollEl = menu.closest(".settings-inner");
      if (!scrollEl) return;
      // Use rAF so iOS WKWebView has painted the expanded menu before measuring
      requestAnimationFrame(() => {
        const menuRect = menu.getBoundingClientRect();
        const containerRect = scrollEl.getBoundingClientRect();
        const menuBottom =
          menuRect.bottom - containerRect.top + scrollEl.scrollTop;
        const target = menuBottom - scrollEl.clientHeight + 16;
        if (target > scrollEl.scrollTop) scrollEl.scrollTop = target;
      });
    },

    _lockBodyScroll() {
      this._scrollLocked = true;
      this._scrollY = window.scrollY;
      this._touchStartY = 0;
      document.body.style.overflow = "hidden";
      document.body.style.position = "fixed";
      document.body.style.top = `-${this._scrollY}px`;
      document.body.style.width = "100%";
      this._onTouchStart = (e) => {
        this._touchStartY = e.touches[0]?.clientY ?? 0;
      };
      this._onTouchMove = (e) => {
        const el = e.target.closest(
          ".modal-body, .settings-inner, .qa-body, .cook__scroll",
        );
        if (!el) {
          e.preventDefault();
          return;
        }
        // at scroll boundaries prevent default so rubber-band doesn't leak to body
        if (el.scrollTop <= 0 && e.touches[0].clientY > this._touchStartY) {
          e.preventDefault();
          return;
        }
        if (
          el.scrollTop + el.clientHeight >= el.scrollHeight &&
          e.touches[0].clientY < this._touchStartY
        ) {
          e.preventDefault();
          return;
        }
      };
      document.addEventListener("touchstart", this._onTouchStart, {
        passive: true,
      });
      document.addEventListener("touchmove", this._onTouchMove, {
        passive: false,
      });
    },
    _unlockBodyScroll() {
      document.body.style.overflow = "";
      document.body.style.position = "";
      document.body.style.top = "";
      document.body.style.width = "";
      document.removeEventListener("touchstart", this._onTouchStart);
      document.removeEventListener("touchmove", this._onTouchMove);
      window.scrollTo(0, this._scrollY);
      this._scrollLocked = false;
      const y = Math.max(0, window.scrollY);
      this._lastScrollY = y;
      this._scrollAnchorY = y;
      this._scrollDir = 0;
    },

    /* modal */
    openModal(date, mt) {
      this.modalDate = date;
      this.modalMt = mt;
      this.modalSearch = "";
      this.modalLimit = 24;
      this.modalMode = "add";
      this.modalReplaceEntry = null;
      this.modalOpen = true;
      if (
        !this.recipesLoadedAt ||
        Date.now() - this.recipesLoadedAt > RECIPES_STALE_MS
      )
        this.loadRecipes();
      else this._pollForNewRecipes();
      this.$nextTick(() =>
        setTimeout(() => this.$refs.searchInput?.focus(), 160),
      );
    },

    openModalReplace(date, mt, entry) {
      this.modalDate = date;
      this.modalMt = mt;
      this.modalSearch = "";
      this.modalLimit = 24;
      this.modalMode = "replace";
      this.modalReplaceEntry = entry;
      this.modalOpen = true;
      if (
        !this.recipesLoadedAt ||
        Date.now() - this.recipesLoadedAt > RECIPES_STALE_MS
      )
        this.loadRecipes();
      else this._pollForNewRecipes();
      this.$nextTick(() =>
        setTimeout(() => this.$refs.searchInput?.focus(), 160),
      );
    },

    async _pollForNewRecipes() {
      try {
        const { stale, total_count } = await this._fetch("/api/recipes/poll");
        const countMismatch =
          total_count !== undefined && total_count !== this.allRecipes.length;
        if (stale || countMismatch) setTimeout(() => this.loadRecipes(), 3000);
      } catch (_) {}
    },

    async modalSparkle() {
      const date = this.modalDate,
        mt = this.modalMt;
      this.modalOpen = false;
      await this.sparkle(date, mt);
    },

    onModalScroll(event) {
      const el = event.currentTarget;
      if (el.scrollHeight - el.scrollTop - el.clientHeight < 300) {
        this.modalLimit += 24;
      }
    },

    async selectRecipe(recipe) {
      const date = this.modalDate,
        mt = this.modalMt;
      this.modalOpen = false;

      if (this.modalMode === "replace" && this.modalReplaceEntry) {
        const oldEntry = this.modalReplaceEntry;
        const prev = [...this.getSlot(date, mt)];
        const optimistic = {
          recipe_id: recipe.id,
          recipe_name: recipe.name,
          image_url: recipe.image_url,
          recipe_slug: recipe.slug,
          id: null,
          _optimistic: true,
        };
        this.setSlot(
          date,
          mt,
          prev.map((e) => (e.id === oldEntry.id ? optimistic : e)),
        );
        this.toast(recipe.name, "success");
        try {
          if (oldEntry.id) await this._delete(`/api/mealplan/${oldEntry.id}`);
          const entry = await this._post("/api/mealplan", {
            date,
            meal_type: mt,
            recipe_id: recipe.id,
          });
          this.setSlot(
            date,
            mt,
            this.getSlot(date, mt).map((e) =>
              e._optimistic && e.recipe_id === recipe.id
                ? this._prefixImg(entry)
                : e,
            ),
          );
          this.pushRecentRecipe(recipe);
        } catch (e) {
          this.setSlot(date, mt, prev);
          this.toast(
            this.t("error.saveFailed", {
              detail: e.message || this.t("error.saveFallback"),
            }),
          );
        }
        return;
      }

      // add mode
      const optimistic = {
        recipe_id: recipe.id,
        recipe_name: recipe.name,
        image_url: recipe.image_url,
        recipe_slug: recipe.slug,
        id: null,
        _optimistic: true,
      };
      this.setSlot(date, mt, [...this.getSlot(date, mt), optimistic]);
      this.toast(recipe.name, "success");
      try {
        const entry = await this._post("/api/mealplan", {
          date,
          meal_type: mt,
          recipe_id: recipe.id,
        });
        const arr = this.getSlot(date, mt);
        const idx = arr.findIndex(
          (e) => e._optimistic && e.recipe_id === recipe.id,
        );
        if (idx !== -1) {
          const updated = [...arr];
          updated[idx] = this._prefixImg(entry);
          this.setSlot(date, mt, updated);
        }
        this.pushRecentRecipe(recipe);
      } catch (e) {
        this.setSlot(
          date,
          mt,
          this.getSlot(date, mt).filter(
            (e) => !(e._optimistic && e.recipe_id === recipe.id),
          ),
        );
        this.toast(
          this.t("error.saveFailed", {
            detail: e.message || this.t("error.saveFallback"),
          }),
        );
      }
    },

    async removeRecipe(date, mt, entryId) {
      const prev = this.getSlot(date, mt);
      const entry = prev.find((e) => e.id === entryId);
      if (!entry) return;

      this.setSlot(
        date,
        mt,
        prev.filter((e) => e.id !== entryId),
      );

      const id = Date.now() + Math.random();
      const toastName = entry.orphaned
        ? this.t("planner.recipeDeleted")
        : entry.recipe_name;
      this.pendingActions.push({
        id,
        date,
        mt,
        prev: entry,
        message: this.t("toast.removed", { name: toastName }),
      });
      this.undoBar = true;
      this.undoMessage = this.t("toast.removed", { name: toastName });

      setTimeout(() => {
        const idx = this.pendingActions.findIndex((a) => a.id === id);
        if (idx === -1) return;
        this.pendingActions.splice(idx, 1);
        if (!this.pendingActions.length) this.undoBar = false;
      }, 7000);

      try {
        if (entryId) await this._delete(`/api/mealplan/${entryId}`);
      } catch (e) {
        this.setSlot(date, mt, prev);
        this.pendingActions = this.pendingActions.filter((a) => a.id !== id);
        if (!this.pendingActions.length) this.undoBar = false;
        this.toast(
          this.t("error.removeFailed", {
            detail: e.message || this.t("error.saveFallback"),
          }),
        );
      }
    },

    async sparkle(date, mt) {
      const key = this.slotKey(date, mt);
      if (this.sparkling[key]) return;
      this.sparkling = { ...this.sparkling, [key]: true };
      try {
        const recipe = await this._fetch(
          `/api/sparkle?date=${date}&meal_type=${mt}`,
        );
        const entry = await this._post("/api/mealplan", {
          date,
          meal_type: mt,
          recipe_id: recipe.id,
        });
        this.setSlot(date, mt, [
          ...this.getSlot(date, mt),
          this._prefixImg(entry),
        ]);
        this.toast(`✦ ${entry.recipe_name}`, "info");
      } catch (e) {
        this.toast(
          this.t("error.sparkleFailed", {
            detail: e.message || this.t("error.sparkleFallback"),
          }),
        );
      } finally {
        const next = { ...this.sparkling };
        delete next[key];
        this.sparkling = next;
      }
    },

    /* tooltip */
    showTooltip(entry, event) {
      if (!entry || this.actionMenuOpen) return;
      const recipe = this.allRecipes.find((r) => r.id === entry.recipe_id);
      if (!recipe) return;
      this.tooltipRecipe = recipe;
      const chip = event.currentTarget.closest(".chip, .mobile-recipe-row");
      if (!chip) return;
      const r = chip.getBoundingClientRect();
      this.tooltipX = r.left + r.width / 2;
      this.tooltipY = r.top;
    },
    hideTooltip() {
      this.tooltipRecipe = null;
    },

    /* cook / preview mode */
    get cookSteps() {
      return this.cookRecipe?.steps || [];
    },
    get cookIngredients() {
      return this.cookRecipe?.ingredients || [];
    },

    async openCook(entry) {
      if (!entry || entry.orphaned || !entry.recipe_slug) return;
      this.hideTooltip();
      this._cookReturnFocus = document.activeElement;
      const cached = this._cookSlug === entry.recipe_slug && !!this.cookRecipe;
      if (!cached) {
        this._cookSlug = entry.recipe_slug;
        this.cookRecipe = null;
        this._loadCookProgress(entry.recipe_slug);
      }
      this.cookOpen = true;
      this.cookError = false;
      this.cookLoading = !cached;
      this._lockBodyScroll();
      if (this.cookKeepAwake) this._acquireWakeLock();
      this.$nextTick(() => this.$refs.cookPanel?.focus());
      if (cached) {
        this._loadCookRating();
        return;
      }
      try {
        this.cookRecipe = this._prefixImg(
          await this._fetch(`/api/recipes/${entry.recipe_slug}`),
        );
        this._loadCookRating();
      } catch (e) {
        this.cookError = true;
        this._cookSlug = null;
      } finally {
        this.cookLoading = false;
      }
    },
    closeCook() {
      if (!this.cookOpen) return;
      this.cookOpen = false;
      this._unlockBodyScroll();
      this._releaseWakeLock();
      const back = this._cookReturnFocus;
      this._cookReturnFocus = null;
      if (back?.isConnected) this.$nextTick(() => back.focus());
    },
    toggleCookIngredient(i) {
      this._checkedIngredients = {
        ...this._checkedIngredients,
        [i]: !this._checkedIngredients[i],
      };
      this._saveCookProgress();
    },
    isCookIngredientChecked(i) {
      return !!this._checkedIngredients[i];
    },
    toggleCookStep(i) {
      this._checkedSteps = {
        ...this._checkedSteps,
        [i]: !this._checkedSteps[i],
      };
      this._saveCookProgress();
    },
    isCookStepChecked(i) {
      return !!this._checkedSteps[i];
    },

    toggleCookKeepAwake() {
      this.cookKeepAwake = !this.cookKeepAwake;
      localStorage.setItem("cookKeepAwake", String(this.cookKeepAwake));
      if (this.cookKeepAwake) this._acquireWakeLock();
      else this._releaseWakeLock();
    },

    toggleShowRating() {
      this.showRating = !this.showRating;
      localStorage.setItem("showRating", String(this.showRating));
    },
    async _loadCookRating() {
      const recipe = this.cookRecipe;
      if (!this.showRating || !recipe?.id || recipe._ratingTimer) return;
      try {
        const { rating } = await this._fetch(
          `/api/recipes/${recipe.id}/rating`,
        );
        if (!recipe._ratingTimer) recipe.rating = rating;
      } catch (e) {}
    },
    setCookRating(n) {
      const recipe = this.cookRecipe;
      if (!recipe?.id) return;
      if (!recipe._ratingTimer) recipe._savedRating = recipe.rating ?? null;
      if (n === Math.round(recipe.rating || 0)) n = 0;
      recipe.rating = n || null;
      clearTimeout(recipe._ratingTimer);
      recipe._ratingTimer = setTimeout(async () => {
        recipe._ratingTimer = null;
        const saved = recipe._savedRating;
        if (n === Math.round(saved || 0)) return;
        try {
          await this._patch(`/api/recipes/${recipe.id}/rating`, { rating: n });
        } catch (e) {
          if (recipe._ratingTimer) recipe._savedRating = saved;
          else recipe.rating = saved;
          this.toast(this.t("error.ratingFailed"));
        }
      }, 600);
    },

    _loadCookProgress(slug) {
      let saved = null;
      try {
        saved = JSON.parse(localStorage.getItem("cookProgress") || "null");
      } catch (_) {}
      if (saved && saved.slug === slug) {
        this._checkedIngredients = saved.ingredients || {};
        this._checkedSteps = saved.steps || {};
      } else {
        this._checkedIngredients = {};
        this._checkedSteps = {};
        this._saveCookProgress();
      }
    },
    _saveCookProgress() {
      if (!this._cookSlug) return;
      try {
        localStorage.setItem(
          "cookProgress",
          JSON.stringify({
            slug: this._cookSlug,
            ingredients: this._checkedIngredients,
            steps: this._checkedSteps,
          }),
        );
      } catch (_) {}
    },

    async _acquireWakeLock() {
      if (this._wakeLock) return;
      if (this._keepAwakeVideo) {
        this._keepAwakeVideo.play().catch(() => {});
        return;
      }
      if ("wakeLock" in navigator) {
        try {
          this._wakeLock = await navigator.wakeLock.request("screen");
          this._wakeLockActive = true;
          this._wakeLock.addEventListener?.("release", () => {
            this._wakeLock = null;
            this._wakeLockActive = false;
          });
          return;
        } catch (_) {}
      }
      this._startKeepAwakeVideo();
    },
    _releaseWakeLock() {
      try {
        this._wakeLock?.release?.();
      } catch (_) {}
      this._wakeLock = null;
      this._stopKeepAwakeVideo();
      this._wakeLockActive = false;
    },

    _startKeepAwakeVideo() {
      const canvas = document.createElement("canvas");
      if (typeof canvas.captureStream !== "function") return;
      canvas.width = canvas.height = 2;
      const ctx = canvas.getContext("2d");
      let on = false;
      this._keepAwakeTimer = setInterval(() => {
        on = !on;
        ctx.fillStyle = on ? "#000001" : "#000002";
        ctx.fillRect(0, 0, 2, 2);
      }, 1000);

      const video = document.createElement("video");
      video.muted = true;
      video.loop = true;
      video.playsInline = true;
      video.setAttribute("playsinline", "");
      video.setAttribute("muted", "");
      video.setAttribute("aria-hidden", "true");
      video.style.cssText =
        "position:fixed;left:0;bottom:0;width:1px;height:1px;opacity:0.01;pointer-events:none;z-index:-1";
      try {
        video.srcObject = canvas.captureStream(1);
      } catch (_) {
        clearInterval(this._keepAwakeTimer);
        return;
      }
      document.body.appendChild(video);
      this._keepAwakeVideo = video;
      video
        .play()
        .then(() => {
          this._wakeLockActive = true;
        })
        .catch(() => this._stopKeepAwakeVideo());
    },
    _stopKeepAwakeVideo() {
      clearInterval(this._keepAwakeTimer);
      this._keepAwakeTimer = null;
      const v = this._keepAwakeVideo;
      if (!v) return;
      this._keepAwakeVideo = null;
      try {
        v.pause();
        v.srcObject?.getTracks?.().forEach((t) => t.stop());
        v.srcObject = null;
      } catch (_) {}
      v.remove();
    },

    /* keyboard */
    setActiveCell(date, mt) {
      if (date && mt) this.activeCell = { date, mt };
    },
    sparkleActive() {
      if (this.activeCell)
        this.sparkle(this.activeCell.date, this.activeCell.mt);
    },
    onKeydown(event) {
      if (
        event.target.tagName === "INPUT" ||
        event.target.tagName === "TEXTAREA"
      )
        return;
      // arrows belong to the focused control (select, menu, slider…), not to week paging
      if (
        event.key.startsWith("Arrow") &&
        (event.target.tagName === "SELECT" ||
          event.target.isContentEditable ||
          event.target.closest?.(
            '[role="menu"],[role="listbox"],[role="slider"],[role="tablist"],[role="radiogroup"]',
          ))
      )
        return;
      if (this.cookOpen) {
        if (event.key === "Escape") {
          event.preventDefault();
          this.closeCook();
        } else if (event.key === "Tab") this._trapFocus(event, ".cook");
        return;
      }
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        if (!this.modalOpen) this.shiftPage(-1);
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        if (!this.modalOpen) this.shiftPage(1);
      } else if (event.key === "r" || event.key === "R") {
        if (!this.modalOpen) this.sparkleActive();
      } else if (event.key === "Escape") {
        this.modalOpen = false;
        if (this.quickAddOpen) this.closeQuickAdd();
        this.themeMenuOpen = false;
        this.settingsOpen = false;
        this.actionMenuOpen = false;
        this.langMenuOpen = false;
      } else if (event.key === "Tab" && (this.modalOpen || this.quickAddOpen)) {
        this._trapFocus(
          event,
          this.quickAddOpen ? ".modal--compact" : ".modal:not(.modal--compact)",
        );
      }
    },

    _trapFocus(event, selector) {
      const root = document.querySelector(selector);
      if (!root) return;
      const focusable = [
        ...root.querySelectorAll(
          'button:not([disabled]), input, a, [tabindex]:not([tabindex="-1"])',
        ),
      ];
      if (focusable.length < 2) return;
      const first = focusable[0],
        last = focusable[focusable.length - 1];
      if (event.shiftKey) {
        if (document.activeElement === first) {
          event.preventDefault();
          last.focus();
        }
      } else {
        if (document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
    },

    /* undo which re-creates the single removed entry */
    undoLastAction() {
      const action = this.pendingActions.pop();
      if (!action) return;
      if (!this.pendingActions.length) this.undoBar = false;

      const { date, mt, prev: entry } = action;
      const optimistic = { ...entry, _optimistic: true };
      this.setSlot(date, mt, [...this.getSlot(date, mt), optimistic]);

      this._post("/api/mealplan", {
        date,
        meal_type: mt,
        recipe_id: entry.recipe_id,
      })
        .then((newEntry) => {
          const arr = this.getSlot(date, mt);
          const idx = arr.findIndex(
            (e) => e._optimistic && e.recipe_id === entry.recipe_id,
          );
          if (idx !== -1) {
            const updated = [...arr];
            updated[idx] = this._prefixImg(newEntry);
            this.setSlot(date, mt, updated);
          }
        })
        .catch(() => {
          this.setSlot(
            date,
            mt,
            this.getSlot(date, mt).filter(
              (e) => !(e._optimistic && e.recipe_id === entry.recipe_id),
            ),
          );
          this.toast(this.t("error.undoFailed"));
        });
    },

    /* recent */
    // isNew: created/imported via quick-add; cleared once the recipe is planned
    pushRecentRecipe(recipe, isNew = false) {
      const id = typeof recipe === "string" ? recipe : recipe.id;
      const snap =
        typeof recipe === "object"
          ? {
              id,
              name: recipe.name,
              slug: recipe.slug,
              image_url: recipe.image_url,
              addedAt: Date.now(),
              isNew,
            }
          : { id, addedAt: Date.now(), isNew };
      this._recentRecipes = [
        snap,
        ...this._recentRecipes.filter((r) => r.id !== id),
      ].slice(0, 12);
      localStorage.setItem(
        "recentRecipes",
        JSON.stringify(this._recentRecipes),
      );
    },

    /* drag which moves a single entry to target slot (no swap) */
    onDragStart(date, mt, entry, event) {
      if (!entry) return;
      this.draggedSlot = { date, mt, entry };
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", "");
      event.target.closest(".chip")?.classList.add("dragging");
    },

    onDragEnd() {
      this.draggedSlot = null;
      document
        .querySelectorAll(".g-cell.drag-over, .mobile-slot.drag-over")
        .forEach((el) => el.classList.remove("drag-over"));
      document
        .querySelectorAll(".chip.dragging")
        .forEach((el) => el.classList.remove("dragging"));
    },

    onDragOver(event) {
      document
        .querySelectorAll(".drag-over")
        .forEach((el) => el.classList.remove("drag-over"));
      event.currentTarget
        .closest(".g-cell, .mobile-slot")
        ?.classList.add("drag-over");
    },

    onDragLeave(event) {
      const target = event.currentTarget.closest(".g-cell, .mobile-slot");
      if (
        target &&
        (!event.relatedTarget || !target.contains(event.relatedTarget))
      ) {
        target.classList.remove("drag-over");
      }
    },

    async onDrop(targetDate, targetMt) {
      document
        .querySelectorAll(".g-cell.drag-over, .mobile-slot.drag-over")
        .forEach((el) => el.classList.remove("drag-over"));

      if (!this.draggedSlot || !targetDate || !targetMt) return;

      const { date: srcDate, mt: srcMt, entry: srcEntry } = this.draggedSlot;
      this.draggedSlot = null;

      if (srcDate === targetDate && srcMt === targetMt) return;

      // optimistic
      this.setSlot(
        srcDate,
        srcMt,
        this.getSlot(srcDate, srcMt).filter((e) => e.id !== srcEntry.id),
      );
      this.setSlot(targetDate, targetMt, [
        ...this.getSlot(targetDate, targetMt),
        srcEntry,
      ]);

      try {
        if (srcEntry?.id) await this._delete(`/api/mealplan/${srcEntry.id}`);
        const created = await this._post("/api/mealplan", {
          date: targetDate,
          meal_type: targetMt,
          recipe_id: srcEntry.recipe_id,
        });
        this.setSlot(
          targetDate,
          targetMt,
          this.getSlot(targetDate, targetMt).map((e) =>
            e.id === srcEntry.id ? this._prefixImg(created) : e,
          ),
        );
      } catch (e) {
        // rollback
        this.setSlot(srcDate, srcMt, [
          ...this.getSlot(srcDate, srcMt),
          srcEntry,
        ]);
        this.setSlot(
          targetDate,
          targetMt,
          this.getSlot(targetDate, targetMt).filter(
            (e) => e.id !== srcEntry.id,
          ),
        );
        this.toast(
          this.t("error.moveFailed", {
            detail: e.message || this.t("error.saveFallback"),
          }),
        );
      }
    },

    /* settings */
    async saveSettings() {
      this.settingsSaving = true;
      this.settingsError = null;
      try {
        await this._post("/api/config", this.settingsForm);
        const status = await this._fetch("/api/status");
        this.configured = status.configured;
        this.mealieReachable = status.mealie_reachable;
        this.mealieVersion = status.version;
        this.savedMealieUrl = this.settingsForm.mealie_url;
        this.settingsForm.api_token = "";
        this.settingsOpen = false;
        this.editingConnection = false;
        await Promise.all([this.loadMealPlan(), this.loadRecipes()]);
        if (!this.mobileDays.length) await this.initMobileScroll();
      } catch (e) {
        this.settingsError = e.message || this.t("error.saveFallback");
        this.settingsErrorField = /token/i.test(this.settingsError)
          ? "token"
          : "url";
      } finally {
        this.settingsSaving = false;
      }
    },

    get tokenPageUrl() {
      const base = (this.settingsForm.mealie_url || "")
        .trim()
        .replace(/\/+$/, "");
      return /^https?:\/\/[^/\s]+/i.test(base)
        ? `${base}/user/profile/api-tokens`
        : null;
    },

    toggleEditConnection() {
      if (this.editingConnection) {
        this.settingsForm.mealie_url = this.savedMealieUrl;
        this.settingsForm.api_token = "";
        this.settingsError = null;
      }
      this.editingConnection = !this.editingConnection;
    },

    pillMore: { start: false, end: false },
    _pillEdges() {
      const r = this.$refs.pillRow;
      if (!r) return;
      // 1px slack: fractional scroll positions never reach the exact end.
      this.pillMore = {
        start: r.scrollLeft > 1,
        end: r.scrollLeft + r.clientWidth < r.scrollWidth - 1,
      };
    },
    // Mouse drag-to-scroll; touch and trackpads scroll natively.
    _pillDragStart(e) {
      if (e.pointerType !== "mouse" || e.button !== 0) return;
      const r = e.currentTarget;
      const x0 = e.clientX;
      const left0 = r.scrollLeft;
      let moved = false;
      const move = (ev) => {
        if (!moved && Math.abs(ev.clientX - x0) < 4) return;
        if (!moved) {
          moved = true;
          r.setPointerCapture(ev.pointerId);
          r.classList.add("pill-row--dragging");
        }
        r.scrollLeft = left0 - (ev.clientX - x0);
      };
      const eatClick = (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
      };
      const end = () => {
        r.removeEventListener("pointermove", move);
        r.removeEventListener("pointerup", end);
        r.removeEventListener("pointercancel", end);
        if (!moved) return;
        r.classList.remove("pill-row--dragging");
        // Swallow the click that follows the drag; drop the guard if no click comes.
        r.addEventListener("click", eatClick, { capture: true, once: true });
        setTimeout(() =>
          r.removeEventListener("click", eatClick, { capture: true }),
        );
      };
      r.addEventListener("pointermove", move);
      r.addEventListener("pointerup", end);
      r.addEventListener("pointercancel", end);
    },
    _pillScroll(dir) {
      const r = this.$refs.pillRow;
      const view = r.getBoundingClientRect();
      const items = [...r.children].filter((el) => el.tagName === "BUTTON");
      // Bring the first partly hidden toggle in that direction fully into view.
      const target =
        dir > 0
          ? items.find(
              (el) => el.getBoundingClientRect().right > view.right - 1,
            )
          : items.findLast(
              (el) => el.getBoundingClientRect().left < view.left + 1,
            );
      if (!target) return;
      const t = target.getBoundingClientRect();
      const pad = 32;
      r.scrollBy({
        left: dir > 0 ? t.right - view.right + pad : t.left - view.left - pad,
      });
    },

    toggleMealType(type) {
      const order = ["breakfast", "lunch", "dinner", "side", "dessert"];
      this.enabledMealTypes = this.enabledMealTypes.includes(type)
        ? this.enabledMealTypes.filter((t) => t !== type)
        : order.filter((t) => [...this.enabledMealTypes, type].includes(t));
      localStorage.setItem(
        "enabledMealTypes",
        JSON.stringify(this.enabledMealTypes),
      );
    },

    async refreshCache() {
      this.cacheRefreshing = true;
      try {
        const r = await this._post("/api/cache/refresh", {});
        this.cacheCount = r.count;
        await this.loadRecipes();
        this.toast(this.t("toast.cacheRefreshed", { n: r.count }), "success");
      } catch (e) {
        this.toast(this.t("error.cacheRefreshFailed"));
      } finally {
        this.cacheRefreshing = false;
      }
    },

    /* toasts */
    toast(msg, type = "error") {
      const id = Date.now() + Math.random();
      this.toasts.push({ id, msg, type });
      setTimeout(() => this.removeToast(id), 5000);
    },
    removeToast(id) {
      this.toasts = this.toasts.filter((t) => t.id !== id);
    },

    /* format */
    formatDate(
      dateStr,
      opts = { weekday: "short", month: "short", day: "numeric" },
    ) {
      if (!dateStr) return "";
      const [y, m, d] = dateStr.split("-").map(Number);
      return new Date(y, m - 1, d).toLocaleDateString(this.intlLocale, opts);
    },
    getMealieLink(slug) {
      if (!slug) return "#";
      const base = this.settingsForm.mealie_url;
      return base ? `${base.replace(/\/+$/, "")}/g/home/r/${slug}` : "#";
    },

    /* recipe actions */
    async loadRecipeActions() {
      try {
        this.recipeActions = await this._fetch("/api/recipe-actions");
      } catch {}
    },

    openActionMenu(entry, event, date = null, mt = null) {
      if (!entry) return;
      this.hideTooltip();
      this.actionMenuRecipe = {
        slug: entry.recipe_slug,
        name: entry.recipe_name,
      };
      this.actionMenuCtx = date && mt ? { date, mt, entry } : null;
      const rect = event.currentTarget.getBoundingClientRect();
      let x = rect.left,
        y = rect.bottom + 6;
      if (x + 200 > window.innerWidth) x = window.innerWidth - 208;
      if (y + 220 > window.innerHeight) y = Math.max(8, rect.top - 220);
      this.actionMenuX = x;
      this.actionMenuY = y;
      this._actionMenuTrigger = event.currentTarget;
      this.actionMenuOpen = true;
      this.$nextTick(() => this._actionMenuItems()[0]?.focus());
    },

    _actionMenuItems() {
      // getClientRects skips items hidden by x-show (offsetParent is null inside a fixed menu)
      return [
        ...this.$refs.actionMenu.querySelectorAll(
          '[role="menuitem"]:not(:disabled)',
        ),
      ].filter((el) => el.getClientRects().length);
    },

    closeActionMenu() {
      this.actionMenuOpen = false;
      this._actionMenuTrigger?.focus();
    },

    onActionMenuKeydown(event) {
      const items = this._actionMenuItems();
      const i = items.indexOf(document.activeElement);
      const go = (n) => items[(n + items.length) % items.length]?.focus();
      if (event.key === "ArrowDown") go(i + 1);
      else if (event.key === "ArrowUp") go(i - 1);
      else if (event.key === "Home") go(0);
      else if (event.key === "End") go(items.length - 1);
      else if (event.key === "Escape" || event.key === "Tab") {
        // Tab: return to the trigger first so the browser moves on from there
        if (event.key === "Escape") event.preventDefault();
        this.closeActionMenu();
      } else return;
      if (event.key !== "Tab") event.preventDefault();
      event.stopPropagation();
    },

    actionMenuChange() {
      const ctx = this.actionMenuCtx;
      this.actionMenuOpen = false;
      if (ctx) this.openModalReplace(ctx.date, ctx.mt, ctx.entry);
    },

    actionMenuRemove() {
      const ctx = this.actionMenuCtx;
      this.actionMenuOpen = false;
      if (ctx) this.removeRecipe(ctx.date, ctx.mt, ctx.entry.id);
    },

    async triggerRecipeAction(actionId, recipeSlug) {
      this.actionLoading = actionId;
      try {
        const result = await this._post(
          `/api/recipe-actions/${actionId}/trigger`,
          { recipe_slug: recipeSlug },
        );
        if (result.type === "link" && result.url) {
          window.open(result.url, "_blank", "noopener");
        } else {
          this.toast(this.t("toast.actionSent"), "success");
        }
        this.actionMenuOpen = false;
      } catch (e) {
        this.toast(
          this.t("error.actionFailed", {
            detail: e.message || this.t("error.actionFallback"),
          }),
        );
      } finally {
        this.actionLoading = null;
      }
    },

    /* mobile navbar collapse on scroll */
    _resetNavbarScroll() {
      this.navbarCollapsed = false;
      this._scrollDir = 0;
      const y = Math.max(0, window.scrollY);
      this._lastScrollY = y;
      this._scrollAnchorY = y;
    },

    _initNavbarScroll() {
      if (this._navbarScrollBound) return;
      this._navbarScrollBound = true;
      this._mobileMq = window.matchMedia("(max-width: 719px)");
      this._resetNavbarScroll();

      this._navbarScrollHandler = () => {
        if (this._navbarScrollRaf) return;
        this._navbarScrollRaf = requestAnimationFrame(() => {
          this._navbarScrollRaf = null;
          this._updateNavbarOnScroll();
        });
      };
      window.addEventListener("scroll", this._navbarScrollHandler, {
        passive: true,
      });

      const onViewportChange = (e) => {
        if (!e.matches) this._resetNavbarScroll();
      };
      if (this._mobileMq.addEventListener)
        this._mobileMq.addEventListener("change", onViewportChange);
      else this._mobileMq.addListener?.(onViewportChange);
    },

    _updateNavbarOnScroll() {
      if (
        !this._mobileMq?.matches ||
        !this.configured ||
        this.enabledMealTypes.length === 0
      ) {
        if (this.navbarCollapsed) this.navbarCollapsed = false;
        return;
      }
      const logoutModal = document.getElementById("logout-modal");
      if (
        this.settingsOpen ||
        this.modalOpen ||
        this.quickAddOpen ||
        this.cookOpen ||
        this.themeMenuOpen ||
        this.actionMenuOpen ||
        this._scrollLocked ||
        document.body.style.position === "fixed" ||
        (logoutModal && !logoutModal.hidden)
      ) {
        return;
      }

      const y = Math.max(0, window.scrollY);
      const navH = this.$refs.navbar?.offsetHeight || 64;

      if (y <= navH) {
        this.navbarCollapsed = false;
        this._scrollDir = 0;
        this._scrollAnchorY = y;
        this._lastScrollY = y;
        return;
      }

      // Ignore rubber-band bounce at the bottom of the document
      const maxScroll =
        document.documentElement.scrollHeight - window.innerHeight;
      if (maxScroll > 0 && y >= maxScroll - 2) {
        this._lastScrollY = y;
        return;
      }

      const THRESHOLD = 16;
      if (y > this._lastScrollY) {
        if (this._scrollDir !== 1) {
          this._scrollDir = 1;
          this._scrollAnchorY = this._lastScrollY;
        }
        if (!this.navbarCollapsed && y - this._scrollAnchorY >= THRESHOLD) {
          this.navbarCollapsed = true;
        }
      } else if (y < this._lastScrollY) {
        if (this._scrollDir !== -1) {
          this._scrollDir = -1;
          this._scrollAnchorY = this._lastScrollY;
        }
        if (this.navbarCollapsed && this._scrollAnchorY - y >= THRESHOLD) {
          this.navbarCollapsed = false;
        }
      }
      this._lastScrollY = y;
    },

    /* mobile infinite scroll */
    _dateStr(d) {
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    },

    _buildMobileBatch(startDate, count) {
      const today = this._dateStr(new Date());
      return Array.from({ length: count }, (_, i) => {
        const d = new Date(
          startDate.getFullYear(),
          startDate.getMonth(),
          startDate.getDate() + i,
        );
        const date = this._dateStr(d);
        return {
          date,
          isToday: date === today,
          label:
            date === today
              ? this.t("planner.today")
              : d.toLocaleDateString(this.intlLocale, { weekday: "long" }),
          wd: d.toLocaleDateString(this.intlLocale, { weekday: "short" }),
          dn: d.getDate(),
        };
      });
    },

    async initMobileScroll() {
      if (this._mobileObserver) {
        this._mobileObserver.disconnect();
        this._mobileObserver = null;
      }
      this.mobileLoadingMore = false;
      this.mobileHasMore = true;
      const now = new Date();
      const start = new Date(
        now.getFullYear(),
        now.getMonth(),
        now.getDate() - this.pastDays,
      );
      const batch = this._buildMobileBatch(
        start,
        this.pastDays + 1 + Math.min(6, this.futureDays),
      );
      // loadMealPlan already fetched this date range, just set mobileDays, no separate fetch needed
      this.mobileDays = batch;
      await this.$nextTick();
      await new Promise((r) => requestAnimationFrame(r));
      document
        .querySelector(".mobile-week-day--today")
        ?.scrollIntoView({ behavior: "instant", block: "start" });
      if (this._navbarScrollRaf) {
        cancelAnimationFrame(this._navbarScrollRaf);
        this._navbarScrollRaf = null;
      }
      this._resetNavbarScroll();
      requestAnimationFrame(() => this._resetNavbarScroll());
      const sentinel = document.getElementById("mobile-scroll-sentinel");
      if (!sentinel || !("IntersectionObserver" in window)) return;
      this._mobileObserver = new IntersectionObserver(
        async ([entry]) => {
          if (entry.isIntersecting) await this.loadMoreMobileDays();
        },
        { rootMargin: "400px" },
      );
      this._mobileObserver.observe(sentinel);
    },

    async loadMoreMobileDays() {
      const MAX = 60;
      if (this.mobileLoadingMore || !this.mobileHasMore) return;
      if (this.mobileDays.length >= MAX) {
        this.mobileHasMore = false;
        return;
      }
      this.mobileLoadingMore = true;
      const [y, m, d] = this.mobileDays.at(-1).date.split("-").map(Number);
      const batch = this._buildMobileBatch(
        new Date(y, m - 1, d + 1),
        Math.min(7, MAX - this.mobileDays.length),
      );
      try {
        const entries = await this._fetch(
          `/api/mealplan?start_date=${batch[0].date}&end_date=${batch.at(-1).date}`,
        );
        const next = { ...this._slots };
        for (const d of batch)
          for (const mt of ["breakfast", "lunch", "dinner", "side", "dessert"])
            next[this.slotKey(d.date, mt)] = [];
        for (const e of entries) {
          const key = this.slotKey(e.date, e.meal_type);
          next[key] = [...(next[key] || []), this._prefixImg(e)];
        }
        this._slots = next;
        this.mobileDays = [...this.mobileDays, ...batch];
        if (this.mobileDays.length >= MAX) this.mobileHasMore = false;
      } catch {
        this.toast(this.t("error.loadMoreDays"));
      } finally {
        this.mobileLoadingMore = false;
      }
    },

    /* prefix bare /api/ image paths with INGRESS_PATH */
    _prefixImg(obj) {
      if (!obj || !obj.image_url) return obj;
      if (obj.image_url.startsWith("/api/"))
        return { ...obj, image_url: api(obj.image_url) };
      return obj;
    },
    _imgError(e, seed) {
      const G = [
        "linear-gradient(135deg,#f97316,#dc2626)",
        "linear-gradient(135deg,#f59e0b,#d97706)",
        "linear-gradient(135deg,#84cc16,#16a34a)",
        "linear-gradient(135deg,#06b6d4,#0284c7)",
        "linear-gradient(135deg,#a855f7,#ec4899)",
        "linear-gradient(135deg,#fb7185,#f97316)",
        "linear-gradient(135deg,#78350f,#d97706)",
        "linear-gradient(135deg,#fde68a,#fbbf24)",
        "linear-gradient(135deg,#4ade80,#22d3ee)",
        "linear-gradient(135deg,#e879f9,#818cf8)",
        "linear-gradient(135deg,#f43f5e,#9f1239)",
        "linear-gradient(135deg,#854d0e,#92400e)",
      ];
      const i = seed
        ? [...seed].reduce((a, c) => a + c.charCodeAt(0), 0) % G.length
        : 0;
      const t = e.target;
      t.onerror = null;
      t.src =
        "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
      t.style.backgroundImage = G[i];
    },

    /* quick-add */
    _switchQuickAddTab(tab) {
      this.quickAddTab = tab;
      this.quickAddError = null;
      this.quickAddAiFallback = false;
      localStorage.setItem("quickAddTab", tab);
      this._saveSettings({ quick_add_tab: tab });
    },

    openQuickAdd(date, mt) {
      this.quickAddDate = date;
      this.quickAddMt = mt;
      this.quickAddUrl = "";
      this.quickAddName = "";
      this.quickAddImageFile = null;
      if (this.quickAddImagePreview) {
        URL.revokeObjectURL(this.quickAddImagePreview);
        this.quickAddImagePreview = null;
      }
      this.quickAddScanFiles = [];
      this.quickAddText = "";
      this.quickAddAiUrl = "";
      if (this.quickAddScanPreview) {
        URL.revokeObjectURL(this.quickAddScanPreview);
        this.quickAddScanPreview = null;
      }
      this.quickAddLoading = false;
      this.quickAddSlow = false;
      this.quickAddIsVideo = false;
      this.quickAddError = null;
      this.quickAddDone = null;
      this.quickAddAiFallback = false;
      this.quickAddMinHeight = null;
      // reset any drag gesture residue before showing
      const qm = this.$refs.quickAddModal;
      if (qm) {
        qm.style.transform = "";
        qm.style.transition = "";
        qm.style.animation = "";
      }
      this.quickAddOpen = true;
      this.$nextTick(() => {
        requestAnimationFrame(() => this._measureQuickAddHeight());
        setTimeout(() => this.$refs.quickAddUrlInput?.focus(), 120);
      });
    },

    closeQuickAdd() {
      this.quickAddOpen = false;
      this.quickAddDone = null;
      this.quickAddAiFallback = false;
      this.quickAddMinHeight = null;
      if (this.quickAddImagePreview) {
        URL.revokeObjectURL(this.quickAddImagePreview);
        this.quickAddImagePreview = null;
      }
      if (this.quickAddScanPreview) {
        URL.revokeObjectURL(this.quickAddScanPreview);
        this.quickAddScanPreview = null;
      }
      this.quickAddScanFiles = [];
      this.quickAddText = "";
      this.quickAddAiUrl = "";
    },

    onQuickAddFileChange(event) {
      const file = event.target.files?.[0];
      if (!file) return;
      this.quickAddImageFile = file;
      if (this.quickAddImagePreview)
        URL.revokeObjectURL(this.quickAddImagePreview);
      this.quickAddImagePreview = URL.createObjectURL(file);
    },

    onQuickAddScanFileChange(event) {
      const files = [...(event.target.files || [])].slice(0, 5);
      if (!files.length) return;
      this.quickAddScanFiles = files;
      if (this.quickAddScanPreview)
        URL.revokeObjectURL(this.quickAddScanPreview);
      this.quickAddScanPreview = URL.createObjectURL(files[0]);
    },

    quickAddScanLabel() {
      const n = this.quickAddScanFiles.length;
      if (!n) return this.t("quickAdd.imageScanPlaceholder");
      return n === 1
        ? this.quickAddScanFiles[0].name
        : this.t("quickAdd.imageScanCount", { n });
    },

    async importRecipeWithAi() {
      const text = this.quickAddText.trim();
      const url = this.quickAddAiUrl.trim();
      if (!this.quickAddScanFiles.length && !text && !url) {
        this.quickAddError = this.t("quickAdd.errorAiInputRequired");
        return;
      }
      this.quickAddLoading = true;
      this.quickAddError = null;
      this.quickAddIsVideo = this._isVideoUrl(url);
      this._startSlowTimer();
      try {
        const fd = new FormData();
        for (const file of this.quickAddScanFiles)
          fd.append("files", file, file.name);
        if (text) fd.append("text", text);
        if (url) fd.append("url", url);
        if (this.translateRecipe) fd.append("translate", "true");
        if (this.createNewOrganizers)
          fd.append("create_new_organizers", "true");
        const resp = await fetch(api("/api/recipes/import-ai"), {
          method: "POST",
          body: fd,
        });
        if (!resp.ok) {
          const body = await resp.json().catch(() => ({}));
          this.quickAddError = this._extractError(body, resp.status);
          return;
        }
        this._onRecipeImported(await resp.json());
      } catch (e) {
        this.quickAddError = this._friendlyError(e);
      } finally {
        this._clearSlowTimer();
        this.quickAddLoading = false;
      }
    },

    _isVideoUrl(url) {
      /* not exact but good heuristic to determine if url points to video */
      return /youtube\.com|youtu\.be|tiktok\.com|instagram\.com\/reel|vimeo\.com|twitch\.tv/i.test(
        url,
      );
    },

    _startSlowTimer() {
      clearTimeout(this._quickAddSlowTimer);
      this.quickAddSlow = false;
      this._quickAddSlowTimer = setTimeout(() => {
        this.quickAddSlow = true;
      }, 15000);
    },

    _clearSlowTimer() {
      clearTimeout(this._quickAddSlowTimer);
      this.quickAddSlow = false;
    },

    async importRecipeFromUrl() {
      const url = this.quickAddUrl.trim();
      if (!url) {
        this.quickAddError = this.t("quickAdd.errorUrlRequired");
        return;
      }
      this.quickAddLoading = true;
      this.quickAddError = null;
      this.quickAddAiFallback = false;
      this.quickAddIsVideo = this._isVideoUrl(url);
      this._startSlowTimer();
      try {
        const resp = await fetch(api("/api/recipes/import-url"), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ url }),
        });
        if (!resp.ok) {
          const body = await resp.json().catch(() => ({}));
          this.quickAddAiFallback = resp.status === 422 && this.aiImportEnabled;
          this.quickAddError = this._extractError(body, resp.status);
          return;
        }
        this._onRecipeImported(await resp.json());
      } catch (e) {
        this.quickAddError = this._friendlyError(e);
      } finally {
        this._clearSlowTimer();
        this.quickAddLoading = false;
      }
    },

    retryImportWithAi() {
      this.quickAddAiUrl = this.quickAddUrl.trim();
      this._switchQuickAddTab("image");
      this.importRecipeWithAi();
    },

    _onRecipeImported(recipe) {
      const prefixed = this._prefixImg(recipe);
      if (!this.allRecipes.find((r) => r.id === prefixed.id)) {
        this.allRecipes = [prefixed, ...this.allRecipes];
      }
      this.pushRecentRecipe(prefixed, true);
      this.quickAddDone = {
        name: recipe.name,
        slug: recipe.slug,
        fromUrl: true,
      };
    },

    async quickCreateRecipe() {
      const name = this.quickAddName.trim();
      if (!name) {
        this.quickAddError = this.t("quickAdd.errorNameRequired");
        return;
      }
      this.quickAddLoading = true;
      this.quickAddError = null;
      try {
        const recipe = await this._post("/api/recipes/quick-create", { name });
        if (this.quickAddImageFile) {
          try {
            const fd = new FormData();
            fd.append(
              "file",
              this.quickAddImageFile,
              this.quickAddImageFile.name,
            );
            await fetch(api(`/api/recipes/${recipe.slug}/image`), {
              method: "POST",
              body: fd,
            });
          } catch (_) {}
        }
        const prefixed = this._prefixImg(recipe);
        if (!this.allRecipes.find((r) => r.id === prefixed.id)) {
          this.allRecipes = [prefixed, ...this.allRecipes];
        }
        this.pushRecentRecipe(prefixed, true);
        this.quickAddDone = { name: recipe.name, slug: recipe.slug };
      } catch (e) {
        this.quickAddError = this._friendlyError(e);
      } finally {
        this.quickAddLoading = false;
      }
    },

    _friendlyError(e) {
      if (
        e instanceof TypeError &&
        e.message &&
        e.message.toLowerCase().includes("fetch")
      ) {
        return this.t("error.networkOffline");
      }
      return e.message || this.t("error.saveFallback");
    },

    /* http */
    _extractError(body, status) {
      const d = body?.detail;
      if (Array.isArray(d))
        return d[0]?.ctx?.error || d[0]?.msg || `HTTP ${status}`;
      return d || `HTTP ${status}`;
    },
    async _fetch(path) {
      const r = await fetch(api(path));
      if (!r.ok) {
        const body = await r.json().catch(() => ({}));
        throw new Error(this._extractError(body, r.status));
      }
      return r.json();
    },
    async _post(path, body) {
      const r = await fetch(api(path), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!r.ok) {
        const body2 = await r.json().catch(() => ({}));
        throw new Error(this._extractError(body2, r.status));
      }
      return r.json().catch(() => ({}));
    },
    async _patch(path, body) {
      const r = await fetch(api(path), {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!r.ok) {
        const b = await r.json().catch(() => ({}));
        throw new Error(this._extractError(b, r.status));
      }
      return r.json().catch(() => ({}));
    },
    async _delete(path) {
      const r = await fetch(api(path), { method: "DELETE" });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
    },
    _saveSettings(patch) {
      if ("show_quick_add" in patch)
        localStorage.setItem("showQuickAdd", String(patch.show_quick_add));
      if (!this._pendingSettingsPatch) this._pendingSettingsPatch = {};
      Object.assign(this._pendingSettingsPatch, patch);
      clearTimeout(this._settingsPatchTimer);
      this._settingsPatchTimer = setTimeout(() => {
        const p = this._pendingSettingsPatch;
        this._pendingSettingsPatch = null;
        this._patch("/api/settings", p).catch(() => {});
      }, 500);
    },
  };
}
