const LOCAL_STORAGE_KEY = "sansara_catalog_v1";
const PREFS_KEY = "sansara_prefs_v1";

const DEFAULT_CATEGORIES = [
  { id: "payloads", name: "Payloads", icon: "" },
  { id: "homebrew", name: "Homebrew", icon: "" },
  { id: "ferramentas", name: "Ferramentas", icon: "" },
  { id: "loaders", name: "Loaders", icon: "" },
  { id: "meus-links", name: "Meus Links", icon: "" },
];

const state = {
  catalog: { categories: [...DEFAULT_CATEGORIES], items: [] },
  activeCategory: "all",
  activeTag: "",
  hostFilter: "all",
  sortBy: "featured",
  search: "",
  ps5Firmware: "all",
  ps5Ip: "",
  viewMode: "list",
  heroIndex: 0,
  serverMode: false,
  benchmarks: {},
  downloads: [],
  dlPollTimer: null,
  ps5Sources: [],
  ps5SourcesTotal: 0,
  ps5SourceFilter: "all",
  ps5SourceItems: [],
  advancedMode: false,
};

// ---------- Helpers ----------

function loadPrefs() {
  try {
    const prefs = JSON.parse(localStorage.getItem(PREFS_KEY) || "{}");
    if (prefs.ps5Firmware) state.ps5Firmware = prefs.ps5Firmware;
    if (prefs.ps5Ip) state.ps5Ip = prefs.ps5Ip;
    if (typeof prefs.advancedMode === "boolean") state.advancedMode = prefs.advancedMode;
  } catch {}
}

function savePrefs() {
  localStorage.setItem(
    PREFS_KEY,
    JSON.stringify({
      ps5Firmware: state.ps5Firmware,
      ps5Ip: state.ps5Ip,
      advancedMode: state.advancedMode,
    })
  );
}

function applyInterfaceMode() {
  document.body.classList.toggle("advanced-mode", state.advancedMode);
  const lbl = document.getElementById("modeToggleLabel");
  if (lbl) lbl.textContent = state.advancedMode ? "Modo básico" : "Modo avançado";
  const btn2 = document.getElementById("btnSettingsMode");
  if (btn2) btn2.textContent = state.advancedMode ? "Voltar ao modo básico" : "Entrar no modo avançado";
  const ps5Lbl = document.getElementById("sidebarPs5Label");
  if (ps5Lbl) ps5Lbl.textContent = state.ps5Ip ? state.ps5Ip : "Não configurado";
}

function detectHost(url) {
  const u = (url || "").toLowerCase();
  if (u.includes("github.com") || u.includes("githubusercontent.com")) return "GitHub";
  if (u.includes("drive.google.com") || u.includes("docs.google.com")) return "Google Drive";
  if (u.includes("mega.nz") || u.includes("mega.co")) return "Mega";
  if (u.includes("mediafire.com")) return "MediaFire";
  if (u.includes("1fichier.com")) return "1Fichier";
  if (u.includes("pixeldrain.com")) return "Pixeldrain";
  if (u.includes("gofile.io")) return "Gofile";
  if (/\.(pkg|ffpkg|ffpfsc|elf|bin|zip|7z|rar|iso)(\?|$)/i.test(u)) return "Direto";
  return "Outro";
}

function isFirmwareCompatible(itemFw, selectedFw) {
  if (!selectedFw || selectedFw === "all" || !itemFw) return true;
  const fw = itemFw.toLowerCase();
  if (fw.includes("todos") || fw.includes("qualquer")) return true;
  const target = Number(selectedFw);
  const nums = fw.match(/\d+/g)?.map(Number) || [];
  if (nums.length >= 2) {
    const min = Math.min(nums[0], nums[nums.length - 1]);
    const max = Math.max(nums[0], nums[nums.length - 1]);
    return target >= min && target <= max;
  }
  if (nums.length === 1) return target === nums[0];
  return true;
}

function suggestTitleFromUrl(url) {
  try {
    const parsed = new URL(url);
    const parts = parsed.pathname.split("/").filter(Boolean);
    if (parsed.hostname.includes("github.com") && parts.length >= 2) {
      return parts[1].replace(/[-_]/g, " ");
    }
    const last = parts[parts.length - 1];
    if (last && last !== "releases" && last !== "view") {
      return decodeURIComponent(last).replace(/\.[a-z0-9]{2,4}$/i, "").replace(/[-_]/g, " ");
    }
    return parsed.hostname.replace(/^www\./, "");
  } catch {
    return "Novo Link";
  }
}

function generateId() {
  return "item_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 6);
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatBytes(bytes) {
  if (!bytes) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let i = 0;
  let val = bytes;
  while (val >= 1024 && i < units.length - 1) {
    val /= 1024;
    i++;
  }
  return `${val.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

function formatSpeed(kbps) {
  if (!kbps) return "";
  if (kbps >= 1024) return `${(kbps / 1024).toFixed(1)} MB/s`;
  return `${Math.round(kbps)} KB/s`;
}

let toastTimer = null;
function showToast(msg) {
  const el = document.getElementById("toast");
  el.textContent = msg;
  el.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("hidden"), 3200);
}

function getCategoryMeta(catId) {
  if (catId === "ps5-sources") {
    return { id: "ps5-sources", name: "Fonte PS5", icon: "" };
  }
  return (
    state.catalog.categories.find((c) => c.id === catId) || {
      id: catId,
      name: catId || "Outros",
      icon: "",
    }
  );
}

function getBestMirrorForItem(item) {
  const mirrors = item.mirrors || [];
  if (!mirrors.length) return { mirror: null, index: -1, bench: null };

  let bestIdx = 0;
  let bestScore = -1;
  mirrors.forEach((m, idx) => {
    const b = state.benchmarks[m.url];
    if (b?.ok && (b.score || 0) > bestScore) {
      bestScore = b.score || 0;
      bestIdx = idx;
    }
  });
  const chosen = mirrors[bestIdx];
  return { mirror: chosen, index: bestIdx, bench: state.benchmarks[chosen.url] || null };
}

// ---------- Persistence ----------

async function loadCatalog() {
  const badge = document.getElementById("storageBadge");
  const badgeText = document.getElementById("storageText");

  try {
    const resp = await fetch("/api/catalog", { cache: "no-store" });
    if (resp.ok) {
      const data = await resp.json();
      state.catalog = {
        categories: data.categories?.length ? data.categories : [...DEFAULT_CATEGORIES],
        items: Array.isArray(data.items) ? data.items : [],
      };
      state.serverMode = true;
      badge.classList.remove("local");
      badgeText.textContent = "Sansara Local Ativa";
      localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(state.catalog));
      return;
    }
  } catch {}

  state.serverMode = false;
  badge.classList.add("local");
  badgeText.textContent = "Modo Offline (localStorage)";

  const cached = localStorage.getItem(LOCAL_STORAGE_KEY);
  if (cached) {
    try {
      state.catalog = JSON.parse(cached);
    } catch {
      state.catalog = { categories: [...DEFAULT_CATEGORIES], items: [] };
    }
  }
}

async function saveCatalog() {
  localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(state.catalog));
  if (state.serverMode) {
    try {
      await fetch("/api/catalog", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(state.catalog),
      });
    } catch {
      showToast("⚠️ Erro ao salvar no servidor; salvo no navegador.");
    }
  }
}

// ---------- Filtering & Sorting ----------

function getFilteredItems() {
  const q = state.search.trim().toLowerCase();

  let list = state.catalog.items.filter((item) => {
    if (state.activeCategory === "favorites" && !item.favorite) return false;
    if (
      state.activeCategory !== "all" &&
      state.activeCategory !== "favorites" &&
      item.category !== state.activeCategory
    ) {
      return false;
    }

    if (state.activeTag) {
      const hasTag = (item.tags || []).some(
        (t) => t.toLowerCase() === state.activeTag.toLowerCase()
      );
      if (!hasTag) return false;
    }

    if (state.hostFilter !== "all") {
      const hasHost = (item.mirrors || []).some(
        (m) => (m.host || detectHost(m.url)) === state.hostFilter
      );
      if (!hasHost) return false;
    }

    if (q) {
      const haystack = [
        item.title,
        item.subtitle,
        item.author,
        item.firmware,
        item.version,
        item.notes,
        ...(item.tags || []),
        ...(item.mirrors || []).map((m) => `${m.label} ${m.url} ${m.host}`),
      ]
        .join(" ")
        .toLowerCase();
      if (!haystack.includes(q)) return false;
    }

    return true;
  });

  list = [...list];
  if (state.sortBy === "featured") {
    list.sort(
      (a, b) =>
        Number(!!b.featured) - Number(!!a.featured) ||
        Number(!!b.favorite) - Number(!!a.favorite)
    );
  } else if (state.sortBy === "recent") {
    list.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
  } else if (state.sortBy === "name") {
    list.sort((a, b) => (a.title || "").localeCompare(b.title || "", "pt-BR"));
  } else if (state.sortBy === "downloads") {
    list.sort((a, b) => (b.downloads || 0) - (a.downloads || 0));
  }

  return list;
}

// ---------- Rendering ----------

function renderQuickBar() {
  const chipsEl = document.getElementById("quickCategoryChips");
  const items = state.catalog.items;
  const favCount = items.filter((i) => i.favorite).length;

  const entries = [
    { id: "all", name: "Todos", count: items.length },
    { id: "favorites", name: "Favoritos", count: favCount },
    ...state.catalog.categories.map((cat) => ({
      ...cat,
      count: items.filter((i) => i.category === cat.id).length,
    })),
    { id: "ps5-sources", name: "Catálogo Jogos", count: state.ps5SourcesTotal },
  ];

  const srcSelect = document.getElementById("ps5SourceFilter");
  if (srcSelect) {
    srcSelect.classList.toggle("hidden", state.activeCategory !== "ps5-sources");
    const opts = ['<option value="all">Todas as fontes</option>']
      .concat(
        state.ps5Sources.map(
          (s) => `<option value="${escapeHtml(s.name)}">${escapeHtml(s.name)} (${s.itemCount || 0})</option>`
        )
      )
      .join("");
    srcSelect.innerHTML = opts;
    srcSelect.value = state.ps5SourceFilter;
  }

  chipsEl.innerHTML = entries
    .map(
      (entry) => `
      <button class="nav-item ${state.activeCategory === entry.id ? "active" : ""}" data-cat="${escapeHtml(entry.id)}">
        <span>${escapeHtml(entry.name)}</span>
        <span class="nav-count">${entry.count}</span>
      </button>
    `
    )
    .join("");

  chipsEl.querySelectorAll(".nav-item").forEach((btn) => {
    btn.addEventListener("click", async () => {
      state.activeCategory = btn.dataset.cat;
      if (state.activeCategory === "ps5-sources") {
        await loadPs5SourceItems();
      }
      renderAll();
    });
  });

  const ps5Lbl = document.getElementById("sidebarPs5Label");
  if (ps5Lbl) ps5Lbl.textContent = state.ps5Ip ? state.ps5Ip : "Não configurado";

  const tagCounts = {};
  items.forEach((it) => {
    (it.tags || []).forEach((t) => {
      tagCounts[t] = (tagCounts[t] || 0) + 1;
    });
  });
  const topTags = Object.entries(tagCounts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([t]) => t);

  const tagsBar = document.getElementById("popularTagsBar");
  tagsBar.innerHTML = topTags
    .map(
      (t) =>
        `<button class="tag-chip ${state.activeTag === t ? "active" : ""}" data-tag="${escapeHtml(t)}">#${escapeHtml(t)}</button>`
    )
    .join("");

  tagsBar.querySelectorAll(".tag-chip").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.activeTag = state.activeTag === btn.dataset.tag ? "" : btn.dataset.tag;
      renderAll();
    });
  });
}

