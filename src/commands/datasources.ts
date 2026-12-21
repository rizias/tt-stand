import { listDatasources } from '../datasource.ts';
import { ToolError } from '../errors.ts';
import { profileTransport } from '../grafanaTransport.ts';
import { requireGrafana, type Profile } from '../profile.ts';
import { ECHO_CONSTANTS, localEcho, type ToolResponse } from '../response.ts';
import { publicUrl } from '../urlRedaction.ts';

export async function runDatasourcesCommand(profile: Profile): Promise<ToolResponse> {
  const grafana = requireGrafana(profile);
  const transport = profileTransport(profile);
  try {
    const items = await listDatasources(transport);
    const logs = items.filter((item) => item.role === 'logs');
    const metrics = items.filter((item) => item.role === 'metrics');
    const other = items.filter((item) => item.role === 'other');
    return {
      ok: true,
      command: 'datasources',
      data: {
        grafanaBaseUrl: publicUrl(transport.baseUrl),
        configured: {
          datasourceUid: grafana.datasourceUid === null ? null : transport.redactMetadata(grafana.datasourceUid),
          metricsDatasourceUid:
            grafana.metricsDatasourceUid === null ? null : transport.redactMetadata(grafana.metricsDatasourceUid),
          logsTransport: grafana.logsTransport,
        },
        logs,
        metrics,
        other,
      },
      summary: {
        totalCount: items.length,
        logsCount: logs.length,
        metricsCount: metrics.length,
        otherCount: other.length,
      },
      echo: {
        ...localEcho('datasources'),
        request: 'GET /api/datasources',
        recordsReturned: items.length,
        order: ECHO_CONSTANTS.order,
        profile: profile.name,
      },
      incomplete: false,
      incompleteReasons: [],
      errorClass: null,
      error: null,
    };
  } catch (cause) {
    if (cause instanceof ToolError) {
      throw cause.withEcho({ profile: profile.name, request: 'GET /api/datasources', ...cause.echo });
    }
    throw cause;
  } finally {
    await transport.close();
  }
}
