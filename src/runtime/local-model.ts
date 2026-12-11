/**
 * Real model execution on the network-local scope.
 *
 * The `local-model:inference` op is IN the closed tool-permission vocabulary
 * (src/domain/permissions.ts, mapped to `network-local-model`), but until now
 * nothing executed it: an unsupported model op failed closed. This module is
 * the first real executor. Its gates, in order, all fail closed:
 *
 * 1. FLAG: the `localModelExecution` feature flag (default OFF) must be
 *    resolved ON by the caller; a capability is constructed with its
 *    resolved flags, so a default build never executes a model.
 * 2. SCOPE: the endpoint must be network-local (src/routing isLocalEndpoint:
 *    localhost / 127.x / ::1 / unix socket). A cloud address is refused
 *    BEFORE any request is attempted; local-only mode stays local-only.
 * 3. PERMISSION: the graph must declare `network-local-model`; the
 *    scheduler's permissionDenial enforces this on every path.
 *
 * The HTTP call itself is synchronous (capabilities are synchronous by
 * contract: run() cannot await) and goes through curl with a hard timeout;
 * a missing binary or a failed request is a failed run, never a partial
 * answer. The envelope carries `text`, `model` and `endpoint`.
 */

import { spawnSync } from "node:child_process";
import { isLocalEndpoint } from "../routing/index.js";

export const LOCAL_MODEL_INFERENCE = "local-model:inference";
/** Hard cap on the subprocess, in milliseconds. */
const CURL_TIMEOUT_MS = 30_000;
/** Output cap: a local model reply is text; refuse absurd payloads. */
const MAX_REPLY_BYTES = 1_000_000;

export interface LocalModelInput {
  readonly endpoint: string;
  readonly model: string;
  readonly prompt: string;
  readonly system?: string;
  readonly temperature?: number;
}

export interface LocalModelOutput {
  readonly model: string;
  readonly endpoint: string;
  readonly text: string;
}

export class LocalModelRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LocalModelRefused";
  }
}

/** Reads the parsed JSON completion body. Exposed for tests. */
function readCompletion(body: string, endpoint: string, model: string): LocalModelOutput {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new LocalModelRefused(`local model at '${endpoint}' returned non-JSON output`);
  }
  if (parsed === null || typeof parsed !== "object") {
    throw new LocalModelRefused(`local model at '${endpoint}' returned a non-object body`);
  }
  // OpenAI-compatible shape (Ollama, llama.cpp server, LiteLLM): choices[0]
  // .message.content. Everything else is refused rather than guessed.
  const choices = (parsed as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    throw new LocalModelRefused(`local model at '${endpoint}' returned no choices`);
  }
  const message = (choices[0] as { message?: unknown }).message;
  if (message === null || typeof message !== "object") {
    throw new LocalModelRefused(`local model at '${endpoint}' returned no message`);
  }
  const text = (message as { content?: unknown }).content;
  if (typeof text !== "string") {
    throw new LocalModelRefused(`local model at '${endpoint}' returned no string content`);
  }
  if (Buffer.byteLength(text, "utf8") > MAX_REPLY_BYTES) {
    throw new LocalModelRefused(`local model reply from '${endpoint}' exceeds the output bound`);
  }
  return { model, endpoint, text };
}

export function createLocalModelInferenceCapability(flags: { localModelExecution: boolean }): {
  name: string;
  version: string;
  inputSchemaHint: string;
  outputs: readonly string[];
  run(input: unknown): LocalModelOutput;
} {
  return {
    name: LOCAL_MODEL_INFERENCE,
    version: "1.0.0",
    inputSchemaHint: "LocalModelInput (endpoint, model, prompt; optional system, temperature)",
    outputs: ["model", "endpoint", "text"],
    run(input: unknown): LocalModelOutput {
      if (!flags.localModelExecution) {
        throw new LocalModelRefused(
          "the 'localModelExecution' feature flag is off; model execution fails closed",
        );
      }
      if (input === null || typeof input !== "object") {
        throw new LocalModelRefused("local-model:inference input must be an object");
      }
      const { endpoint, model, prompt, system, temperature } = input as Partial<LocalModelInput>;
      if (typeof endpoint !== "string" || endpoint.length === 0) {
        throw new LocalModelRefused("local-model:inference requires an endpoint");
      }
      if (typeof model !== "string" || model.length === 0) {
        throw new LocalModelRefused("local-model:inference requires a model name");
      }
      if (typeof prompt !== "string" || prompt.length === 0) {
        throw new LocalModelRefused("local-model:inference requires a prompt");
      }
      if (!isLocalEndpoint(endpoint)) {
        // The gate BEFORE any request: a non-local endpoint is a cloud call.
        throw new LocalModelRefused(
          `endpoint '${endpoint}' is not network-local; refusing to run a model outside ` +
            "the local scope (fail-closed)",
        );
      }
      if (
        temperature !== undefined &&
        (!Number.isFinite(temperature) || temperature < 0 || temperature > 2)
      ) {
        throw new LocalModelRefused("temperature must be a number in [0, 2]");
      }
      const messages: { role: string; content: string }[] = [];
      if (typeof system === "string" && system.length > 0) {
        messages.push({ role: "system", content: system });
      }
      messages.push({ role: "user", content: prompt });
      const payload = JSON.stringify({
        model,
        messages,
        stream: false,
        ...(temperature !== undefined ? { temperature } : {}),
      });

      const probe = spawnSync("curl", ["--version"], {
        timeout: 5_000,
        encoding: "utf8",
        windowsHide: true,
      });
      if (probe.error !== undefined || probe.status !== 0) {
        throw new LocalModelRefused("curl is not available; local model execution cannot run");
      }
      const result = spawnSync(
        "curl",
        [
          "--noproxy",
          "*",
          "-sS",
          "--fail-with-body",
          "--max-time",
          String(Math.round(CURL_TIMEOUT_MS / 1000)),
          "-H",
          "Content-Type: application/json",
          "-d",
          payload,
          new URL("/v1/chat/completions", endpoint).toString(),
        ],
        { timeout: CURL_TIMEOUT_MS, encoding: "buffer", maxBuffer: MAX_REPLY_BYTES + 65_536 },
      );
      if (result.error !== undefined) {
        throw new LocalModelRefused(
          `local model request to '${endpoint}' failed: ${result.error.message}`,
        );
      }
      if (result.status !== 0) {
        throw new LocalModelRefused(
          `local model request to '${endpoint}' failed with curl status ${String(result.status)}`,
        );
      }
      return readCompletion(result.stdout.toString("utf8"), endpoint, model);
    },
  };
}