function renderHero() {
  const heroSection = document.getElementById("heroSection");
  const featured = state.catalog.items.filter((i) => i.featured);

  if (!featured.length || state.search.trim() || state.activeTag) {
    heroSection.classList.add("hidden");
    return;
  }

  heroSection.classList.remove("hidden");
  if (state.heroIndex >= featured.length) state.heroIndex = 0;
  const item = featured[state.heroIndex];
  const cat = getCategoryMeta(item.category);
  const { mirror, index } = getBestMirrorForItem(item);

  heroSection.innerHTML = `
    <div class="hero-card">
      <div>
        <div class="hero-badge">Destaque • ${escapeHtml(cat.name)}</div>
        <h2 class="hero-title">${escapeHtml(item.title)}</h2>
        <p class="hero-sub">${escapeHtml(item.subtitle || "Sem descrição")}</p>
        <div class="hero-meta">
          ${item.version ? `<span class="pill num">${escapeHtml(item.version)}</span>` : ""}
          ${item.firmware ? `<span class="pill num">FW ${escapeHtml(item.firmware)}</span>` : ""}
          ${item.size ? `<span class="pill num">${escapeHtml(item.size)}</span>` : ""}
          <span class="pill num">${(item.mirrors || []).length} fonte(s)</span>
        </div>
      </div>
      <div class="hero-actions">
        ${
          mirror
            ? `<button class="btn btn-primary" data-hero-install="${escapeHtml(item.id)}" data-idx="${index}">Instalar no PS5</button>
               <button class="btn btn-ghost" data-hero-fast="${escapeHtml(item.id)}" data-idx="${index}">Baixar</button>`
            : ""
        }
        <button class="btn btn-ghost" data-hero-detail="${escapeHtml(item.id)}">Detalhes</button>
        ${
          featured.length > 1
            ? `<div class="hero-dots">
                ${featured
                  .map(
                    (_, idx) =>
                      `<button class="hero-dot ${idx === state.heroIndex ? "active" : ""}" data-hero-dot="${idx}" aria-label="Destaque ${idx + 1}"></button>`
                  )
                  .join("")}
              </div>`
            : ""
        }
      </div>
    </div>
  `;

  heroSection.querySelector("[data-hero-install]")?.addEventListener("click", () => {
    installOnPs5(item.id, index);
  });
  heroSection.querySelector("[data-hero-fast]")?.addEventListener("click", () => {
    startSmartDownload(item.id, index);
  });
  heroSection.querySelector("[data-hero-detail]")?.addEventListener("click", () => {
    openDetailModal(item.id);
  });
  heroSection.querySelectorAll("[data-hero-dot]").forEach((dot) => {
    dot.addEventListener("click", () => {
      state.heroIndex = Number(dot.dataset.heroDot);
      renderHero();
    });
  });
}

function findItemById(id) {
  return (
    state.catalog.items.find((i) => i.id === id) ||
    state.ps5SourceItems.find((i) => i.id === id)
  );
}

async function loadPs5SourcesMeta() {
  if (!state.serverMode) return;
  try {
    const resp = await fetch("/api/sources", { cache: "no-store" });
    if (!resp.ok) return;
    const data = await resp.json();
    state.ps5Sources = data.sources || [];
    state.ps5SourcesTotal = data.totalIndexed || 0;
  } catch {}
}

async function loadPs5SourceItems() {
  if (!state.serverMode) return;
  try {
    const q = encodeURIComponent(state.search.trim());
    const src = encodeURIComponent(state.ps5SourceFilter || "all");
    const resp = await fetch(`/api/sources/search?q=${q}&source=${src}&limit=60`, { cache: "no-store" });
    if (!resp.ok) return;
    const data = await resp.json();
    state.ps5SourceItems = (data.items || []).map((it) => ({
      id: it.id,
      title: it.title,
      subtitle: `${it.sourceName}${it.titleId ? " • " + it.titleId : ""}`,
      category: "ps5-sources",
      version: it.version || it.category || "",
      firmware: "Todos",
      size: it.size || "",
      author: it.sourceName,
      cover: it.posterUrl || "",
      notes: it.description || "",
      tags: [it.sourceName, it.category, it.titleId].filter(Boolean),
      mirrors: it.mirrors || [],
      isExternalSource: true,
    }));
  } catch {}
}

