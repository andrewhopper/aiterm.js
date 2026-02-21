/**
 * OutputInterleaver - merges output from N terminal instances into a single
 * unified stream. Supports chronological, round-robin, and filtered modes.
 *
 * This is the core of the "interleave outputs" feature: each container's
 * stdout/stderr flows in via `push()`, and the interleaver writes a
 * combined, labeled stream to a single xterm.js Terminal.
 */

import type { InterleaveConfig, OutputChunk } from './types';

/** ANSI 256-color palette for instance labels (distinct, readable on dark bg). */
const INSTANCE_COLORS = [
  '\x1b[38;5;117m', // light blue
  '\x1b[38;5;114m', // light green
  '\x1b[38;5;217m', // light red/pink
  '\x1b[38;5;229m', // light yellow
  '\x1b[38;5;183m', // light purple
  '\x1b[38;5;159m', // light cyan
  '\x1b[38;5;216m', // light orange
  '\x1b[38;5;151m', // sage
  '\x1b[38;5;174m', // rose
  '\x1b[38;5;146m', // lavender
  '\x1b[38;5;179m', // gold
  '\x1b[38;5;116m', // teal
  '\x1b[38;5;210m', // salmon
  '\x1b[38;5;149m', // lime
  '\x1b[38;5;189m', // periwinkle
  '\x1b[38;5;223m', // peach
];
const RESET = '\x1b[0m';
const DIM = '\x1b[2m';

export type InterleavedLineCallback = (formatted: string) => void;

export class OutputInterleaver {
  private _config: InterleaveConfig;
  private _buffer: OutputChunk[] = [];
  private _instanceLabels: Map<string, string> = new Map();
  private _instanceColorIndex: Map<string, number> = new Map();
  private _colorCounter = 0;
  private _roundRobinIndex = 0;
  private _roundRobinOrder: string[] = [];
  private _roundRobinLineCounts: Map<string, number> = new Map();
  private _pendingLines: Map<string, string[]> = new Map();
  private _onLine: InterleavedLineCallback | null = null;
  private _maxBufferSize = 10000;
  private _paused = false;

  constructor(config?: Partial<InterleaveConfig>) {
    this._config = {
      mode: 'chronological',
      linesPerRotation: 5,
      showLabels: true,
      colorize: true,
      ...config,
    };
  }

  /** Register a callback that receives each formatted interleaved line. */
  onLine(cb: InterleavedLineCallback): void {
    this._onLine = cb;
  }

  /** Register an instance so we can assign it a color and label. */
  registerInstance(id: string, label: string): void {
    this._instanceLabels.set(id, label);
    if (!this._instanceColorIndex.has(id)) {
      this._instanceColorIndex.set(id, this._colorCounter++);
    }
    if (!this._roundRobinOrder.includes(id)) {
      this._roundRobinOrder.push(id);
    }
    if (!this._pendingLines.has(id)) {
      this._pendingLines.set(id, []);
    }
  }

  /** Remove an instance from tracking. */
  unregisterInstance(id: string): void {
    this._instanceLabels.delete(id);
    this._instanceColorIndex.delete(id);
    this._roundRobinOrder = this._roundRobinOrder.filter(i => i !== id);
    this._pendingLines.delete(id);
    this._roundRobinLineCounts.delete(id);
  }

  /** Push a chunk of output data from an instance. */
  push(chunk: OutputChunk): void {
    // Store in buffer
    this._buffer.push(chunk);
    if (this._buffer.length > this._maxBufferSize) {
      this._buffer.splice(0, this._buffer.length - this._maxBufferSize);
    }

    if (this._paused) {
      return;
    }

    switch (this._config.mode) {
      case 'chronological':
        this._emitChronological(chunk);
        break;
      case 'round-robin':
        this._bufferForRoundRobin(chunk);
        break;
      case 'filtered':
        this._emitFiltered(chunk);
        break;
    }
  }

