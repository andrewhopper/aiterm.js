/**
 * Multi-instance terminal server.
 *
 * Two modes:
 * 1. **Proxy mode**: Client provides WebSocket URLs to containers; the server
 *    is not involved in the data path — the browser connects directly.
 * 2. **Local demo mode**: Spawns N local pty processes (simulating containers)
 *    and exposes each via its own WebSocket endpoint. This lets you test the
 *    multi-instance UI without actual containers.
 *
 * Usage:
 *   npx ts-node demo/multi-instance/server.ts [--instances N] [--port P]
 */

import express from 'express';
import expressWs from 'express-ws';
import * as os from 'os';
import * as pty from 'node-pty';
import * as path from 'path';
import type { IPty } from 'node-pty';

interface IDisposable {
  dispose(): void;
}

const USE_BINARY = os.platform() !== 'win32';

interface LocalInstance {
  id: string;
  label: string;
  pty: IPty;
  pid: number;
}

function startMultiInstanceServer(): void {
  const args = process.argv.slice(2);
  const instanceCount = parseInt(getArg(args, '--instances') ?? '10');
  const port = parseInt(getArg(args, '--port') ?? '3001');

  const app = express();
  const appWs = expressWs(app).app;

  const demoRoot = path.join(__dirname, '..');
  const multiRoot = __dirname;
  const projectRoot = path.join(demoRoot, '..');

  const instances: Map<string, LocalInstance> = new Map();
  const unsentOutput: Map<string, string> = new Map();
  const tempDisposables: Map<string, IDisposable> = new Map();

  // --- Static files ---
  app.use('/xterm.css', express.static(path.join(projectRoot, 'css/xterm.css')));
  app.use('/dist', express.static(path.join(demoRoot, 'dist')));
  app.use('/fonts', express.static(path.join(demoRoot, 'fonts')));
  app.get('/logo.png', (_req, res) => res.sendFile(path.join(demoRoot, 'logo.png')));

  app.get('/', (_req, res) => {
    res.sendFile(path.join(multiRoot, 'index.html'));
  });

  app.get('/multi-instance.css', (_req, res) => {
    res.sendFile(path.join(multiRoot, 'multi-instance.css'));
  });

  // --- List available instances ---
  app.get('/api/instances', (_req, res) => {
    const protocol = 'ws://';
    const host = `127.0.0.1:${port}`;
    const list = Array.from(instances.values()).map(inst => ({
      id: inst.id,
      label: inst.label,
      wsUrl: `${protocol}${host}/terminals/${inst.id}`,
      tags: [inst.id.startsWith('claude') ? 'claude' : 'codex'],
    }));
    res.json(list);
  });

  // --- Create a new instance on demand ---
  app.post('/api/instances', express.json(), (req, res) => {
    const { id, label, command, args: cmdArgs } = req.body;
    const inst = spawnInstance(id ?? `inst-${instances.size}`, label ?? id, command, cmdArgs);
    const protocol = 'ws://';
    const host = `127.0.0.1:${port}`;
    res.json({
      id: inst.id,
      label: inst.label,
      wsUrl: `${protocol}${host}/terminals/${inst.id}`,
    });
  });

  // --- WebSocket endpoint per instance ---
  appWs.ws('/terminals/:id', (ws, req) => {
    const id = req.params.id;
    const inst = instances.get(id);
    if (!inst) {
      ws.close(4004, `Instance ${id} not found`);
      return;
    }

    console.log(`WebSocket connected to instance ${id} (pid ${inst.pid})`);

    // Flush buffered output
    const td = tempDisposables.get(id);
    if (td) {
      td.dispose();
      tempDisposables.delete(id);
    }
    const buffered = unsentOutput.get(id) ?? '';
    if (buffered) {
      ws.send(buffered);
      unsentOutput.delete(id);
    }

    // Buffered send
    const send = USE_BINARY
      ? bufferBinary(ws, 3, 262144)
      : bufferString(ws, 3, 262144);

    inst.pty.onData((data) => {
      try {
        send(data as string & Buffer);
      } catch {
        // Socket not open
      }
    });

    ws.on('message', (msg) => {
      inst.pty.write(msg.toString());
    });

    ws.on('close', () => {
      console.log(`WebSocket closed for instance ${id}`);
    });
  });

  // --- Spawn initial instances for demo ---
  console.log(`Spawning ${instanceCount} local terminal instances...`);
  for (let i = 0; i < instanceCount; i++) {
    const type = i % 2 === 0 ? 'claude' : 'codex';
    const id = `${type}-${String(i).padStart(3, '0')}`;
    spawnInstance(id, id);
  }

  function spawnInstance(
    id: string,
    label: string,
    command?: string,
    cmdArgs?: string[]
  ): LocalInstance {
    const env: Record<string, string> = {};
    for (const k of Object.keys(process.env)) {
      const v = process.env[k];
      if (v) env[k] = v;
    }
    env['COLORTERM'] = 'truecolor';
    env['TERM'] = 'xterm-256color';
    env['INSTANCE_ID'] = id;

    const isWindows = process.platform === 'win32';
    const shell = command ?? (isWindows ? 'powershell.exe' : 'bash');
    const shellArgs = cmdArgs ?? [];

    const term = pty.spawn(shell, shellArgs, {
      name: 'xterm-256color',
      cols: 80,
      rows: 24,
      cwd: isWindows ? undefined : env.PWD,
      env,
      encoding: USE_BINARY ? null : 'utf8',
    });

    const inst: LocalInstance = { id, label, pty: term, pid: term.pid };
    instances.set(id, inst);

    // Buffer output until WebSocket connects
    unsentOutput.set(id, '');
    tempDisposables.set(id, term.onData((data) => {
      const current = unsentOutput.get(id) ?? '';
      unsentOutput.set(id, current + data);
    }));

    console.log(`  Spawned instance ${id} (pid ${term.pid})`);
    return inst;
  }

  // --- Cleanup on exit ---
  process.on('SIGINT', () => {
    console.log('\nShutting down instances...');
    for (const inst of instances.values()) {
      inst.pty.kill();
    }
    process.exit(0);
  });

  const host = os.platform() === 'win32' ? '127.0.0.1' : '0.0.0.0';
  console.log(`\nMulti-instance server listening at http://127.0.0.1:${port}`);
  console.log(`  ${instances.size} instances ready`);
  console.log(`  View at: http://127.0.0.1:${port}/\n`);
  app.listen(port, host, 0);
}

// --- Helpers ---

function getArg(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined;
}

function bufferString(ws: any, timeout: number, maxSize: number) {
  let s = '';
  let sender: ReturnType<typeof setTimeout> | null = null;
  return (data: string) => {
    s += data;
    if (s.length > maxSize) {
      ws.send(s);
      s = '';
      if (sender) { clearTimeout(sender); sender = null; }
    } else if (!sender) {
      sender = setTimeout(() => {
        ws.send(s);
        s = '';
        sender = null;
      }, timeout);
    }
  };
}

function bufferBinary(ws: any, timeout: number, maxSize: number) {
  const chunks: Buffer[] = [];
  let length = 0;
  let sender: ReturnType<typeof setTimeout> | null = null;
  return (data: Buffer) => {
    chunks.push(data);
    length += data.length;
    if (length > maxSize) {
      ws.send(Buffer.concat(chunks));
      chunks.length = 0;
      length = 0;
      if (sender) { clearTimeout(sender); sender = null; }
    } else if (!sender) {
      sender = setTimeout(() => {
        ws.send(Buffer.concat(chunks));
        chunks.length = 0;
        length = 0;
        sender = null;
      }, timeout);
    }
  };
}

startMultiInstanceServer();

export default startMultiInstanceServer;