async function refreshIntegratedSources() {
  if (!state.serverMode) {
    showToast("Inicie a Sansara pelo Sansara.command para atualizar as fontes.");
    return;
  }
  const btn = document.getElementById("btnRefreshSources");
  btn.disabled = true;
  btn.textContent = "Atualizando...";
  try {
    const resp = await fetch("/api/sources/refresh", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    const data = await resp.json();
    if (data.ok) {
      state.ps5Sources = data.sources || [];
      state.ps5SourcesTotal = data.totalItems || 0;
      if (state.activeCategory === "ps5-sources" || state.search.trim()) {
        await loadPs5SourceItems();
      }
      renderAll();
      showToast(`${data.totalItems} itens atualizados em ${data.sources.length} fontes.`);
    } else {
      showToast(data.error || "Erro ao atualizar fontes.");
    }
  } catch {
    showToast("Falha ao atualizar fontes.");
  } finally {
    btn.disabled = false;
    btn.textContent = "Atualizar fontes";
  }
}

function renderCatalog() {
  const grid = document.getElementById("catalogGrid");
  const empty = document.getElementById("emptyState");
  const hasQuery = state.search.trim().length > 0;
  let sourceList = state.ps5SourceItems;
  if (state.hostFilter !== "all") {
    sourceList = sourceList.filter((item) =>
      (item.mirrors || []).some((m) => (m.host || detectHost(m.url)) === state.hostFilter)
    );
  }
  let filtered;
  if (state.activeCategory === "ps5-sources") {
    filtered = sourceList;
  } else if (state.activeCategory === "all" && hasQuery) {
    filtered = [...getFilteredItems(), ...sourceList];
  } else {
    filtered = getFilteredItems();
  }

  let titleText = "Todos os itens";
  if (state.activeCategory === "favorites") titleText = "Favoritos";
  else if (state.activeCategory === "ps5-sources") titleText = `Catálogo de jogos`;
  else if (state.activeCategory !== "all") {
    const cat = getCategoryMeta(state.activeCategory);
    titleText = cat.name;
  }
  if (state.activeTag) titleText += ` — #${state.activeTag}`;

  document.getElementById("viewTitle").textContent = titleText;
  document.getElementById("resultCount").textContent = `${filtered.length}`;

  grid.classList.toggle("grid-view", state.viewMode === "grid");

  if (!filtered.length) {
    grid.innerHTML = "";
    empty.classList.remove("hidden");
    return;
  }

  empty.classList.add("hidden");

  grid.innerHTML = filtered
    .map((item) => {
      const cat = getCategoryMeta(item.category);
      const bgStyle = item.cover ? `background-image: url('${escapeHtml(item.cover)}')` : "";
      const { mirror: bestMirror, index: bestIdx, bench } = getBestMirrorForItem(item);
      const primaryHost = bestMirror?.host || detectHost(bestMirror?.url);
      const compatible = isFirmwareCompatible(item.firmware, state.ps5Firmware);
      const initials = (item.title || "S").slice(0, 2).toUpperCase();

      let benchBadge = "";
      if (bench) {
        if (bench.ok) {
          const spd = bench.speedKbps ? ` ${formatSpeed(bench.speedKbps)}` : "";
          benchBadge = `<span class="meta-pill ok">Online ${bench.latencyMs}ms${spd}</span>`;
        } else {
          benchBadge = `<span class="meta-pill err">Offline</span>`;
        }
      }

      return `
      <div class="item-row ${!compatible ? "incompatible" : ""}" data-open-id="${escapeHtml(item.id)}">
        <div class="item-row-left">
          <div class="item-thumb" style="${bgStyle}">
            ${!item.cover ? escapeHtml(initials) : ""}
          </div>
          <div class="item-info">
            <div class="item-title">${escapeHtml(item.title)}</div>
            <div class="item-sub">${escapeHtml(item.subtitle || cat.name)}</div>
          </div>
        </div>
        <div class="item-meta">
          ${item.size ? `<span class="meta-pill">${escapeHtml(item.size)}</span>` : ""}
          ${item.version ? `<span class="meta-pill adv-only">${escapeHtml(item.version)}</span>` : ""}
          ${primaryHost ? `<span class="meta-pill adv-only">${escapeHtml(primaryHost)}</span>` : ""}
          ${!compatible ? `<span class="meta-pill err">Firmware incompatível</span>` : ""}
          ${benchBadge}
        </div>
        <div class="item-actions">
          <button class="fav-btn adv-only ${item.favorite ? "active" : ""}" data-fav-id="${escapeHtml(item.id)}" title="Favoritar">
            ${item.favorite ? "★" : "☆"}
          </button>
          <button class="btn btn-sm btn-ghost adv-only" data-bench-id="${escapeHtml(item.id)}">Testar</button>
          <button class="btn btn-sm btn-ghost adv-only" data-dl-id="${escapeHtml(item.id)}" data-idx="${bestIdx}">Baixar</button>
          <button class="btn btn-sm btn-primary" data-install-id="${escapeHtml(item.id)}" data-idx="${bestIdx}">Instalar</button>
        </div>
      </div>
    `;
    })
    .join("");

  grid.querySelectorAll("[data-open-id]").forEach((card) => {
    card.addEventListener("click", (e) => {
      if (e.target.closest("button")) return;
      openDetailModal(card.dataset.openId);
    });
  });

  grid.querySelectorAll("[data-fav-id]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      toggleFavorite(btn.dataset.favId);
    });
  });

  grid.querySelectorAll("[data-install-id]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      installOnPs5(btn.dataset.installId, Number(btn.dataset.idx || 0));
    });
  });

  grid.querySelectorAll("[data-dl-id]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      startSmartDownload(btn.dataset.dlId, Number(btn.dataset.idx || 0));
    });
  });

  grid.querySelectorAll("[data-bench-id]").forEach((btn) => {
    btn.addEventListener("click", async (e) => {
      e.stopPropagation();
      btn.disabled = true;
      btn.textContent = "⏳";
      await benchmarkItem(btn.dataset.benchId);
      renderCatalog();
    });
  });
}

function renderAll() {
  renderQuickBar();
  renderHero();
  renderCatalog();
}

// ---------- PS5 Auto-Discovery & 1-Click Install ----------

async function discoverPs5(quiet = false) {
  if (!state.serverMode) {
    showToast("⚠️ Inicie o Sansara pelo Sansara.command para achar o PS5 na rede.");
    return;
  }
  if (!quiet) showToast("🔍 Procurando PS5 na rede local...");
  try {
    const resp = await fetch("/api/ps5/discover", { method: "POST", body: "{}" });
    const data = await resp.json();
    if (data.found?.length) {
      const first = data.found[0];
      state.ps5Ip = first.ip;
      savePrefs();
      document.getElementById("headerPs5Ip").value = first.ip;
      const ipInputModal = document.getElementById("ps5IpInput");
      if (ipInputModal) ipInputModal.value = first.ip;
      showToast(`✅ PS5 encontrado em ${first.ip} (portas: ${first.ports.join(", ")})`);
      return first.ip;
    } else {
      showToast("⚠️ Nenhum PS5 encontrado com FTP (2121) ou ELF (9021) aberto.");
      return null;
    }
  } catch {
    showToast("❌ Erro ao escanear a rede.");
    return null;
  }
}

async function installOnPs5(itemId, mirrorIndex = 0) {
  const item = findItemById(itemId);
  const mirror = item?.mirrors?.[mirrorIndex];
  if (!mirror?.url) {
    showToast("❌ Nenhum link disponível.");
    return;
  }

  if (!state.serverMode) {
    showToast("⚠️ Para instalar direto no PS5, abra o Sansara pelo arquivo Sansara.command.");
    window.open(mirror.url, "_blank", "noopener,noreferrer");
    return;
  }

  let ip = state.ps5Ip || document.getElementById("headerPs5Ip").value.trim();
  if (!ip) {
    ip = await discoverPs5(false);
    if (!ip) {
      showToast("⚠️ Digite o IP do PS5 no topo ou ative o FTP/etaHEN no console.");
      return;
    }
  }

  item.downloads = (item.downloads || 0) + 1;
  await saveCatalog();

  try {
    const fallbackUrls = (item.mirrors || [])
      .filter((_, idx) => idx !== mirrorIndex)
      .map((m) => m.url);
    const resp = await fetch("/api/ps5/install-url", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        url: mirror.url,
        fallbackUrls,
        ps5Ip: ip,
        autoExtract: true,
      }),
    });
    const data = await resp.json();
    if (data.ok) {
      showToast(`🚀 Baixando e instalando no PS5 (${ip})...`);
      startDownloadPolling();
      openDownloadsModal();
    } else {
      showToast(`❌ ${data.error || "Falha ao iniciar instalação."}`);
    }
  } catch {
    showToast("❌ Erro ao comunicar com o servidor Sansara.");
  }
}

