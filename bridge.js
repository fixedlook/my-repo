class EngineBridge {
  constructor() {
    this.worker = null;
    this.ready = false;
    this.depth = 10;
    this.queue = [];
    this.searching = false;
    this._current = null;
    this._lastInfo = null;
    this._initResolve = null;
    this._initReject = null;
    this._sentIsReady = false;
  }

  _bufferToBase64(buffer) {
    const bytes = new Uint8Array(buffer);
    const chunk = 0x8000;
    let binary = '';
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  }

  async init(depth) {
    this.depth = depth;
    if (this.worker) return;

    const jsUrl = chrome.runtime.getURL('engine/stockfish.js');
    const wasmUrl = chrome.runtime.getURL('engine/stockfish.wasm');

    const [jsResp, wasmResp] = await Promise.all([
      fetch(jsUrl),
      fetch(wasmUrl)
    ]);
    if (!jsResp.ok) throw new Error(`Failed to load engine JS: ${jsResp.status}`);
    if (!wasmResp.ok) throw new Error(`Failed to load engine WASM: ${wasmResp.status}`);

    const jsCode = await jsResp.text();
    const wasmBuffer = await wasmResp.arrayBuffer();
    const wasmB64 = this._bufferToBase64(wasmBuffer);

    const workerCode = `
      const __b64 = ${JSON.stringify(wasmB64)};
      const __binStr = atob(__b64);
      const __len = __binStr.length;
      const __wasmBinary = new Uint8Array(__len);
      for (let i = 0; i < __len; i++) __wasmBinary[i] = __binStr.charCodeAt(i);

      var Module = { wasmBinary: __wasmBinary };
      self.Module = Module;

      WebAssembly.instantiateStreaming = function(source, importObject) {
        return WebAssembly.instantiate(__wasmBinary, importObject);
      };
      if (WebAssembly.compileStreaming) {
        WebAssembly.compileStreaming = function(source) {
          return WebAssembly.compile(__wasmBinary);
        };
      }

      self.fetch = function(input, init) {
        return Promise.resolve(new Response(__wasmBinary, {
          status: 200,
          headers: { 'Content-Type': 'application/wasm' }
        }));
      };
      self.locateFile = function(path) { return path; };

      ${jsCode}
    `;

    const blob = new Blob([workerCode], { type: 'application/javascript' });
    const blobUrl = URL.createObjectURL(blob);

    this.worker = new Worker(blobUrl);
    this.worker.onmessage = (e) => this._onMessage(e.data);
    this.worker.onerror = (e) => {
      console.warn('[CLR] worker error', e.message);
      if (this._initReject) {
        this._initReject(new Error('Worker error: ' + e.message));
        this._initReject = null;
        this._initResolve = null;
      }
    };

    return new Promise((resolve, reject) => {
      this._initResolve = resolve;
      this._initReject = reject;

      let retries = 0;
      const iv = setInterval(() => {
        if (this.ready) { clearInterval(iv); return; }
        if (retries > 100) {
          clearInterval(iv);
          if (this._initReject) {
            this._initReject(new Error('Engine failed to respond to uci'));
            this._initReject = null;
            this._initResolve = null;
          }
          return;
        }
        if (this.worker && !this._sentIsReady) {
          this.worker.postMessage('uci');
        }
        retries++;
      }, 250);
    });
  }

  _onMessage(line) {
    if (typeof line !== 'string') return;

    if (line === 'uciok') {
      if (!this._sentIsReady && this.worker) {
        this._sentIsReady = true;
        this.worker.postMessage('isready');
      }
      return;
    }
    if (line === 'readyok') {
      this.ready = true;
      if (this._initResolve) {
        this._initResolve();
        this._initResolve = null;
        this._initReject = null;
      }
      this._next();
      return;
    }
    if (line.startsWith('bestmove')) {
      const best = line.split(' ')[1];
      const info = this._lastInfo || {};
      const job = this._current;
      this._current = null;
      this.searching = false;
      this._lastInfo = null;
      if (job && job.resolve) job.resolve({ best, ...info });
      this._next();
      return;
    }
    if (line.startsWith('info')) this._parseInfo(line);
  }

  _parseInfo(line) {
    const d = line.match(/depth (\d+)/);
    const s = line.match(/score (cp|mate) (-?\d+)/);
    const pv = line.match(/pv (.+)/);
    const info = { ...(this._lastInfo || {}) };
    if (d) info.depth = parseInt(d[1], 10);
    if (s) {
      info.scoreType = s[1];
      info.scoreValue = parseInt(s[2], 10);
    }
    if (pv) info.pv = pv[1].trim().split(' ');
    this._lastInfo = info;
  }

  _next() {
    if (!this.ready || this.searching || !this.queue.length) return;
    const job = this.queue.shift();
    this._current = job;
    this.searching = true;
    this._lastInfo = null;

    const d = Math.max(6, Math.min(12, this.depth || 10));
    this.worker.postMessage('position fen ' + job.fen);
    this.worker.postMessage('go depth ' + d);
  }

  evaluate(fen) {
    return new Promise((resolve) => {
      this.queue.push({ fen, resolve });
      this._next();
    });
  }

  setDepth(d) { this.depth = d; }

  terminate() {
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
      this.ready = false;
      this.searching = false;
    }
  }
}

window.EngineBridge = EngineBridge;