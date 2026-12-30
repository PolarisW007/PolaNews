import { createHash } from 'node:crypto';
import type { CatalogItem, CatalogPage, CatalogProvider, CatalogSummary } from './types';

function sha1(input: string): string {
  return createHash('sha1').update(input).digest('hex');
}

function toSummary(item: CatalogItem): CatalogSummary {
  return {
    id: item.id,
    title: item.title,
    author: item.author,
    language: item.language,
    tags: item.tags,
    chapterCount: item.chapterCount,
    updatedAt: item.updatedAt,
    version: item.version,
  };
}

/** 列表版本：对排序后的 (id, version) 求摘要，与条目顺序无关。 */
export function computeCatalogListVersion(items: Array<Pick<CatalogSummary, 'id' | 'version'>>): string {
  const material = items
    .map((item) => `${item.id}@${item.version}`)
    .sort()
    .join('\n');
  return sha1(material);
}

/** 条目内容指纹：没有显式 version 的条目用它兜底；键排序后再序列化，保证与对象键顺序无关。 */
export function computeCatalogItemVersion(item: Omit<CatalogItem, 'version'>): string {
  return sha1(stableStringify(item));
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const body = Object.keys(record)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableStringify(record[k])}`)
      .join(',');
    return `{${body}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/**
 * 内存实现：默认装载一份公有领域经典的样例数据，供接口在未接入数据库时即可运行。
 * `replaceAll` 会整体替换数据，用于测试或离线导入。
 */
export class InMemoryCatalogProvider implements CatalogProvider {
  private items: CatalogItem[];

  constructor(items: CatalogItem[] = createSampleCatalogItems()) {
    this.items = items.map(normalizeItem);
  }

  async list(): Promise<CatalogPage> {
    const items = this.items.map(toSummary);
    return {
      items,
      version: computeCatalogListVersion(items),
      updatedAt: items.reduce(maxIso, ''),
    };
  }

  async getById(id: string): Promise<CatalogItem | null> {
    const found = this.items.find((item) => item.id === id);
    return found ? structuredClone(found) : null;
  }

  replaceAll(items: CatalogItem[]): void {
    this.items = items.map(normalizeItem);
  }

  get size(): number {
    return this.items.length;
  }
}

function normalizeItem(item: CatalogItem): CatalogItem {
  const { version, ...rest } = item;
  return {
    ...rest,
    chapters: item.chapters ?? [],
    tags: item.tags ?? [],
    language: item.language || 'zh',
    author: item.author || '',
    summary: item.summary ?? '',
    chapterCount: item.chapters?.length ?? item.chapterCount ?? 0,
    version: version || computeCatalogItemVersion(rest),
  };
}

function maxIso(acc: string, item: CatalogSummary): string {
  return item.updatedAt > acc ? item.updatedAt : acc;
}

function book(
  id: string,
  title: string,
  author: string,
  language: string,
  tags: string[],
  summary: string,
  chapterTitles: string[],
  updatedAt: string,
): CatalogItem {
  return {
    id,
    title,
    author,
    language,
    tags,
    summary,
    chapters: chapterTitles.map((chapterTitle, index) => ({ index: index + 1, title: chapterTitle })),
    chapterCount: chapterTitles.length,
    updatedAt,
    version: '',
  };
}

/** 样例数据全部为公有领域作品，仅用于演示与测试。 */
export function createSampleCatalogItems(): CatalogItem[] {
  return [
    book(
      'hongloumeng',
      '红楼梦',
      '曹雪芹',
      'zh',
      ['古典文学', '长篇小说'],
      '清代章回体长篇小说，以贾、史、王、薛四大家族的兴衰为背景，以贾宝玉、林黛玉、薛宝钗的爱情婚姻悲剧为主线。',
      ['第一回 甄士隐梦幻识通灵 贾雨村风尘怀闺秀', '第二回 贾夫人仙逝扬州城 冷子兴演说荣国府', '第三回 贾雨村夤缘复旧职 林黛玉抛父进京都'],
      '2026-01-05T08:00:00.000Z',
    ),
    book(
      'xiyouji',
      '西游记',
      '吴承恩',
      'zh',
      ['古典文学', '神魔小说'],
      '明代长篇神魔小说，叙述孙悟空、猪八戒、沙僧保护唐僧西天取经，历经八十一难的故事。',
      ['第一回 灵根育孕源流出 心性修持大道生', '第二回 悟彻菩提真妙理 断魔归本合元神', '第三回 四海千山皆拱伏 九幽十类尽除名'],
      '2026-01-05T08:00:00.000Z',
    ),
    book(
      'lunyu',
      '论语',
      '孔子及其弟子',
      'zh',
      ['哲学', '儒家'],
      '记录孔子及其弟子言行的语录体文集，是儒家经典之一。',
      ['学而篇', '为政篇', '八佾篇', '里仁篇'],
      '2026-01-05T08:00:00.000Z',
    ),
    book(
      'pride-and-prejudice',
      'Pride and Prejudice',
      'Jane Austen',
      'en',
      ['Classic', 'Romance'],
      'A novel of manners that follows the character development of Elizabeth Bennet as she deals with issues of manners, upbringing, morality, education and marriage.',
      ['Chapter 1', 'Chapter 2', 'Chapter 3'],
      '2026-01-05T08:00:00.000Z',
    ),
    book(
      'sherlock-holmes',
      'The Adventures of Sherlock Holmes',
      'Arthur Conan Doyle',
      'en',
      ['Classic', 'Detective'],
      'A collection of twelve short stories featuring the detective Sherlock Holmes and his friend Dr. Watson.',
      ['A Scandal in Bohemia', 'The Red-Headed League', 'A Case of Identity'],
      '2026-01-05T08:00:00.000Z',
    ),
  ];
}
