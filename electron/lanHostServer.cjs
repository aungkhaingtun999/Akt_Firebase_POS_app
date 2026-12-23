const http = require('node:http');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const DEFAULT_PORT = 47820;
const MAX_BODY_BYTES = 8 * 1024 * 1024; // 8 MB catalog/sale payloads
const TERMINAL_STALE_MS = 45 * 1000;

function generateToken() {
  return crypto.randomBytes(18).toString('base64url');
}

function safeTokenEquals(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function getLocalIpv4Addresses() {
  const interfaces = os.networkInterfaces();
  const addresses = [];
  for (const name of Object.keys(interfaces)) {
    const entries = interfaces[name] || [];
    for (const info of entries) {
      if (info && info.family === 'IPv4' && !info.internal) {
        addresses.push({ name, address: info.address });
      }
    }
  }
  // Prefer typical shop LAN ranges (192.168.x.x, 10.x.x.x, 172.16-31.x.x)
  addresses.sort((a, b) => {
    const score = (ip) =>
      ip.startsWith('192.168.') ? 0 : ip.startsWith('10.') ? 1 : ip.startsWith('172.') ? 2 : 3;
    return score(a.address) - score(b.address);
  });
  return addresses;
}

class LanHostServer {
  constructor(userDataDir, onEvent) {
    this.statePath = path.join(userDataDir, 'lan-host-state.json');
    this.onEvent = typeof onEvent === 'function' ? onEvent : () => {};
    this.server = null;
    this.running = false;
    this.port = DEFAULT_PORT;
    this.sseClients = new Set(); // { res, terminalId, terminalName, lastSeenMs }
    this.terminals = new Map(); // terminalId -> { id, name, ip, userAgent, lastSeenMs, connected }
    this.ipBuckets = new Map(); // ip -> { tokens, updatedAt }
    this.state = this._loadState();
    this.heartbeatTimer = null;
  }

  _checkRateLimit(req) {
    const ip = (req.socket.remoteAddress || 'unknown').replace(/^::ffff:/, '');
    const now = Date.now();
    const capacity = 60;
    const refillPerSec = 25;
    let bucket = this.ipBuckets.get(ip);
    if (!bucket) {
      bucket = { tokens: capacity, updatedAt: now };
      this.ipBuckets.set(ip, bucket);
      // Periodically trim stale buckets to bound memory
      if (this.ipBuckets.size > 512) {
        for (const [k, v] of this.ipBuckets.entries()) {
          if (now - v.updatedAt > 60000) this.ipBuckets.delete(k);
        }
      }
    } else {
      const elapsedSec = Math.max(0, (now - bucket.updatedAt) / 1000);
      bucket.tokens = Math.min(capacity, bucket.tokens + elapsedSec * refillPerSec);
      bucket.updatedAt = now;
    }
    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return { allowed: true, retryAfterSec: 0 };
    }
    return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((1 - bucket.tokens) / refillPerSec)) };
  }

  _loadState() {
    try {
      if (fs.existsSync(this.statePath)) {
        const raw = fs.readFileSync(this.statePath, 'utf8');
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          return {
            port: Number(parsed.port) > 1024 ? Number(parsed.port) : DEFAULT_PORT,
            pairingToken:
              typeof parsed.pairingToken === 'string' && parsed.pairingToken.length >= 16
                ? parsed.pairingToken
                : generateToken(),
            storeId: typeof parsed.storeId === 'string' ? parsed.storeId : '',
            storeName: typeof parsed.storeName === 'string' ? parsed.storeName : '',
            catalog: parsed.catalog && typeof parsed.catalog === 'object' ? parsed.catalog : null,
            catalogUpdatedAt: Number(parsed.catalogUpdatedAt) || 0,
            queuedSales: Array.isArray(parsed.queuedSales) ? parsed.queuedSales : [],
            syncedSaleIds: Array.isArray(parsed.syncedSaleIds) ? parsed.syncedSaleIds.slice(-1000) : [],
          };
        }
      }
    } catch (err) {
      console.warn('Could not load LAN host state, initializing fresh:', err.message);
    }
    return {
      port: DEFAULT_PORT,
      pairingToken: generateToken(),
      storeId: '',
      storeName: '',
      catalog: null,
      catalogUpdatedAt: 0,
      queuedSales: [],
      syncedSaleIds: [],
    };
  }

  _saveState() {
    try {
      fs.mkdirSync(path.dirname(this.statePath), { recursive: true });
      const tmp = `${this.statePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.state), 'utf8');
      fs.renameSync(tmp, this.statePath);
    } catch (err) {
      console.warn('Could not persist LAN host state:', err.message);
    }
  }

  getStatus() {
    const ips = getLocalIpv4Addresses();
    const port = this.running ? this.port : this.state.port || DEFAULT_PORT;
    const urls = ips.map((x) => `http://${x.address}:${port}`);
    const now = Date.now();
    const terminalList = Array.from(this.terminals.values()).map((t) => ({
      ...t,
      connected: t.connected || now - t.lastSeenMs < TERMINAL_STALE_MS,
    }));
    return {
      running: this.running,
      port,
      urls,
      primaryUrl: urls[0] || `http://127.0.0.1:${port}`,
      storeId: this.state.storeId,
      storeName: this.state.storeName,
      pairingToken: this.state.pairingToken,
      catalogUpdatedAt: this.state.catalogUpdatedAt,
      catalogSummary: this.state.catalog
        ? {
            products: Array.isArray(this.state.catalog.products) ? this.state.catalog.products.length : 0,
            customers: Array.isArray(this.state.catalog.customers) ? this.state.catalog.customers.length : 0,
            warehouses: Array.isArray(this.state.catalog.warehouses) ? this.state.catalog.warehouses.length : 0,
          }
        : { products: 0, customers: 0, warehouses: 0 },
      connectedTerminals: terminalList.filter((t) => t.connected),
      queuedSalesCount: this.state.queuedSales.length,
      queuedSales: this.state.queuedSales.slice(-100),
      syncedCount: this.state.syncedSaleIds.length,
    };
  }

  _emit(type, payload = {}) {
    this.onEvent({ type, payload, status: this.getStatus(), at: Date.now() });
  }

  _broadcast(eventName, data) {
    const chunk = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of Array.from(this.sseClients)) {
      try {
        client.res.write(chunk);
      } catch {
        this.sseClients.delete(client);
      }
    }
  }

  _setCorsHeaders(res) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Terminal-Id, X-Terminal-Name');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
  }

  _sendJson(res, statusCode, body) {
    this._setCorsHeaders(res);
    res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(body));
  }

  _readJsonBody(req) {
    return new Promise((resolve, reject) => {
      let total = 0;
      const chunks = [];
      req.on('data', (chunk) => {
        total += chunk.length;
        if (total > MAX_BODY_BYTES) {
          reject(new Error('Payload too large'));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        try {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve(text ? JSON.parse(text) : {});
        } catch {
          reject(new Error('Invalid JSON payload'));
        }
      });
      req.on('error', reject);
    });
  }

  _extractToken(req, urlObj) {
    const authHeader = req.headers.authorization || '';
    if (authHeader.toLowerCase().startsWith('bearer ')) {
      return authHeader.slice(7).trim();
    }
    return (urlObj.searchParams.get('token') || '').trim();
  }

  _touchTerminal(req, urlObj, extra = {}) {
    const rawId =
      req.headers['x-terminal-id'] || urlObj.searchParams.get('terminalId') || extra.terminalId || '';
    const terminalId = String(rawId || 'unknown').slice(0, 80);
    if (!terminalId || terminalId === 'unknown') return null;
    const rawName =
      req.headers['x-terminal-name'] || urlObj.searchParams.get('terminalName') || extra.terminalName || 'Secondary POS';
    const terminalName = String(rawName).slice(0, 80);
    const ip = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
    const prev = this.terminals.get(terminalId);
    const rec = {
      id: terminalId,
      name: terminalName,
      ip,
      lastSeenMs: Date.now(),
      connected: true,
      userAgent: String(req.headers['user-agent'] || '').slice(0, 120),
    };
    this.terminals.set(terminalId, rec);
    if (!prev || !prev.connected || prev.name !== terminalName) {
      this._emit('terminal:updated', rec);
    }
    return rec;
  }

  async _handleRequest(req, res) {
    this._setCorsHeaders(res);
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const rl = this._checkRateLimit(req);
    if (!rl.allowed) {
      res.setHeader('Retry-After', String(rl.retryAfterSec));
      this._sendJson(res, 429, { ok: false, error: 'Too many requests. Please slow down.' });
      return;
    }

    const urlObj = new URL(req.url || '/', `http://127.0.0.1:${this.port}`);
    const pathname = urlObj.pathname;

    // Public discovery ping (no secrets, no store data)
    if (req.method === 'GET' && pathname === '/api/lan/ping') {
      this._sendJson(res, 200, {
        ok: true,
        service: 'akt_ass_lan_host',
        version: 1,
        storeId: this.state.storeId,
        storeName: this.state.storeName,
        serverTimeMs: Date.now(),
      });
      return;
    }

    // All remaining endpoints require the Host pairing token
    const token = this._extractToken(req, urlObj);
    if (!safeTokenEquals(token, this.state.pairingToken)) {
      this._sendJson(res, 401, { ok: false, error: 'Invalid or missing LAN pairing token.' });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/lan/status') {
      this._touchTerminal(req, urlObj);
      this._sendJson(res, 200, {
        ok: true,
        storeId: this.state.storeId,
        storeName: this.state.storeName,
        catalogUpdatedAt: this.state.catalogUpdatedAt,
        queuedSalesCount: this.state.queuedSales.length,
        serverTimeMs: Date.now(),
      });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/lan/catalog') {
      this._touchTerminal(req, urlObj);
      this._sendJson(res, 200, {
        ok: true,
        storeId: this.state.storeId,
        storeName: this.state.storeName,
        catalogUpdatedAt: this.state.catalogUpdatedAt,
        catalog: this.state.catalog,
      });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/lan/pair') {
      try {
        const body = await this._readJsonBody(req);
        if (body.storeId && this.state.storeId && body.storeId !== this.state.storeId) {
          this._sendJson(res, 403, {
            ok: false,
            error: `Store mismatch. Host serves "${this.state.storeName || this.state.storeId}".`,
          });
          return;
        }
        const term = this._touchTerminal(req, urlObj, body);
        this._sendJson(res, 200, {
          ok: true,
          storeId: this.state.storeId,
          storeName: this.state.storeName,
          catalogUpdatedAt: this.state.catalogUpdatedAt,
          catalog: this.state.catalog,
          terminal: term,
          serverTimeMs: Date.now(),
        });
      } catch (err) {
        this._sendJson(res, 400, { ok: false, error: err.message });
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/lan/sales') {
      try {
        const body = await this._readJsonBody(req);
        const term = this._touchTerminal(req, urlObj, body);
        const clientSaleId = String(body.clientSaleId || '').trim().slice(0, 100);
        if (!clientSaleId || !body.sale || typeof body.sale !== 'object') {
          this._sendJson(res, 400, { ok: false, error: 'Missing clientSaleId or sale payload.' });
          return;
        }
        if (body.storeId && this.state.storeId && body.storeId !== this.state.storeId) {
          this._sendJson(res, 403, { ok: false, error: 'Store ID mismatch with Main POS Host.' });
          return;
        }

        // Idempotency guard: if already synced or queued, acknowledge cleanly without duplicating
        if (this.state.syncedSaleIds.includes(clientSaleId)) {
          this._sendJson(res, 200, { ok: true, duplicate: true, status: 'synced', clientSaleId });
          return;
        }
        const existingQueued = this.state.queuedSales.find((s) => s.clientSaleId === clientSaleId);
        if (existingQueued) {
          this._sendJson(res, 200, { ok: true, duplicate: true, status: 'queued', clientSaleId });
          return;
        }

        const record = {
          clientSaleId,
          terminalId: term?.id || String(body.terminalId || 'secondary').slice(0, 80),
          terminalName: term?.name || String(body.terminalName || 'Secondary POS').slice(0, 80),
          storeId: this.state.storeId || String(body.storeId || ''),
          receivedAtMs: Date.now(),
          sale: body.sale,
        };
        this.state.queuedSales.push(record);
        // Apply optimistic stock reduction on host snapshot so other terminals see updated stock
        this._applySaleToCachedCatalog(body.sale);
        this._saveState();

        this._broadcast('sale:received', {
          clientSaleId,
          invoiceNo: body.sale.invoiceNo || clientSaleId,
          total: body.sale.total || 0,
          terminalName: record.terminalName,
          receivedAtMs: record.receivedAtMs,
          catalogUpdatedAt: this.state.catalogUpdatedAt,
        });
        this._emit('sale:received', record);

        this._sendJson(res, 201, {
          ok: true,
          duplicate: false,
          status: 'queued',
          clientSaleId,
          queuedSalesCount: this.state.queuedSales.length,
        });
      } catch (err) {
        this._sendJson(res, 400, { ok: false, error: err.message });
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/lan/scan') {
      try {
        const body = await this._readJsonBody(req);
        const term = this._touchTerminal(req, urlObj, body);
        const barcode = String(body.barcode || '').trim().slice(0, 128);
        if (!barcode) {
          this._sendJson(res, 400, { ok: false, error: 'Missing barcode value.' });
          return;
        }
        if (body.storeId && this.state.storeId && body.storeId !== this.state.storeId) {
          this._sendJson(res, 403, { ok: false, error: 'Store ID mismatch with Main POS Host.' });
          return;
        }
        const scanEvent = {
          scanId: String(body.scanId || `lscan_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`).slice(0, 80),
          barcode,
          targetTerminalId: String(body.targetTerminalId || '1').slice(0, 40),
          scannerName: term?.name || String(body.scannerName || 'Phone Scanner').slice(0, 60),
          scannedAtMs: Date.now(),
        };
        this._broadcast('scan:barcode', scanEvent);
        this._emit('scan:barcode', scanEvent);
        this._sendJson(res, 200, { ok: true, ...scanEvent });
      } catch (err) {
        this._sendJson(res, 400, { ok: false, error: err.message });
      }
      return;
    }

    if (req.method === 'GET' && pathname === '/api/lan/events') {
      const term = this._touchTerminal(req, urlObj);
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        Connection: 'keep-alive',
        'Cache-Control': 'no-cache, no-store',
        'Access-Control-Allow-Origin': '*',
      });
      res.write(
        `event: connected\ndata: ${JSON.stringify({
          storeId: this.state.storeId,
          storeName: this.state.storeName,
          catalogUpdatedAt: this.state.catalogUpdatedAt,
          queuedSalesCount: this.state.queuedSales.length,
          serverTimeMs: Date.now(),
        })}\n\n`,
      );
      const client = { res, terminalId: term?.id || '', lastSeenMs: Date.now() };
      this.sseClients.add(client);

      req.on('close', () => {
        this.sseClients.delete(client);
        if (term && this.terminals.has(term.id)) {
          const current = this.terminals.get(term.id);
          this.terminals.set(term.id, { ...current, connected: false, lastSeenMs: Date.now() });
          this._emit('terminal:updated', this.terminals.get(term.id));
        }
      });
      return;
    }

    this._sendJson(res, 404, { ok: false, error: 'Unknown LAN endpoint.' });
  }

  _applySaleToCachedCatalog(sale) {
    if (!this.state.catalog || !Array.isArray(this.state.catalog.products)) return;
    if (!sale || !Array.isArray(sale.items)) return;
    const byId = new Map(this.state.catalog.products.map((p) => [p.id, p]));
    let changed = false;
    for (const item of sale.items) {
      const prod = byId.get(item.productId);
      const qty = Math.max(0, Math.floor(Number(item.qty) || 0));
      if (prod && qty > 0) {
        prod.stock = Math.max(0, (Number(prod.stock) || 0) - qty);
        changed = true;
      }
    }
    if (changed) {
      this.state.catalogUpdatedAt = Date.now();
    }
  }

  async start(opts = {}) {
    const requestedPort = Number(opts.port) > 1024 ? Number(opts.port) : this.state.port || DEFAULT_PORT;
    if (opts.storeId) this.state.storeId = String(opts.storeId).slice(0, 128);
    if (opts.storeName) this.state.storeName = String(opts.storeName).slice(0, 160);
    if (opts.catalog && typeof opts.catalog === 'object') {
      this.state.catalog = opts.catalog;
      this.state.catalogUpdatedAt = Date.now();
    }
    this.state.port = requestedPort;
    this._saveState();

    if (this.running && this.port === requestedPort) {
      this._emit('host:started', {});
      return this.getStatus();
    }
    if (this.running) {
      await this.stop();
    }

    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        req.setTimeout(15000);
        void this._handleRequest(req, res);
      });
      server.headersTimeout = 20000;
      server.requestTimeout = 30000;
      server.on('error', (err) => {
        reject(new Error(`Could not start LAN Host on port ${requestedPort}: ${err.message}`));
      });
      server.listen(requestedPort, '0.0.0.0', () => {
        this.server = server;
        this.running = true;
        this.port = requestedPort;
        if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = setInterval(() => {
          this._broadcast('ping', { serverTimeMs: Date.now() });
        }, 15000);
        this._emit('host:started', {});
        resolve(this.getStatus());
      });
    });
  }

  async stop() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    for (const client of Array.from(this.sseClients)) {
      try {
        client.res.end();
      } catch {
        // ignore
      }
      this.sseClients.delete(client);
    }
    if (!this.server) {
      this.running = false;
      this._emit('host:stopped', {});
      return this.getStatus();
    }
    const srv = this.server;
    this.server = null;
    this.running = false;
    await new Promise((resolve) => srv.close(() => resolve()));
    this._emit('host:stopped', {});
    return this.getStatus();
  }

  regenerateToken() {
    this.state.pairingToken = generateToken();
    this._saveState();
    for (const client of Array.from(this.sseClients)) {
      try {
        client.res.end();
      } catch {
        // ignore
      }
      this.sseClients.delete(client);
    }
    this.terminals.clear();
    this._emit('token:regenerated', {});
    return this.getStatus();
  }

  pushCatalog(catalog, meta = {}) {
    if (meta.storeId) this.state.storeId = String(meta.storeId).slice(0, 128);
    if (meta.storeName) this.state.storeName = String(meta.storeName).slice(0, 160);
    if (catalog && typeof catalog === 'object') {
      this.state.catalog = catalog;
      this.state.catalogUpdatedAt = Date.now();
      this._saveState();
      if (this.running) {
        this._broadcast('catalog:updated', {
          catalogUpdatedAt: this.state.catalogUpdatedAt,
          catalogSummary: this.getStatus().catalogSummary,
        });
      }
    }
    return this.getStatus();
  }

  getQueuedSales() {
    return this.state.queuedSales;
  }

  ackSyncedSales(clientSaleIds) {
    if (!Array.isArray(clientSaleIds) || clientSaleIds.length === 0) return this.getStatus();
    const idSet = new Set(clientSaleIds.map((id) => String(id)));
    const remaining = [];
    for (const rec of this.state.queuedSales) {
      if (idSet.has(rec.clientSaleId)) {
        if (!this.state.syncedSaleIds.includes(rec.clientSaleId)) {
          this.state.syncedSaleIds.push(rec.clientSaleId);
        }
      } else {
        remaining.push(rec);
      }
    }
    this.state.queuedSales = remaining;
    this.state.syncedSaleIds = this.state.syncedSaleIds.slice(-1000);
    this._saveState();
    if (this.running) {
      this._broadcast('sales:synced', {
        clientSaleIds: Array.from(idSet),
        queuedSalesCount: remaining.length,
      });
    }
    this._emit('sales:synced', { count: idSet.size });
    return this.getStatus();
  }
}

module.exports = { LanHostServer, DEFAULT_PORT };