// ---------- Benchmark & Best Source ----------

async function benchmarkItem(itemId) {
  const item = findItemById(itemId);
  if (!item || !item.mirrors?.length) return null;

  if (!state.serverMode) {
    showToast("⚠️ Testador de velocidade requer o servidor Sansara ativo.");
    return null;
  }

  try {
    const urls = item.mirrors.map((m) => m.url);
    const resp = await fetch("/api/benchmark-links", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ urls }),
    });
    const data = await resp.json();
    (data.results || []).forEach((r) => {
      state.benchmarks[r.url] = r;
    });
    if (data.bestUrl) {
      const best = data.results.find((r) => r.url === data.bestUrl);
      showToast(`🏆 Melhor fonte: ${best.latencyMs}ms • ${formatSpeed(best.speedKbps)}`);
    } else {
      showToast("⚠️ Nenhuma fonte respondeu online.");
    }
    return data;
  } catch {
    showToast("❌ Erro ao testar fontes.");
    return null;
  }
}

async function benchmarkAllVisible() {
  if (!state.serverMode) {
    showToast("⚠️ Inicie o Sansara pelo Sansara.command para testar todos os links.");
    return;
  }
  const btn = document.getElementById("btnTestAllLinks");
  const items = state.activeCategory === "ps5-sources" ? state.ps5SourceItems : getFilteredItems();
  const urls = [...new Set(items.flatMap((i) => (i.mirrors || []).map((m) => m.url)))];
  if (!urls.length) return;

  btn.disabled = true;
  btn.textContent = `⏳ Testando ${urls.length} links...`;
  try {
    const resp = await fetch("/api/benchmark-links", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ urls }),
    });
    const data = await resp.json();
    (data.results || []).forEach((r) => {
      state.benchmarks[r.url] = r;
    });
    const onlineCount = (data.results || []).filter((r) => r.ok).length;
    showToast(`🏆 Teste concluído: ${onlineCount}/${urls.length} fontes online!`);
    renderCatalog();
  } catch {
    showToast("❌ Falha ao testar links.");
  } finally {
    btn.disabled = false;
    btn.textContent = "🏆 Testar Melhores Fontes";
  }
}

// ---------- Accelerated Download Manager ----------

async function startSmartDownload(itemId, mirrorIndex = 0, forceBrowser = false) {
  const item = findItemById(itemId);
  const mirror = item?.mirrors?.[mirrorIndex];
  if (!mirror?.url) {
    showToast("❌ Nenhum link disponível.");
    return;
  }

  item.downloads = (item.downloads || 0) + 1;
  await saveCatalog();

  if (!state.serverMode || forceBrowser) {
    window.open(mirror.url, "_blank", "noopener,noreferrer");
    return;
  }

  try {
    const fallbackUrls = (item.mirrors || [])
      .filter((_, idx) => idx !== mirrorIndex)
      .map((m) => m.url);
    const resp = await fetch("/api/download/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        url: mirror.url,
        fallbackUrls,
        autoExtract: true,
      }),
    });
    const data = await resp.json();
    if (data.ok) {
      showToast("⚡ Download acelerado iniciado!");
      startDownloadPolling();
      openDownloadsModal();
    } else {
      window.open(mirror.url, "_blank", "noopener,noreferrer");
    }
  } catch {
    window.open(mirror.url, "_blank", "noopener,noreferrer");
  }
}

function startDownloadPolling() {
  if (state.dlPollTimer) return;
  pollDownloads();
  state.dlPollTimer = setInterval(pollDownloads, 900);
}

async function pollDownloads() {
  if (!state.serverMode) return;
  try {
    const resp = await fetch("/api/download/list", { cache: "no-store" });
    if (!resp.ok) return;
    const data = await resp.json();
    state.downloads = data.jobs || [];

    const active = state.downloads.filter((j) =>
      ["downloading", "starting", "extracting", "installing"].includes(j.status)
    );
    const badge = document.getElementById("dlBadgeCount");
    if (active.length > 0) {
      badge.textContent = active.length;
      badge.classList.remove("hidden");
    } else {
      badge.classList.add("hidden");
      if (state.dlPollTimer && document.getElementById("downloadsModal").classList.contains("hidden")) {
        clearInterval(state.dlPollTimer);
        state.dlPollTimer = null;
      }
    }

    if (!document.getElementById("downloadsModal").classList.contains("hidden")) {
      renderDownloadsList();
    }
  } catch {}
}

function renderDownloadsList() {
  const container = document.getElementById("downloadsList");
  if (!state.downloads.length) {
    container.innerHTML = `<div class="empty-state" style="padding:32px;">Nenhum download realizado ainda nesta sessão.</div>`;
    return;
  }

  container.innerHTML = state.downloads
    .map((job) => {
      const speedText = job.speedBps ? `${formatBytes(job.speedBps)}/s` : "—";
      const sizeText = job.totalBytes
        ? `${formatBytes(job.downloadedBytes)} / ${formatBytes(job.totalBytes)}`
        : formatBytes(job.downloadedBytes);
      let statusLabel = `${job.percent}%`;
      if (job.status === "extracting") statusLabel = "Extraindo arquivos...";
      if (job.status === "installing") statusLabel = "Enviando para o PS5...";
      if (job.status === "completed") statusLabel = "Concluído";
      if (job.status === "needs_browser") statusLabel = "Abrir no navegador";
      if (job.status === "error") statusLabel = `Erro: ${job.error || "Falha"}`;
      if (job.status === "cancelled") statusLabel = "Cancelado";

      return `
      <div class="dl-job-card">
        <div class="dl-job-top">
          <div class="dl-job-name">${escapeHtml(job.filename)}</div>
          <div style="display:flex; gap:6px; align-items:center;">
            <span class="meta-pill ${job.status === "completed" ? "ok" : job.status === "error" || job.status === "needs_browser" ? "err" : ""}">${escapeHtml(statusLabel)}</span>
            ${
              job.status === "needs_browser" && job.browserUrl
                ? `<a class="btn btn-sm btn-primary" href="${escapeHtml(job.browserUrl)}" target="_blank" rel="noopener noreferrer">Abrir link</a>`
                : ""
            }
            ${
              job.status === "downloading"
                ? `<button class="btn btn-sm btn-danger" data-cancel-job="${escapeHtml(job.id)}">Cancelar</button>`
                : ""
            }
          </div>
        </div>
        <div class="dl-progress-track">
          <div class="dl-progress-fill" style="width:${job.percent || 0}%"></div>
        </div>
        <div class="dl-job-meta">
          <span>${sizeText} • ${speedText}</span>
          ${job.installedTarget ? `<span style="color:var(--ok)">${escapeHtml(job.installedTarget)}</span>` : ""}
          ${job.extractedPath && !job.installedTarget ? `<span style="color:var(--ok)">Extraído em downloads/</span>` : ""}
          ${job.error && job.status === "needs_browser" ? `<span style="color:var(--warn)">${escapeHtml(job.error)}</span>` : ""}
          ${job.note ? `<span style="color:var(--warn)">${escapeHtml(job.note)}</span>` : ""}
        </div>
      </div>
    `;
    })
    .join("");

  container.querySelectorAll("[data-cancel-job]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      await fetch("/api/download/cancel", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jobId: btn.dataset.cancelJob }),
      });
      pollDownloads();
    });
  });
}

function openDownloadsModal() {
  openModal("downloadsModal");
  pollDownloads();
  renderDownloadsList();
}

// ---------- Actions ----------

async function toggleFavorite(id) {
  const item = state.catalog.items.find((i) => i.id === id);
  if (!item) return;
  item.favorite = !item.favorite;
  await saveCatalog();
  renderAll();
}

async function copyUrl(url) {
  try {
    await navigator.clipboard.writeText(url);
    showToast("📋 Link copiado para a área de transferência!");
  } catch {
    showToast("⚠️ Não foi possível copiar automaticamente.");
  }
}

