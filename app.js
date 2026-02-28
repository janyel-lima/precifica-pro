/* ═══════════════════════════════════════════════════════════════════════════
   PRECIFICA PRO — app.js
   Engine: Pricing · Audit · IndexedDB (Dexie) · Export · Simulator
   ═══════════════════════════════════════════════════════════════════════════ */

'use strict';

/* ─── 1. DATABASE — Dexie.js wrapper ──────────────────────────────────────── */

const db = new Dexie('PrecificaProDB');

db.version(1).stores({
  products:  '++id, uuid, name, category, abcClass, expiryDate, createdAt',
  auditLog:  '++id, uuid, productUuid, action, timestamp',
  snapshots: '++id, uuid, date, type',
});

/* ─── 2. UUID HELPER ──────────────────────────────────────────────────────── */

const uuid = () => crypto.randomUUID();

/* ─── 3. CHECKSUM — integrity validation ─────────────────────────────────── */

const Checksum = {
  // djb2 hash over JSON string
  compute(data) {
    const str = typeof data === 'string' ? data : JSON.stringify(data);
    let h = 5381;
    for (let i = 0; i < str.length; i++) {
      h = (h * 33) ^ str.charCodeAt(i);
      h = h >>> 0; // keep 32-bit unsigned
    }
    return h.toString(16).padStart(8, '0');
  },

  sign(payload) {
    const data = JSON.stringify(payload);
    return { data: payload, checksum: this.compute(data) };
  },

  verify(signed) {
    const { data, checksum } = signed;
    const expected = this.compute(JSON.stringify(data));
    return expected === checksum;
  }
};

/* ─── 4. AUDIT TRAIL — immutable append-only log ─────────────────────────── */

const AuditLog = {
  async record({ productUuid, action, oldValue, newValue, reason, meta = {} }) {
    const entry = Object.freeze({
      uuid:        uuid(),
      productUuid: productUuid || null,
      action,
      oldValue:    oldValue ?? null,
      newValue:    newValue ?? null,
      reason:      reason || '',
      meta,
      timestamp:   new Date().toISOString(),
    });
    await db.auditLog.add({ ...entry });
    return entry;
  },

  async getAll({ productUuid, limit = 500 } = {}) {
    let q = db.auditLog.orderBy('timestamp').reverse();
    if (productUuid) q = db.auditLog.where('productUuid').equals(productUuid).reverse();
    return q.limit(limit).toArray();
  },

  // Export audit trail (immutable — read only)
  async exportJSON() {
    const logs = await this.getAll({ limit: 10000 });
    return Checksum.sign(logs);
  }
};

/* ─── 5. PRICING ENGINE ───────────────────────────────────────────────────── */

