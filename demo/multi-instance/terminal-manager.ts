/**
 * TerminalManager - orchestrates 100+ xterm.js Terminal instances,
 * each connected via WebSocket to a container running Claude Code / Codex.
 *
 * Responsibilities:
 * - Create/destroy Terminal instances on demand
 * - Manage WebSocket connections to container endpoints
 * - Route user input (single-target or broadcast)
 * - Feed output to the OutputInterleaver
 * - Track instance lifecycle state
 * - Provide grid/focus/interleave view modes
 */

import type { Terminal, ITerminalOptions } from '@xterm/xterm';
import type { FitAddon } from '@xterm/addon-fit';
import type {
  ContainerEndpoint,
  InstanceState,
  ManagedInstance,
  OutputChunk,
} from './types';
import { OutputInterleaver } from './output-interleaver';

export type ViewMode = 'grid' | 'focus' | 'interleave';

export interface TerminalManagerOptions {
  /** The DOM element that will hold all terminal instances. */
  container: HTMLElement;
  /** Default xterm.js options applied to every instance. */
  terminalOptions?: ITerminalOptions;
  /** xterm Terminal constructor (injected to avoid import issues). */
  TerminalCtor: new (options?: ITerminalOptions) => Terminal;
  /** FitAddon constructor. */
  FitAddonCtor: new () => FitAddon;
  /** Maximum concurrent connections (default: 200). */
  maxInstances?: number;
}

interface TerminalEntry {
  info: ManagedInstance;
  terminal: Terminal;
  fitAddon: FitAddon;
  element: HTMLDivElement;
  socket: WebSocket | null;
  /** Partial line buffer for interleaver (data may arrive mid-line). */
  partialLine: string;
}

type EventCallback = (...args: any[]) => void;

export class TerminalManager {
  private _options: TerminalManagerOptions;
  private _instances: Map<string, TerminalEntry> = new Map();
  private _interleaver: OutputInterleaver;
  private _interleaverTerminal: Terminal | null = null;
  private _interleaverFit: FitAddon | null = null;
  private _interleaverElement: HTMLDivElement | null = null;
  private _viewMode: ViewMode = 'grid';
  private _focusedId: string | null = null;
  private _selectedIndex = 0;
  private _gridColumns = 2;
  private _events: Map<string, EventCallback[]> = new Map();
  private _gridContainer: HTMLDivElement;
  private _interleaveContainer: HTMLDivElement;
  /** Ordered list of instance IDs matching DOM order in the grid. */
  private _instanceOrder: string[] = [];

  constructor(options: TerminalManagerOptions) {
    this._options = options;
    this._interleaver = new OutputInterleaver();

    // Build internal DOM structure
    this._gridContainer = document.createElement('div');
    this._gridContainer.className = 'tm-grid-container';
    options.container.appendChild(this._gridContainer);

    this._interleaveContainer = document.createElement('div');
    this._interleaveContainer.className = 'tm-interleave-container';
    this._interleaveContainer.style.display = 'none';
    options.container.appendChild(this._interleaveContainer);

    this._setupInterleaveTerminal();
  }

  // --- Public API ---

  /** The output interleaver, exposed for configuration. */
  get interleaver(): OutputInterleaver {
    return this._interleaver;
  }

  /** Current view mode. */
  get viewMode(): ViewMode {
    return this._viewMode;
  }

  /** Number of managed instances. */
  get size(): number {
    return this._instances.size;
  }

  /** Get all managed instance info objects. */
  getInstances(): ManagedInstance[] {
    return Array.from(this._instances.values()).map(e => ({ ...e.info }));
  }

  /** Get a single instance's info. */
  getInstance(id: string): ManagedInstance | undefined {
    const entry = this._instances.get(id);
    return entry ? { ...entry.info } : undefined;
  }

