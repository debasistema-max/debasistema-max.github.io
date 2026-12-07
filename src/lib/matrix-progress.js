import { escapeHtml, formatDateTime, integer, money } from './utils.js';

const stages = {
  BACKUP: 'Criando backup no OneDrive',
  PLANNING: 'Localizando os códigos na MATRIZ',
  WRITING: 'Gravando as linhas da MATRIZ',
  VERIFYING: 'Conferindo a planilha gravada',
  IMPORTING_PRODUCTS: 'Atualizando os produtos no portal',
  IMPORTING_PRICES: 'Atualizando os preços no portal'
};

export function isMatrixPatchActive(job) {
  return ['SOLICITADO', 'EM_EXECUCAO'].includes(job?.status);
}

export function matrixRecoveryMarkup(job, recovery, busy = false) {
  if (job?.status !== 'FALHOU' || !job.summary?.can_check_prices) return '';
  const report = recovery?.jobId === job.id ? recovery : null;
  const rows = report?.rows || [];
  const confirmed = rows.filter((row) => row.status === 'CONFIRMADO').length;
  const pending = rows.filter((row) => row.status === 'PENDENTE').length;
  const missing = rows.length - confirmed - pending;
  const labels = { CONFIRMADO: 'Confere', PENDENTE: 'Pendente', NAO_LOCALIZADO: 'Não localizado' };
  const displayPrice = (value) => typeof value === 'number' ? money(value) : 'Sem preço';
  return `<section class="matrix-recovery" aria-label="Conferência de preços do lote">
    <button class="button button-secondary button-small" type="button" data-action="check-matrix-prices" ${busy ? 'disabled' : ''}>${report ? 'Conferir novamente' : 'Conferir preços no OneDrive'}</button>
    ${report ? `
      <p role="status">${integer(confirmed)} conferem · ${integer(pending)} pendente(s)${missing ? ` · ${integer(missing)} não localizado(s)` : ''}</p>
      <div class="table-wrap"><table><thead><tr><th scope="col">Código</th><th scope="col">Na MATRIZ</th><th scope="col">Preço solicitado</th><th scope="col">Situação</th></tr></thead>
        <tbody>${rows.map((row) => `<tr><th scope="row">${escapeHtml(row.code)}</th><td>${escapeHtml(row.current.length ? row.current.map(displayPrice).join(' / ') : '—')}</td><td>${escapeHtml(displayPrice(row.expected))}</td><td>${labels[row.status] || '—'}</td></tr>`).join('')}</tbody></table></div>
      ${missing ? '<p>Confira os códigos não localizados na MATRIZ antes de retomar.</p>'
    : pending ? `<button class="button button-primary button-small" type="button" data-action="retry-matrix-prices" ${busy ? 'disabled' : ''}>Retomar apenas ${integer(pending)} pendente(s)</button>`
    : '<p>Os preços conferem no OneDrive. Use <strong>Catálogo online → Sincronizar tudo</strong> para atualizar o portal.</p>'}` : ''}
  </section>`;
}

export function matrixProgressMarkup(job, connectionError) {
  const warning = connectionError
    ? '<p class="matrix-progress-error">O status está temporariamente indisponível. A consulta será repetida.</p>'
    : '';
  if (!job) return warning || '<p>Nenhuma atualização pelo OneDrive registrada nesta seção.</p>';

  const { status, summary = {} } = job;
  const progress = summary.progress || {};
  const stage = stages[progress.stage];
  const title = {
    SOLICITADO: 'Aguardando processamento',
    EM_EXECUCAO: stage || 'Atualização em andamento',
    CONCLUIDO: 'Atualização concluída',
    FALHOU: 'Atualização interrompida'
  }[status];
  const active = isMatrixPatchActive(job);
  const total = Number(progress.total);
  const completed = Math.max(0, Math.min(Number(progress.completed) || 0, total));
  const hasLineCount = progress.stage === 'WRITING' && total > 0;
  const backup = [summary.backup_folder, summary.backup_name].filter(Boolean).join('/');
  const time = job.finished_at || progress.updated_at || job.started_at || job.requested_at;
  const items = status === 'CONCLUIDO' ? summary.rows_updated ?? summary.requested_rows : summary.requested_rows;

  return `<div class="matrix-progress-head"><strong>${title}</strong>${time ? `<time datetime="${escapeHtml(time)}">${escapeHtml(formatDateTime(time))}</time>` : ''}</div>
    ${items != null ? `<p>${integer(items)} código(s) ${status === 'CONCLUIDO' ? 'processado(s)' : 'na solicitação'}${summary.rows_added ? ` · ${integer(summary.rows_added)} incluído(s)` : ''}</p>` : ''}
    ${hasLineCount ? `<p>${integer(completed)} de ${integer(total)} linhas confirmadas no OneDrive</p>` : ''}
    ${active ? `<progress aria-label="Andamento da gravação na MATRIZ"${hasLineCount ? ` value="${completed}" max="${total}"` : ''}></progress><p>Você pode sair desta tela e voltar para acompanhar.</p>` : ''}
    ${status === 'CONCLUIDO' && summary.precos != null ? `<p>${integer(summary.precos)} registros de preço sincronizados</p>` : ''}
    ${status === 'FALHOU' ? `<p class="matrix-progress-error">${stage ? `${stage}. ` : ''}${escapeHtml(job.error_message || 'O processamento terminou com erro.')}</p>
      ${summary.matrix_write_complete ? '<p>A gravação no OneDrive foi confirmada. Confira a mensagem acima antes de reenviar os itens.</p>' : ''}` : ''}
    ${backup ? `<p class="matrix-progress-backup">Backup <strong>${escapeHtml(backup)}</strong></p>` : ''}
    ${warning}`;
}
