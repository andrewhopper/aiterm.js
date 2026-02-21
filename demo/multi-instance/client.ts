/**
 * Multi-instance terminal demo client.
 *
 * Fetches the list of container instances from the server, creates a
 * TerminalManager, and provides a control panel for:
 * - Switching view modes (grid / focus / interleave)
 * - Broadcasting commands to all instances
 * - Filtering the interleaved output
 * - Navigating between instances in focus mode
 */

import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { TerminalManager, type ViewMode } from './terminal-manager';
import type { ContainerEndpoint, InterleaveMode } from './types';

let manager: TerminalManager;
let allEndpoints: ContainerEndpoint[] = [];

async function main(): Promise<void> {
  const container = document.getElementById('terminal-container')!;

  manager = new TerminalManager({
    container,
    TerminalCtor: Terminal as any,
    FitAddonCtor: FitAddon as any,
    terminalOptions: {
      fontSize: 9,
      scrollback: 500,
    },
  });

  // Expose for debugging
  (window as any).manager = manager;

  // --- Fetch instances from server ---
  const endpoints = await fetchInstances();
  allEndpoints = endpoints;

  updateStatus(`Connecting to ${endpoints.length} instances...`);

  // Connect all instances (staggered to avoid hammering)
  await manager.addInstances(endpoints, 30);

  updateStatus(`${endpoints.length} instances connected`);

  // --- Wire up controls ---
  setupViewModeControls();
  setupBroadcastInput();
  setupInterleaveControls();
  setupInstanceNavigator();
  setupResizeHandler();

  // --- Event listeners ---
  manager.on('instance:connected', (id: string) => {
    updateInstanceCount();
  });
  manager.on('instance:disconnected', (id: string) => {
    updateInstanceCount();
  });
  manager.on('instance:error', (id: string) => {
    console.warn(`Instance ${id} error`);
    updateInstanceCount();
  });
}

async function fetchInstances(): Promise<ContainerEndpoint[]> {
  try {
    const res = await fetch('/api/instances');
    return await res.json();
  } catch (err) {
    console.error('Failed to fetch instances:', err);
    updateStatus('Error: Could not fetch instances from server');
    return [];
  }
}

// --- Control panel wiring ---

/** Sync the view mode button highlight and mode-specific control panels. */
function activateViewButton(mode: ViewMode): void {
  const buttons = document.querySelectorAll<HTMLButtonElement>('.view-mode-btn');
  buttons.forEach(b => b.classList.toggle('active', b.dataset.mode === mode));
  document.getElementById('interleave-controls')!.style.display =
    mode === 'interleave' ? 'flex' : 'none';
  document.getElementById('focus-controls')!.style.display =
    mode === 'focus' ? 'flex' : 'none';
}

function setupViewModeControls(): void {
  const buttons = document.querySelectorAll<HTMLButtonElement>('.view-mode-btn');
  buttons.forEach(btn => {
    btn.addEventListener('click', () => {
      const mode = btn.dataset.mode as ViewMode;
      manager.setViewMode(mode);
      activateViewButton(mode);
    });
  });
}

function setupBroadcastInput(): void {
  const input = document.getElementById('broadcast-input') as HTMLInputElement;
  const sendBtn = document.getElementById('broadcast-send') as HTMLButtonElement;

  function broadcast(): void {
    const cmd = input.value;
    if (!cmd) return;
    // Send the command + enter to all instances
    manager.broadcastInput(cmd + '\r');
    input.value = '';
  }

  sendBtn.addEventListener('click', broadcast);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') broadcast();
  });
}

