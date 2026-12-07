import { escapeHtml, formatDateTime, integer } from './utils.js';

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
