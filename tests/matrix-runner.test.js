import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as XLSX from 'xlsx';

test('o 1B registra o progresso e só conclui após importar o preço recalculado', async (t) => {
  const workbook = XLSX.utils.book_new();
  for (const [name, rows] of [
    ['MATRIZ', [['CODIGO', 'DESCRICAO', 'PRECO S/IMP'], ['A-1', 'Item de teste', 100]]],
    ['LISTA PR-PR', [['CODIGO', 'PRECO S/IMP', 'PRECO C/IMPOSTOS'], ['A-1', 100, 120]]]
  ]) {
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(rows), name);
  }
  const bytes = XLSX.write(workbook, { bookType: 'xlsx', type: 'buffer' });
  const job = {
    status: 'SOLICITADO',
    summary: { operation: 'MATRIX_PATCH', rows: [{ code: 'A-1', base_price: 100 }] }
  };
  const stages = [];
  const imports = [];
  const writeAttempts = [];
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const body = JSON.parse(options.body || '{}');
    if (url.includes('/sync_jobs?')) {
      if (options.method === 'PATCH') {
        if (body.summary?.matrix_progress) stages.push(body.summary.matrix_progress);
        Object.assign(job, body);
        return new Response(null, { status: 204 });
      }
      return Response.json([job]);
    }
    if (url.endsWith('/import_catalog_batch')) {
      imports.push(body);
      return Response.json({ ok: true, rows_applied: body.rows.length });
    }
    switch (body.action) {
      case 'prepare_matrix_patch':
        return Response.json({ data: { backup_name: 'teste.xlsx' } });
      case 'plan_matrix_patch':
        job.summary.matrix_plan = { test: true };
        return Response.json({ data: { updates_count: 1, missing_count: 0 } });
      case 'apply_matrix_patch':
        assert.deepEqual(job.summary.matrix_plan, { test: true });
        assert.equal(body.batch_size, 1);
        assert.equal(body.batch_start, 0);
        writeAttempts.push(body.verify_before_write);
        if (writeAttempts.length === 1) {
          return Response.json({ error: 'Tempo esgotado', retry_matrix_write: true }, { status: 503 });
        }
        return Response.json({ data: { sheet_rows_updated: 1, batch_size: 1 } });
      case 'download':
        assert.equal(body.recalculate, true);
        assert.equal(job.summary.matrix_write_complete, true);
        return new Response(bytes);
      default:
        throw new Error('Chamada inesperada');
    }
  });
  const env = { SUPABASE_URL: 'https://portal.invalid', SUPABASE_SERVICE_ROLE_KEY: 'chave-de-teste', SYNC_JOB_ID: 'teste' };
  const previousEnv = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  try {
    await import('../scripts/patch-matrix-remote.mjs');
  } finally {
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  assert.deepEqual([...new Set(stages.map(({ stage }) => stage))],
    ['BACKUP', 'PLANNING', 'WRITING', 'VERIFYING', 'IMPORTING_PRODUCTS', 'IMPORTING_PRICES']);
  assert.ok(stages.some(({ stage, completed }) => stage === 'WRITING' && completed === 1));
  assert.deepEqual(writeAttempts, [false, true]);
  assert.deepEqual(imports.map(({ import_kind }) => import_kind), ['PRODUTOS', 'PRECOS']);
  assert.ok(imports[1].rows.some(({ base_price }) => base_price === 100));
  assert.equal(job.status, 'CONCLUIDO');
});