// ---------- Detail Modal ----------

function openDetailModal(id) {
  const item = findItemById(id);
  if (!item) return;

  const cat = getCategoryMeta(item.category);
  const mirrors = item.mirrors || [];
  const { index: bestIdx } = getBestMirrorForItem(item);
  const compatible = isFirmwareCompatible(item.firmware, state.ps5Firmware);

  const html = `
    <div class="detail-banner">
      <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px;">
        <div class="hero-badge">${escapeHtml(cat.name)}</div>
        ${!compatible ? `<span class="pill pill-warn">FW ${escapeHtml(state.ps5Firmware)}.xx incompatível</span>` : ""}
      </div>
      <h2 class="detail-title">${escapeHtml(item.title)}</h2>
      <p class="detail-sub">${escapeHtml(item.subtitle || "")}</p>
      <div class="card-meta-row">
        ${(item.tags || []).map((t) => `<span class="pill">${escapeHtml(t)}</span>`).join("")}
      </div>
    </div>

    <div class="detail-specs">
      <div class="spec-box">
        <div class="spec-label">Versão</div>
        <div class="spec-value">${escapeHtml(item.version || "—")}</div>
      </div>
      <div class="spec-box">
        <div class="spec-label">Firmware</div>
        <div class="spec-value">${escapeHtml(item.firmware || "Todos")}</div>
      </div>
      <div class="spec-box">
        <div class="spec-label">Tamanho</div>
        <div class="spec-value">${escapeHtml(item.size || "—")}</div>
      </div>
      <div class="spec-box">
        <div class="spec-label">Autor / Fonte</div>
        <div class="spec-value">${escapeHtml(item.author || "—")}</div>
      </div>
    </div>

    ${item.notes ? `<div class="detail-notes">${escapeHtml(item.notes)}</div>` : ""}

    <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom: 10px; flex-wrap:wrap; gap:8px;">
      <h3 style="font-size: 1rem;">Fontes & Mirrors de Download (${mirrors.length})</h3>
      ${
        state.serverMode
          ? `<button class="btn btn-sm btn-cyan-soft" id="btnBenchDetail">🏆 Encontrar Melhor Fonte</button>`
          : ""
      }
    </div>

    <div class="mirrors-list">
      ${mirrors
        .map((m, idx) => {
          const b = state.benchmarks[m.url];
          const isBest = b?.best || (bestIdx === idx && b?.ok);
          let statusHtml = "";
          if (b) {
            if (b.ok) {
              statusHtml = `<span class="link-status ok">${isBest ? "🏆 Melhor • " : ""}${b.latencyMs}ms • ${formatSpeed(b.speedKbps)}${b.resumable ? " • Multi-Thread" : ""}</span>`;
            } else {
              statusHtml = `<span class="link-status err">${escapeHtml(b.error || "Offline")}</span>`;
            }
          }

          return `
          <div class="mirror-card ${isBest ? "is-best" : ""}">
            <div class="mirror-info">
              <div class="mirror-label">
                <span>${escapeHtml(m.label || `Mirror ${idx + 1}`)}</span>
                <span class="meta-tag">${escapeHtml(m.host || detectHost(m.url))}</span>
                ${statusHtml}
              </div>
              <div class="mirror-url">${escapeHtml(m.url)}</div>
            </div>
            <div class="mirror-btns">
              <button class="btn btn-sm btn-ghost" data-copy-mirror="${idx}">📋</button>
              <button class="btn btn-sm btn-ghost" data-browser-mirror="${idx}" title="Abrir no navegador">🌐</button>
              <button class="btn btn-sm btn-ghost" data-dl-mirror="${idx}">⚡ Baixar</button>
              <button class="btn btn-sm btn-primary" data-install-mirror="${idx}">🚀 Instalar no PS5</button>
            </div>
          </div>
        `;
        })
        .join("")}
    </div>

    <div class="detail-footer">
      <div style="display: flex; gap: 8px;">
        <button class="btn btn-sm btn-ghost" id="btnDetailEdit">✏️ Editar</button>
        <button class="btn btn-sm btn-danger" id="btnDetailDelete">🗑️ Excluir</button>
      </div>
      <button class="btn btn-sm btn-ghost" id="btnDetailFav">
        ${item.favorite ? "★ Remover dos Favoritos" : "☆ Adicionar aos Favoritos"}
      </button>
    </div>
  `;

  const container = document.getElementById("detailContent");
  container.innerHTML = html;

  document.getElementById("btnBenchDetail")?.addEventListener("click", async (e) => {
    e.target.disabled = true;
    e.target.textContent = "⏳ Testando...";
    await benchmarkItem(item.id);
    openDetailModal(item.id);
    renderCatalog();
  });

  container.querySelectorAll("[data-install-mirror]").forEach((btn) => {
    btn.addEventListener("click", () => {
      closeModal("detailModal");
      installOnPs5(item.id, Number(btn.dataset.installMirror));
    });
  });

  container.querySelectorAll("[data-dl-mirror]").forEach((btn) => {
    btn.addEventListener("click", () => startSmartDownload(item.id, Number(btn.dataset.dlMirror), false));
  });

  container.querySelectorAll("[data-browser-mirror]").forEach((btn) => {
    btn.addEventListener("click", () => startSmartDownload(item.id, Number(btn.dataset.browserMirror), true));
  });

  container.querySelectorAll("[data-copy-mirror]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const m = mirrors[Number(btn.dataset.copyMirror)];
      if (m) copyUrl(m.url);
    });
  });

  document.getElementById("btnDetailFav").addEventListener("click", async () => {
    await toggleFavorite(item.id);
    openDetailModal(item.id);
  });

  document.getElementById("btnDetailEdit").addEventListener("click", () => {
    closeModal("detailModal");
    openFormModal(item);
  });

  document.getElementById("btnDetailDelete").addEventListener("click", async () => {
    if (!confirm(`Excluir "${item.title}" da sua biblioteca?`)) return;
    state.catalog.items = state.catalog.items.filter((i) => i.id !== item.id);
    await saveCatalog();
    closeModal("detailModal");
    renderAll();
    showToast("🗑️ Item removido.");
  });

  openModal("detailModal");
}

// ---------- Troubleshooter & Check-up ----------