function setupInterleaveControls(): void {
  const modeSelect = document.getElementById('interleave-mode') as HTMLSelectElement;
  const labelsCheck = document.getElementById('interleave-labels') as HTMLInputElement;
  const colorCheck = document.getElementById('interleave-colors') as HTMLInputElement;
  const linesInput = document.getElementById('interleave-lines') as HTMLInputElement;
  const filterInput = document.getElementById('interleave-filter') as HTMLInputElement;

  function updateConfig(): void {
    const mode = modeSelect.value as InterleaveMode;
    const filterText = filterInput.value.trim();
    const filterIds = filterText
      ? filterText.split(',').map(s => s.trim()).filter(Boolean)
      : undefined;

    manager.interleaver.setConfig({
      mode,
      showLabels: labelsCheck.checked,
      colorize: colorCheck.checked,
      linesPerRotation: parseInt(linesInput.value) || 5,
      filterIds: mode === 'filtered' ? filterIds : undefined,
    });
  }

  modeSelect.addEventListener('change', updateConfig);
  labelsCheck.addEventListener('change', updateConfig);
  colorCheck.addEventListener('change', updateConfig);
  linesInput.addEventListener('change', updateConfig);
  filterInput.addEventListener('input', updateConfig);
}

function setupInstanceNavigator(): void {
  const prevBtn = document.getElementById('focus-prev') as HTMLButtonElement;
  const nextBtn = document.getElementById('focus-next') as HTMLButtonElement;
  const focusLabel = document.getElementById('focus-label')!;

  function updateFocusLabel(): void {
    const id = manager.getSelectedId();
    if (!id) return;
    const ep = allEndpoints.find(e => e.id === id);
    if (!ep) return;
    focusLabel.textContent = `${ep.label} (${manager.selectedIndex + 1}/${allEndpoints.length})`;
  }

  prevBtn.addEventListener('click', () => {
    manager.moveSelection(-1);
    manager.openSelected();
    updateFocusLabel();
  });
  nextBtn.addEventListener('click', () => {
    manager.moveSelection(1);
    manager.openSelected();
    updateFocusLabel();
  });

  // Update label whenever focus changes
  manager.on('instance:select', updateFocusLabel);

  /**
   * Keyboard navigation:
   *
   * Grid mode:
   *   Arrow keys  - move selection cursor (2D grid-aware)
   *   Enter       - open selected instance in focus mode
   *
   * Focus mode:
   *   Left/Right  - prev/next instance (stays in focus mode)
   *   Escape      - return to grid view
   */
  document.addEventListener('keydown', (e) => {
    // Don't capture when typing in an input
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;

    const mode = manager.viewMode;

    if (mode === 'grid') {
      const cols = manager.gridColumns;
      switch (e.key) {
        case 'ArrowUp':
          e.preventDefault();
          manager.moveSelection(-cols);
          break;
        case 'ArrowDown':
          e.preventDefault();
          manager.moveSelection(cols);
          break;
        case 'ArrowLeft':
          e.preventDefault();
          manager.moveSelection(-1);
          break;
        case 'ArrowRight':
          e.preventDefault();
          manager.moveSelection(1);
          break;
        case 'Enter':
          e.preventDefault();
          manager.openSelected();
          updateFocusLabel();
          // Activate the focus view button in the control bar
          activateViewButton('focus');
          break;
      }
    } else if (mode === 'focus') {
      switch (e.key) {
        case 'ArrowLeft':
          e.preventDefault();
          manager.moveSelection(-1);
          manager.openSelected();
          updateFocusLabel();
          break;
        case 'ArrowRight':
          e.preventDefault();
          manager.moveSelection(1);
          manager.openSelected();
          updateFocusLabel();
          break;
        case 'Escape':
          e.preventDefault();
          manager.returnToGrid();
          updateFocusLabel();
          activateViewButton('grid');
          break;
      }
    } else if (mode === 'interleave') {
      if (e.key === 'Escape') {
        e.preventDefault();
        manager.setViewMode('grid');
        activateViewButton('grid');
      }
    }
  });
}

function setupResizeHandler(): void {
  let resizeTimeout: ReturnType<typeof setTimeout>;
  const observer = new ResizeObserver(() => {
    clearTimeout(resizeTimeout);
    resizeTimeout = setTimeout(() => manager.fitAll(), 100);
  });
  observer.observe(document.getElementById('terminal-container')!);
}

function updateStatus(text: string): void {
  const el = document.getElementById('status');
  if (el) el.textContent = text;
}

function updateInstanceCount(): void {
  const instances = manager.getInstances();
  const connected = instances.filter(i => i.state === 'connected').length;
  updateStatus(`${connected}/${instances.length} connected`);
}

// Boot
document.addEventListener('DOMContentLoaded', main);