const PricingEngine = {
  CATEGORIES: {
    KVI:          { label: 'KVI (Básico)',        maxMargin: 10,  minMargin: 0,   type: 'defensive' },
    CONVENIENCE:  { label: 'Conveniência',        maxMargin: 60,  minMargin: 40,  type: 'convenience' },
    IMPULSE:      { label: 'Impulso',             maxMargin: 80,  minMargin: 20,  type: 'impulse' },
    PERISHABLE:   { label: 'Perecível',           maxMargin: 50,  minMargin: 10,  type: 'perishable' },
    CLEANING:     { label: 'Limpeza',             maxMargin: 55,  minMargin: 15,  type: 'general' },
    HYGIENE:      { label: 'Higiene',             maxMargin: 55,  minMargin: 15,  type: 'general' },
    BEVERAGE:     { label: 'Bebida',              maxMargin: 45,  minMargin: 15,  type: 'general' },
    OTHER:        { label: 'Outros',              maxMargin: 50,  minMargin: 10,  type: 'general' },
  },

  THRESHOLDS: {
    BANDIT_MARGIN:   80,   // % above competitor — alerts exploitation
    NEGATIVE_BUFFER: 5,    // minimum net margin after taxes
    TAX_RATE:        0.0925, // SIMPLES default ~9.25%
    CARD_RATE:       0.025,  // typical card fee 2.5%
  },

  // 5a. Defensive margin — KVI: cap at benchmark + 10%
  calcDefensivePrice(costPrice, benchmarkPrice) {
    const maxSelling = benchmarkPrice * 1.10;
    const minSelling = costPrice * 1.02; // minimum 2% to not lose on logistics
    return {
      suggested:      Math.max(minSelling, Math.min(maxSelling, costPrice * 1.08)),
      ceiling:        maxSelling,
      floor:          minSelling,
      benchmarkDelta: ((maxSelling / benchmarkPrice - 1) * 100).toFixed(1),
    };
  },

  // 5b. Convenience markup — urgency items: 40–60%
  calcConveniencePrice(costPrice, targetMargin = 50) {
    const clampedMargin = Math.min(60, Math.max(40, targetMargin));
    return {
      suggested:    costPrice * (1 + clampedMargin / 100),
      margin:       clampedMargin,
    };
  },

  // 5c. Markdown by expiry — loss prevention
  calcMarkdownPrice(basePrice, expiryDate) {
    if (!expiryDate) return { price: basePrice, discount: 0, daysLeft: null, urgency: 'none' };
    const now = new Date();
    const exp = new Date(expiryDate);
    const daysLeft = Math.ceil((exp - now) / (1000 * 60 * 60 * 24));

    if (daysLeft <= 0)  return { price: 0,              discount: 100, daysLeft, urgency: 'expired' };
    if (daysLeft <= 2)  return { price: basePrice * 0.50, discount: 50,  daysLeft, urgency: 'critical' };
    if (daysLeft <= 5)  return { price: basePrice * 0.80, discount: 20,  daysLeft, urgency: 'warning' };
    if (daysLeft <= 10) return { price: basePrice * 0.90, discount: 10,  daysLeft, urgency: 'caution' };
    return                      { price: basePrice,        discount: 0,   daysLeft, urgency: 'ok' };
  },

  // 5d. Margin calculation
  calcMargin(costPrice, sellingPrice) {
    if (!sellingPrice || sellingPrice <= 0) return 0;
    return ((sellingPrice - costPrice) / sellingPrice * 100);
  },

  // 5e. Markup calculation
  calcMarkup(costPrice, sellingPrice) {
    if (!costPrice || costPrice <= 0) return 0;
    return ((sellingPrice - costPrice) / costPrice * 100);
  },

  // 5f. Net margin after taxes + card fees
  calcNetMargin(costPrice, sellingPrice) {
    const { TAX_RATE, CARD_RATE } = this.THRESHOLDS;
    const grossMargin = this.calcMargin(costPrice, sellingPrice) / 100;
    const netMargin = grossMargin - TAX_RATE - CARD_RATE;
    return (netMargin * 100);
  },

  // 5g. Competitor delta
  calcCompetitorDelta(sellingPrice, competitorPrice) {
    if (!competitorPrice) return null;
    return ((sellingPrice - competitorPrice) / competitorPrice * 100);
  },

  // 5h. Alerts engine
  getAlerts(product) {
    const alerts = [];
    const { costPrice, sellingPrice, competitorPrice, category, expiryDate } = product;
    const catConfig = this.CATEGORIES[category] || this.CATEGORIES.OTHER;

    const margin    = this.calcMargin(costPrice, sellingPrice);
    const netMargin = this.calcNetMargin(costPrice, sellingPrice);
    const competitorDelta = this.calcCompetitorDelta(sellingPrice, competitorPrice);

    // 🚨 Alert 1: Bandit price (exploitation)
    if (competitorDelta !== null && competitorDelta > this.THRESHOLDS.BANDIT_MARGIN) {
      alerts.push({
        type: 'danger',
        code: 'BANDIT_PRICE',
        icon: 'alert-octagon',
        title: 'Preço Assaltante',
        message: `${competitorDelta.toFixed(1)}% acima do concorrente. Cliente pode se sentir explorado.`,
      });
    }

    // ⚠️ Alert 2: Negative net margin
    if (netMargin < this.THRESHOLDS.NEGATIVE_BUFFER) {
      alerts.push({
        type: 'danger',
        code: 'NEGATIVE_MARGIN',
        icon: 'trending-down',
        title: 'Margem Negativa',
        message: `Margem líquida: ${netMargin.toFixed(1)}%. Impostos + taxas superam o Markup!`,
      });
    }

    // ⚠️ Alert 3: KVI ceiling breach
    if (category === 'KVI' && competitorPrice && sellingPrice > competitorPrice * 1.10) {
      alerts.push({
        type: 'warning',
        code: 'KVI_BREACH',
        icon: 'shield-alert',
        title: 'Limite KVI Ultrapassado',
        message: `Item básico ${margin.toFixed(1)}% acima do benchmark. Limite: 10%.`,
      });
    }

    // ⚠️ Alert 4: Expiry warning
    if (expiryDate) {
      const md = this.calcMarkdownPrice(sellingPrice, expiryDate);
      if (md.urgency === 'critical' || md.urgency === 'warning') {
        alerts.push({
          type: md.urgency === 'critical' ? 'danger' : 'warning',
          code: 'EXPIRY_SOON',
          icon: 'clock',
          title: md.urgency === 'critical' ? 'Vencimento Crítico' : 'Vencimento Próximo',
          message: `${md.daysLeft} dia(s) restante(s). Desconto sugerido: ${md.discount}% → R$ ${md.price.toFixed(2)}`,
        });
      }
    }

    return alerts;
  },

  // 5i. Auto-suggest price based on category
  suggestPrice(product) {
    const { costPrice, competitorPrice, category, targetMargin } = product;
    const catConfig = this.CATEGORIES[category] || this.CATEGORIES.OTHER;

    if (category === 'KVI' && competitorPrice) {
      return this.calcDefensivePrice(costPrice, competitorPrice).suggested;
    }
    if (category === 'CONVENIENCE') {
      return this.calcConveniencePrice(costPrice, targetMargin || 50).suggested;
    }
    const margin = targetMargin || ((catConfig.maxMargin + catConfig.minMargin) / 2);
    return costPrice * (1 + margin / 100);
  }
};

