import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import {
  DEFAULT_OTEL_ENDPOINT,
  otelEnabledFromEnv,
  otelEndpointFromEnv,
  setRunSiteUrl,
  startStepSpan,
  startLlmSpan,
  withRunSpan,
} from "./instrumentation.js";
import type { Decision } from "./types.js";

describe("otel env resolution", () => {
  it("is off with neither LEAKDOWN_OTEL nor an endpoint set", () => {
    assert.equal(otelEnabledFromEnv({}), false);
    assert.equal(otelEnabledFromEnv({ LEAKDOWN_OTEL: "0" }), false);
    assert.equal(otelEnabledFromEnv({ LEAKDOWN_OTEL: "true" }), false);
  });

  it("turns on with LEAKDOWN_OTEL=1 or either endpoint var", () => {
    assert.equal(otelEnabledFromEnv({ LEAKDOWN_OTEL: "1" }), true);
    assert.equal(otelEnabledFromEnv({ LEAKDOWN_OTEL_ENDPOINT: "http://collector:4318/v1/traces" }), true);
    assert.equal(otelEnabledFromEnv({ OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://collector:4318/v1/traces" }), true);
  });

  it("endpoint precedence: standard var, then LEAKDOWN_OTEL_ENDPOINT, then localhost default", () => {
    assert.equal(
      otelEndpointFromEnv({
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://a:4318/v1/traces",
        LEAKDOWN_OTEL_ENDPOINT: "http://b:4318/v1/traces",
      }),
      "http://a:4318/v1/traces",
    );
    assert.equal(otelEndpointFromEnv({ LEAKDOWN_OTEL_ENDPOINT: "http://b:4318/v1/traces" }), "http://b:4318/v1/traces");
    assert.equal(otelEndpointFromEnv({}), DEFAULT_OTEL_ENDPOINT);
  });
});

describe("span helpers are safe no-ops", () => {
  // whether or not the test process has tracing enabled, the helpers must run
  // the wrapped function and never throw — when disabled this is the whole path
  it("withRunSpan returns the function's result", async () => {
    assert.equal(await withRunSpan(() => Promise.resolve(42)), 42);
  });

  it("step spans accept every call and wrap passes through", async () => {
    const s = startStepSpan(3);
    s.setUrl("https://example.com");
    s.setScreenshot(true);
    s.setDecision({ thought: "t", emotion: "curious", confusion: 2, action: { type: "click", target: "e1" } } as Decision);
    s.markDropoff("walked out");
    assert.equal(await s.wrap(() => Promise.resolve("ran")), "ran");
    s.end();
    setRunSiteUrl("https://example.com");
  });

  it("llm spans pass usage through and propagate rejections", async () => {
    const out = await startLlmSpan({ system: "claude", model: "opus" }, async (llm) => {
      llm.setUsage({ inputTokens: 10, outputTokens: 5, cacheReadTokens: 1, cacheCreateTokens: 2, ms: 123 });
      return "ok";
    });
    assert.equal(out, "ok");
    await assert.rejects(
      startLlmSpan({ system: "claude" }, async () => {
        throw new Error("brain down");
      }),
      /brain down/,
    );
  });
});
