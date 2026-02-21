/**
 * Shared types for the multi-instance terminal controller.
 *
 * Manages 100+ xterm.js instances, each connected to a container
 * running Claude Code, Codex, or any other CLI tool.
 */

/** Describes a single container endpoint that hosts a terminal session. */
export interface ContainerEndpoint {
  /** Unique identifier for this container instance. */
  id: string;
  /** Human-readable label (e.g., "claude-07", "codex-42"). */
  label: string;
  /** WebSocket URL to connect to the container's terminal. */
  wsUrl: string;
  /** Optional tags for filtering/grouping (e.g., ["claude", "batch-1"]). */
  tags?: string[];
}

/** Lifecycle state of a managed terminal instance. */
export type InstanceState = 'disconnected' | 'connecting' | 'connected' | 'error';

/** Runtime info tracked per managed terminal. */
export interface ManagedInstance {
  endpoint: ContainerEndpoint;
  state: InstanceState;
  /** Accumulated line count from this instance (for interleaving stats). */
  lineCount: number;
  /** Timestamp of last received data. */
  lastActivity: number;
}

/**
 * A single chunk of output captured from one instance,
 * used by the interleaving system.
 */
export interface OutputChunk {
  /** Which instance produced this output. */
  instanceId: string;
  /** The raw terminal data. */
  data: string;
  /** When the chunk was received. */
  timestamp: number;
}

/** How to display the interleaved output stream. */
export type InterleaveMode =
  /** Chronological merge of all outputs, prefixed with instance labels. */
  | 'chronological'
  /** Round-robin: cycle through instances, showing N lines from each. */
  | 'round-robin'
  /** Only show output from instances matching a filter. */
  | 'filtered';

/** Configuration for the output interleaver. */
export interface InterleaveConfig {
  mode: InterleaveMode;
  /** For round-robin: how many lines per instance before rotating. */
  linesPerRotation?: number;
  /** For filtered: only show these instance IDs. */
  filterIds?: string[];
  /** Show instance label prefix on each line. */
  showLabels?: boolean;
  /** Use distinct colors per instance. */
  colorize?: boolean;
}

/** Events emitted by the TerminalManager. */
export interface TerminalManagerEvents {
  'instance:connected': (id: string) => void;
  'instance:disconnected': (id: string) => void;
  'instance:error': (id: string, error: Error) => void;
  'instance:data': (id: string, data: string) => void;
  'interleave:chunk': (chunk: OutputChunk) => void;
}

/**
 * Wire protocol messages between the multi-instance server and client.
 * The server acts as a WebSocket proxy/multiplexer to the container endpoints.
 */
export type ServerMessage =
  | { type: 'instance:data'; id: string; data: string }
  | { type: 'instance:state'; id: string; state: InstanceState }
  | { type: 'instance:list'; instances: ContainerEndpoint[] }
  | { type: 'error'; message: string };

export type ClientMessage =
  | { type: 'input'; id: string; data: string }
  | { type: 'input:broadcast'; data: string }
  | { type: 'resize'; id: string; cols: number; rows: number }
  | { type: 'resize:all'; cols: number; rows: number }
  | { type: 'connect'; endpoint: ContainerEndpoint }
  | { type: 'disconnect'; id: string }
  | { type: 'list' };