/* ─── 6. ABC CLASSIFIER ───────────────────────────────────────────────────── */

const ABCClassifier = {
  classify(products) {
    if (!products.length) return products;

    // Compute revenue contribution
    const withRevenue = products.map(p => ({
      ...p,
      revenue: (p.sellingPrice || 0) * (p.monthlyTurnover || 0),
    })).sort((a, b) => b.revenue - a.revenue);

    const totalRevenue = withRevenue.reduce((s, p) => s + p.revenue, 0);
    let cumulative = 0;

    return withRevenue.map(p => {
      cumulative += p.revenue;
      const pct = totalRevenue > 0 ? (cumulative / totalRevenue * 100) : 0;
      return {
        ...p,
        abcClass: pct <= 80 ? 'A' : pct <= 95 ? 'B' : 'C',
        revenueContribution: totalRevenue > 0 ? (p.revenue / totalRevenue * 100) : 0,
      };
    });
  }
};

/* ─── 7. SCENARIO SIMULATOR ────────────────────────────────────────────────── */

const ScenarioSimulator = {
  async simulate({ category, changePercent, changeField = 'sellingPrice' }) {
    const products = await db.products.toArray();
    const filtered = category === 'ALL'
      ? products
      : products.filter(p => p.category === category);

    let baseGrossProfit = 0;
    let newGrossProfit  = 0;

    filtered.forEach(p => {
      const turnover = p.monthlyTurnover || 0;
      const base = (p.sellingPrice - p.costPrice) * turnover;
      let newPrice = p.sellingPrice;

      if (changeField === 'sellingPrice') {
        newPrice = p.sellingPrice * (1 + changePercent / 100);
      } else if (changeField === 'costPrice') {
        const newCost = p.costPrice * (1 + changePercent / 100);
        newPrice = p.sellingPrice; // price stays
        const newGross = (p.sellingPrice - newCost) * turnover;
        baseGrossProfit += base;
        newGrossProfit  += newGross;
        return;
      }

      const newGross = (newPrice - p.costPrice) * turnover;
      baseGrossProfit += base;
      newGrossProfit  += newGross;
    });

    const delta       = newGrossProfit - baseGrossProfit;
    const deltaPercent = baseGrossProfit !== 0 ? (delta / Math.abs(baseGrossProfit) * 100) : 0;

    return {
      category,
      changePercent,
      affectedProducts: filtered.length,
      baseGrossProfit,
      newGrossProfit,
      delta,
      deltaPercent,
    };
  }
};

/* ─── 8. EXPORT MANAGER ───────────────────────────────────────────────────── */

