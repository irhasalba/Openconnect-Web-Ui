import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';
import { resolveRuntimeDir } from './wireguard';

export interface SingleInstanceHandle {
  isPrimary: boolean;
  socketPath: string;
  close: () => Promise<void>;
}

const DEFAULT_TIMEOUT_MS = 500;
const SOCKET_FILENAME = 'app.sock';

/**
 * Resolves the Unix domain socket path used for single-instance locking.
 */
export function resolveSocketPath(runtimeDir?: string): string {
  const dir = runtimeDir || resolveRuntimeDir();
  return path.join(dir, SOCKET_FILENAME);
}

function unlinkIfExists(filePath: string): void {
  try {
    fs.unlinkSync(filePath);
  } catch (err: any) {
    if (err?.code !== 'ENOENT') {
      throw err;
    }
  }
}

function ensureSocketDir(socketPath: string): void {
  const dir = path.dirname(socketPath);
  const dirExisted = fs.existsSync(dir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Force 0700 for newly created directories (umask) and our runtime dir, without altering unrelated existing dirs like /tmp
  if (!dirExisted || dir === resolveRuntimeDir()) {
    fs.chmodSync(dir, 0o700);
  }
}

function tryNotifyExistingPrimary(socketPath: string, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    let connected = false;
    let buffer = '';

    const client = net.createConnection(socketPath);

    const finish = (notified: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      client.removeAllListeners();
      client.on('error', () => {});
      client.destroy();
      resolve(notified);
    };

    const timer = setTimeout(() => {
      finish(connected);
    }, timeoutMs);

    client.on('connect', () => {
      connected = true;
      client.write('show\n');
    });

    client.on('data', (chunk) => {
      buffer += chunk.toString('utf-8');
      if (buffer.includes('ok')) {
        finish(true);
      }
    });

    client.on('end', () => finish(connected));
    client.on('close', () => finish(connected));
    client.on('error', () => finish(connected));
  });
}

function handleClientSocket(socket: net.Socket, onShow: () => void, activeSockets: Set<net.Socket>): void {
  activeSockets.add(socket);
  socket.on('close', () => {
    activeSockets.delete(socket);
  });
  socket.on('error', () => {});

  let buffer = '';
  let handled = false;
  socket.on('data', (chunk) => {
    if (handled) return;
    buffer += chunk.toString('utf-8');
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      if (line.trim() === 'show') {
        handled = true;
        try {
          onShow();
        } catch {
          // Ignore UI callback errors so IPC handshake still completes cleanly
        }
        socket.end('ok\n');
        return;
      }
    }
  });
}

function bindPrimaryServer(socketPath: string, onShow: () => void): Promise<SingleInstanceHandle> {
  return new Promise((resolve, reject) => {
    const activeSockets = new Set<net.Socket>();
    const server = net.createServer((socket) => {
      handleClientSocket(socket, onShow, activeSockets);
    });

    let listening = false;
    const onStartupError = (err: Error) => {
      if (!listening) {
        reject(err);
      }
    };
    server.on('error', onStartupError);

    server.listen(socketPath, () => {
      listening = true;
      server.removeListener('error', onStartupError);
      server.on('error', () => {});

      try {
        fs.chmodSync(socketPath, 0o600);
      } catch (err) {
        server.close(() => {
          unlinkIfExists(socketPath);
          reject(err);
        });
        return;
      }

      let closePromise: Promise<void> | null = null;
      resolve({
        isPrimary: true,
        socketPath,
        close: () => {
          if (!closePromise) {
            closePromise = new Promise<void>((res) => {
              for (const sock of activeSockets) {
                sock.destroy();
              }
              server.close(() => {
                unlinkIfExists(socketPath);
                res();
              });
            });
          }
          return closePromise;
        },
      });
    });
  });
}

/**
 * Acquires the single-instance Unix socket lock, or notifies the running primary
 * instance with `"show"` and returns `{ isPrimary: false }`.
 */
export async function acquireSingleInstance(options: {
  onShow: () => void;
  socketPath?: string;
  timeoutMs?: number;
}): Promise<SingleInstanceHandle> {
  const socketPath = options.socketPath || resolveSocketPath();
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  ensureSocketDir(socketPath);

  const notified = await tryNotifyExistingPrimary(socketPath, timeoutMs);
  if (notified) {
    return {
      isPrimary: false,
      socketPath,
      close: async () => {},
    };
  }

  unlinkIfExists(socketPath);
  return bindPrimaryServer(socketPath, options.onShow);
}
