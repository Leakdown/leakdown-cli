/**
 * OpenTelemetry OTLP tracing, off by default.
 *
 * Enabled by `LEAKDOWN_OTEL=1`, or by setting an endpoint var (either one is
 * enough). When enabled, a NodeSDK exports spans as OTLP/JSON to
 * `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` ?? `LEAKDOWN_OTEL_ENDPOINT` ??
 * http://localhost:4318/v1/traces, with `service.name = "leakdown-cli"`.
 *
 * When disabled, the SDK packages are never even loaded (the import below is
 * dynamic and inside the `if`), no exporter exists so no network happens, and
 * every helper here returns a no-op — the CLI behaves exactly as without this
 * module. cli.ts imports this file first so the SDK is registered before any
 * other module runs.
 */
import { context, trace, SpanStatusCode, type Span } from "@opentelemetry/api";
import type { NodeSDK } from "@opentelemetry/sdk-node";
import { loadDotEnv } from "./env.js";
import type { Decision } from "./types.js";
import { VERSION } from "./version.js";

// read .env before resolving the env vars below, so LEAKDOWN_OTEL works from
// .env like every other LEAKDOWN_* var (this module loads before cli.ts's own
// loadDotEnv() call would have run)
loadDotEnv();

export const DEFAULT_OTEL_ENDPOINT = "http://localhost:4318/v1/traces";

/** Pure so tests can drive it with a fake env; the module reads process.env once. */
export function otelEnabledFromEnv(env: Record<string, string | undefined>): boolean {
  return env.LEAKDOWN_OTEL === "1" || !!env.LEAKDOWN_OTEL_ENDPOINT || !!env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
}

/** Endpoint precedence: the standard var, then ours, then localhost. */
export function otelEndpointFromEnv(env: Record<string, string | undefined>): string {
  return env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT ?? env.LEAKDOWN_OTEL_ENDPOINT ?? DEFAULT_OTEL_ENDPOINT;
}

export const otelEnabled = otelEnabledFromEnv(process.env);

const tracer = trace.getTracer("leakdown-cli", VERSION);

let sdk: NodeSDK | null = null;
let runSpan: Span | null = null;
let shutdownStarted = false;

if (otelEnabled) {
  // dynamic so a disabled run never loads the SDK packages at all
  const [{ NodeSDK }, { OTLPTraceExporter }, { resourceFromAttributes }, { SemanticResourceAttributes }] = await Promise.all([
    import("@opentelemetry/sdk-node"),
    import("@opentelemetry/exporter-trace-otlp-http"),
    import("@opentelemetry/resources"),
    import("@opentelemetry/semantic-conventions"),
  ]);
  sdk = new NodeSDK({
    resource: resourceFromAttributes({
      [SemanticResourceAttributes.SERVICE_NAME]: "leakdown-cli",
      [SemanticResourceAttributes.SERVICE_VERSION]: VERSION,
    }),
    traceExporter: new OTLPTraceExporter({ url: otelEndpointFromEnv(process.env) }),
  });
  sdk.start();
  // normal exit (incl. process.exitCode): end the run span and flush before the
  // process goes away — BatchSpanProcessor would otherwise drop the tail
  process.on("beforeExit", () => {
    runSpan?.end();
    if (sdk && !shutdownStarted) {
      shutdownStarted = true;
      void sdk.shutdown().catch(() => {});
    }
  });
}

/**
 * Run the whole CLI inside one `leakdown.run` span — one trace per run, parent
 * of every step span. No-op (returns fn's result directly) when disabled.
 */
export function withRunSpan<T>(fn: () => T): T {
  if (!otelEnabled) return fn();
  runSpan = tracer.startSpan("leakdown.run");
  return context.with(trace.setSpan(context.active(), runSpan), fn);
}

/** Set `site.url` on the run span once the target is known. */
export function setRunSiteUrl(url: string): void {
  runSpan?.setAttribute("site.url", url);
}

export interface StepSpan {
  setUrl(url: string): void;
  setScreenshot(taken: boolean): void;
  setDecision(d: Decision): void;
  /** A walk-out: ERROR status + dropoff=true on the step span */
  markDropoff(message: string): void;
  /** Run fn with this span active, so LLM spans created inside become its children */
  wrap<T>(fn: () => T): T;
  end(): void;
}

const NOOP_STEP: StepSpan = {
  setUrl() {},
  setScreenshot() {},
  setDecision() {},
  markDropoff() {},
  wrap: (fn) => fn(),
  end() {},
};

/** One `leakdown.step` span per agent iteration. No-op when disabled. */
export function startStepSpan(n: number): StepSpan {
  if (!otelEnabled) return NOOP_STEP;
  const span = tracer.startSpan("leakdown.step", { attributes: { "step.n": n } });
  return {
    setUrl: (url) => span.setAttribute("step.url", url),
    setScreenshot: (taken) => span.setAttribute("screenshot", taken),
    setDecision: (d) => {
      span.setAttribute("decision.action", JSON.stringify(d.action).slice(0, 300));
      span.setAttribute("decision.confusion", d.confusion);
      span.setAttribute("decision.emotion", d.emotion);
    },
    markDropoff: (message) => {
      span.setAttribute("dropoff", true);
      span.setStatus({ code: SpanStatusCode.ERROR, message: message.slice(0, 300) });
    },
    wrap: (fn) => context.with(trace.setSpan(context.active(), span), fn),
    end: () => span.end(),
  };
}

export interface LlmSpan {
  /** Mapped from the per-call record: tokens the CLI reported plus wall-clock ms */
  setUsage(u: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheCreateTokens: number; ms: number }): void;
}

const NOOP_LLM: LlmSpan = { setUsage() {} };

/**
 * One `gen_ai.client.inference` span per brain CLI call, a child of whatever
 * step span is active (startActiveSpan reads the OTel context). No-op when
 * disabled. Exceptions are recorded on the span and rethrown — a failed call
 * is still a call worth seeing.
 */
export function startLlmSpan<T>(
  info: { system: string; model?: string },
  fn: (span: LlmSpan) => Promise<T>,
): Promise<T> {
  if (!otelEnabled) return fn(NOOP_LLM);
  return tracer.startActiveSpan("gen_ai.client.inference", async (span) => {
    span.setAttribute("gen_ai.system", info.system);
    if (info.model) span.setAttribute("gen_ai.request.model", info.model);
    try {
      return await fn({
        setUsage: ({ inputTokens, outputTokens, cacheReadTokens, cacheCreateTokens, ms }) => {
          span.setAttribute("gen_ai.usage.input_tokens", inputTokens);
          span.setAttribute("gen_ai.usage.output_tokens", outputTokens);
          span.setAttribute("gen_ai.usage.cache_read_input_tokens", cacheReadTokens);
          span.setAttribute("gen_ai.usage.cache_creation_input_tokens", cacheCreateTokens);
          span.setAttribute("llm.ms", ms);
        },
      });
    } catch (e) {
      span.recordException(e as Error);
      span.setStatus({ code: SpanStatusCode.ERROR, message: (e as Error).message.slice(0, 300) });
      throw e;
    } finally {
      span.end();
    }
  });
}
