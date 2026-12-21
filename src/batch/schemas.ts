import { z } from 'zod';
import { publicGrafanaUrl } from './grafanaOrigin.ts';

export const PANEL_KINDS = ['line', 'table', 'interval'] as const;
export const TIME_ENCODINGS = ['rfc3339', 'unixSeconds', 'unixMilliseconds'] as const;
export const DATA_FORMATS = ['prometheus-matrix', 'logs-records'] as const;
export const HTTP_SUMMARY_COMPUTED_COLUMNS = ['requests', 'response_seconds', 'mean_s', 'max_s'] as const;

const nonBlankString = (message: string) =>
  z.string({ error: message }).refine((value) => value.trim().length > 0, {
    error: message,
  });
const requiredPanelString = (field: string) => {
  const message = `Панель требует строковое поле ${field}.`;
  return z.string({ error: message }).min(1, { error: message });
};
const panelStringList = (field: string) => {
  const message = `Поле панели ${field} должно быть массивом строк.`;
  return z.array(z.string({ error: message }).min(1, { error: message }), { error: message });
};
const timeEncodingSchema = z.enum(TIME_ENCODINGS, { error: 'Панель требует допустимое timeEncoding.' });
const rankFieldForbidden = z.undefined({ error: 'rankField допустим только для табличных панелей.' }).optional();

export const batchPlanRootSchema = z.strictObject({
  version: z.literal(1),
  goal: nonBlankString('goal: требуется непустая строка.'),
  requests: z.array(z.unknown()).min(1),
});

export const batchRequestItemSchema = z.strictObject({
  id: nonBlankString('id: требуется непустая строка.'),
  why: nonBlankString('why: требуется непустая строка.'),
  argv: z.array(z.string()),
});

export const viewGrafanaSchema = z.looseObject({
  baseUrl: z
    .string({ error: 'grafana.baseUrl требует http(s) без учётных данных, query и fragment.' })
    .refine((value) => publicGrafanaUrl(value) !== null, {
      error: 'grafana.baseUrl требует http(s) без учётных данных, query и fragment.',
    }),
  orgId: z
    .number({ error: 'grafana.orgId требует положительного целого числа.' })
    .int({ error: 'grafana.orgId требует положительного целого числа.' })
    .safe({ error: 'grafana.orgId требует положительного целого числа.' })
    .positive({ error: 'grafana.orgId требует положительного целого числа.' })
    .optional(),
});

export const viewRootSchema = z.looseObject({
  version: z.literal(1, { error: 'View должен содержать version: 1 и panels.' }),
  panels: z.array(z.unknown(), { error: 'View должен содержать version: 1 и panels.' }),
  title: requiredPanelString('title').optional(),
  grafana: z
    .custom<Record<string, unknown>>((value) => value !== null && typeof value === 'object' && !Array.isArray(value), {
      error: 'Панель view должна быть объектом.',
    })
    .pipe(viewGrafanaSchema)
    .optional(),
  timezone: z
    .string({ error: 'View.timezone требует явного часового пояса IANA.' })
    .regex(/^[A-Za-z_][A-Za-z0-9_+./-]*$/u, { error: 'View.timezone требует явного часового пояса IANA.' })
    .superRefine((timezone, ctx) => {
      try {
        new Intl.DateTimeFormat('ru-RU', { timeZone: timezone }).format(0);
      } catch {
        ctx.addIssue({ code: 'custom', message: `Неизвестный часовой пояс: ${timezone}.` });
      }
    }),
});

const yNumber = z.number({ error: 'yMin и yMax требуют двух конечных возрастающих чисел.' }).finite({
  error: 'yMin и yMax требуют двух конечных возрастающих чисел.',
});

const panelPresentationShape = {
  title: requiredPanelString('title').optional(),
  description: requiredPanelString('description').optional(),
  fields: panelStringList('fields').optional(),
  yMin: yNumber.optional(),
  yMax: yNumber.optional(),
};

function checkYRange<T extends { yMin?: number | undefined; yMax?: number | undefined }>(panel: T): boolean {
  if (panel.yMin === undefined && panel.yMax === undefined) return true;
  if (panel.yMin === undefined || panel.yMax === undefined) return false;
  return panel.yMin < panel.yMax;
}

const yRangeOptions = { error: 'yMin и yMax требуют двух конечных возрастающих чисел.' };

export const intervalPanelSchema = z
  .looseObject({
    kind: z.literal('interval'),
    ...panelPresentationShape,
    rankField: rankFieldForbidden,
    startField: requiredPanelString('startField'),
    endField: requiredPanelString('endField'),
    labelField: requiredPanelString('labelField'),
    timeEncoding: timeEncodingSchema,
    format: z.literal('rows-file', { error: 'Интервалы требуют format rows-file и file.' }),
    file: z
      .string({ error: 'Интервалы требуют format rows-file и file.' })
      .min(1, { error: 'Интервалы требуют format rows-file и file.' }),
  })
  .refine(checkYRange, yRangeOptions);

