import type { SamplingStep, WorkflowStep } from "./types.js";
import type { ExecutionState, WorkflowServer } from "./executor.js";
import { resolveTemplate } from "./templates.js";

/** Shared heuristic, so runtime parsing and compose-time validation cannot disagree. */
export function detectJsonIntent(step: {
  prompt?: string;
  systemPrompt?: string;
}): boolean {
  const haystack =
    `${step.systemPrompt || ""} ${step.prompt || ""}`.toLowerCase();
  return (
    haystack.includes("json") ||
    haystack.includes("respond only with") ||
    haystack.includes("output format:")
  );
}

/** Tracks depth and skips string literals; -1 when no balanced closer exists. */
function matchingClose(s: string, start: number): number {
  let depth = 0;
  let inStr = false;
  let quote = "";
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (c === "\\") {
        i++;
        continue;
      }
      if (c === quote) inStr = false;
      continue;
    }
    if (c === '"' || c === "'") {
      inStr = true;
      quote = c;
    } else if (c === "{" || c === "[") {
      depth++;
    } else if (c === "}" || c === "]") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Extract the first parseable JSON object/array embedded in `text`. */
export function extractJson(text: string): string | null {
  const MAX_CANDIDATES = 100;
  let tried = 0;
  for (let i = 0; i < text.length && tried < MAX_CANDIDATES; i++) {
    const ch = text[i];
    if (ch !== "{" && ch !== "[") continue;
    const end = matchingClose(text, i);
    if (end === -1) continue;
    tried++;
    const candidate = text.substring(i, end + 1);
    try {
      JSON.parse(candidate);
      return candidate;
    } catch {
      // try the next opener
    }
  }
  return null;
}

function parseJsonResponse(text: string, step: WorkflowStep): unknown {
  let result: unknown;
  try {
    result = JSON.parse(text);
  } catch {
    const extracted = extractJson(text);
    if (extracted === null) {
      throw new Error(
        `Sampling step "${step.id}" requested JSON, but the model returned invalid JSON.`,
      );
    }
    result = JSON.parse(extracted);
  }

  const config = step.config as SamplingStep;
  const expectedFields = config.responseSchema ?? {};
  if (Object.keys(expectedFields).length === 0) return result;
  if (result === null || typeof result !== "object" || Array.isArray(result)) {
    throw new Error(
      `Sampling step "${step.id}" expected a JSON object with fields: ${Object.keys(expectedFields).join(", ")}.`,
    );
  }

  for (const [field, expectedType] of Object.entries(expectedFields)) {
    if (!Object.prototype.hasOwnProperty.call(result, field)) {
      throw new Error(
        `Sampling step "${step.id}" returned JSON without required field "${field}".`,
      );
    }
    const value = (result as Record<string, unknown>)[field];
    const matches =
      expectedType === "array"
        ? Array.isArray(value)
        : expectedType === "object"
          ? value !== null && typeof value === "object" && !Array.isArray(value)
          : typeof value === expectedType;
    if (!matches) {
      throw new Error(
        `Sampling step "${step.id}" returned field "${field}" as ${Array.isArray(value) ? "array" : value === null ? "null" : typeof value}; expected ${expectedType}.`,
      );
    }
  }
  return result;
}

function buildPrompt(config: SamplingStep, state: ExecutionState): string {
  let prompt: string;
  if (config.content && config.content.length > 0) {
    prompt = config.content
      .filter((c): c is { type: "text"; text: string } => c.type === "text")
      .map((c) => resolveTemplate(c.text, state.params, state.steps))
      .join("\n");
  } else {
    prompt = resolveTemplate(config.prompt || "", state.params, state.steps);
  }

  if (config.responseSchema && Object.keys(config.responseSchema).length > 0) {
    const fields = Object.entries(config.responseSchema)
      .map(([name, type]) => `- ${name} (${type})`)
      .join("\n");
    prompt += `\n\nRespond with a JSON object containing exactly these fields:\n${fields}`;
  }
  return prompt;
}

export async function executeSampling(
  step: WorkflowStep,
  state: ExecutionState,
  server: WorkflowServer,
): Promise<void> {
  const config = step.config as SamplingStep;
  const jsonMode =
    config.responseFormat === "json" ||
    Boolean(
      config.responseSchema && Object.keys(config.responseSchema).length > 0,
    ) ||
    detectJsonIntent(config);

  const response = await server.createMessage({
    prompt: buildPrompt(config, state),
    systemPrompt: config.systemPrompt
      ? resolveTemplate(config.systemPrompt, state.params, state.steps)
      : undefined,
    maxTokens: config.maxTokens,
  });

  const text = response.content?.text ?? "";
  let result: unknown = text;
  if (jsonMode) {
    result = parseJsonResponse(text, step);
  }

  state.steps[step.id] = result;
  state.status[step.id] = "success";
  state.completed.push(step.id);
}
