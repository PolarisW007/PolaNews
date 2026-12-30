import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { computeStrongETag, ifNoneMatchMatches, isStrongETag } from '@/lib/catalog/etag';
import { createRepresentation } from '@/lib/catalog/representation';

const sha1 = (input: string) => `"${createHash('sha1').update(input).digest('hex')}"`;

describe('强 ETag 生成（按实际响应字节）', () => {
  it('ETag = 对响应体做 sha1，输出为强 ETag（带引号、无 W/ 前缀）', () => {
    const etag = computeStrongETag('{"a":1}');
    expect(etag).toBe(sha1('{"a":1}'));
    expect(etag).toMatch(/^"[0-9a-f]{40}"$/);
    expect(isStrongETag(etag)).toBe(true);
    expect(isStrongETag(`W/${etag}`)).toBe(false);
  });

  it('字节相同 ETag 相同，字节不同 ETag 不同', () => {
    expect(computeStrongETag('{"a":1}')).toBe(computeStrongETag('{"a":1}'));
    expect(computeStrongETag('{"a":2}')).not.toBe(computeStrongETag('{"a":1}'));
    expect(computeStrongETag('{"a":1,"b":2}')).not.toBe(computeStrongETag('{"a":1}'));
  });

  it('createRepresentation：ETag 与响应体一致且字节级稳定', () => {
    const r1 = createRepresentation({ id: 'a', title: 't' }, { version: 'v1' });
    const r2 = createRepresentation({ id: 'a', title: 't' }, { version: 'v1' });
    expect(r1.body).toBe('{"success":true,"data":{"id":"a","title":"t"}}');
    expect(r1.etag).toBe(sha1(r1.body));
    expect(r1.etag).toBe(r2.etag);
  });

  it('provider 的 version / updatedAt 不参与 ETag：version 相同但响应字节变了，ETag 必须变', () => {
    const before = createRepresentation({ id: 'a', title: 't' }, { version: 'v1' });
    // 信封结构或默认值变化（例如多了一个字段），但 provider 没有更新 version
    const envelopeChanged = createRepresentation({ id: 'a', title: 't', chapterCount: 0 }, { version: 'v1' });
    expect(envelopeChanged.etag).not.toBe(before.etag);
    // 内容变了但 version 忘了更新
    const contentChanged = createRepresentation({ id: 'a', title: 'u' }, { version: 'v1' });
    expect(contentChanged.etag).not.toBe(before.etag);
    // version 变了但内容没变：字节一致，ETag 一致（version 只是调试信息）
    const versionOnlyChanged = createRepresentation({ id: 'a', title: 't' }, { version: 'v2' });
    expect(versionOnlyChanged.etag).toBe(before.etag);
    expect(versionOnlyChanged.sourceVersion).toBe('v2');
    expect(before.sourceVersion).toBe('v1');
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