export const lineMatrixPanelSchema = z
  .looseObject({
    kind: z.literal('line'),
    ...panelPresentationShape,
    unit: nonBlankString('Линейная панель требует непустой unit.'),
    rankField: rankFieldForbidden,
    format: z.literal('prometheus-matrix'),
    response: z.string().min(1),
    labelKeys: panelStringList('labelKeys').optional(),
  })
  .refine(checkYRange, yRangeOptions);

export const lineLogsPanelSchema = z
  .looseObject({
    kind: z.literal('line'),
    ...panelPresentationShape,
    unit: nonBlankString('Линейная панель требует непустой unit.'),
    rankField: rankFieldForbidden,
    format: z.literal('logs-records'),
    response: z.string().min(1),
    timeField: requiredPanelString('timeField'),
    valueField: requiredPanelString('valueField'),
    timeEncoding: timeEncodingSchema,
    groupFields: panelStringList('groupFields'),
  })
  .refine(checkYRange, yRangeOptions);

export const tableRowsPanelSchema = z
  .looseObject({
    kind: z.literal('table'),
    ...panelPresentationShape,
    format: z.literal('logs-records', { error: 'Таблица требует logs-records.' }),
    response: z.string().min(1),
    columns: panelStringList('columns').min(1, { error: 'Поле панели columns не может быть пустым.' }),
    rankField: requiredPanelString('rankField').optional(),
  })
  .refine(checkYRange, yRangeOptions)
  .refine((panel) => panel.rankField === undefined || panel.columns.includes(panel.rankField), {
    error: 'rankField должен входить в columns таблицы.',
  });

export const httpSummaryMappingSchema = z
  .looseObject({
    groupFields: panelStringList('groupFields'),
    countField: requiredPanelString('countField'),
    durationSumField: requiredPanelString('durationSumField'),
    maxField: requiredPanelString('maxField'),
  })
  .superRefine((mapping, ctx) => {
    const conflict = mapping.groupFields.find((field) =>
      (HTTP_SUMMARY_COMPUTED_COLUMNS as readonly string[]).includes(field),
    );
    if (conflict) {
      ctx.addIssue({
        code: 'custom',
        message: `В http-summary поле группы ${conflict} совпадает с вычисляемым столбцом.`,
      });
    }
  });

export const tableHttpSummaryPanelSchema = z
  .looseObject({
    kind: z.literal('table'),
    ...panelPresentationShape,
    format: z.literal('logs-records', { error: 'Таблица требует logs-records.' }),
    response: z.string().min(1),
    transform: z.literal('http-summary', { error: 'Неизвестный transform панели.' }),
    mapping: z
      .custom<Record<string, unknown>>(
        (value) => value !== null && typeof value === 'object' && !Array.isArray(value),
        { error: 'Панель view должна быть объектом.' },
      )
      .pipe(httpSummaryMappingSchema),
    rankField: requiredPanelString('rankField').optional(),
  })
  .refine(checkYRange, yRangeOptions)
  .refine(
    (panel) => {
      if (panel.rankField === undefined) return true;
      const valid = new Set<string>([...panel.mapping.groupFields, ...HTTP_SUMMARY_COMPUTED_COLUMNS]);
      return valid.has(panel.rankField);
    },
    { error: 'rankField должен входить в поля группировки или вычисляемые столбцы http-summary.' },
  );

export const baselineManifestSchema = z
  .looseObject({
    version: z.literal(1, { error: 'Baseline должен быть manifest версии 1 с корректными id и responseFile.' }),
    requests: z.array(
      z.looseObject({
        id: z
          .string({ error: 'Baseline должен быть manifest версии 1 с корректными id и responseFile.' })
          .min(1, { error: 'Baseline должен быть manifest версии 1 с корректными id и responseFile.' }),
        responseFile: z
          .string({ error: 'Baseline должен быть manifest версии 1 с корректными id и responseFile.' })
          .min(1, { error: 'Baseline должен быть manifest версии 1 с корректными id и responseFile.' }),
      }),
      { error: 'Baseline должен быть manifest версии 1 с корректными id и responseFile.' },
    ),
  })
  .superRefine((manifest, ctx) => {
    const seen = new Set<string>();
    for (const request of manifest.requests) {
      if (seen.has(request.id)) {
        ctx.addIssue({
          code: 'custom',
          message: `Baseline содержит повторяющийся id источника: ${request.id}.`,
        });
        return;
      }
      seen.add(request.id);
    }
  });
