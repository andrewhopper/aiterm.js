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

function setupViewModeControls(): void {
  const buttons = document.querySelectorAll<HTMLButtonElement>('.view-mode-btn');
  buttons.forEach(btn => {
    btn.addEventListener('click', () => {
      const mode = btn.dataset.mode as ViewMode;
      manager.setViewMode(mode);
      buttons.forEach(b => b.classList.remove('active'));
      btn.classList.add('active');

      // Show/hide mode-specific controls
      document.getElementById('interleave-controls')!.style.display =
        mode === 'interleave' ? 'flex' : 'none';
      document.getElementById('focus-controls')!.style.display =
        mode === 'focus' ? 'flex' : 'none';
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
  const label = document.getElementById('focus-label')!;
  let focusIndex = 0;

  function updateFocus(): void {
    if (allEndpoints.length === 0) return;
    focusIndex = ((focusIndex % allEndpoints.length) + allEndpoints.length) % allEndpoints.length;
    const ep = allEndpoints[focusIndex];
    manager.focusInstance(ep.id);
    label.textContent = `${ep.label} (${focusIndex + 1}/${allEndpoints.length})`;
  }

  prevBtn.addEventListener('click', () => { focusIndex--; updateFocus(); });
  nextBtn.addEventListener('click', () => { focusIndex++; updateFocus(); });

  // Keyboard shortcuts: left/right arrows when in focus mode
  document.addEventListener('keydown', (e) => {
    if (manager.viewMode !== 'focus') return;
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
    if (e.key === 'ArrowLeft') { focusIndex--; updateFocus(); }
    if (e.key === 'ArrowRight') { focusIndex++; updateFocus(); }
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