  /**
   * Add and connect a terminal instance to a container endpoint.
   * Creates the xterm Terminal, attaches it to the DOM, and opens
   * a WebSocket to the container.
   */
  addInstance(endpoint: ContainerEndpoint): void {
    if (this._instances.has(endpoint.id)) {
      console.warn(`Instance ${endpoint.id} already exists`);
      return;
    }
    const max = this._options.maxInstances ?? 200;
    if (this._instances.size >= max) {
      throw new Error(`Maximum instance limit (${max}) reached`);
    }

    // Create terminal element
    const el = document.createElement('div');
    el.className = 'tm-instance';
    el.dataset.instanceId = endpoint.id;

    const labelEl = document.createElement('div');
    labelEl.className = 'tm-instance-label';
    labelEl.textContent = endpoint.label;
    el.appendChild(labelEl);

    const termEl = document.createElement('div');
    termEl.className = 'tm-instance-terminal';
    el.appendChild(termEl);

    const statusEl = document.createElement('div');
    statusEl.className = 'tm-instance-status';
    statusEl.textContent = 'connecting...';
    el.appendChild(statusEl);

    this._gridContainer.appendChild(el);

    // Create xterm instance
    const terminal = new this._options.TerminalCtor({
      fontSize: 10,
      scrollback: 1000,
      ...this._options.terminalOptions,
      theme: {
        background: '#1a1a2e',
        foreground: '#e0e0e0',
        ...(this._options.terminalOptions?.theme ?? {}),
      },
    });

    const fitAddon = new this._options.FitAddonCtor();
    terminal.loadAddon(fitAddon);
    terminal.open(termEl);

    const entry: TerminalEntry = {
      info: {
        endpoint,
        state: 'disconnected',
        lineCount: 0,
        lastActivity: Date.now(),
      },
      terminal,
      fitAddon,
      element: el,
      socket: null,
      partialLine: '',
    };

    this._instances.set(endpoint.id, entry);
    this._interleaver.registerInstance(endpoint.id, endpoint.label);

    // Click-to-focus behavior
    el.addEventListener('click', () => {
      this._focusedId = endpoint.id;
      this._emit('instance:focus', endpoint.id);
      terminal.focus();
    });

    // Connect WebSocket
    this._connect(entry);

    // Fit after layout settles
    requestAnimationFrame(() => {
      fitAddon.fit();
    });

    this._updateGridLayout();
    this._emit('instance:added', endpoint.id);
  }

  /**
   * Add multiple instances at once (e.g., a batch of 100 containers).
   * Connections are staggered to avoid overwhelming the network.
   */
  async addInstances(endpoints: ContainerEndpoint[], staggerMs = 50): Promise<void> {
    for (let i = 0; i < endpoints.length; i++) {
      this.addInstance(endpoints[i]);
      if (staggerMs > 0 && i < endpoints.length - 1) {
        await new Promise(r => setTimeout(r, staggerMs));
      }
    }
  }

  /** Remove and disconnect a terminal instance. */
  removeInstance(id: string): void {
    const entry = this._instances.get(id);
    if (!entry) return;

    this._disconnect(entry);
    entry.terminal.dispose();
    entry.element.remove();
    this._instances.delete(id);
    this._interleaver.unregisterInstance(id);

    if (this._focusedId === id) {
      this._focusedId = null;
    }

    this._updateGridLayout();
    this._emit('instance:removed', id);
  }

  /** Remove all instances. */
  removeAll(): void {
    for (const id of Array.from(this._instances.keys())) {
      this.removeInstance(id);
    }
  }

  /**
   * Send input to a specific instance.
   */
  sendInput(id: string, data: string): void {
    const entry = this._instances.get(id);
    if (!entry || !entry.socket || entry.socket.readyState !== WebSocket.OPEN) return;
    entry.socket.send(data);
  }

  /**
   * Broadcast input to ALL connected instances.
   * Useful for sending the same command to 100 Claude Code instances.
   */
  broadcastInput(data: string): void {
    for (const entry of this._instances.values()) {
      if (entry.socket && entry.socket.readyState === WebSocket.OPEN) {
        entry.socket.send(data);
      }
    }
  }

  /**
   * Send input to instances matching a filter (by tags or IDs).
   */
  sendInputToGroup(data: string, filter: { ids?: string[]; tags?: string[] }): void {
    for (const entry of this._instances.values()) {
      const ep = entry.info.endpoint;
      const matchId = filter.ids?.includes(ep.id);
      const matchTag = filter.tags?.some(t => ep.tags?.includes(t));
      if (matchId || matchTag) {
        if (entry.socket && entry.socket.readyState === WebSocket.OPEN) {
          entry.socket.send(data);
        }
      }
    }
  }

  /** Switch the view mode. */
  setViewMode(mode: ViewMode): void {
    this._viewMode = mode;

    switch (mode) {
      case 'grid':
        this._gridContainer.style.display = 'flex';
        this._interleaveContainer.style.display = 'none';
        this._showAllInstances();
        this._updateGridLayout();
        break;

      case 'focus':
        this._gridContainer.style.display = 'flex';
        this._interleaveContainer.style.display = 'none';
        this._showFocusedInstance();
        break;

      case 'interleave':
        this._gridContainer.style.display = 'none';
        this._interleaveContainer.style.display = 'block';
        this._fitInterleaveTerminal();
        break;
    }

    this._emit('viewmode:change', mode);
  }