const ExportManager = {
  // 8a. CSV export
  async toCSV() {
    const products = await db.products.toArray();
    const headers = [
      'UUID','Nome','Categoria','Classe ABC','Custo','Venda','Concorrente',
      'Margem%','Markup%','Margem Liq.%','Giro Mensal','Validade','Criado Em'
    ];

    const rows = products.map(p => {
      const margin    = PricingEngine.calcMargin(p.costPrice, p.sellingPrice);
      const markup    = PricingEngine.calcMarkup(p.costPrice, p.sellingPrice);
      const netMargin = PricingEngine.calcNetMargin(p.costPrice, p.sellingPrice);
      return [
        p.uuid, p.name, p.category, p.abcClass || '',
        p.costPrice?.toFixed(2), p.sellingPrice?.toFixed(2),
        p.competitorPrice?.toFixed(2) || '',
        margin.toFixed(2), markup.toFixed(2), netMargin.toFixed(2),
        p.monthlyTurnover || 0,
        p.expiryDate || '',
        p.createdAt,
      ];
    });

    const csvLines = [headers, ...rows].map(r =>
      r.map(v => `"${String(v ?? '').replace(/"/g, '""')}"`).join(',')
    );
    return csvLines.join('\n');
  },

  // 8b. JSON backup (signed with checksum)
  async toJSON() {
    const products = await db.products.toArray();
    const auditLogs = await AuditLog.getAll({ limit: 10000 });
    const payload = {
      exportedAt: new Date().toISOString(),
      version:    '1.0',
      products,
      auditLogs,
    };
    return JSON.stringify(Checksum.sign(payload), null, 2);
  },

  // 8c. Import JSON and validate checksum
  async fromJSON(jsonString) {
    let signed;
    try { signed = JSON.parse(jsonString); } catch { throw new Error('JSON inválido'); }
    if (!Checksum.verify(signed)) throw new Error('Checksum falhou — arquivo foi modificado!');

    const { products, auditLogs } = signed.data;

    // Bulk insert (upsert by uuid)
    await db.transaction('rw', db.products, db.auditLog, async () => {
      for (const p of products) {
        const exists = await db.products.where('uuid').equals(p.uuid).first();
        if (exists) await db.products.where('uuid').equals(p.uuid).modify(p);
        else await db.products.add(p);
      }
      // Audit logs are append-only; only add new ones
      if (auditLogs?.length) {
        for (const log of auditLogs) {
          const exists = await db.auditLog.where('uuid').equals(log.uuid).first();
          if (!exists) await db.auditLog.add(log);
        }
      }
    });

    return { productsImported: products.length, logsImported: auditLogs?.length || 0 };
  },

  // 8d. Download helper
  download(content, filename, type = 'text/plain') {
    const blob = new Blob([content], { type });
    const url  = URL.createObjectURL(blob);
    const a    = document.createElement('a');
    a.href = url; a.download = filename; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  },

  // 8e. Daily snapshot for report
  async dailySnapshot() {
    const products = await db.products.toArray();
    if (!products.length) return null;

    const classified = ABCClassifier.classify(products);
    const totalStockValue = products.reduce((s, p) => s + (p.costPrice * (p.monthlyTurnover || 0)), 0);
    const totalRevenue    = products.reduce((s, p) => s + (p.sellingPrice * (p.monthlyTurnover || 0)), 0);
    const avgMargin       = products.reduce((s, p) => s + PricingEngine.calcMargin(p.costPrice, p.sellingPrice), 0) / products.length;

    const alerts = [];
    products.forEach(p => {
      const pAlerts = PricingEngine.getAlerts(p);
      pAlerts.forEach(a => alerts.push({ product: p.name, ...a }));
    });

    const snapshot = {
      uuid:            uuid(),
      date:            new Date().toISOString(),
      type:            'DAILY',
      totalProducts:   products.length,
      totalStockValue,
      totalRevenue,
      avgMargin,
      classA:          classified.filter(p => p.abcClass === 'A').length,
      classB:          classified.filter(p => p.abcClass === 'B').length,
      classC:          classified.filter(p => p.abcClass === 'C').length,
      activeAlerts:    alerts.length,
      alerts,
    };

    await db.snapshots.add(snapshot);
    await AuditLog.record({ action: 'DAILY_SNAPSHOT', meta: { totalProducts: snapshot.totalProducts, avgMargin } });
    return snapshot;
  }
};

/* ─── 9. PRODUCT CRUD ─────────────────────────────────────────────────────── */

const ProductStore = {
  async add(data) {
    const product = {
      uuid:            uuid(),
      name:            data.name,
      category:        data.category || 'OTHER',
      costPrice:       parseFloat(data.costPrice),
      sellingPrice:    parseFloat(data.sellingPrice),
      competitorPrice: data.competitorPrice ? parseFloat(data.competitorPrice) : null,
      targetMargin:    data.targetMargin ? parseFloat(data.targetMargin) : null,
      monthlyTurnover: data.monthlyTurnover ? parseInt(data.monthlyTurnover) : 0,
      expiryDate:      data.expiryDate || null,
      abcClass:        null,
      notes:           data.notes || '',
      auditTrail:      [],
      createdAt:       new Date().toISOString(),
      updatedAt:       new Date().toISOString(),
    };

    const id = await db.products.add(product);
    await AuditLog.record({
      productUuid: product.uuid,
      action:      'PRODUCT_CREATED',
      newValue:    product.sellingPrice,
      reason:      'Novo produto cadastrado',
    });
    return { ...product, id };
  },

  async updatePrice(productUuid, newPrice, reason) {
    const product = await db.products.where('uuid').equals(productUuid).first();
    if (!product) throw new Error('Produto não encontrado');

    const oldPrice = product.sellingPrice;
    await db.products.where('uuid').equals(productUuid).modify({
      sellingPrice: parseFloat(newPrice),
      updatedAt:    new Date().toISOString(),
    });

    await AuditLog.record({
      productUuid,
      action:   'PRICE_UPDATE',
      oldValue: oldPrice,
      newValue: parseFloat(newPrice),
      reason:   reason || 'Atualização manual',
    });
    return { oldPrice, newPrice: parseFloat(newPrice) };
  },

  async update(productUuid, data) {
    const product = await db.products.where('uuid').equals(productUuid).first();
    if (!product) throw new Error('Produto não encontrado');

    const changes = { ...data, updatedAt: new Date().toISOString() };
    await db.products.where('uuid').equals(productUuid).modify(changes);

    if (data.sellingPrice && data.sellingPrice !== product.sellingPrice) {
      await AuditLog.record({
        productUuid,
        action:   'PRICE_UPDATE',
        oldValue: product.sellingPrice,
        newValue: parseFloat(data.sellingPrice),
        reason:   data.reason || 'Edição de produto',
      });
    } else {
      await AuditLog.record({
        productUuid,
        action: 'PRODUCT_UPDATED',
        reason: data.reason || 'Campos atualizados',
      });
    }
  },

  async delete(productUuid) {
    const product = await db.products.where('uuid').equals(productUuid).first();
    if (!product) throw new Error('Produto não encontrado');
    await db.products.where('uuid').equals(productUuid).delete();
    await AuditLog.record({
      productUuid,
      action: 'PRODUCT_DELETED',
      oldValue: product.sellingPrice,
      reason:   'Produto removido',
    });
  },

  async getAll() {
    const products = await db.products.orderBy('name').toArray();
    const classified = ABCClassifier.classify(products);
    // Persist ABC class only when it changed (avoids write storm on every load)
    const changed = classified.filter(p => p.id && p.abcClass !== products.find(o => o.id === p.id)?.abcClass);
    if (changed.length) {
      await db.transaction('rw', db.products, async () => {
        for (const p of changed) await db.products.update(p.id, { abcClass: p.abcClass });
      });
    }
    return classified.map(p => ({
      ...p,
      margin:    PricingEngine.calcMargin(p.costPrice, p.sellingPrice),
      netMargin: PricingEngine.calcNetMargin(p.costPrice, p.sellingPrice),
      markup:    PricingEngine.calcMarkup(p.costPrice, p.sellingPrice),
      alerts:    PricingEngine.getAlerts(p),
      expiryInfo: PricingEngine.calcMarkdownPrice(p.sellingPrice, p.expiryDate),
    }));
  }
};

