import { describe, expect, it } from 'vitest';
import { computeStrongETag, ifNoneMatchMatches, isStrongETag } from '@/lib/catalog/etag';
import { createRepresentation } from '@/lib/catalog/representation';
import { createHash } from 'node:crypto';

const sha1 = (input: string) => `"${createHash('sha1').update(input).digest('hex')}"`;

describe('强 ETag 生成', () => {
  it('优先使用 provider 的 version', () => {
    const body = JSON.stringify({ a: 1 });
    expect(computeStrongETag({ version: 'v7', updatedAt: '2026-01-01T00:00:00.000Z', body })).toBe(sha1('version:v7'));
  });

  it('没有 version 时使用 updatedAt', () => {
    const body = JSON.stringify({ a: 1 });
    expect(computeStrongETag({ version: '', updatedAt: '2026-01-01T00:00:00.000Z', body })).toBe(
      sha1('updatedAt:2026-01-01T00:00:00.000Z'),
    );
  });

  it('version 与 updatedAt 都没有时对响应体做 sha1，且内容变化则 ETag 变化', () => {
    const a = computeStrongETag({ body: '{"a":1}' });
    expect(a).toBe(sha1('{"a":1}'));
    expect(computeStrongETag({ body: '{"a":2}' })).not.toBe(a);
    expect(computeStrongETag({ body: '{"a":1}' })).toBe(a);
  });

  it('输出为强 ETag（带引号、无 W/ 前缀）', () => {
    const etag = computeStrongETag({ version: 'x', body: '' });
    expect(etag).toMatch(/^"[0-9a-f]{40}"$/);
    expect(isStrongETag(etag)).toBe(true);
    expect(isStrongETag(`W/${etag}`)).toBe(false);
  });

  it('createRepresentation 的 ETag 与响应体一致且字节级稳定', () => {
    const r1 = createRepresentation({ id: 'a', title: 't' }, { version: 'v1' });
    const r2 = createRepresentation({ id: 'a', title: 't' }, { version: 'v1' });
    expect(r1.body).toBe('{"success":true,"data":{"id":"a","title":"t"}}');
    expect(r1.etag).toBe(r2.etag);
    expect(createRepresentation({ id: 'a', title: 't' }).etag).toBe(sha1(r1.body));
  });
});

describe('If-None-Match 匹配', () => {
  const current = sha1('version:abc');
  const other = sha1('version:other');

  it('精确匹配与不匹配', () => {
    expect(ifNoneMatchMatches(current, current)).toBe(true);
    expect(ifNoneMatchMatches(other, current)).toBe(false);
  });

  it('逗号分隔列表任一命中即匹配，容忍空白', () => {
    expect(ifNoneMatchMatches(`${other}, ${current}`, current)).toBe(true);
    expect(ifNoneMatchMatches(`${other},${other}`, current)).toBe(false);
    expect(ifNoneMatchMatches(` ${other} ,  ${current} ,`, current)).toBe(true);
  });

  it('支持 *', () => {
    expect(ifNoneMatchMatches('*', current)).toBe(true);
    expect(ifNoneMatchMatches(`${other}, *`, current)).toBe(true);
  });

  it('GET 使用弱比较：W/ 前缀的弱标记也命中', () => {
    expect(ifNoneMatchMatches(`W/${current}`, current)).toBe(true);
    expect(ifNoneMatchMatches(`W/${other}, W/${current}`, current)).toBe(true);
  });

  it('缺失或空头部视为不匹配', () => {
    expect(ifNoneMatchMatches(null, current)).toBe(false);
    expect(ifNoneMatchMatches(undefined, current)).toBe(false);
    expect(ifNoneMatchMatches('', current)).toBe(false);
    expect(ifNoneMatchMatches('   ', current)).toBe(false);
  });
});
