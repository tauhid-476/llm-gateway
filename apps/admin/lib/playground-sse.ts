export interface ParsedSseUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface ParsedSseChunkEvent {
  type: "chunk";
  model?: string;
  deltaContent: string;
  usage?: ParsedSseUsage;
}

export interface ParsedSseDoneEvent {
  type: "done";
}

export type ParsedSseLineResult = ParsedSseChunkEvent | ParsedSseDoneEvent | null;

export function parseUsagePayload(candidate: unknown): ParsedSseUsage | null {
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
    return null;
  }

  const record = candidate as Record<string, unknown>;
  const promptTokens = record.prompt_tokens;
  const completionTokens = record.completion_tokens;
  const totalTokens = record.total_tokens;

  if (
    typeof promptTokens !== "number" ||
    !Number.isFinite(promptTokens) ||
    typeof completionTokens !== "number" ||
    !Number.isFinite(completionTokens)
  ) {
    return null;
  }

  return {
    promptTokens,
    completionTokens,
    totalTokens:
      typeof totalTokens === "number" && Number.isFinite(totalTokens)
        ? totalTokens
        : promptTokens + completionTokens,
  };
}

export function parseSseLine(rawLine: string): ParsedSseLineResult {
  const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
  if (!line.startsWith("data:")) {
    return null;
  }

  const data = line.slice(5).trim();
  if (!data) {
    return null;
  }

  if (data === "[DONE]") {
    return { type: "done" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return null;
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }

  const record = parsed as Record<string, unknown>;
  const model =
    typeof record.model === "string" && record.model.trim().length > 0
      ? record.model.trim()
      : undefined;

  let deltaContent = "";
  if (Array.isArray(record.choices)) {
    for (const choice of record.choices) {
      if (!choice || typeof choice !== "object" || Array.isArray(choice)) {
        continue;
      }
      const delta = (choice as Record<string, unknown>).delta;
      if (delta && typeof delta === "object" && !Array.isArray(delta)) {
        const content = (delta as Record<string, unknown>).content;
        if (typeof content === "string") {
          deltaContent += content;
        }
      }
    }
  }

  const usage = parseUsagePayload(record.usage) ?? undefined;

  return {
    type: "chunk",
    ...(model ? { model } : {}),
    deltaContent,
    ...(usage ? { usage } : {}),
  };
}

export async function consumeChatCompletionSseStream(
  body: ReadableStream<Uint8Array>,
  callbacks: {
    onDelta: (deltaContent: string, model?: string) => void;
    onUsage?: (usage: ParsedSseUsage, model?: string) => void;
    onModel?: (model: string) => void;
  },
): Promise<{ sawDone: boolean; model?: string; usage?: ParsedSseUsage }> {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");

  let lineBuffer = "";
  let sawDone = false;
  let lastModel: string | undefined;
  let lastUsage: ParsedSseUsage | undefined;

  const handleLine = (line: string) => {
    const parsed = parseSseLine(line);
    if (!parsed) {
      return;
    }

    if (parsed.type === "done") {
      sawDone = true;
      return;
    }

    if (parsed.model) {
      lastModel = parsed.model;
      callbacks.onModel?.(parsed.model);
    }

    if (parsed.deltaContent.length > 0) {
      callbacks.onDelta(parsed.deltaContent, parsed.model);
    }

    if (parsed.usage) {
      lastUsage = parsed.usage;
      callbacks.onUsage?.(parsed.usage, parsed.model);
    }
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      lineBuffer += decoder.decode(value, { stream: true });
      let newlineIndex = lineBuffer.indexOf("\n");
      while (newlineIndex !== -1) {
        const line = lineBuffer.slice(0, newlineIndex);
        lineBuffer = lineBuffer.slice(newlineIndex + 1);
        handleLine(line);
        newlineIndex = lineBuffer.indexOf("\n");
      }
    }

    lineBuffer += decoder.decode();
    if (lineBuffer.length > 0) {
      handleLine(lineBuffer);
    }
  } finally {
    reader.releaseLock();
  }

  return {
    sawDone,
    model: lastModel,
    usage: lastUsage,
  };
}
