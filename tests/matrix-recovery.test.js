import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compareMatrixPrices, isPriceOnlyMatrixPatch } from '../supabase/functions/sync-onedrive/matrix-recovery.mjs';
import { matrixRecoveryMarkup } from '../src/lib/matrix-progress.js';

const rows = [
  { code: 'A1', base_price: 35.2 },
  { code: 'A2', base_price: 100, append_data: { description: 'Peça' } },
  { code: 'A3', base_price: 80 }
];
const failedJob = { id: 'failed', status: 'FALHOU', summary: { can_check_prices: true } };

test('confere os preços por código e só considera confirmado quando todas as suas linhas conferem', () => {
  const prices = new Map([['A1', [35.20000001, 35.2]], ['A2', [100, 90, null]]]);
  assert.deepEqual(compareMatrixPrices(rows, prices).map(({ status }) => status),
    ['CONFIRMADO', 'PENDENTE', 'NAO_LOCALIZADO']);
  assert.equal(compareMatrixPrices([{ code: 'Z1', base_price: 20 }], new Map([['Z1', [null]]]))[0].status, 'PENDENTE');
});

test('permite retomar lotes de preços e rejeita lotes mistos', () => {
  assert.equal(isPriceOnlyMatrixPatch(rows), true);
  assert.equal(isPriceOnlyMatrixPatch([]), false);
  assert.equal(isPriceOnlyMatrixPatch([{ code: 'A1', base_price: 10, description: 'Nova descrição' }]), false);
  assert.equal(isPriceOnlyMatrixPatch([{ code: 'A1', base_price: '10' }]), false);
});

test('exibe retomada só para conferência atual e com todos os códigos localizados', () => {
  const prices = new Map([['A1', [35.2]], ['A2', [90]]]);
  const results = compareMatrixPrices(rows, prices);
  const withMissing = matrixRecoveryMarkup(failedJob, { jobId: 'failed', rows: results });
  assert.match(withMissing, /1 pendente\(s\)/);
  assert.match(withMissing, /Não localizado/);
  assert.doesNotMatch(withMissing, /data-action="retry-matrix-prices"/);
  assert.match(matrixRecoveryMarkup(failedJob, { jobId: 'failed', rows: results.slice(0, 2) }),
    /Retomar apenas 1 pendente\(s\)/);
  assert.doesNotMatch(matrixRecoveryMarkup(failedJob, { jobId: 'antigo', rows: results.slice(0, 2) }),
    /data-action="retry-matrix-prices"/);
  assert.match(matrixRecoveryMarkup(failedJob, { jobId: 'failed', rows: results.slice(0, 1) }), /Sincronizar tudo/);
});
