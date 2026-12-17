import { AdminAnswerService } from '../../modules/assist-admin-chat/admin-answer.service';
import { ADMIN_TABLES } from '../../modules/assist-admin-knowledge/admin-tables';
import { SITE_TABLES } from '../../modules/assist-site-knowledge/site-tables';
import { KnowledgeIndexer } from '../../modules/assist-knowledge-core/indexer';
import { KnowledgeStore } from '../../modules/assist-knowledge-core/store';
import {
  ModeKnowledgeCore,
  PROCESS_MAX_ATTEMPTS,
} from '../../modules/assist-knowledge-core/documents/mode-knowledge.core';
import { TextModelError } from '../../modules/site-ai/text-model';
import type { DocumentInput } from '../../modules/assist-knowledge-core/types';

const question = 'Де в адмінці Qwen Console відкрити помічника співробітника?';
const answer =
  'В адмінці Qwen Console відкрийте розділ «Управління» та натисніть кнопку помічника співробітника внизу праворуч.';
const ctx = { accountId: 'account', siteId: 'staff' };
const actor = { ...ctx, telegramId: 1n };
const file = {
  ...ctx,
  id: 'file',
  kind: 'file',
  fileName: 'guide.txt',
  mimeType: 'text/plain',
  blobPathname: 'guide',
  createdAt: new Date(),
  updatedAt: new Date(),
  status: 'failed',
  attempts: 3,
};

function fixture(status = 402) {
  const chunks: Record<string, unknown>[] = [];
  const db = {
    $queryRawUnsafe: jest.fn(async (sql: string, siteId: string) => {
      if (sql.startsWith('INSERT INTO')) return [{ id: 'doc' }];
      if (
        !sql.includes('"assist_admin_chunks"') ||
        siteId !== ctx.siteId ||
        !sql.includes('ANY("versions")')
      )
        return [];
      expect(sql).toContain('"siteId" = $1');
      expect(sql).toContain('NOT "quarantined"');
      return chunks;
    }),
    $executeRawUnsafe: jest.fn(async (sql: string, ...values: unknown[]) => {
      if (sql.startsWith('INSERT INTO')) {
        expect(values[19]).toBeNull();
        chunks.push({
          id: values[0],
          documentId: values[3],
          sourceType: values[4],
          title: values[6],
          text: values[10],
          ugc: false,
          url: null,
        });
      }
    }),
    $transaction: jest.fn((fn: (tx: unknown) => unknown): unknown => fn(db)),
  };
  const budget = {
    reserve: jest.fn().mockResolvedValue(true),
    adjust: jest.fn(),
  };
  const engine = new KnowledgeIndexer(
    ADMIN_TABLES,
    {
      prisma: db,
      budget,
      embedder: { embed: jest.fn().mockRejectedValue({ status }) },
    } as never,
    {} as never,
  );
  jest.spyOn(engine.versions, 'saveProgress').mockResolvedValue(undefined);
  const indexDocuments = jest.fn(
    async (_ctx: unknown, sourceId: string, [input]: DocumentInput[]) => {
      const trigger = input.kind === 'faq' ? 'faq' : 'document';
      const state = {
        cursor: 0,
        trigger,
        budgetPolicy: 'strict',
        outstandingMicroUsd: 0,
        counts: { added: 0, embedded: 0, reused: 0 },
      };
      await engine['runBatch'](
        ctx,
        { number: 1, parent: 0 },
        state as never,
        [
          {
            key: sourceId + '\u001f' + input.ref,
            plan: { input, sourceId, hot: false, docHash: 'hash' },
          },
        ],
        [],
        { embedded: 0, reused: 0 } as never,
      );
      expect(state.counts.embedded).toBe(0);
      expect(state.outstandingMicroUsd).toBe(0);
    },
  );
  const row = { ...file };
  const source = {
    findFirst: jest.fn(async () => ({ ...row })),
    updateMany: jest.fn(({ data }) => {
      Object.assign(row, data);
      return { count: 1 };
    }),
    update: jest.fn(({ data }) => Object.assign(row, data)),
  };
  const faq = {
    create: jest.fn(({ data }) => ({
      ...data,
      id: 'faq',
      updatedAt: new Date(),
    })),
    update: jest.fn(),
    count: jest.fn(),
    findFirst: jest.fn(),
    deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
  };
  const core = new ModeKnowledgeCore(
    {
      mode: 'admin',
      api: { indexDocuments },
      ensureSettings: jest.fn(),
      rows: () => ({
        source,
        faq,
        document: { findFirst: () => ({ id: 'doc' }) },
      }),
    } as never,
    {
      blob: {
        stat: () => ({ size: 500, contentType: 'text/plain' }),
        read: () => Buffer.from(answer, 'utf8'),
      },
    } as never,
  );
  jest.spyOn(core, 'requireSite').mockResolvedValue({} as never);
  const search = (siteId: string, query: string, tables = ADMIN_TABLES) =>
    new KnowledgeStore(tables, db as never).search(
      { siteId, query, version: 1 },
      [],
    );
  const chat = new AdminAnswerService(
    {} as never,
    {
      search: ({ siteId, query }: typeof ctx & { query: string }) =>
        search(siteId, query),
    } as never,
    { toolsFor: () => [] } as never,
    {
      generate: () => Promise.reject(new TextModelError('unavailable')),
    } as never,
    {} as never,
    { catalog: () => [] } as never,
  );
  const turn = (q: string) =>
    chat.turn({
      ctx,
      question: q,
      role: null,
      history: [],
      instructions: null,
      siteName: null,
    } as never);
  return { chunks, core, source, faq, indexDocuments, search, turn, budget };
}

