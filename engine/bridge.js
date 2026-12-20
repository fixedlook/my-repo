(function (root, factory) {
  'use strict';
  const EngineBridge = factory();
  if (typeof module === 'object' && module.exports) module.exports = EngineBridge;
  if (root) root.EngineBridge = EngineBridge;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const DEFAULT_DEPTH = 12;
  const DEFAULT_INIT_TIMEOUT = 45000;

  function normalizeDepth(value) {
    const parsed = Number.parseInt(value, 10);
    return Math.max(1, Math.min(30, Number.isFinite(parsed) ? parsed : DEFAULT_DEPTH));
  }

  function abortError() {
    const error = new Error('Analysis cancelled');
    error.name = 'AbortError';
    return error;
  }

  class EngineBridge {
    constructor(options = {}) {
      this.worker = null;
      this.ready = false;
      this.depth = normalizeDepth(options.depth || DEFAULT_DEPTH);
      this.queue = [];
      this.searching = false;

      this._current = null;
      this._lastInfoForJob = null;
      this._initPromise = null;
      this._initResolve = null;
      this._initReject = null;
      this._initTimer = null;
      this._searchTimer = null;
      this._sentIsReady = false;
      this._objectUrl = null;
      this._nextJobId = 1;

      this._workerFactory = options.workerFactory || null;
      this._runtime = options.runtime || null;
      this._initTimeout = options.initTimeout || DEFAULT_INIT_TIMEOUT;
      this._searchTimeout = options.searchTimeout || null;
    }

    _getRuntime() {
      if (this._runtime) return this._runtime;
      if (typeof chrome !== 'undefined' && chrome.runtime) return chrome.runtime;
      throw new Error('Chrome extension runtime is unavailable');
    }

    _createWorker() {
      if (this._workerFactory) return this._workerFactory();

      const runtime = this._getRuntime();
      const jsUrl = runtime.getURL('engine/stockfish.js');
      const wasmUrl = runtime.getURL('engine/stockfish.wasm');

      // A small blob avoids embedding a roughly 10 MB base64 copy of the WASM
      // in the worker source. Stockfish only fetches its WASM here, so redirect
      // that fetch to the web-accessible extension resource. instantiateStreaming
      // is replaced with arrayBuffer + instantiate to avoid MIME-type failures
      // on browsers that serve extension resources with a generic content type.
      const workerCode = `
        (function () {
          'use strict';
          const wasmUrl = ${JSON.stringify(wasmUrl)};
          const engineUrl = ${JSON.stringify(jsUrl)};
          const originalFetch = self.fetch.bind(self);
          self.fetch = function () { return originalFetch(wasmUrl); };
          self.onmessage = null;
          WebAssembly.instantiateStreaming = async function (source, imports) {
            const response = await source;
            const bytes = await response.arrayBuffer();
            return WebAssembly.instantiate(bytes, imports);
          };
          importScripts(engineUrl);
          //# sourceURL=clr-stockfish-worker.js
        })();
      `;

      const blob = new Blob([workerCode], { type: 'application/javascript' });
      this._objectUrl = URL.createObjectURL(blob);
      return new Worker(this._objectUrl);
    }

    init(depth) {
      if (depth !== undefined) this.setDepth(depth);
      if (this.ready) return Promise.resolve();
      if (this._initPromise) return this._initPromise;

      this._initPromise = new Promise((resolve, reject) => {
        this._initResolve = resolve;
        this._initReject = reject;
        this._initTimer = setTimeout(() => {
          this._fail(new Error(`Stockfish failed to initialize within ${this._initTimeout / 1000} seconds`));
        }, this._initTimeout);

        try {
          this.worker = this._createWorker();
          this.worker.onmessage = event => this._onMessage(event.data);
          this.worker.onerror = event => {
            if (event && typeof event.preventDefault === 'function') event.preventDefault();
            const message = event && event.message ? event.message : 'Unknown worker error';
            this._fail(new Error(`Stockfish worker error: ${message}`));
          };
          // The stockfish.js wrapper queues commands until its WASM is ready.
          // Send UCI exactly once; uciok triggers the options + isready step.
          this.worker.postMessage('uci');
        } catch (error) {
          this._fail(error);
        }
      }).finally(() => {
        this._initPromise = null;
      });

      return this._initPromise;
    }

    _onMessage(data) {
      if (typeof data !== 'string') return;
      const lines = data.split(/\r?\n/);
      for (const line of lines) {
        if (line) this._onLine(line.trim());
      }
    }

    _onLine(line) {
      if (line === 'uciok') {
        if (!this._sentIsReady && this.worker) {
          this._sentIsReady = true;
          this.worker.postMessage('setoption name UCI_ShowWDL value true');
          this.worker.postMessage('setoption name Hash value 16');
          this.worker.postMessage('isready');
        }
        return;
      }

      if (line === 'readyok') {
        this.ready = true;
        if (this._initTimer) clearTimeout(this._initTimer);
        this._initTimer = null;
        if (this._initResolve) this._initResolve();
        this._initResolve = null;
        this._initReject = null;
        this._next();
        return;
      }

      if (line.startsWith('bestmove')) {
        const match = line.match(/^bestmove\s+(\S+)(?:\s+ponder\s+(\S+))?/);
        const job = this._current;
        if (this._searchTimer) clearTimeout(this._searchTimer);
        this._searchTimer = null;
        this._current = null;
        this.searching = false;

        if (job && !job.cancelled) {
          const info = this._lastInfoForJob || {};
          const best = match ? match[1] : '(none)';
          job.resolve({
            ...info,
            best: best === '(none)' || best === '0000' ? null : best,
            ponder: match && match[2] ? match[2] : null
          });
        }
        this._lastInfoForJob = null;
        this._next();
        return;
      }

      const info = this._parseInfo(line);
      if (info) this._lastInfoForJob = info;
    }

    _parseInfo(line) {
      if (!line.startsWith('info ')) return null;
      const multiPv = line.match(/\bmultipv\s+(\d+)/);
      if (multiPv && Number(multiPv[1]) !== 1) return null;

      const score = line.match(/\bscore\s+(cp|mate)\s+(-?\d+)/);
      if (!score) return null;
      const depth = line.match(/\bdepth\s+(\d+)/);
      const wdl = line.match(/\bwdl\s+(\d+)\s+(\d+)\s+(\d+)/);
      const pv = line.match(/\bpv\s+(.+)$/);
      const nodes = line.match(/\bnodes\s+(\d+)/);
      const time = line.match(/\btime\s+(\d+)/);

      return {
        depth: depth ? Number(depth[1]) : null,
        scoreType: score[1],
        scoreValue: Number(score[2]),
        wdl: wdl ? [Number(wdl[1]), Number(wdl[2]), Number(wdl[3])] : null,
        pv: pv ? pv[1].trim().split(/\s+/).filter(move =>
          /^[a-h][1-8][a-h][1-8][qrbn]?$/i.test(move)) : [],
        nodes: nodes ? Number(nodes[1]) : null,
        time: time ? Number(time[1]) : null,
        bound: /\blowerbound\b/.test(line) ? 'lower' :
          /\bupperbound\b/.test(line) ? 'upper' : null
      };
    }

    _next() {
      if (!this.ready || !this.worker || this.searching || !this.queue.length) return;

      const job = this.queue.shift();
      this._current = job;
      this.searching = true;
      this._lastInfoForJob = null;

      const timeout = this._searchTimeout || Math.max(30000, job.depth * 5000);
      this._searchTimer = setTimeout(() => {
        this._fail(new Error(`Stockfish timed out at depth ${job.depth}`));
      }, timeout);

      try {
        this.worker.postMessage(`position fen ${job.fen}`);
        this.worker.postMessage(`go depth ${job.depth}`);
      } catch (error) {
        this._fail(error);
      }
    }

    evaluate(fen, options = {}) {
      if (typeof fen !== 'string' || !fen.trim() || /[\r\n]/.test(fen)) {
        return Promise.reject(new TypeError('A single-line FEN string is required'));
      }
      if (!this.ready || !this.worker) {
        return Promise.reject(new Error('Stockfish is not ready'));
      }

      const depth = normalizeDepth(options.depth === undefined ? this.depth : options.depth);
      return new Promise((resolve, reject) => {
        this.queue.push({ id: this._nextJobId++, fen, depth, resolve, reject, cancelled: false });
        this._next();
      });
    }

    setDepth(depth) {
      this.depth = normalizeDepth(depth);
      return this.depth;
    }

    cancel() {
      const pending = this.queue.splice(0, this.queue.length);
      for (const job of pending) job.reject(abortError());

      const job = this._current;
      if (job && !job.cancelled) {
        job.cancelled = true;
        job.reject(abortError());
        try {
          this.worker.postMessage('stop');
        } catch (error) {
          this._fail(error);
        }
      }
    }

    _fail(error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      this.ready = false;
      this._sentIsReady = false;

      if (this._initTimer) clearTimeout(this._initTimer);
      if (this._searchTimer) clearTimeout(this._searchTimer);
      this._initTimer = null;
      this._searchTimer = null;

      if (this._initReject) this._initReject(failure);
      this._initResolve = null;
      this._initReject = null;

      if (this._current) this._current.reject(failure);
      this._current = null;
      for (const job of this.queue.splice(0, this.queue.length)) job.reject(failure);
      this.searching = false;
      this._lastInfoForJob = null;

      if (this.worker) this.worker.terminate();
      this.worker = null;
      if (this._objectUrl) URL.revokeObjectURL(this._objectUrl);
      this._objectUrl = null;
    }

    terminate() {
      this._fail(new Error('Stockfish terminated'));
    }
  }

  return EngineBridge;
});
