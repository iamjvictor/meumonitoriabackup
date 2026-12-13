/**
 * Eventos estruturados de vídeo (uma linha JSON no stdout). No Cloud Run viram jsonPayload no Cloud Logging,
 * que alimenta as métricas em deploy/observability/video. Nunca inclui URL assinada, token ou dado pessoal além de IDs.
 */
export type VideoTelemetry = (event: string, fields: Record<string, unknown>) => void;

export const consoleVideoTelemetry: VideoTelemetry = (event, fields) => {
  console.info(JSON.stringify({ level: 'info', event, ...fields }));
};
