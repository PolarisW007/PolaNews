import Redis from 'ioredis';
import net from 'node:net';
import { randomBytes } from 'node:crypto';

export const REDIS_URL = process.env.REDIS_URL || 'redis://localhost:6379';

/** 测试自用的客户端：快速失败，避免 Redis 不可用时用例挂住。 */
export function createTestClient(url: string = REDIS_URL): Redis {
  const client = new Redis(url, {
    lazyConnect: true,
    connectTimeout: 5_000,
    maxRetriesPerRequest: 2,
  });
  client.on('error', () => {
    /* 失败由命令的 rejection 报告，这里只避免 ioredis 的未处理错误日志刷屏 */
  });
  return client;
}

/** 每个测试文件独立的 key 前缀，清理时只删自己的 key，不碰本地 Redis 里的其它数据。 */
export function uniquePrefix(): string {
  return `polanews:test:catalog:${process.pid}:${randomBytes(4).toString('hex')}:`;
}

export async function deleteKeysWithPrefix(client: Redis, prefix: string): Promise<number> {
  let cursor = '0';
  let deleted = 0;
  do {
    const [next, keys] = await client.scan(cursor, 'MATCH', `${prefix}*`, 'COUNT', 200);
    cursor = next;
    if (keys.length > 0) {
      deleted += await client.del(...keys);
    }
  } while (cursor !== '0');
  return deleted;
}

/** 先占用再释放一个端口，得到一个几乎肯定拒绝连接的端口。 */
export async function getClosedPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      probe.close(() => (port ? resolve(port) : reject(new Error('no port'))));
    });
  });
}

export interface TcpProxy {
  listen(port: number): Promise<void>;
  close(): Promise<void>;
  readonly listening: boolean;
}

/**
 * 指向真实 Redis 的 TCP 代理：用于模拟"Redis 宕机后恢复"。
 * close() 会断开所有连接并停止监听（后续连接被拒绝），listen() 再次恢复。
 */
export function createTcpProxy(target: { host: string; port: number }): TcpProxy {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((downstream) => {
    const upstream = net.connect(target.port, target.host);
    sockets.add(downstream);
    sockets.add(upstream);
    downstream.pipe(upstream).pipe(downstream);
    const cleanup = () => {
      sockets.delete(downstream);
      sockets.delete(upstream);
      downstream.destroy();
      upstream.destroy();
    };
    downstream.on('error', cleanup);
    upstream.on('error', cleanup);
    downstream.on('close', cleanup);
    upstream.on('close', cleanup);
  });
  return {
    listen(port) {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => {
          server.off('error', reject);
          resolve();
        });
      });
    },
    close() {
      return new Promise((resolve) => {
        for (const socket of sockets) socket.destroy();
        if (server.listening) {
          server.close(() => resolve());
        } else {
          resolve();
        }
      });
    },
    get listening() {
      return server.listening;
    },
  };
}

/** 解析 REDIS_URL 里的连接信息（用户名/密码/db），代理场景下客户端需要原样带上。 */
export function parseRedisUrl(url: string): { host: string; port: number; username?: string; password?: string; db?: number } {
  const parsed = new URL(url);
  const db = parsed.pathname && parsed.pathname !== '/' ? Number(parsed.pathname.slice(1)) : undefined;
  return {
    host: parsed.hostname || 'localhost',
    port: Number(parsed.port || 6379),
    username: parsed.username || undefined,
    password: parsed.password || undefined,
    db: Number.isInteger(db) ? db : undefined,
  };
}