describe('staff knowledge with unavailable embeddings', () => {
  it.each([{ variants: [] }, { variants: ['Як запустити помічника?'] }])(
    'indexes Ukrainian FAQ $variants',
    async ({ variants }) => {
      const f = fixture();
      const saved = await f.core.createFaq(actor as never, ctx.siteId, {
        question,
        answer,
        variants,
        lang: 'uk',
      });
      expect(saved.variants).toEqual(variants);
      expect(f.chunks).toHaveLength(1);
      expect(await f.turn(variants[0] ?? question)).toMatchObject({
        text: answer,
        flags: ['exact_faq'],
        sources: [{ title: question }],
      });
      expect(await f.search('other', question)).toEqual([]);
      expect(await f.search(ctx.siteId, question, SITE_TABLES)).toEqual([]);
    },
  );
  it('requeues the same UTF-8 file once and cites its text without a model', async () => {
    const f = fixture();
    for (let i = 0; i < 2; i++)
      await f.core.markUploaded(actor as never, ctx.siteId, file.id);
    expect(f.source.updateMany).toHaveBeenCalledTimes(1);
    expect(await f.core['processOne'](file as never, 1, new Date())).toBe(true);
    await f.core.markUploaded(actor as never, ctx.siteId, file.id);
    expect(f.source.updateMany).toHaveBeenCalledTimes(1);
    expect(f.indexDocuments).toHaveBeenCalledTimes(1);
    expect(f.chunks).toHaveLength(1);
    expect(await f.turn(question)).toMatchObject({
      text: answer,
      flags: ['file_excerpt'],
      sources: [{ title: 'guide' }],
    });
    expect((await f.turn('Яка ціна Qwen Console сьогодні?')).text).not.toEqual(
      answer,
    );
    expect(await f.search('other', question)).toEqual([]);
    expect(await f.search(ctx.siteId, question, SITE_TABLES)).toEqual([]);
  });
  it('reports exhausted retries and rolls back unsaved FAQ on provider failure', async () => {
    const f = fixture(503);
    expect(
      await f.core['processOne'](
        file as never,
        PROCESS_MAX_ATTEMPTS,
        new Date(),
      ),
    ).toBe(false);
    expect(f.source.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'failed',
          lockedUntil: null,
          error: expect.stringContaining('индексации'),
        }),
      }),
    );
    await expect(
      f.core.createFaq(actor as never, ctx.siteId, {
        question,
        answer,
        variants: [],
      }),
    ).rejects.toThrow();
    expect(f.faq.deleteMany).toHaveBeenCalled();
    expect(f.chunks).toHaveLength(0);
  });
});
