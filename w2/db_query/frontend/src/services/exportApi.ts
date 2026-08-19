/** Export API helpers: trigger backend export and download files in-browser. */

import { apiClient } from "./api";
import type {
  ExportFormat,
  ExportIntentResponse,
  QueryColumn,
} from "../types/query";

/**
 * Trigger an export download for a given database.
 *
 * The backend responds with the raw file bytes, so this helper turns the
 * response into a Blob, creates an object URL and triggers a download.
 */
export async function downloadQueryExport(params: {
  databaseName: string;
  sql: string;
  format: ExportFormat;
  filename?: string;
  rows?: Record<string, any>[];
  columns?: QueryColumn[];
}): Promise<void> {
  const { databaseName, sql, format, filename, rows, columns } = params;

  const response = await apiClient.post(
    `/api/v1/dbs/${databaseName}/query/export`,
    {
      sql,
      format,
      filename: filename ?? null,
      rows: rows ?? null,
      columns: columns ?? null,
    },
    { responseType: "blob" }
  );

  const disposition = response.headers["content-disposition"] ?? "";
  const match =
    disposition.match(/filename\*=UTF-8''([^;]+)/i) ||
    disposition.match(/filename="?([^";]+)"?/);
  const remoteName = match ? decodeURIComponent(match[1]) : null;

  const blob = response.data as Blob;
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = remoteName || `export.${format}`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  // Release the object URL on the next frame to allow the download to start.
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * Ask the backend to detect whether a natural-language message expresses
 * an export intent, and if so, which format (csv / json).
 */
export async function detectExportIntent(
  message: string
): Promise<ExportIntentResponse> {
  const response = await apiClient.post<ExportIntentResponse>(
    `/api/v1/dbs/query/export-intent`,
    { prompt: message }
  );
  return response.data;
}