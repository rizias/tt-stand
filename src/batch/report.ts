import { dirname, resolve } from 'node:path';
import type { ParsedValues } from '../cli/args.ts';
import { ArgumentError, ToolError } from '../errors.ts';
import { normalizePath, normalizePathFrom } from '../paths.ts';
import { readQueryFile } from '../queryFile.ts';
import type { PreparedBatch } from './plan.ts';
import {
  baselineManifestSchema,
  DATA_FORMATS,
  intervalPanelSchema,
  lineLogsPanelSchema,
  lineMatrixPanelSchema,
  PANEL_KINDS,
  tableHttpSummaryPanelSchema,
  tableRowsPanelSchema,
  viewRootSchema,
} from './schemas.ts';

export interface ReportOptions {
  viewPath: string;
  baselineManifestPath: string | null;
}
export interface ReportResult {
  reportFile: string;
  analysisFile?: string;
  tableFiles: string[];
  panelErrors: Array<{ id: string; text: string }>;
  incompleteReasons: unknown[];
}
interface Renderer {
  renderReport(options: {
    manifestPath: string;
    viewPath: string;
    outputDirectory: string;
    baselineManifestPath: string | null;
  }): Promise<ReportResult>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function safeTag(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  return Array.isArray(value) ? 'array' : typeof value;
}

function parseJsonValue(file: string, label: string): unknown {
  const text = readQueryFile(file);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new ArgumentError(`${label} ${file}: файл должен содержать корректный JSON.`);
  }
}

function readObjectDocument(file: string, label = 'Файл'): Record<string, unknown> {
  const value = parseJsonValue(file, label);
  if (!isRecord(value)) {
    throw new ArgumentError(`${label} ${file}: требуется объект JSON.`);
  }
  return value;
}

function firstIssueMessage(issues: ReadonlyArray<{ message: string }>, fallback: string): string {
  return issues[0]?.message ?? fallback;
}

function checkResponseFormat(panel: Record<string, unknown>, batch: PreparedBatch): void {
  if (typeof panel.response !== 'string' || !batch.requests.some((item) => item.id === panel.response)) {
    throw new ArgumentError(`Источник панели не входит в пакет: ${safeTag(panel.response)}.`);
  }
  if (typeof panel.format !== 'string' || !(DATA_FORMATS as readonly string[]).includes(panel.format)) {
    throw new ArgumentError(`Неизвестный format панели: ${safeTag(panel.format)}.`);
  }
}

function checkIntervalPanel(panel: Record<string, unknown>, base: string): void {
  const parsed = intervalPanelSchema.safeParse(panel);
  if (!parsed.success) {
    throw new ArgumentError(firstIssueMessage(parsed.error.issues, 'Панель интервалов содержит некорректные поля.'));
  }
  const rows = parseJsonValue(normalizePathFrom(base, parsed.data.file), 'Файл интервалов');
  if (!Array.isArray(rows)) throw new ArgumentError('Файл интервалов должен содержать массив.');
}

function checkLinePanel(panel: Record<string, unknown>, batch: PreparedBatch): void {
  if (typeof panel.unit !== 'string' || panel.unit.trim().length === 0) {
    throw new ArgumentError('Линейная панель требует непустой unit.');
  }
  if (panel.rankField !== undefined) {
    throw new ArgumentError('rankField допустим только для табличных панелей.');
  }
  checkResponseFormat(panel, batch);
  const schema = panel.format === 'prometheus-matrix' ? lineMatrixPanelSchema : lineLogsPanelSchema;
  const parsed = schema.safeParse(panel);
  if (!parsed.success) {
    throw new ArgumentError(firstIssueMessage(parsed.error.issues, 'Линейная панель содержит некорректные поля.'));
  }
}

function checkTablePanel(panel: Record<string, unknown>, batch: PreparedBatch): void {
  if (panel.format !== 'logs-records') throw new ArgumentError('Таблица требует logs-records.');
  checkResponseFormat(panel, batch);
  if (panel.transform !== undefined && panel.transform !== 'http-summary') {
    throw new ArgumentError('Неизвестный transform панели.');
  }
  const schema = panel.transform === undefined ? tableRowsPanelSchema : tableHttpSummaryPanelSchema;
  const parsed = schema.safeParse(panel);
  if (!parsed.success) {
    throw new ArgumentError(firstIssueMessage(parsed.error.issues, 'Табличная панель содержит некорректные поля.'));
  }
}

function checkPanel(raw: unknown, batch: PreparedBatch, base: string): void {
  if (!isRecord(raw)) {
    throw new ArgumentError('Панель view должна быть объектом.');
  }
  if (typeof raw.kind !== 'string' || !(PANEL_KINDS as readonly string[]).includes(raw.kind)) {
    throw new ArgumentError(`Неизвестный kind панели: ${safeTag(raw.kind)}.`);
  }
  if (raw.kind === 'interval') return checkIntervalPanel(raw, base);
  if (raw.kind === 'line') return checkLinePanel(raw, batch);
  checkTablePanel(raw, batch);
}

function checkViewRoot(view: Record<string, unknown>): unknown[] {
  const parsed = viewRootSchema.safeParse(view);
  if (!parsed.success) {
    throw new ArgumentError(firstIssueMessage(parsed.error.issues, 'View содержит некорректные поля.'));
  }
  return parsed.data.panels;
}

function checkBaselineManifest(baselineManifestPath: string): void {
  const baseline = readObjectDocument(baselineManifestPath, 'Baseline');
  const parsed = baselineManifestSchema.safeParse(baseline);
  if (!parsed.success) {
    throw new ArgumentError(
      firstIssueMessage(parsed.error.issues, 'Baseline должен быть manifest версии 1 с корректными id и responseFile.'),
    );
  }
}

export function prepareReport(values: ParsedValues, batch: PreparedBatch): ReportOptions | null {
  if (values.view === undefined) {
    if (values.baseline !== undefined) throw new ArgumentError('--baseline требует --view.');
    return null;
  }
  const viewPath = resolve(normalizePath(values.view));
  const panels = checkViewRoot(readObjectDocument(viewPath));
  const base = dirname(viewPath);
  for (const panel of panels) checkPanel(panel, batch, base);
  const baselineManifestPath = values.baseline === undefined ? null : resolve(normalizePath(values.baseline));
  if (baselineManifestPath !== null) {
    checkBaselineManifest(baselineManifestPath);
  }
  return { viewPath, baselineManifestPath };
}

export async function renderBatchReport(
  options: ReportOptions,
  manifestPath: string,
  outputDirectory: string,
): Promise<ReportResult> {
  try {
    const renderer = (await import(
      new URL('../../skills/tt-stand/references/analysis/render.mjs', import.meta.url).href
    )) as Renderer;
    return await renderer.renderReport({ ...options, manifestPath, outputDirectory });
  } catch (cause) {
    throw new ToolError('report_render_failed', `Представление не построено: ${(cause as Error).message}`);
  }
}