  /** In focus mode, switch which instance is focused. */
  focusInstance(id: string): void {
    this._focusedId = id;
    if (this._viewMode === 'focus') {
      this._showFocusedInstance();
    }
    const entry = this._instances.get(id);
    if (entry) {
      entry.terminal.focus();
    }
    this._emit('instance:focus', id);
  }

  /** Get the currently selected instance index (for grid keyboard nav). */
  get selectedIndex(): number {
    return this._selectedIndex;
  }

  /** Get the ID of the currently selected instance. */
  getSelectedId(): string | null {
    return this._instanceOrder[this._selectedIndex] ?? null;
  }

  /** Number of columns in the current grid layout. */
  get gridColumns(): number {
    return this._gridColumns;
  }

  /**
   * Move the grid selection cursor by a delta.
   * Handles wrapping and 2D grid movement.
   */
  moveSelection(delta: number): void {
    const n = this._instanceOrder.length;
    if (n === 0) return;
    // Remove old highlight
    this._setSelectedHighlight(false);
    this._selectedIndex = ((this._selectedIndex + delta) % n + n) % n;
    this._setSelectedHighlight(true);
    this._scrollSelectedIntoView();
    this._emit('instance:select', this.getSelectedId());
  }

  /** Jump selection to a specific index. */
  selectIndex(index: number): void {
    const n = this._instanceOrder.length;
    if (n === 0) return;
    this._setSelectedHighlight(false);
    this._selectedIndex = ((index % n) + n) % n;
    this._setSelectedHighlight(true);
    this._scrollSelectedIntoView();
    this._emit('instance:select', this.getSelectedId());
  }

  /**
   * Open the currently selected instance in focus mode.
   * Enter from grid → focus pane for that instance.
   */
  openSelected(): void {
    const id = this.getSelectedId();
    if (!id) return;
    this._focusedId = id;
    this.setViewMode('focus');
  }

  /**
   * Return from focus mode back to grid, preserving the selection
   * cursor on the instance that was focused.
   */
  returnToGrid(): void {
    if (this._focusedId) {
      const idx = this._instanceOrder.indexOf(this._focusedId);
      if (idx >= 0) this._selectedIndex = idx;
    }
    this.setViewMode('grid');
    this._setSelectedHighlight(true);
    this._scrollSelectedIntoView();
  }

  /** Fit all visible terminals to their containers. */
  fitAll(): void {
    for (const entry of this._instances.values()) {
      if (entry.element.style.display !== 'none') {
        entry.fitAddon.fit();
      }
    }
    this._fitInterleaveTerminal();
  }

  /** Resize all terminals to specific dimensions. */
  resizeAll(cols: number, rows: number): void {
    for (const entry of this._instances.values()) {
      entry.terminal.resize(cols, rows);
    }
  }

  /** Subscribe to manager events. */
  on(event: string, callback: EventCallback): void {
    if (!this._events.has(event)) {
      this._events.set(event, []);
    }
    this._events.get(event)!.push(callback);
  }

  /** Unsubscribe from manager events. */
  off(event: string, callback: EventCallback): void {
    const cbs = this._events.get(event);
    if (cbs) {
      this._events.set(event, cbs.filter(cb => cb !== callback));
    }
  }

  /** Dispose the entire manager and all resources. */
  dispose(): void {
    this.removeAll();
    if (this._interleaverTerminal) {
      this._interleaverTerminal.dispose();
    }
    this._gridContainer.remove();
    this._interleaveContainer.remove();
  }

  // --- Private ---

  private _setupInterleaveTerminal(): void {
    this._interleaverElement = document.createElement('div');
    this._interleaverElement.className = 'tm-interleave-terminal';
    this._interleaveContainer.appendChild(this._interleaverElement);

    this._interleaverTerminal = new this._options.TerminalCtor({
      fontSize: 12,
      scrollback: 50000,
      disableStdin: true,
      ...this._options.terminalOptions,
      theme: {
        background: '#0d0d1a',
        foreground: '#e0e0e0',
        ...(this._options.terminalOptions?.theme ?? {}),
      },
    });

    this._interleaverFit = new this._options.FitAddonCtor();
    this._interleaverTerminal.loadAddon(this._interleaverFit);
    this._interleaverTerminal.open(this._interleaverElement);

    // Wire the interleaver to write into this terminal
    this._interleaver.onLine((formatted) => {
      this._interleaverTerminal?.write(formatted);
    });
  }

  private _fitInterleaveTerminal(): void {
    if (this._interleaverFit) {
      requestAnimationFrame(() => this._interleaverFit?.fit());
    }
  }

