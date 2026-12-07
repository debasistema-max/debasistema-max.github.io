import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isMatrixPatchActive, matrixProgressMarkup } from '../src/lib/matrix-progress.js';

test('acompanha o 1B pela quantidade de linhas efetivamente gravadas', () => {
  const job = {
    status: 'EM_EXECUCAO',
    summary: {
      requested_rows: 25,
      progress: { stage: 'WRITING', completed: 5, total: 31 },
      backup_name: 'matriz.xlsx'
    }
  };
  assert.equal(isMatrixPatchActive(job), true);
  const html = matrixProgressMarkup(job, false);
  assert.match(html, /25 código\(s\) na solicitação/);
  assert.match(html, /5 de 31 linhas confirmadas/);
  assert.match(html, /value="5" max="31"/);
  assert.match(html, /matriz\.xlsx/);
});

test('exibe conclusão de solicitações antigas e distingue falha após gravar o OneDrive', () => {
  const completed = { status: 'CONCLUIDO', summary: { rows_updated: 25, rows_added: 2, precos: 100 } };
  assert.equal(isMatrixPatchActive(completed), false);
  assert.match(matrixProgressMarkup(completed, false), /100 registros de preço sincronizados/);
  const failed = {
    status: 'FALHOU',
    error_message: '<erro>',
    summary: { matrix_write_complete: true, progress: { stage: 'IMPORTING_PRICES' } }
  };
  const html = matrixProgressMarkup(failed, true);
  assert.match(html, /Atualizando os preços no portal. &lt;erro&gt;/);
  assert.match(html, /A gravação no OneDrive foi confirmada/);
  assert.match(html, /status está temporariamente indisponível/);
  assert.doesNotMatch(html, /<progress/);
});