function openTroubleshootModal() {
  document.getElementById("ps5IpInput").value = state.ps5Ip || "";
  const getIpOrWarn = () => {
    const ip = document.getElementById("ps5IpInput").value.trim() || state.ps5Ip;
    if (!ip) showToast("Informe o IP do PS5 ou clique em Achar PS5.");
    return ip;
  };
  const troubles = [
    {
      title: "CE-107880-4 — Instalação travada ou manifesto residual no PS5",
      body: "Ocorre quando uma instalação anterior caiu no meio e deixou arquivos .part/.tmp ou pasta quebrada em /data/homebrew ou /data/pkg. A Sansara já usa envio com retry automático e evita esse bloqueio.",
      actions: [
        {
          label: "Limpar resíduos (.part/.tmp) no PS5",
          action: async () => {
            const ip = getIpOrWarn();
            if (!ip) return;
            const r = await fetch("/api/ps5/clean-residuals", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ ps5Ip: ip }),
            });
            const d = await r.json();
            showToast(d.ok ? `Limpeza concluída: ${d.removed.length} arquivo(s) removido(s).` : d.error || "Erro ao limpar.");
          },
        },
      ],
    },
    {
      title: "CE-100005-6 — Erro de leitura, permissões FTP ou dump sem param.json",
      body: "Acontece quando eboot.bin/.prx ficam sem permissão de execução (CHMOD 777), quando falta sce_sys/param.json ou quando o USB não está em exFAT 64 KB. A Sansara valida sce_sys/param.json antes de enviar e aplica CHMOD 777 automaticamente.",
      actions: [
        {
          label: "Aplicar CHMOD 777 em /data/homebrew",
          action: async () => {
            const ip = getIpOrWarn();
            if (!ip) return;
            const r = await fetch("/api/ps5/fix-permissions", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ ps5Ip: ip }),
            });
            const d = await r.json();
            showToast(d.ok ? `Permissões 777 aplicadas em ${d.fixed} itens.` : d.error || "Erro ao aplicar CHMOD.");
          },
        },
      ],
    },
    {
      title: "CE-108255-1 — Jogo fecha ao abrir, tela preta ou cadeado",
      body: "Indica que o kstuff/etaHEN não foi ativado após reiniciar o PS5, está desatualizado para o seu firmware, ou o jogo exige backport/PKG Folderizer (ShadowMount+).",
      actions: [
        { label: "Buscar etaHEN", action: () => { closeModal("troubleshootModal"); state.search = "etaHEN"; document.getElementById("searchInput").value = "etaHEN"; renderAll(); } },
        { label: "Buscar kstuff", action: () => { closeModal("troubleshootModal"); state.search = "kstuff"; document.getElementById("searchInput").value = "kstuff"; renderAll(); } },
        { label: "Buscar PKG Folderizer", action: () => { closeModal("troubleshootModal"); state.search = "Folderizer"; document.getElementById("searchInput").value = "Folderizer"; renderAll(); } },
      ],
    },
    {
      title: "Erro de FTP 226 / Pasta duplicada / Arquivo .zip, .7z ou .rar",
      body: "A Sansara extrai automaticamente .zip/.7z/.rar, remove lixo do sistema (__MACOSX, .DS_Store), desembrulha subpastas duplicadas e trata a resposta 226 do servidor FTP do PS5.",
      actions: [],
    },
    {
      title: "Link expirado, página HTML falsa ou download lento",
      body: "Se o primeiro mirror falhar ou retornar página HTML em vez do arquivo, a Sansara pula automaticamente para o próximo mirror do item e baixa com até 4 conexões paralelas.",
      actions: [
        { label: "Testar todas as fontes visíveis", action: () => { closeModal("troubleshootModal"); benchmarkAllVisible(); } },
      ],
    },
  ];

  const listEl = document.getElementById("troubleList");
  listEl.innerHTML = troubles
    .map(
      (t, idx) => `
      <div class="trouble-card">
        <div class="trouble-title">${escapeHtml(t.title)}</div>
        <div class="trouble-body">${escapeHtml(t.body)}</div>
        ${
          t.actions.length
            ? `<div class="trouble-actions">
                ${t.actions
                  .map((a, aIdx) => `<button class="btn btn-sm btn-ghost" data-trouble="${idx}-${aIdx}">${escapeHtml(a.label)}</button>`)
                  .join("")}
              </div>`
            : ""
        }
      </div>
    `
    )
    .join("");

  troubles.forEach((t, idx) => {
    t.actions.forEach((a, aIdx) => {
      listEl.querySelector(`[data-trouble="${idx}-${aIdx}"]`)?.addEventListener("click", a.action);
    });
  });

  openModal("troubleshootModal");
}

async function runFullCheckup() {
  const ip = document.getElementById("ps5IpInput").value.trim() || state.ps5Ip;
  const resEl = document.getElementById("ps5ConnResult");
  if (!state.serverMode) {
    resEl.className = "diag-result err";
    resEl.textContent = "Inicie o Sansara pelo arquivo Sansara.command para rodar o check-up.";
    resEl.classList.remove("hidden");
    return;
  }

  resEl.className = "diag-result";
  resEl.textContent = "Executando check-up completo...";
  resEl.classList.remove("hidden");

  try {
    const resp = await fetch("/api/system/diagnose", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ps5Ip: ip }),
    });
    const d = await resp.json();
    const lines = [
      `• Internet/GitHub: ${d.internetOk ? "✅ Conectado" : "❌ Sem acesso"}`,
      `• Espaço livre no Mac: ${d.freeDiskGb} GB ${d.freeDiskGb > 5 ? "✅" : "⚠️ Pouco espaço"}`,
      `• Ferramentas de extração: ${d.extractTools.length ? d.extractTools.join(", ") + " ✅" : "Apenas .zip nativo"}`,
      `• IP deste Mac: ${d.macIp}`,
    ];
    if (ip) {
      lines.push(`• PS5 FTP (2121): ${d.ps5Ftp?.ok ? `✅ Online (${d.ps5Ftp.latencyMs}ms)` : "❌ Fechado (ative o FTP/etaHEN no PS5)"}`);
      lines.push(`• PS5 ELF (9021): ${d.ps5Elf?.ok ? `✅ Online (${d.ps5Elf.latencyMs}ms)` : "❌ Fechado"}`);
    } else {
      lines.push("• PS5: IP não informado (clique em '🔍 Achar PS5').");
    }
    resEl.className = "diag-result ok";
    resEl.style.whiteSpace = "pre-line";
    resEl.textContent = lines.join("\n");
  } catch {
    resEl.className = "diag-result err";
    resEl.textContent = "❌ Falha ao executar check-up.";
  }
}

async function checkPs5Connection() {
  const ip = document.getElementById("ps5IpInput").value.trim();
  const port = Number(document.getElementById("ps5PortInput").value);
  const resEl = document.getElementById("ps5ConnResult");

  if (!ip) {
    showToast("Digite o IP do PS5 ou clique em '🔍 Achar PS5'.");
    return;
  }
  state.ps5Ip = ip;
  document.getElementById("headerPs5Ip").value = ip;
  savePrefs();

  if (!state.serverMode) {
    resEl.className = "diag-result err";
    resEl.textContent = "Inicie o Sansara pelo Sansara.command para testar conexões.";
    resEl.classList.remove("hidden");
    return;
  }

  resEl.className = "diag-result";
  resEl.textContent = "Testando conexão...";
  resEl.classList.remove("hidden");

  try {
    const resp = await fetch("/api/ps5/check-connection", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ip, port }),
    });
    const data = await resp.json();
    if (data.ok) {
      resEl.className = "diag-result ok";
      resEl.textContent = `✅ PS5 acessível em ${ip}:${port} (latência: ${data.latencyMs}ms). Tudo pronto para instalar!`;
    } else {
      resEl.className = "diag-result err";
      resEl.textContent = `❌ Porta ${port} fechada em ${ip}. Verifique se o etaHEN/FTP está ligado no PS5 e na mesma rede.`;
    }
  } catch {
    resEl.className = "diag-result err";
    resEl.textContent = "❌ Erro ao executar teste de rede.";
  }
}

// ---------- Form Modal (Add / Edit) ----------

function populateCategorySelects() {
  const optionsHtml = state.catalog.categories
    .map((c) => `<option value="${escapeHtml(c.id)}">${escapeHtml(c.icon)} ${escapeHtml(c.name)}</option>`)
    .join("");
  document.getElementById("fieldCategory").innerHTML = optionsHtml;
  document.getElementById("bulkCategory").innerHTML = optionsHtml;
}

function addMirrorRow(label = "", url = "") {
  const container = document.getElementById("mirrorsContainer");
  const row = document.createElement("div");
  row.className = "mirror-row";
  row.innerHTML = `
    <input type="text" class="mirror-label-in" placeholder="Nome (ex: Link Principal)" value="${escapeHtml(label)}" />
    <input type="url" class="mirror-url-in" required placeholder="https://..." value="${escapeHtml(url)}" />
    <button type="button" class="btn btn-sm btn-danger remove-mirror" title="Remover">✕</button>
  `;

  const urlInput = row.querySelector(".mirror-url-in");
  const labelInput = row.querySelector(".mirror-label-in");
  urlInput.addEventListener("input", () => {
    const val = urlInput.value.trim();
    if (val && !labelInput.value.trim()) {
      labelInput.value = detectHost(val);
    }
    const titleField = document.getElementById("fieldTitle");
    if (val && !titleField.value.trim()) {
      titleField.value = suggestTitleFromUrl(val);
    }
  });

  row.querySelector(".remove-mirror").addEventListener("click", () => {
    if (container.children.length > 1) {
      row.remove();
    } else {
      showToast("É necessário pelo menos 1 link.");
    }
  });

  container.appendChild(row);
}