/* ─── 10. ALPINE.JS APP COMPONENT ─────────────────────────────────────────── */

function app() {
  return {
    /* Theme */
    __theme:  'dark',
    __accent: 'amber',

    accentColors: [
      { key: 'amber',   hex: '#f59e0b', label: 'Âmbar'   },
      { key: 'emerald', hex: '#10b981', label: 'Esmeralda' },
      { key: 'blue',    hex: '#3b82f6', label: 'Azul'     },
      { key: 'rose',    hex: '#f43f5e', label: 'Rosa'     },
      { key: 'violet',  hex: '#8b5cf6', label: 'Violeta'  },
      { key: 'cyan',    hex: '#06b6d4', label: 'Ciano'    },
    ],

    setTheme(mode) {
      this.__theme = mode;
      document.documentElement.setAttribute('data-theme', mode);
      localStorage.setItem('pp-theme', mode);
      this.refreshIcons();
    },

    setAccent(key) {
      this.__accent = key;
      document.documentElement.setAttribute('data-accent', key);
      localStorage.setItem('pp-accent', key);
    },

    _initTheme() {
      const theme  = localStorage.getItem('pp-theme')  || 'dark';
      const accent = localStorage.getItem('pp-accent') || 'amber';
      this.__theme  = theme;
      this.__accent = accent;
      document.documentElement.setAttribute('data-theme',  theme);
      document.documentElement.setAttribute('data-accent', accent);
    },

    /* State */
    tab:       'products',
    loading:   true,
    themeOpen: false,
    products:  [],
    auditLogs: [],
    toasts:   [],
    showModal: false,
    modalMode: 'add', // 'add' | 'edit'
    editTarget: null,

    /* Form state */
    form: {
      name: '', category: 'OTHER', costPrice: '', sellingPrice: '',
      competitorPrice: '', targetMargin: '', monthlyTurnover: '',
      expiryDate: '', notes: '', reason: '',
    },

    /* Filters */
    searchQuery: '',
    filterCategory: 'ALL',
    filterAlert: 'ALL',

    /* Quick price edit */
    qpeProductUuid: null,
    qpeNewPrice: '',
    qpeReason: '',
    showQPE: false,

    /* Simulator */
    sim: {
      category: 'ALL', changePercent: 5, changeField: 'sellingPrice',
      result: null, loading: false,
    },

    /* Report */
    reportData: null,
    reportLoading: false,

    /* Computed helpers */
    get filteredProducts() {
      return this.products.filter(p => {
        const matchSearch = !this.searchQuery
          || p.name.toLowerCase().includes(this.searchQuery.toLowerCase())
          || p.category.toLowerCase().includes(this.searchQuery.toLowerCase());
        const matchCat = this.filterCategory === 'ALL' || p.category === this.filterCategory;
        const matchAlert = this.filterAlert === 'ALL'
          || (this.filterAlert === 'ALERTS' && p.alerts.length > 0)
          || (this.filterAlert === 'EXPIRY' && p.expiryInfo?.urgency !== 'ok' && p.expiryInfo?.urgency !== 'none');
        return matchSearch && matchCat && matchAlert;
      });
    },

    get kpiSummary() {
      const ps = this.products;
      if (!ps.length) return { total: 0, avgMargin: 0, alertCount: 0, stockValue: 0 };
      return {
        total:      ps.length,
        avgMargin:  ps.reduce((s, p) => s + p.margin, 0) / ps.length,
        avgNetMargin: ps.reduce((s, p) => s + p.netMargin, 0) / ps.length,
        alertCount: ps.reduce((s, p) => s + p.alerts.length, 0),
        stockValue: ps.reduce((s, p) => s + (p.costPrice * (p.monthlyTurnover || 0)), 0),
        totalRevenue: ps.reduce((s, p) => s + (p.sellingPrice * (p.monthlyTurnover || 0)), 0),
      };
    },

    get categoryCounts() {
      const cats = {};
      this.products.forEach(p => {
        cats[p.category] = (cats[p.category] || 0) + 1;
      });
      return cats;
    },

    get priceEngineCategories() {
      return Object.entries(PricingEngine.CATEGORIES).map(([k, v]) => ({ key: k, ...v }));
    },

    /* ── Init ─────────────────────────────────────────────────────────── */
    async init() {
      this._initTheme();
      this.loading = true;
      document.addEventListener('keydown', (e) => { if (e.key === 'Escape') this.themeOpen = false; });
      try {
        await this.loadProducts();
        await this.loadAuditLogs();
      } catch (err) {
        this.toast('Erro ao carregar banco de dados: ' + err.message, 'error');
      }
      this.loading = false;

      // Wire Lucide icons after DOM update
      this.$nextTick(() => {
        if (window.lucide) lucide.createIcons();
      });
    },

    async loadProducts() {
      this.products = await ProductStore.getAll();
    },

    async loadAuditLogs() {
      this.auditLogs = await AuditLog.getAll({ limit: 200 });
    },

    /* ── Modal ────────────────────────────────────────────────────────── */
    openAddModal() {
      this.modalMode = 'add';
      this.editTarget = null;
      this.resetForm();
      this.showModal = true;
    },

    openEditModal(product) {
      this.modalMode = 'edit';
      this.editTarget = product;
      this.form = {
        name:            product.name,
        category:        product.category,
        costPrice:       product.costPrice,
        sellingPrice:    product.sellingPrice,
        competitorPrice: product.competitorPrice || '',
        targetMargin:    product.targetMargin || '',
        monthlyTurnover: product.monthlyTurnover || '',
        expiryDate:      product.expiryDate || '',
        notes:           product.notes || '',
        reason:          '',
      };
      this.showModal = true;
    },

    closeModal() {
      this.showModal = false;
      this.resetForm();
    },

    resetForm() {
      this.form = {
        name: '', category: 'OTHER', costPrice: '', sellingPrice: '',
        competitorPrice: '', targetMargin: '', monthlyTurnover: '',
        expiryDate: '', notes: '', reason: '',
      };
    },

    // Preview suggested price as user types
    get formSuggestedPrice() {
      if (!this.form.costPrice) return null;
      const suggested = PricingEngine.suggestPrice({
        costPrice:       parseFloat(this.form.costPrice),
        competitorPrice: parseFloat(this.form.competitorPrice) || null,
        category:        this.form.category,
        targetMargin:    parseFloat(this.form.targetMargin) || null,
      });
      return suggested.toFixed(2);
    },

    get formMarginPreview() {
      if (!this.form.costPrice || !this.form.sellingPrice) return null;
      return PricingEngine.calcMargin(parseFloat(this.form.costPrice), parseFloat(this.form.sellingPrice));
    },

    get formNetMarginPreview() {
      if (!this.form.costPrice || !this.form.sellingPrice) return null;
      return PricingEngine.calcNetMargin(parseFloat(this.form.costPrice), parseFloat(this.form.sellingPrice));
    },

    applySuggestedPrice() {
      if (this.formSuggestedPrice) this.form.sellingPrice = this.formSuggestedPrice;
    },

    async submitForm() {
      if (!this.form.name || !this.form.costPrice || !this.form.sellingPrice) {
        this.toast('Preencha Nome, Custo e Preço de Venda.', 'error');
        return;
      }
      try {
        if (this.modalMode === 'add') {
          await ProductStore.add(this.form);
          this.toast('Produto adicionado com sucesso!', 'success');
        } else {
          await ProductStore.update(this.editTarget.uuid, this.form);
          this.toast('Produto atualizado!', 'success');
        }
        await this.loadProducts();
        await this.loadAuditLogs();
        this.closeModal();
        this.$nextTick(() => { if (window.lucide) lucide.createIcons(); });
      } catch (err) {
        this.toast('Erro: ' + err.message, 'error');
      }
    },

    async deleteProduct(product) {
      if (!confirm(`Excluir "${product.name}"? Esta ação não pode ser desfeita.`)) return;
      try {
        await ProductStore.delete(product.uuid);
        await this.loadProducts();
        await this.loadAuditLogs();
        this.toast('Produto excluído.', 'warning');
      } catch (err) {
        this.toast('Erro: ' + err.message, 'error');
      }
    },

    /* ── Quick Price Edit ─────────────────────────────────────────────── */
    openQPE(product) {
      this.qpeProductUuid = product.uuid;
      this.qpeNewPrice    = product.sellingPrice;
      this.qpeReason      = '';
      this.showQPE        = true;
    },

    closeQPE() { this.showQPE = false; this.qpeProductUuid = null; },

    async submitQPE() {
      if (!this.qpeNewPrice || !this.qpeReason) {
        this.toast('Informe o novo preço e o motivo.', 'error');
        return;
      }
      try {
        await ProductStore.updatePrice(this.qpeProductUuid, this.qpeNewPrice, this.qpeReason);
        await this.loadProducts();
        await this.loadAuditLogs();
        this.closeQPE();
        this.toast('Preço atualizado!', 'success');
      } catch (err) {
        this.toast('Erro: ' + err.message, 'error');
      }
    },

    /* ── Apply Markdown by Expiry ─────────────────────────────────────── */
    async applyMarkdown(product) {
      const md = product.expiryInfo;
      if (!md || md.discount === 0) return;
      const confirmed = confirm(
        `Aplicar desconto de ${md.discount}% em "${product.name}"?\n` +
        `Preço atual: R$ ${product.sellingPrice.toFixed(2)} → R$ ${md.price.toFixed(2)}`
      );
      if (!confirmed) return;
      try {
        await ProductStore.updatePrice(
          product.uuid, md.price.toFixed(2),
          `Markdown automático: ${md.discount}% — ${md.daysLeft} dia(s) para vencer`
        );
        await this.loadProducts();
        await this.loadAuditLogs();
        this.toast(`Markdown aplicado: -${md.discount}%`, 'success');
      } catch (err) {
        this.toast('Erro: ' + err.message, 'error');
      }
    },

    /* ── Simulator ────────────────────────────────────────────────────── */
    async runSimulator() {
      this.sim.loading = true;
      this.sim.result  = null;
      try {
        this.sim.result = await ScenarioSimulator.simulate({
          category:      this.sim.category,
          changePercent: parseFloat(this.sim.changePercent),
          changeField:   this.sim.changeField,
        });
      } catch (err) {
        this.toast('Erro no simulador: ' + err.message, 'error');
      }
      this.sim.loading = false;
    },

    /* ── Reports ──────────────────────────────────────────────────────── */
    async generateDailyReport() {
      this.reportLoading = true;
      try {
        this.reportData = await ExportManager.dailySnapshot();
        this.tab = 'reports';
        this.toast('Relatório gerado com sucesso!', 'success');
      } catch (err) {
        this.toast('Erro ao gerar relatório: ' + err.message, 'error');
      }
      this.reportLoading = false;
    },

    /* ── Export ───────────────────────────────────────────────────────── */
    async exportCSV() {
      try {
        const csv = await ExportManager.toCSV();
        ExportManager.download(csv, `precifica-export-${Date.now()}.csv`, 'text/csv;charset=utf-8;');
        this.toast('CSV exportado!', 'success');
      } catch (err) {
        this.toast('Erro ao exportar CSV: ' + err.message, 'error');
      }
    },

    async exportJSON() {
      try {
        const json = await ExportManager.toJSON();
        ExportManager.download(json, `precifica-backup-${Date.now()}.json`, 'application/json');
        await AuditLog.record({ action: 'BACKUP_EXPORTED', reason: 'Exportação manual JSON' });
        await this.loadAuditLogs();
        this.toast('Backup JSON exportado (com checksum)!', 'success');
      } catch (err) {
        this.toast('Erro ao exportar JSON: ' + err.message, 'error');
      }
    },

    async exportAuditLog() {
      try {
        const signed = await AuditLog.exportJSON();
        const json   = JSON.stringify(signed, null, 2);
        ExportManager.download(json, `audit-trail-${Date.now()}.json`, 'application/json');
        this.toast('Trilha de auditoria exportada!', 'success');
      } catch (err) {
        this.toast('Erro: ' + err.message, 'error');
      }
    },

    importJSON() {
      const input = document.createElement('input');
      input.type = 'file'; input.accept = '.json';
      input.onchange = async (e) => {
        const file = e.target.files[0];
        if (!file) return;
        const text = await file.text();
        try {
          const result = await ExportManager.fromJSON(text);
          await this.loadProducts();
          await this.loadAuditLogs();
          this.toast(`Importado: ${result.productsImported} produtos, ${result.logsImported} logs!`, 'success');
        } catch (err) {
          this.toast('❌ ' + err.message, 'error');
        }
      };
      input.click();
    },

    /* ── XLSX Export (SheetJS) ────────────────────────────────────────── */
    async exportXLSX() {
      if (!window.XLSX) { this.toast('SheetJS não carregado.', 'error'); return; }
      const products = await ProductStore.getAll();
      const ws = XLSX.utils.json_to_sheet(products.map(p => ({
        'UUID':         p.uuid,
        'Nome':         p.name,
        'Categoria':    p.category,
        'Classe ABC':   p.abcClass || '-',
        'Custo (R$)':   p.costPrice,
        'Venda (R$)':   p.sellingPrice,
        'Concorrente':  p.competitorPrice || '',
        'Margem %':     +p.margin.toFixed(2),
        'Margem Liq.':  +p.netMargin.toFixed(2),
        'Markup %':     +p.markup.toFixed(2),
        'Giro Mensal':  p.monthlyTurnover || 0,
        'Validade':     p.expiryDate || '',
      })));
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, 'Produtos');
      XLSX.writeFile(wb, `precifica-${Date.now()}.xlsx`);
      this.toast('Excel exportado!', 'success');
    },

    /* ── PDF Export (jsPDF) ───────────────────────────────────────────── */
    async exportPDF() {
      if (!window.jspdf) { this.toast('jsPDF não carregado.', 'error'); return; }
      const { jsPDF } = window.jspdf;
      const doc  = new jsPDF({ orientation: 'landscape', unit: 'mm', format: 'a4' });
      const date = new Date().toLocaleDateString('pt-BR');

      doc.setFillColor(8, 10, 12);
      doc.rect(0, 0, 297, 210, 'F');
      doc.setTextColor(245, 158, 11);
      doc.setFontSize(18); doc.setFont('helvetica', 'bold');
      doc.text('PRECIFICA PRO — Relatório Diário', 14, 18);
      doc.setFontSize(10); doc.setTextColor(100, 120, 140);
      doc.text(`Gerado em: ${date}`, 14, 26);

      const kpi = this.kpiSummary;
      doc.setTextColor(200, 210, 220);
      doc.setFontSize(11);
      doc.text(`Produtos: ${kpi.total}  |  Margem Média: ${kpi.avgMargin?.toFixed(1)}%  |  Alertas: ${kpi.alertCount}  |  Receita Est.: R$ ${kpi.totalRevenue?.toFixed(2)}`, 14, 34);

      const rows = this.filteredProducts.slice(0, 40).map(p => [
        p.name.slice(0, 28),
        p.category,
        p.abcClass || '-',
        `R$ ${p.costPrice.toFixed(2)}`,
        `R$ ${p.sellingPrice.toFixed(2)}`,
        `${p.margin.toFixed(1)}%`,
        `${p.netMargin.toFixed(1)}%`,
        p.alerts.length > 0 ? '⚠' : '✓',
      ]);

      if (window.autoTable) {
        doc.autoTable({
          startY: 42,
          head: [['Nome','Categoria','ABC','Custo','Venda','Margem','Marg.Liq.','Alerta']],
          body: rows,
          theme: 'grid',
          styles: { fontSize: 8, textColor: [200,210,220], fillColor: [14,17,20] },
          headStyles: { fillColor: [25,30,35], textColor: [245,158,11], fontStyle: 'bold' },
          alternateRowStyles: { fillColor: [18,22,27] },
        });
      }

      doc.save(`relatorio-${Date.now()}.pdf`);
      this.toast('PDF exportado!', 'success');
    },

    /* ── Toast Notifications ──────────────────────────────────────────── */
    toast(message, type = 'info') {
      const t = { id: uuid(), message, type };
      this.toasts.push(t);
      setTimeout(() => {
        this.toasts = this.toasts.filter(x => x.id !== t.id);
      }, 4000);
    },

    /* ── Helpers ──────────────────────────────────────────────────────── */
    formatCurrency(val) {
      return new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(val || 0);
    },

    formatDate(iso) {
      if (!iso) return '-';
      return new Date(iso).toLocaleString('pt-BR');
    },

    formatPercent(val) {
      return (val || 0).toFixed(1) + '%';
    },

    marginClass(margin) {
      if (margin < 5)  return 'text-red';
      if (margin < 15) return 'text-orange';
      if (margin > 50) return 'text-amber';
      return 'text-green';
    },

    marginBarColor(margin) {
      if (margin < 5)  return '#ef4444';
      if (margin < 15) return '#f97316';
      if (margin > 50) return '#f59e0b';
      return '#10b981';
    },

    abcBadgeClass(cls) {
      return cls === 'A' ? 'badge abc-a' : cls === 'B' ? 'badge abc-b' : 'badge abc-c';
    },

    alertIconMap: {
      'alert-octagon':  'alert-octagon',
      'trending-down':  'trending-down',
      'shield-alert':   'shield-alert',
      'clock':          'clock',
    },

    categoryLabel(cat) {
      return PricingEngine.CATEGORIES[cat]?.label || cat;
    },

    expiryUrgencyClass(urgency) {
      if (urgency === 'critical' || urgency === 'expired') return 'expiry-critical';
      if (urgency === 'warning' || urgency === 'caution') return 'expiry-warning';
      return 'expiry-ok';
    },

    refreshIcons() {
      if (this._iconTimer) return;
      this._iconTimer = requestAnimationFrame(() => {
        if (window.lucide) lucide.createIcons();
        this._iconTimer = null;
      });
    },
  };
}