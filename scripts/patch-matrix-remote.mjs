import * as XLSX from "xlsx";
import { parsePortalWorkbook } from "./lib/catalog-workbook.mjs";

function requiredEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Configuracao ausente: ${name}.`);
  return value;
}

const supabaseUrl = requiredEnv("SUPABASE_URL").replace(/\/$/, "");
const serviceRoleKey = requiredEnv("SUPABASE_SERVICE_ROLE_KEY");
const jobId = requiredEnv("SYNC_JOB_ID");
const headers = {
  apikey: serviceRoleKey,
  Authorization: `Bearer ${serviceRoleKey}`,
  "Content-Type": "application/json",
};

async function updateJob(patch) {
  const response = await fetch(`${supabaseUrl}/rest/v1/sync_jobs?id=eq.${encodeURIComponent(jobId)}`, {
    method: "PATCH", headers: { ...headers, Prefer: "return=minimal" }, body: JSON.stringify(patch),
  });
  if (!response.ok) throw new Error(`Falha ao atualizar a solicitacao (${response.status}).`);
}

async function getJob() {
  const response = await fetch(
    `${supabaseUrl}/rest/v1/sync_jobs?id=eq.${encodeURIComponent(jobId)}&select=id,status,summary,error_message`,
    { headers },
  );
  if (!response.ok) throw new Error(`Solicitacao indisponivel (${response.status}).`);
  const [job] = await response.json();
  return job;
}

async function callSyncFunction(action, extra = {}) {
  const response = await fetch(`${supabaseUrl}/functions/v1/sync-onedrive`, {
    method: "POST", headers, body: JSON.stringify({ action, job_id: jobId, ...extra }),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || result?.error || !result?.data) {
    const error = new Error(result?.error || `${action}: operacao recusada (${response.status}).`);
    error.retryMatrixWrite = result?.retry_matrix_write === true || [504, 546].includes(response.status);
    throw error;
  }
  return result.data;
}

async function applyMatrixRow(index, verifyFirst) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      const result = await callSyncFunction("apply_matrix_patch", {
        batch_start: index,
        batch_size: 1,
        verify_before_write: verifyFirst || attempt > 0,
      });
      if (result.sheet_rows_updated !== 1) throw new Error("Gravacao da linha nao confirmada.");
      return;
    } catch (error) {
      if (attempt >= 2 || !error.retryMatrixWrite) throw error;
      console.warn(`MATRIZ: conferindo a linha ${index + 1} apos resposta inconclusiva. Tentativa ${attempt + 2} de 3.`);
      await new Promise((resolve) => setTimeout(resolve, 2_000 * (attempt + 1)));
    }
  }
}

async function importDataset(dataset, sourceName) {
  const response = await fetch(`${supabaseUrl}/rest/v1/rpc/import_catalog_batch`, {
    method: "POST", headers,
    body: JSON.stringify({ import_kind: dataset.kind, source_name: sourceName, rows: dataset.rows }),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`${dataset.kind}: importacao recusada (${result.message || response.status}).`);
  if (result?.ok === false) throw new Error(`${dataset.kind}: ${result.error || "falha de validacao no banco"}.`);
  return { kind: dataset.kind, rows: dataset.rows.length };
}

let prepared = null;
let originalSummary = null;
let latestSummary = null;
let patchRows = [];
let jobStarted = false;

async function recordProgress(stage, counts = {}) {
  latestSummary = {
    ...latestSummary,
    matrix_progress: {
      ...latestSummary?.matrix_progress,
      ...counts,
      stage,
      requested_rows: patchRows.length,
      updated_at: new Date().toISOString(),
    },
  };
  await updateJob({ summary: latestSummary });
}

try {
  const job = await getJob();
  originalSummary = job?.summary || null;
  latestSummary = originalSummary;
  patchRows = originalSummary?.operation === "MATRIX_PATCH" ? originalSummary.rows : null;
  if (!job || !["SOLICITADO", "FALHOU"].includes(job.status) || !Array.isArray(patchRows) || !patchRows.length) {
    throw new Error("Solicitacao de matriz invalida ou ja processada.");
  }

  await updateJob({ status: "EM_EXECUCAO", started_at: new Date().toISOString(), finished_at: null, error_message: null });
  jobStarted = true;
  await recordProgress("BACKUP", { completed: 0, total: null });
  prepared = await callSyncFunction("prepare_matrix_patch");
  const downloadOnlyResume = job.status === "FALHOU"
    && /Arquivo baixado incompleto ou fora do limite|Conteudo XLSX de verificacao invalido/.test(String(job.error_message || ""));
  const applied = originalSummary?.matrix_write_result || {
    rows_updated: patchRows.length, rows_added: 0, sheet_rows_updated: 0,
  };
  if (!originalSummary?.matrix_write_complete && !downloadOnlyResume) {
    latestSummary = { ...latestSummary, ...prepared };
    await recordProgress("PLANNING");
    const plan = await callSyncFunction("plan_matrix_patch");
    // Keep the workbook plan added by the Edge Function for subsequent batches.
    latestSummary = (await getJob()).summary;
    const total = plan.updates_count + plan.missing_count;
    await recordProgress("WRITING", { completed: 0, total });
    const verifyFirst = Boolean(originalSummary.recovery_job_id)
      || (job.status === "FALHOU" && originalSummary.matrix_progress?.stage === "WRITING");
    for (let rowIndex = 0; rowIndex < Number(plan.updates_count || 0); rowIndex += 1) {
      await applyMatrixRow(rowIndex, verifyFirst);
      applied.sheet_rows_updated += 1;
      await recordProgress("WRITING", { completed: applied.sheet_rows_updated });
      console.log(`MATRIZ: linha ${rowIndex + 1} de ${plan.updates_count} confirmada.`);
    }
    for (let batchStart = 0; batchStart < Number(plan.missing_count || 0); batchStart += 5) {
      const batch = await callSyncFunction("append_matrix_patch", { batch_start: batchStart, batch_size: 5 });
      applied.rows_added += Number(batch.rows_added || 0);
      applied.sheet_rows_updated += Number(batch.sheet_rows_updated || 0);
      await recordProgress("WRITING", { completed: applied.sheet_rows_updated });
      console.log(`MATRIZ: inclusoes ${batchStart + 1}-${batchStart + Number(batch.batch_size || 0)} de ${plan.missing_count} concluidas.`);
    }
  } else {
    console.log("MATRIZ: gravacao ja concluida; retomando pela conferencia final.");
  }
  latestSummary = {
    ...originalSummary,
    ...prepared,
    matrix_progress: latestSummary.matrix_progress,
    matrix_write_complete: true,
    matrix_write_result: applied,
  };

  const pricePatches = patchRows.filter((row) => Object.hasOwn(row, "base_price"));
  await recordProgress("VERIFYING");
  const fileResponse = await fetch(`${supabaseUrl}/functions/v1/sync-onedrive`, {
    method: "POST", headers,
    body: JSON.stringify({ action: "download", job_id: jobId, recalculate: pricePatches.length > 0 }),
  });
  if (!fileResponse.ok) {
    const failure = await fileResponse.json().catch(() => ({}));
    throw new Error(failure.error || `Download de verificacao falhou (${fileResponse.status}).`);
  }
  const outputBytes = Buffer.from(await fileResponse.arrayBuffer());
  if (!outputBytes.length || outputBytes.length > 20_000_000 || outputBytes.subarray(0, 4).join(",") !== "80,75,3,4") {
    throw new Error("Conteudo XLSX de verificacao invalido.");
  }

  const parsed = parsePortalWorkbook(
    XLSX,
    outputBytes,
    "planilha-matriz-atualizada.xlsx",
    50_000,
    pricePatches.length ? ["PRODUTOS", "PRECOS"] : ["PRODUTOS"],
  );
  const prices = parsed.datasets.find((entry) => entry.kind === "PRECOS");
  for (const { code, base_price } of pricePatches) {
    const matches = prices.rows.filter((row) => row.code === code);
    if (!matches.length || matches.some((row) => Math.abs(row.base_price - base_price) >= 0.005)) {
      throw new Error(`As tabelas recalculadas nao confirmaram o preco base do codigo ${code}. Confira a planilha antes de sincronizar.`);
    }
  }
  const sourceName = `onedrive:matrix-patch:${jobId}`;
  const imports = [];
  await recordProgress("IMPORTING_PRODUCTS");
  for (const dataset of parsed.datasets.filter((entry) => entry.kind === "PRODUTOS")) {
    imports.push(await importDataset(dataset, sourceName));
  }
  if (pricePatches.length) {
    await recordProgress("IMPORTING_PRICES");
    imports.push(await importDataset(prices, sourceName));
  }
  const summary = Object.fromEntries(imports.map((result) => [result.kind.toLowerCase(), result.rows]));
  Object.assign(summary, {
    operation: "MATRIX_PATCH",
    rows_updated: Number(applied.rows_updated || patchRows.length),
    rows_added: Number(applied.rows_added || 0),
    matrix_progress: latestSummary.matrix_progress,
    backup_name: String(prepared.backup_name || applied.backup_name || ""),
    backup_folder: String(prepared.backup_folder || applied.backup_folder || ""),
    write_method: "MICROSOFT_GRAPH_CELLS",
  });
  await updateJob({ status: "CONCLUIDO", summary, source_download_url: null, finished_at: new Date().toISOString() });
  console.log(JSON.stringify({ updated: true, summary }));
} catch (error) {
  const message = error instanceof Error ? error.message : "Erro inesperado.";
  try {
    if (jobStarted) await updateJob({
      status: "FALHOU",
      summary: {
        ...(latestSummary || originalSummary || {}),
        operation: "MATRIX_PATCH",
        ...(prepared?.backup_name ? { backup_name: prepared.backup_name, backup_folder: prepared.backup_folder } : {}),
      },
      error_message: message.slice(0, 1000), source_download_url: null, finished_at: new Date().toISOString(),
    });
  } catch {}
  console.error(message);
  process.exitCode = 1;
}
