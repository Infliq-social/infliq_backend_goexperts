import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from 'prom-client';

export function createMetrics(collectDefaults = true) {
  const registry = new Registry();
  if (collectDefaults) collectDefaultMetrics({ register: registry, prefix: 'realtime_' });
  const metrics = {
    registry,
    socketsConnected: new Gauge({ name: 'realtime_sockets_connected', help: 'Connected sockets on this instance', registers: [registry] }),
    socketEvents: new Counter({
      name: 'realtime_socket_events_total',
      help: 'Socket events handled',
      labelNames: ['event', 'result'],
      registers: [registry],
    }),
    eventLatency: new Histogram({
      name: 'realtime_socket_event_seconds',
      help: 'Socket event handling time until acknowledgement',
      labelNames: ['event'],
      buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5],
      registers: [registry],
    }),
    messagesSent: new Counter({
      name: 'realtime_messages_sent_total',
      help: 'Messages persisted',
      labelNames: ['kind', 'duplicate'],
      registers: [registry],
    }),
    rateLimited: new Counter({ name: 'realtime_rate_limited_total', help: 'Rejected by rate limit', labelNames: ['rule'], registers: [registry] }),
    calls: new Counter({ name: 'realtime_calls_total', help: 'Finished calls', labelNames: ['media', 'end_reason'], registers: [registry] }),
    callSetup: new Histogram({
      name: 'realtime_call_answer_seconds',
      help: 'Time from invite to accept',
      buckets: [1, 2, 5, 10, 20, 30, 45],
      registers: [registry],
    }),
    callConnect: new Histogram({
      name: 'realtime_call_connect_seconds',
      help: 'Time from accept to media connected (ICE)',
      buckets: [0.25, 0.5, 1, 2, 3, 5, 10, 20],
      registers: [registry],
    }),
    callFailures: new Counter({ name: 'realtime_call_failures_total', help: 'Calls ended as failed', labelNames: ['stage'], registers: [registry] }),
    push: new Counter({ name: 'realtime_push_total', help: 'Push deliveries', labelNames: ['provider', 'kind', 'result'], registers: [registry] }),
    http: new Histogram({
      name: 'realtime_http_request_seconds',
      help: 'HTTP request duration',
      labelNames: ['route', 'status'],
      buckets: [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5],
      registers: [registry],
    }),
  };
  return metrics;
}

export type Metrics = ReturnType<typeof createMetrics>;