  private _connect(entry: TerminalEntry): void {
    const { endpoint } = entry.info;
    this._setState(entry, 'connecting');

    try {
      const socket = new WebSocket(endpoint.wsUrl);
      socket.binaryType = 'arraybuffer';
      entry.socket = socket;

      socket.onopen = () => {
        this._setState(entry, 'connected');
        this._emit('instance:connected', endpoint.id);
      };

      socket.onmessage = (ev) => {
        const data: string = typeof ev.data === 'string'
          ? ev.data
          : new TextDecoder().decode(ev.data);

        // Write to the individual terminal
        entry.terminal.write(data);
        entry.info.lastActivity = Date.now();
        entry.info.lineCount += (data.match(/\n/g) || []).length;

        // Feed into interleaver
        const chunk: OutputChunk = {
          instanceId: endpoint.id,
          data,
          timestamp: Date.now(),
        };
        this._interleaver.push(chunk);
        this._emit('instance:data', endpoint.id, data);
      };

      socket.onclose = () => {
        this._setState(entry, 'disconnected');
        this._emit('instance:disconnected', endpoint.id);
      };

      socket.onerror = () => {
        this._setState(entry, 'error');
        this._emit('instance:error', endpoint.id);
      };

      // Wire terminal input → socket
      entry.terminal.onData((data) => {
        if (socket.readyState === WebSocket.OPEN) {
          socket.send(data);
        }
      });
    } catch (err) {
      this._setState(entry, 'error');
      this._emit('instance:error', endpoint.id, err);
    }
  }

  private _disconnect(entry: TerminalEntry): void {
    if (entry.socket) {
      entry.socket.close();
      entry.socket = null;
    }
    this._setState(entry, 'disconnected');
  }

  private _setState(entry: TerminalEntry, state: InstanceState): void {
    entry.info.state = state;
    const statusEl = entry.element.querySelector('.tm-instance-status');
    if (statusEl) {
      statusEl.textContent = state;
      statusEl.className = `tm-instance-status tm-status-${state}`;
    }
  }

  private _showAllInstances(): void {
    for (const entry of this._instances.values()) {
      entry.element.style.display = '';
    }
    requestAnimationFrame(() => this.fitAll());
  }

  private _showFocusedInstance(): void {
    for (const [id, entry] of this._instances) {
      if (id === this._focusedId) {
        entry.element.style.display = '';
        entry.element.classList.add('tm-focused');
      } else {
        entry.element.style.display = 'none';
        entry.element.classList.remove('tm-focused');
      }
    }
    requestAnimationFrame(() => {
      const entry = this._focusedId ? this._instances.get(this._focusedId) : null;
      if (entry) {
        entry.fitAddon.fit();
        entry.terminal.focus();
      }
    });
  }

  /**
   * Compute optimal grid layout for N instances.
   * Uses CSS grid with computed columns based on instance count.
   */
  private _updateGridLayout(): void {
    const n = this._instances.size;
    if (n === 0) return;

    // Rebuild ordered list of IDs
    this._instanceOrder = Array.from(this._instances.keys());

    // Compute a reasonable number of columns
    let cols: number;
    if (n <= 4) cols = 2;
    else if (n <= 9) cols = 3;
    else if (n <= 16) cols = 4;
    else if (n <= 36) cols = 6;
    else if (n <= 64) cols = 8;
    else cols = 10;
    this._gridColumns = cols;

    this._gridContainer.style.display = 'flex';
    this._gridContainer.style.flexWrap = 'wrap';
    const pct = (100 / cols).toFixed(2);
    for (const entry of this._instances.values()) {
      entry.element.style.width = `${pct}%`;
      entry.element.style.height = `${(100 / Math.ceil(n / cols)).toFixed(2)}%`;
    }

    // Clamp selection and apply highlight
    if (this._selectedIndex >= n) this._selectedIndex = n - 1;
    this._setSelectedHighlight(true);

    requestAnimationFrame(() => this.fitAll());
  }

  private _setSelectedHighlight(on: boolean): void {
    const id = this._instanceOrder[this._selectedIndex];
    if (!id) return;
    const entry = this._instances.get(id);
    if (!entry) return;
    if (on) {
      entry.element.classList.add('tm-selected');
    } else {
      entry.element.classList.remove('tm-selected');
    }
  }

  private _scrollSelectedIntoView(): void {
    const id = this._instanceOrder[this._selectedIndex];
    if (!id) return;
    const entry = this._instances.get(id);
    if (!entry) return;
    entry.element.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }

  private _emit(event: string, ...args: any[]): void {
    const cbs = this._events.get(event);
    if (cbs) {
      for (const cb of cbs) {
        try { cb(...args); } catch (e) { console.error('Event handler error:', e); }
      }
    }
  }
}