function openFormModal(item = null) {
  populateCategorySelects();
  document.getElementById("formModalTitle").textContent = item ? "Editar Item" : "Adicionar Novo Link";
  document.getElementById("fieldId").value = item?.id || "";
  document.getElementById("fieldTitle").value = item?.title || "";
  document.getElementById("fieldSubtitle").value = item?.subtitle || "";
  document.getElementById("fieldCategory").value =
    item?.category ||
    (state.activeCategory !== "all" && state.activeCategory !== "favorites"
      ? state.activeCategory
      : "meus-links");
  document.getElementById("fieldVersion").value = item?.version || "";
  document.getElementById("fieldFirmware").value = item?.firmware || "";
  document.getElementById("fieldSize").value = item?.size || "";
  document.getElementById("fieldAuthor").value = item?.author || "";
  document.getElementById("fieldCover").value = item?.cover || "";
  document.getElementById("fieldTags").value = (item?.tags || []).join(", ");
  document.getElementById("fieldNotes").value = item?.notes || "";
  document.getElementById("fieldFavorite").checked = !!item?.favorite;
  document.getElementById("fieldFeatured").checked = !!item?.featured;

  const container = document.getElementById("mirrorsContainer");
  container.innerHTML = "";
  if (item?.mirrors?.length) {
    item.mirrors.forEach((m) => addMirrorRow(m.label || "", m.url || ""));
  } else {
    addMirrorRow("Link Principal", "");
  }

  openModal("formModal");
  document.getElementById("fieldTitle").focus();
}

async function handleFormSubmit(e) {
  e.preventDefault();
  const id = document.getElementById("fieldId").value.trim();
  const mirrors = [...document.querySelectorAll("#mirrorsContainer .mirror-row")]
    .map((row) => {
      const label = row.querySelector(".mirror-label-in").value.trim();
      const url = row.querySelector(".mirror-url-in").value.trim();
      return url ? { label: label || detectHost(url), url, host: detectHost(url) } : null;
    })
    .filter(Boolean);

  if (!mirrors.length) {
    showToast("❌ Adicione pelo menos 1 URL válida.");
    return;
  }

  const tags = document
    .getElementById("fieldTags")
    .value.split(",")
    .map((t) => t.trim())
    .filter(Boolean);

  const existing = id ? state.catalog.items.find((i) => i.id === id) : null;

  const newItem = {
    id: id || generateId(),
    title: document.getElementById("fieldTitle").value.trim(),
    subtitle: document.getElementById("fieldSubtitle").value.trim(),
    category: document.getElementById("fieldCategory").value,
    version: document.getElementById("fieldVersion").value.trim(),
    firmware: document.getElementById("fieldFirmware").value.trim(),
    size: document.getElementById("fieldSize").value.trim(),
    author: document.getElementById("fieldAuthor").value.trim(),
    cover: document.getElementById("fieldCover").value.trim(),
    tags,
    notes: document.getElementById("fieldNotes").value.trim(),
    favorite: document.getElementById("fieldFavorite").checked,
    featured: document.getElementById("fieldFeatured").checked,
    downloads: existing?.downloads || 0,
    mirrors,
    createdAt: existing?.createdAt || new Date().toISOString(),
  };

  if (existing) {
    const idx = state.catalog.items.findIndex((i) => i.id === id);
    state.catalog.items[idx] = newItem;
    showToast("✅ Item atualizado!");
  } else {
    state.catalog.items.unshift(newItem);
    showToast("✅ Link adicionado à Sansara!");
  }

  await saveCatalog();
  closeModal("formModal");
  renderAll();
}

// ---------- Bulk Import & Export ----------

async function handleBulkImport() {
  const text = document.getElementById("bulkTextarea").value.trim();
  const fileInput = document.getElementById("bulkJsonFile");
  const defaultCat = document.getElementById("bulkCategory").value;
  let added = 0;

  if (fileInput.files?.length) {
    try {
      const content = await fileInput.files[0].text();
      const parsed = JSON.parse(content);
      const importedItems = Array.isArray(parsed) ? parsed : parsed.items || [];
      importedItems.forEach((it) => {
        if (it.title && Array.isArray(it.mirrors) && it.mirrors.length) {
          state.catalog.items.unshift({
            ...it,
            id: generateId(),
            createdAt: it.createdAt || new Date().toISOString(),
          });
          added++;
        }
      });
    } catch {
      showToast("❌ Arquivo JSON inválido.");
      return;
    }
  }

  if (text) {
    const lines = text
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);

    for (const line of lines) {
      let title = "";
      let url = line;
      if (line.includes("|")) {
        const parts = line.split("|").map((p) => p.trim());
        title = parts[0];
        url = parts[1];
      }
      if (!/^https?:\/\//i.test(url)) continue;

      state.catalog.items.unshift({
        id: generateId(),
        title: title || suggestTitleFromUrl(url),
        subtitle: `Importado de ${detectHost(url)}`,
        category: defaultCat,
        version: "",
        firmware: "",
        size: "",
        author: "",
        favorite: false,
        featured: false,
        downloads: 0,
        tags: [detectHost(url)],
        notes: "",
        mirrors: [{ label: detectHost(url), url, host: detectHost(url) }],
        createdAt: new Date().toISOString(),
      });
      added++;
    }
  }

  if (added === 0) {
    showToast("⚠️ Nenhum link válido encontrado para importar.");
    return;
  }

  await saveCatalog();
  document.getElementById("bulkTextarea").value = "";
  fileInput.value = "";
  closeModal("importModal");
  renderAll();
  showToast(`📥 ${added} ${added === 1 ? "item importado" : "itens importados"}!`);
}

