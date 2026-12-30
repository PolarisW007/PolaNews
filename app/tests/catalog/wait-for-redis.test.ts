import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { maskRedisUrl } from '../../scripts/redis-url.mjs';
import { createTcpProxy, parseRedisUrl, REDIS_URL } from '../helpers/redis';

const execFileAsync = promisify(execFile);
const SCRIPT = fileURLToPath(new URL('../../scripts/wait-for-redis.mjs', import.meta.url));

function runScript(env: Record<string, string>): Promise<{ code: number; stdout: string; stderr: string }> {
  return execFileAsync(process.execPath, [SCRIPT], { env: { ...process.env, ...env } }).then(
    ({ stdout, stderr }) => ({ code: 0, stdout, stderr }),
    (err: { code?: number; stdout?: string; stderr?: string }) => ({ code: err.code ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? '' }),
  );
}

describe('REDIS_URL 输出屏蔽', () => {
  it('maskRedisUrl 屏蔽 userinfo 中的密码，保留用户名与主机', () => {
    expect(maskRedisUrl('redis://user:s3cret-pw@host:6379')).toBe('redis://user:***@host:6379');
    expect(maskRedisUrl('redis://:s3cret-pw@host:6379')).toBe('redis://:***@host:6379');
    expect(maskRedisUrl('redis://host:6379')).toBe('redis://host:6379');
    expect(maskRedisUrl('rediss://user:p%40ss@host:6379/0?tls=true')).toBe('rediss://user:***@host:6379/0?tls=true');
  });

  it('maskRedisUrl 对 IPv6 主机同样只屏蔽密码，主机与端口保留', () => {
    expect(maskRedisUrl('redis://:secret@[::1]:6379')).toBe('redis://:***@[::1]:6379');
    expect(maskRedisUrl('redis://user:secret@[2001:db8::1]:6379/0')).toBe('redis://user:***@[2001:db8::1]:6379/0');
    expect(maskRedisUrl('redis://[::1]:6379')).toBe('redis://[::1]:6379');
  });

  it('wait-for-redis 成功输出与失败输出都不包含密码', async () => {
    const ok = await runScript({ REDIS_URL, REDIS_WAIT_TIMEOUT_MS: '10000' });
    expect(ok.code).toBe(0);
    expect(ok.stdout).toContain(`Redis ready at ${maskRedisUrl(REDIS_URL)}`);

    // 密码只出现在 URL 里；端口由代理先独占再释放，保证连接被拒绝
    const proxy = createTcpProxy(parseRedisUrl(REDIS_URL));
    const port = await proxy.listen(0);
    await proxy.close();
    const failed = await runScript({
      REDIS_URL: `redis://admin:s3cret-pw@127.0.0.1:${port}/0`,
      REDIS_WAIT_TIMEOUT_MS: '1',
    });
    expect(failed.code).toBe(1);
    const output = `${failed.stdout}\n${failed.stderr}`;
    expect(output).toContain('Redis not ready at redis://admin:***@127.0.0.1:');
    expect(output).not.toContain('s3cret-pw');
  });
});