  /** Update interleave configuration on the fly. */
  setConfig(config: Partial<InterleaveConfig>): void {
    this._config = { ...this._config, ...config };
    // Reset round-robin state on mode change
    if (config.mode) {
      this._roundRobinIndex = 0;
      this._roundRobinLineCounts.clear();
      this._pendingLines.forEach((_, k) => this._pendingLines.set(k, []));
    }
  }

  getConfig(): InterleaveConfig {
    return { ...this._config };
  }

  /** Pause output processing (data still buffered). */
  pause(): void {
    this._paused = true;
  }

  /** Resume output processing. */
  resume(): void {
    this._paused = false;
  }

  /** Get the full buffered history. */
  getBuffer(): OutputChunk[] {
    return [...this._buffer];
  }

  /** Clear the buffer. */
  clearBuffer(): void {
    this._buffer = [];
    this._pendingLines.forEach((_, k) => this._pendingLines.set(k, []));
  }

  // --- Private ---

  private _emitChronological(chunk: OutputChunk): void {
    const lines = chunk.data.split('\n');
    for (const line of lines) {
      if (line.length === 0) continue;
      this._emit(chunk.instanceId, line);
    }
  }

  private _bufferForRoundRobin(chunk: OutputChunk): void {
    // Accumulate lines per instance
    const lines = chunk.data.split('\n').filter(l => l.length > 0);
    const pending = this._pendingLines.get(chunk.instanceId);
    if (pending) {
      pending.push(...lines);
    }
    this._drainRoundRobin();
  }

  private _drainRoundRobin(): void {
    const linesPerRotation = this._config.linesPerRotation ?? 5;
    let emitted = true;

    // Keep draining as long as we can emit from the current instance
    while (emitted) {
      emitted = false;
      if (this._roundRobinOrder.length === 0) break;

      const currentId = this._roundRobinOrder[this._roundRobinIndex % this._roundRobinOrder.length];
      const pending = this._pendingLines.get(currentId);
      if (!pending || pending.length === 0) {
        // Move to next instance if current has nothing
        this._roundRobinIndex = (this._roundRobinIndex + 1) % this._roundRobinOrder.length;
        break;
      }

      const count = this._roundRobinLineCounts.get(currentId) ?? 0;
      const remaining = linesPerRotation - count;

      if (remaining > 0) {
        const toEmit = pending.splice(0, remaining);
        for (const line of toEmit) {
          this._emit(currentId, line);
        }
        this._roundRobinLineCounts.set(currentId, count + toEmit.length);
        emitted = toEmit.length > 0;
      }

      // Rotation done for this instance
      if ((this._roundRobinLineCounts.get(currentId) ?? 0) >= linesPerRotation) {
        this._roundRobinLineCounts.set(currentId, 0);
        this._roundRobinIndex = (this._roundRobinIndex + 1) % this._roundRobinOrder.length;
      }
    }
  }

  private _emitFiltered(chunk: OutputChunk): void {
    const filterIds = this._config.filterIds;
    if (filterIds && !filterIds.includes(chunk.instanceId)) {
      return;
    }
    this._emitChronological(chunk);
  }

  private _emit(instanceId: string, line: string): void {
    if (!this._onLine) return;

    const label = this._instanceLabels.get(instanceId) ?? instanceId;
    const colorIdx = this._instanceColorIndex.get(instanceId) ?? 0;
    const color = INSTANCE_COLORS[colorIdx % INSTANCE_COLORS.length];

    let formatted: string;
    if (this._config.showLabels) {
      const paddedLabel = label.padEnd(12);
      if (this._config.colorize) {
        formatted = `${color}${DIM}[${paddedLabel}]${RESET} ${line}\r\n`;
      } else {
        formatted = `[${paddedLabel}] ${line}\r\n`;
      }
    } else {
      formatted = `${line}\r\n`;
    }

    this._onLine(formatted);
  }
}