function exportBackup() {
  const blob = new Blob([JSON.stringify(state.catalog, null, 2)], {
    type: "application/json",
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `sansara-backup-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  URL.revokeObjectURL(url);
  showToast("💾 Backup da Sansara exportado!");
}

// ---------- Modals & Events ----------

function openModal(id) {
  document.getElementById(id).classList.remove("hidden");
}

function closeModal(id) {
  document.getElementById(id).classList.add("hidden");
}

let searchDebounceTimer = null;
let searchSeq = 0;

function bindEvents() {
  document.getElementById("searchInput").addEventListener("input", (e) => {
    state.search = e.target.value;
    clearTimeout(searchDebounceTimer);
    const seq = ++searchSeq;
    const trimmed = state.search.trim();

    if (!trimmed && state.activeCategory === "all") {
      state.ps5SourceItems = [];
      renderAll();
      return;
    }

    searchDebounceTimer = setTimeout(async () => {
      if (state.activeCategory === "ps5-sources" || (state.activeCategory === "all" && trimmed.length > 0)) {
        await loadPs5SourceItems();
      }
      if (seq === searchSeq) {
        renderAll();
      }
    }, 150);
  });

  document.getElementById("ps5SourceFilter").addEventListener("change", async (e) => {
    state.ps5SourceFilter = e.target.value;
    await loadPs5SourceItems();
    renderAll();
  });

  document.getElementById("btnRefreshSources").addEventListener("click", refreshIntegratedSources);

  document.getElementById("headerPs5Ip").addEventListener("change", (e) => {
    state.ps5Ip = e.target.value.trim();
    savePrefs();
  });

  document.getElementById("btnDiscoverPs5").addEventListener("click", () => discoverPs5(false));
  document.getElementById("btnAutoDiscoverModal").addEventListener("click", () => discoverPs5(false));

  document.getElementById("ps5FirmwareSelect").addEventListener("change", (e) => {
    state.ps5Firmware = e.target.value;
    savePrefs();
    renderCatalog();
  });

  document.getElementById("hostFilter").addEventListener("change", (e) => {
    state.hostFilter = e.target.value;
    renderAll();
  });

  document.getElementById("sortSelect").addEventListener("change", (e) => {
    state.sortBy = e.target.value;
    renderAll();
  });

  document.getElementById("btnTestAllLinks").addEventListener("click", benchmarkAllVisible);
  document.getElementById("btnDownloadsDrawer").addEventListener("click", openDownloadsModal);
  document.getElementById("btnOpenDownloadsFolder").addEventListener("click", async () => {
    if (state.serverMode) {
      await fetch("/api/download/open-folder", { method: "POST" });
    } else {
      showToast("Disponível apenas com o servidor Sansara ativo.");
    }
  });

  document.getElementById("btnTroubleshoot").addEventListener("click", () => {
    openTroubleshootModal();
    loadRepairArchives();
  });
  document.getElementById("btnCheckPs5Conn").addEventListener("click", checkPs5Connection);
  document.getElementById("btnRunCheckup").addEventListener("click", runFullCheckup);
  document.getElementById("btnLoadArchives").addEventListener("click", loadRepairArchives);
  document.getElementById("btnReExtractOnly").addEventListener("click", () => runReExtract(false));
  document.getElementById("btnReExtractInstall").addEventListener("click", () => runReExtract(true));

  const toggleMode = () => {
    state.advancedMode = !state.advancedMode;
    savePrefs();
    applyInterfaceMode();
  };
  document.getElementById("btnModeToggle").addEventListener("click", toggleMode);
  document.getElementById("btnSettingsMode").addEventListener("click", toggleMode);
  document.getElementById("btnSettings").addEventListener("click", openSettingsModal);
  document.getElementById("btnSettingsDiscover").addEventListener("click", async () => {
    const ip = await discoverPs5(false);
    if (ip) document.getElementById("settingsPs5Ip").value = ip;
  });
  document.getElementById("settingsPs5Ip").addEventListener("change", (e) => {
    state.ps5Ip = e.target.value.trim();
    document.getElementById("headerPs5Ip").value = state.ps5Ip;
    savePrefs();
  });
  document.getElementById("btnSettingsOpenTroubleshoot").addEventListener("click", () => {
    closeModal("settingsModal");
    openTroubleshootModal();
    loadRepairArchives();
  });
  document.getElementById("btnCopyLogs").addEventListener("click", async () => {
    const text = document.getElementById("logsViewer").textContent;
    await copyUrl(text);
  });
  document.getElementById("btnDownloadLogs").addEventListener("click", downloadDiagnosticBundle);
  document.getElementById("btnSendLogs").addEventListener("click", sendLogsWebhook);

  document.getElementById("btnClearFilters").addEventListener("click", () => {
    state.activeCategory = "all";
    state.activeTag = "";
    state.hostFilter = "all";
    state.search = "";
    document.getElementById("searchInput").value = "";
    document.getElementById("hostFilter").value = "all";
    renderAll();
  });

  document.getElementById("btnViewGrid").addEventListener("click", () => {
    state.viewMode = "grid";
    document.getElementById("btnViewGrid").classList.add("active");
    document.getElementById("btnViewList").classList.remove("active");
    renderCatalog();
  });

  document.getElementById("btnViewList").addEventListener("click", () => {
    state.viewMode = "list";
    document.getElementById("btnViewList").classList.add("active");
    document.getElementById("btnViewGrid").classList.remove("active");
    renderCatalog();
  });

  document.getElementById("btnAddNew").addEventListener("click", () => openFormModal());
  document.getElementById("btnEmptyAdd").addEventListener("click", () => openFormModal());
  document.getElementById("btnAddMirrorRow").addEventListener("click", () => addMirrorRow());
  document.getElementById("itemForm").addEventListener("submit", handleFormSubmit);

  document.getElementById("btnBulkImport").addEventListener("click", () => {
    populateCategorySelects();
    openModal("importModal");
  });
  document.getElementById("btnRunBulkImport").addEventListener("click", handleBulkImport);
  document.getElementById("btnExport").addEventListener("click", exportBackup);

  document.querySelectorAll("[data-close]").forEach((btn) => {
    btn.addEventListener("click", () => closeModal(btn.dataset.close));
  });

  document.querySelectorAll(".modal-backdrop, .drawer-backdrop").forEach((backdrop) => {
    backdrop.addEventListener("click", (e) => {
      if (e.target === backdrop) backdrop.classList.add("hidden");
    });
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      document.querySelectorAll(".modal-backdrop, .drawer-backdrop").forEach((m) => m.classList.add("hidden"));
    }
    if (
      e.key === "/" &&
      !["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName)
    ) {
      e.preventDefault();
      document.getElementById("searchInput").focus();
    }
  });
}

// ---------- Init ----------

(async function init() {
  loadPrefs();
  applyInterfaceMode();
  document.getElementById("ps5FirmwareSelect").value = state.ps5Firmware;
  document.getElementById("headerPs5Ip").value = state.ps5Ip;
  bindEvents();
  await loadCatalog();
  await loadPs5SourcesMeta();
  renderAll();
})();

// ---------- Configurações, Logs & Reparo ----------

async function openSettingsModal() {
  document.getElementById("settingsPs5Ip").value = state.ps5Ip || "";
  applyInterfaceMode();
  openModal("settingsModal");
  const viewer = document.getElementById("logsViewer");
  if (!state.serverMode) {
    viewer.textContent = "Inicie a Sansara pelo Sansara.command/Sansara.bat para visualizar logs.";
    return;
  }
  try {
    const resp = await fetch("/api/logs", { cache: "no-store" });
    const data = await resp.json();
    viewer.textContent = (data.lines || []).join("\n") || "Nenhum log registrado ainda.";
    viewer.scrollTop = viewer.scrollHeight;
  } catch {
    viewer.textContent = "Erro ao carregar logs.";
  }
}

async function downloadDiagnosticBundle() {
  let diag = {};
  let logs = [];
  if (state.serverMode) {
    try {
      const [dResp, lResp] = await Promise.all([
        fetch("/api/system/diagnose", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ps5Ip: state.ps5Ip }),
        }),
        fetch("/api/logs", { cache: "no-store" }),
      ]);
      diag = await dResp.json();
      logs = (await lResp.json()).lines || [];
    } catch {}
  }
  const bundle = {
    app: "Sansara",
    exportedAt: new Date().toISOString(),
    ps5Ip: state.ps5Ip,
    ps5Firmware: state.ps5Firmware,
    diagnose: diag,
    recentJobs: state.downloads.slice(0, 20),
    logs,
  };
  const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `sansara-diagnostico-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  URL.revokeObjectURL(url);
  showToast("Pacote de diagnóstico baixado.");
}

async function sendLogsWebhook() {
  const targetUrl = document.getElementById("logsWebhookUrl").value.trim();
  if (!targetUrl) {
    showToast("Cole a URL de destino (Discord Webhook ou endpoint).");
    return;
  }
  try {
    const resp = await fetch("/api/logs/send", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ targetUrl, ps5Ip: state.ps5Ip }),
    });
    const data = await resp.json();
    if (data.ok) {
      showToast("Logs enviados com sucesso.");
    } else {
      showToast(data.error || "Falha ao enviar logs.");
    }
  } catch {
    showToast("Erro ao enviar logs.");
  }
}

async function loadRepairArchives() {
  const select = document.getElementById("repairArchiveSelect");
  if (!state.serverMode || !select) return;
  try {
    const resp = await fetch("/api/downloads/archives", { cache: "no-store" });
    const data = await resp.json();
    const list = data.archives || [];
    if (!list.length) {
      select.innerHTML = '<option value="">Nenhum arquivo baixado em downloads/</option>';
      return;
    }
    select.innerHTML = list
      .map((a) => `<option value="${escapeHtml(a.name)}">${escapeHtml(a.name)} (${formatBytes(a.sizeBytes)})</option>`)
      .join("");
  } catch {}
}

async function runReExtract(install) {
  const filename = document.getElementById("repairArchiveSelect").value;
  const method = document.getElementById("repairMethodSelect").value;
  const resEl = document.getElementById("repairResult");
  if (!filename) {
    showToast("Escolha um arquivo baixado primeiro.");
    return;
  }
  resEl.className = "diag-result";
  resEl.textContent = "Re-extraindo e validando integridade (eboot.bin / param.json)...";
  resEl.classList.remove("hidden");
  try {
    const resp = await fetch("/api/downloads/re-extract", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ filename, method, ps5Ip: state.ps5Ip, install }),
    });
    const data = await resp.json();
    if (data.ok) {
      resEl.className = "diag-result ok";
      resEl.textContent = data.installedTo
        ? `Validado e reinstalado no PS5 em ${data.installedTo} (${data.note || "OK"})`
        : `Extraído e validado com sucesso em: ${data.extractedRoot} (${data.note || "OK"})`;
    } else {
      resEl.className = "diag-result err";
      resEl.textContent = data.error || "Falha ao re-extrair.";
    }
  } catch {
    resEl.className = "diag-result err";
    resEl.textContent = "Erro ao executar reparo.";
  }
}
