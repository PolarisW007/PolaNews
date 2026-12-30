import { describe, expect, it } from 'vitest';
import { computeCatalogItemVersion, computeCatalogListVersion, createSampleCatalogItems, InMemoryCatalogProvider } from '@/lib/catalog/provider';

describe('内存目录 provider', () => {
  it('默认样例数据：列表与详情一致，详情带章节', async () => {
    const provider = new InMemoryCatalogProvider();
    const page = await provider.list();
    expect(page.items.length).toBeGreaterThanOrEqual(3);
    expect(page.version).toMatch(/^[0-9a-f]{40}$/);
    expect(page.updatedAt).toBe('2026-01-05T08:00:00.000Z');

    const first = await provider.getById(page.items[0].id);
    expect(first?.title).toBe(page.items[0].title);
    expect(first?.chapters.length).toBe(first?.chapterCount);
    // 列表项不含详情字段
    expect(page.items[0]).not.toHaveProperty('chapters');
    expect(page.items[0]).not.toHaveProperty('summary');
  });

  it('未知 id 返回 null', async () => {
    expect(await new InMemoryCatalogProvider().getById('nope')).toBeNull();
  });

  it('数据变更后列表 version 与条目 version 都变化；顺序变化不影响列表 version', async () => {
    const provider = new InMemoryCatalogProvider();
    const before = await provider.list();
    const itemBefore = await provider.getById('hongloumeng');

    const changed = createSampleCatalogItems().map((book) => (book.id === 'hongloumeng' ? { ...book, title: '石头记' } : book));
    provider.replaceAll(changed);
    const after = await provider.list();
    const itemAfter = await provider.getById('hongloumeng');

    expect(after.version).not.toBe(before.version);
    expect(itemAfter?.version).not.toBe(itemBefore?.version);

    provider.replaceAll([...changed].reverse());
    expect((await provider.list()).version).toBe(after.version);
  });

  it('没有显式 version 的条目按内容指纹生成 version，与键顺序无关', () => {
    const a = computeCatalogItemVersion({ id: 'x', title: 't', author: 'a', language: 'zh', tags: [], chapterCount: 0, updatedAt: '', summary: '', chapters: [] });
    const b = computeCatalogItemVersion({ chapters: [], summary: '', updatedAt: '', chapterCount: 0, tags: [], language: 'zh', author: 'a', title: 't', id: 'x' });
    expect(a).toBe(b);
    expect(computeCatalogItemVersion({ id: 'x', title: 'u', author: 'a', language: 'zh', tags: [], chapterCount: 0, updatedAt: '', summary: '', chapters: [] })).not.toBe(a);
  });

  it('列表 version 由 (id, version) 决定', () => {
    const items = createSampleCatalogItems().map(({ id, version }) => ({ id, version }));
    const v1 = computeCatalogListVersion(items);
    expect(computeCatalogListVersion([...items].reverse())).toBe(v1);
    expect(computeCatalogListVersion(items.slice(1))).not.toBe(v1);
  });
});
