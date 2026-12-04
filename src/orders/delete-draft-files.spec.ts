import { OrdersService } from './orders.service';
import type { PrintableDocumentService } from './printable-document.service';
import type { SupabaseService } from '../supabase/supabase.service';

/** Answers queries in order and records the filters each one used. */
function fixture(answers: Array<{ data: unknown; error?: unknown }>) {
  const queries: Array<{ table: string; filters: unknown[][] }> = [];
  const remove = jest.fn().mockResolvedValue({ error: null });
  const from = (table: string) => {
    const filters: unknown[][] = [];
    const answer = answers[queries.length];
    queries.push({ table, filters });
    const query: Record<string, unknown> = {
      then: (resolve: (value: unknown) => void) =>
        resolve({ error: null, ...answer }),
    };
    for (const name of ['select', 'delete', 'eq', 'in', 'limit', 'maybeSingle'])
      query[name] = (...args: unknown[]) => {
        filters.push([name, ...args]);
        return query;
      };
    return query;
  };
  const bucket = jest.fn().mockReturnValue({ remove });
  const service = new OrdersService(
    {
      getAdminClient: () => ({ from, storage: { from: bucket } }),
      storagePath: (path: string) => path,
    } as unknown as SupabaseService,
    {} as PrintableDocumentService,
  );
  return { service, queries, remove, bucket };
}

const files = {
  data: {
    assets: [{ file_url: 'u/printable.pdf', source_path: 'u/source.docx' }],
  },
};

describe('Deleting a draft', () => {
  it('deletes its stored documents', async () => {
    const f = fixture([files, { data: [{ id: 'draft' }] }, { data: [] }]);
    await f.service.deleteDraft('student', 'draft');
    expect(f.bucket).toHaveBeenCalledWith('assets');
    expect(f.remove).toHaveBeenCalledWith(['u/printable.pdf', 'u/source.docx']);
  });

  it('only looks at the files of the student’s own draft', async () => {
    const f = fixture([files, { data: [{ id: 'draft' }] }, { data: [] }]);
    await f.service.deleteDraft('student', 'draft');
    expect(f.queries[0].filters).toEqual(
      expect.arrayContaining([
        ['eq', 'id', 'draft'],
        ['eq', 'client_id', 'student'],
        ['eq', 'state', 'DRAFT'],
      ]),
    );
  });

  it('keeps the files when no draft was deleted', async () => {
    const f = fixture([files, { data: [] }]);
    await f.service.deleteDraft('student', 'submitted');
    expect(f.remove).not.toHaveBeenCalled();
  });

  it.each([
    ['another order uses one', { data: [{ id: 'other' }] }],
    ['that could not be checked', { data: null, error: { message: 'down' } }],
  ])('keeps the files when %s', async (_reason, answer) => {
    const f = fixture([files, { data: [{ id: 'draft' }] }, answer]);
    await expect(f.service.deleteDraft('student', 'draft')).resolves.toEqual({
      message: 'Draft deleted successfully',
    });
    expect(f.remove).not.toHaveBeenCalled();
  });
});
