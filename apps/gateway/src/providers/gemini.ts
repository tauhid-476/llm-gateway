import { randomUUID } from "node:crypto";
import { sanitizeSecretStrings } from "../errors.js";
import {
  normalizeFetchError,
  normalizeHttpError,
  ProviderAdapterError,
  type ParsedUpstreamErrorDetails,
} from "./errors.js";
import type {
  OpenAiChatCompletionChoice,
  OpenAiChatCompletionChunk,
  OpenAiChatCompletionRequest,
  OpenAiChatCompletionResponse,
  OpenAiChatMessage,
  OpenAiChunkDeltaToolCall,
  OpenAiContentPart,
  OpenAiToolCall,
  OpenAiUsage,
  ProviderAdapter,
  ProviderCompletionResult,
  ProviderExecuteRequest,
} from "./types.js";

export interface GeminiProviderConfig {
  baseUrl: string;
  apiKey?: string;
  secrets: Array<string | undefined>;
  fetchImpl?: typeof fetch;
}

export interface GeminiPart {
  text?: string;
  thought?: boolean;
  inlineData?: {
    mimeType: string;
    data: string;
  };
  fileData?: {
    mimeType?: string;
    fileUri: string;
  };
  functionCall?: {
    name: string;
    args?: Record<string, unknown>;
  };
  functionResponse?: {
    name: string;
    response: Record<string, unknown>;
  };
}

export interface GeminiContent {
  role: "user" | "model";
  parts: GeminiPart[];
}

export interface GeminiGenerationConfig {
  temperature?: number;
  topP?: number;
  maxOutputTokens?: number;
  stopSequences?: string[];
  candidateCount?: number;
  seed?: number;
  presencePenalty?: number;
  frequencyPenalty?: number;
  responseMimeType?: string;
  responseSchema?: Record<string, unknown>;
}

export interface GeminiRequestBody {
  contents: GeminiContent[];
  systemInstruction?: {
    parts: GeminiPart[];
  };
  generationConfig?: GeminiGenerationConfig;
  tools?: Array<{
    functionDeclarations: Array<{
      name: string;
      description?: string;
      parameters?: Record<string, unknown>;
    }>;
  }>;
  toolConfig?: {
    functionCallingConfig: {
      mode: "NONE" | "AUTO" | "ANY";
      allowedFunctionNames?: string[];
    };
  };
}

export interface GeminiUsageMetadata {
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  totalTokenCount?: number;
  thoughtsTokenCount?: number;
  cachedContentTokenCount?: number;
}

export interface GeminiCandidate {
  content?: {
    role?: string;
    parts?: GeminiPart[];
  };
  finishReason?: string;
  index?: number;
}

export interface GeminiGenerateContentResponse {
  candidates?: GeminiCandidate[];
  usageMetadata?: GeminiUsageMetadata;
  modelVersion?: string;
  responseId?: string;
  promptFeedback?: {
    blockReason?: string;
  };
}

function parseJsonObjectOrWrap(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return { result: parsed };
  } catch {
    return { result: raw };
  }
}

function convertDataUrlToInlineData(url: string): GeminiPart | null {
  const match = /^data:([^;,]+);base64,(.+)$/i.exec(url);
  if (!match || !match[1] || !match[2]) {
    return null;
  }
  return {
    inlineData: {
      mimeType: match[1],
      data: match[2],
    },
  };
}

function convertMessageContentToParts(content: OpenAiChatMessage["content"]): GeminiPart[] {
  if (typeof content === "string") {
    return content.length > 0 ? [{ text: content }] : [];
  }

  if (!Array.isArray(content)) {
    return [];
  }

  const parts: GeminiPart[] = [];
  for (const rawPart of content as OpenAiContentPart[]) {
    if (!rawPart || typeof rawPart !== "object") {
      continue;
    }

    if ((rawPart.type === "text" || rawPart.type === "input_text") && typeof rawPart.text === "string") {
      if (rawPart.text.length > 0) {
        parts.push({ text: rawPart.text });
      }
      continue;
    }

    if (
      rawPart.type === "image_url" &&
      rawPart.image_url &&
      typeof rawPart.image_url === "object" &&
      typeof (rawPart.image_url as { url?: unknown }).url === "string"
    ) {
      const url = (rawPart.image_url as { url: string }).url;
      const inline = convertDataUrlToInlineData(url);
      if (inline) {
        parts.push(inline);
      } else if (url.length > 0) {
        parts.push({
          fileData: {
            fileUri: url,
          },
        });
      }
    }
  }

  return parts;
}

function pushContentWithMerge(
  contents: GeminiContent[],
  role: "user" | "model",
  parts: GeminiPart[],
): void {
  if (parts.length === 0) {
    return;
  }
  const previous = contents.at(-1);
  if (previous && previous.role === role) {
    previous.parts.push(...parts);
  } else {
    contents.push({ role, parts: [...parts] });
  }
}

export function translateOpenAiToGeminiRequest(
  request: OpenAiChatCompletionRequest,
): GeminiRequestBody {
  const systemParts: GeminiPart[] = [];
  const contents: GeminiContent[] = [];
  const toolCallIdToName = new Map<string, string>();

  for (const msg of request.messages) {
    if (!msg || typeof msg !== "object") {
      continue;
    }

    const role = msg.role;

    if (role === "system" || role === "developer") {
      const parts = convertMessageContentToParts(msg.content);
      for (const part of parts) {
        if (typeof part.text === "string" && part.text.length > 0) {
          systemParts.push({ text: part.text });
        }
      }
      continue;
    }

    if (role === "assistant") {
      const parts = convertMessageContentToParts(msg.content);
      if (Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls) {
          if (tc && typeof tc === "object" && tc.function && typeof tc.function.name === "string") {
            if (typeof tc.id === "string" && tc.id.length > 0) {
              toolCallIdToName.set(tc.id, tc.function.name);
            }
            parts.push({
              functionCall: {
                name: tc.function.name,
                args: parseJsonObjectOrWrap(tc.function.arguments ?? "{}"),
              },
            });
          }
        }
      }
      pushContentWithMerge(contents, "model", parts);
      continue;
    }

    if (role === "tool") {
      const resolvedName =
        (typeof msg.name === "string" && msg.name.trim().length > 0 ? msg.name.trim() : undefined) ??
        (typeof msg.tool_call_id === "string" ? toolCallIdToName.get(msg.tool_call_id) : undefined) ??
        "tool";

      const rawText =
        typeof msg.content === "string"
          ? msg.content
          : convertMessageContentToParts(msg.content)
              .map((p) => p.text ?? "")
              .join("");

      pushContentWithMerge(contents, "user", [
        {
          functionResponse: {
            name: resolvedName,
            response: parseJsonObjectOrWrap(rawText),
          },
        },
      ]);
      continue;
    }

    // Default: user (or any custom role mapped to user)
    const userParts = convertMessageContentToParts(msg.content);
    if (userParts.length === 0 && typeof msg.content === "string") {
      userParts.push({ text: "" });
    }
    pushContentWithMerge(contents, "user", userParts);
  }

  if (contents.length === 0 && systemParts.length > 0) {
    contents.push({
      role: "user",
      parts: systemParts.splice(0, systemParts.length),
    });
  }

  const generationConfig: GeminiGenerationConfig = {};
  if (typeof request.temperature === "number" && Number.isFinite(request.temperature)) {
    generationConfig.temperature = request.temperature;
  }
  if (typeof request.top_p === "number" && Number.isFinite(request.top_p)) {
    generationConfig.topP = request.top_p;
  }

  const maxTokens =
    typeof request.max_completion_tokens === "number" && Number.isFinite(request.max_completion_tokens)
      ? request.max_completion_tokens
      : typeof request.max_tokens === "number" && Number.isFinite(request.max_tokens)
        ? request.max_tokens
        : undefined;
  if (maxTokens !== undefined) {
    generationConfig.maxOutputTokens = maxTokens;
  }

  if (typeof request.stop === "string" && request.stop.length > 0) {
    generationConfig.stopSequences = [request.stop];
  } else if (Array.isArray(request.stop)) {
    const stops = request.stop.filter((s): s is string => typeof s === "string" && s.length > 0);
    if (stops.length > 0) {
      generationConfig.stopSequences = stops;
    }
  }

  if (typeof request.n === "number" && Number.isFinite(request.n) && request.n > 0) {
    generationConfig.candidateCount = request.n;
  }
  if (typeof request.seed === "number" && Number.isFinite(request.seed)) {
    generationConfig.seed = request.seed;
  }
  if (
    typeof request.presence_penalty === "number" &&
    Number.isFinite(request.presence_penalty)
  ) {
    generationConfig.presencePenalty = request.presence_penalty;
  }
  if (
    typeof request.frequency_penalty === "number" &&
    Number.isFinite(request.frequency_penalty)
  ) {
    generationConfig.frequencyPenalty = request.frequency_penalty;
  }

  if (request.response_format && typeof request.response_format === "object") {
    if (request.response_format.type === "json_object") {
      generationConfig.responseMimeType = "application/json";
    } else if (request.response_format.type === "json_schema") {
      generationConfig.responseMimeType = "application/json";
      if (request.response_format.json_schema?.schema) {
        generationConfig.responseSchema = request.response_format.json_schema.schema;
      }
    }
  }

  const body: GeminiRequestBody = {
    contents,
  };

  if (systemParts.length > 0) {
    body.systemInstruction = { parts: systemParts };
  }

  if (Object.keys(generationConfig).length > 0) {
    body.generationConfig = generationConfig;
  }

  if (Array.isArray(request.tools) && request.tools.length > 0) {
    const declarations = request.tools
      .filter(
        (tool) =>
          tool &&
          typeof tool === "object" &&
          tool.type === "function" &&
          tool.function &&
          typeof tool.function.name === "string",
      )
      .map((tool) => ({
        name: tool.function.name,
        ...(tool.function.description !== undefined
          ? { description: tool.function.description }
          : {}),
        ...(tool.function.parameters !== undefined
          ? { parameters: tool.function.parameters }
          : {}),
      }));

    if (declarations.length > 0) {
      body.tools = [{ functionDeclarations: declarations }];
    }
  }

  if (request.tool_choice !== undefined) {
    if (request.tool_choice === "none") {
      body.toolConfig = { functionCallingConfig: { mode: "NONE" } };
    } else if (request.tool_choice === "auto") {
      body.toolConfig = { functionCallingConfig: { mode: "AUTO" } };
    } else if (request.tool_choice === "required") {
      body.toolConfig = { functionCallingConfig: { mode: "ANY" } };
    } else if (
      typeof request.tool_choice === "object" &&
      request.tool_choice !== null &&
      request.tool_choice.type === "function" &&
      typeof request.tool_choice.function?.name === "string"
    ) {
      body.toolConfig = {
        functionCallingConfig: {
          mode: "ANY",
          allowedFunctionNames: [request.tool_choice.function.name],
        },
      };
    }
  }

  return body;
}

export function mapGeminiFinishReason(
  finishReason: string | undefined,
  hasToolCalls: boolean,
): string | null {
  if (!finishReason) {
    return null;
  }

  switch (finishReason.toUpperCase()) {
    case "STOP":
      return hasToolCalls ? "tool_calls" : "stop";
    case "MAX_TOKENS":
      return "length";
    case "SAFETY":
    case "RECITATION":
    case "PROHIBITED_CONTENT":
    case "BLOCKLIST":
    case "SPII":
    case "IMAGE_SAFETY":
      return "content_filter";
    case "MALFORMED_FUNCTION_CALL":
      return "tool_calls";
    case "FINISH_REASON_UNSPECIFIED":
    case "OTHER":
      return hasToolCalls ? "tool_calls" : "stop";
    default:
      return hasToolCalls ? "tool_calls" : "stop";
  }
}

export function normalizeGeminiUsage(
  usageMetadata: GeminiUsageMetadata | undefined,
): OpenAiUsage | null {
  if (!usageMetadata || typeof usageMetadata !== "object") {
    return null;
  }

  const promptTokens =
    typeof usageMetadata.promptTokenCount === "number" &&
    Number.isFinite(usageMetadata.promptTokenCount)
      ? usageMetadata.promptTokenCount
      : 0;
  const candidatesTokens =
    typeof usageMetadata.candidatesTokenCount === "number" &&
    Number.isFinite(usageMetadata.candidatesTokenCount)
      ? usageMetadata.candidatesTokenCount
      : 0;
  const thoughtsTokens =
    typeof usageMetadata.thoughtsTokenCount === "number" &&
    Number.isFinite(usageMetadata.thoughtsTokenCount)
      ? usageMetadata.thoughtsTokenCount
      : 0;

  const hasAnyCount =
    usageMetadata.promptTokenCount !== undefined ||
    usageMetadata.candidatesTokenCount !== undefined ||
    usageMetadata.totalTokenCount !== undefined;

  if (!hasAnyCount) {
    return null;
  }

  const completionTokens = candidatesTokens + thoughtsTokens;
  const totalTokens =
    typeof usageMetadata.totalTokenCount === "number" &&
    Number.isFinite(usageMetadata.totalTokenCount)
      ? usageMetadata.totalTokenCount
      : promptTokens + completionTokens;

  const usage: OpenAiUsage = {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: totalTokens,
  };

  if (
    typeof usageMetadata.cachedContentTokenCount === "number" &&
    Number.isFinite(usageMetadata.cachedContentTokenCount) &&
    usageMetadata.cachedContentTokenCount > 0
  ) {
    usage.prompt_tokens_details = {
      cached_tokens: usageMetadata.cachedContentTokenCount,
    };
  }

  return usage;
}

export function normalizeGeminiToOpenAiResponse(
  response: GeminiGenerateContentResponse,
  targetModel: string,
): { body: OpenAiChatCompletionResponse; usage: OpenAiUsage | null } {
  const id = response.responseId
    ? `chatcmpl-${response.responseId}`
    : `chatcmpl-gemini-${randomUUID()}`;
  const created = Math.floor(Date.now() / 1000);
  const model = response.modelVersion?.trim() ? response.modelVersion.trim() : targetModel;

  const candidates = Array.isArray(response.candidates) ? response.candidates : [];
  const choices: OpenAiChatCompletionChoice[] = candidates.map((candidate, idx) => {
    const parts = Array.isArray(candidate.content?.parts) ? candidate.content.parts : [];
    const textParts: string[] = [];
    const toolCalls: OpenAiToolCall[] = [];

    for (const part of parts) {
      if (!part || typeof part !== "object") continue;
      if (typeof part.text === "string" && part.thought !== true) {
        textParts.push(part.text);
      }
      if (part.functionCall && typeof part.functionCall.name === "string") {
        toolCalls.push({
          id: `call_${randomUUID().replaceAll("-", "").slice(0, 12)}`,
          type: "function",
          function: {
            name: part.functionCall.name,
            arguments: JSON.stringify(part.functionCall.args ?? {}),
          },
        });
      }
    }

    const joinedText = textParts.join("");
    const hasToolCalls = toolCalls.length > 0;
    const finishReason =
      mapGeminiFinishReason(candidate.finishReason, hasToolCalls) ??
      (hasToolCalls ? "tool_calls" : "stop");

    return {
      index: typeof candidate.index === "number" ? candidate.index : idx,
      message: {
        role: "assistant",
        content: hasToolCalls && joinedText.length === 0 ? null : joinedText,
        ...(hasToolCalls ? { tool_calls: toolCalls } : {}),
      },
      finish_reason: finishReason,
    };
  });

  if (choices.length === 0 && response.promptFeedback?.blockReason) {
    choices.push({
      index: 0,
      message: {
        role: "assistant",
        content: "",
      },
      finish_reason: "content_filter",
    });
  }

  const usage = normalizeGeminiUsage(response.usageMetadata);

  const body: OpenAiChatCompletionResponse = {
    id,
    object: "chat.completion",
    created,
    model,
    choices,
    ...(usage ? { usage } : {}),
  };

  return { body, usage };
}

export function createGeminiToOpenAiSseTransform(options: {
  targetModel: string;
  secrets?: Array<string | undefined>;
}): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder("utf-8");
  const encoder = new TextEncoder();
  const secrets = (options.secrets ?? []).filter(
    (s): s is string => typeof s === "string" && s.length > 0,
  );

  let streamId = `chatcmpl-gemini-${randomUUID()}`;
  const created = Math.floor(Date.now() / 1000);
  let resolvedModel = options.targetModel;

  let lineBuffer = "";
  let currentDataLines: string[] = [];
  let latestUsage: OpenAiUsage | null = null;
  let emittedAnyChunk = false;
  const sentRoleByIndex = new Set<number>();
  const sentFinishByIndex = new Set<number>();
  const sawToolCallByIndex = new Set<number>();

  const enqueueChunk = (
    controller: TransformStreamDefaultController<Uint8Array>,
    chunk: OpenAiChatCompletionChunk,
  ) => {
    const serialized =
      secrets.length > 0
        ? sanitizeSecretStrings(JSON.stringify(chunk), secrets)
        : JSON.stringify(chunk);
    controller.enqueue(encoder.encode(`data: ${serialized}\n\n`));
    emittedAnyChunk = true;
  };

  const handleEventPayload = (
    rawData: string,
    controller: TransformStreamDefaultController<Uint8Array>,
  ) => {
    const trimmed = rawData.trim();
    if (!trimmed || trimmed === "[DONE]") {
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return;
    }

    const geminiChunk = parsed as GeminiGenerateContentResponse;

    if (typeof geminiChunk.responseId === "string" && geminiChunk.responseId.trim().length > 0) {
      streamId = `chatcmpl-${geminiChunk.responseId.trim()}`;
    }
    if (
      typeof geminiChunk.modelVersion === "string" &&
      geminiChunk.modelVersion.trim().length > 0
    ) {
      resolvedModel = geminiChunk.modelVersion.trim();
    }

    const parsedUsage = normalizeGeminiUsage(geminiChunk.usageMetadata);
    if (parsedUsage) {
      latestUsage = parsedUsage;
    }

    const candidates = Array.isArray(geminiChunk.candidates) ? geminiChunk.candidates : [];
    for (let i = 0; i < candidates.length; i += 1) {
      const candidate = candidates[i];
      if (!candidate) continue;

      const choiceIndex = typeof candidate.index === "number" ? candidate.index : i;
      const parts = Array.isArray(candidate.content?.parts) ? candidate.content.parts : [];

      const textParts: string[] = [];
      const deltaToolCalls: OpenAiChunkDeltaToolCall[] = [];

      for (const part of parts) {
        if (!part || typeof part !== "object") continue;
        if (typeof part.text === "string" && part.thought !== true && part.text.length > 0) {
          textParts.push(part.text);
        }
        if (part.functionCall && typeof part.functionCall.name === "string") {
          sawToolCallByIndex.add(choiceIndex);
          deltaToolCalls.push({
            index: deltaToolCalls.length,
            id: `call_${randomUUID().replaceAll("-", "").slice(0, 12)}`,
            type: "function",
            function: {
              name: part.functionCall.name,
              arguments: JSON.stringify(part.functionCall.args ?? {}),
            },
          });
        }
      }

      const contentText = textParts.join("");
      const hasContent = contentText.length > 0 || deltaToolCalls.length > 0;
      const finishReason = mapGeminiFinishReason(
        candidate.finishReason,
        sawToolCallByIndex.has(choiceIndex),
      );

      if (hasContent) {
        const includeRole = !sentRoleByIndex.has(choiceIndex);
        if (includeRole) {
          sentRoleByIndex.add(choiceIndex);
        }

        enqueueChunk(controller, {
          id: streamId,
          object: "chat.completion.chunk",
          created,
          model: resolvedModel,
          choices: [
            {
              index: choiceIndex,
              delta: {
                ...(includeRole ? { role: "assistant" } : {}),
                ...(contentText.length > 0 ? { content: contentText } : {}),
                ...(deltaToolCalls.length > 0 ? { tool_calls: deltaToolCalls } : {}),
              },
              finish_reason: null,
            },
          ],
        });
      }

      if (finishReason !== null && !sentFinishByIndex.has(choiceIndex)) {
        const includeRole = !sentRoleByIndex.has(choiceIndex);
        if (includeRole) {
          sentRoleByIndex.add(choiceIndex);
        }
        sentFinishByIndex.add(choiceIndex);

        enqueueChunk(controller, {
          id: streamId,
          object: "chat.completion.chunk",
          created,
          model: resolvedModel,
          choices: [
            {
              index: choiceIndex,
              delta: includeRole ? { role: "assistant" } : {},
              finish_reason: finishReason,
            },
          ],
        });
      }
    }
  };

  const processLine = (
    rawLine: string,
    controller: TransformStreamDefaultController<Uint8Array>,
  ) => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;

    if (line === "") {
      if (currentDataLines.length > 0) {
        handleEventPayload(currentDataLines.join("\n"), controller);
        currentDataLines = [];
      }
      return;
    }

    if (line.startsWith(":")) {
      return;
    }

    if (line.startsWith("data:")) {
      const value = line.slice(5);
      currentDataLines.push(value.startsWith(" ") ? value.slice(1) : value);
    }
  };

  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      lineBuffer += decoder.decode(chunk, { stream: true });
      let newlineIndex = lineBuffer.indexOf("\n");
      while (newlineIndex !== -1) {
        const line = lineBuffer.slice(0, newlineIndex);
        lineBuffer = lineBuffer.slice(newlineIndex + 1);
        processLine(line, controller);
        newlineIndex = lineBuffer.indexOf("\n");
      }
    },
    flush(controller) {
      lineBuffer += decoder.decode();
      if (lineBuffer.length > 0) {
        processLine(lineBuffer, controller);
        lineBuffer = "";
      }
      if (currentDataLines.length > 0) {
        handleEventPayload(currentDataLines.join("\n"), controller);
        currentDataLines = [];
      }

      if (emittedAnyChunk && sentFinishByIndex.size === 0) {
        sentFinishByIndex.add(0);
        enqueueChunk(controller, {
          id: streamId,
          object: "chat.completion.chunk",
          created,
          model: resolvedModel,
          choices: [
            {
              index: 0,
              delta: sentRoleByIndex.has(0) ? {} : { role: "assistant" },
              finish_reason: sawToolCallByIndex.has(0) ? "tool_calls" : "stop",
            },
          ],
        });
      }

      if (latestUsage) {
        enqueueChunk(controller, {
          id: streamId,
          object: "chat.completion.chunk",
          created,
          model: resolvedModel,
          choices: [],
          usage: latestUsage,
        });
      }

      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
    },
  });
}

function parseGeminiErrorBody(rawText: string): ParsedUpstreamErrorDetails | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return undefined;
  }

  const candidate = Array.isArray(parsed) ? parsed[0] : parsed;
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
    return undefined;
  }

  const errorField = (candidate as Record<string, unknown>).error;
  if (!errorField || typeof errorField !== "object" || Array.isArray(errorField)) {
    return undefined;
  }

  const record = errorField as Record<string, unknown>;
  const geminiStatus = typeof record.status === "string" ? record.status : undefined;
  const message = typeof record.message === "string" ? record.message : undefined;

  let code: string | undefined;
  if (geminiStatus) {
    code = geminiStatus.toLowerCase();
  }

  return {
    message,
    code,
  };
}

export function createGeminiAdapter(config: GeminiProviderConfig): ProviderAdapter {
  const baseUrl = config.baseUrl.replace(/\/+$/, "");
  const defaultFetch = config.fetchImpl ?? fetch;
  const secrets = [...config.secrets, config.apiKey].filter(
    (s): s is string => typeof s === "string" && s.length > 0,
  );

  return {
    name: "gemini",

    async chatCompletion(request: ProviderExecuteRequest): Promise<ProviderCompletionResult> {
      if (!config.apiKey) {
        throw new ProviderAdapterError({
          provider: "gemini",
          status: 503,
          type: "server_error",
          code: "provider_not_configured",
          message: "Upstream provider 'gemini' API key is not configured",
          reason: "misconfigured",
          retryable: true,
        });
      }

      const fetchFn = request.fetchImpl ?? defaultFetch;
      const encodedModel = encodeURIComponent(request.targetModel);
      const endpointUrl = request.stream
        ? `${baseUrl}/models/${encodedModel}:streamGenerateContent?alt=sse`
        : `${baseUrl}/models/${encodedModel}:generateContent`;

      const headers = new Headers({
        "content-type": "application/json",
        "x-goog-api-key": config.apiKey,
      });

      const requestId = request.passthroughHeaders.get("x-request-id");
      if (requestId) {
        headers.set("x-request-id", requestId);
      }

      const geminiPayload = translateOpenAiToGeminiRequest(request.body);

      let upstreamResponse: Response;
      try {
        upstreamResponse = await fetchFn(endpointUrl, {
          method: "POST",
          headers,
          body: JSON.stringify(geminiPayload),
          signal: request.signal,
        });
      } catch (err) {
        throw normalizeFetchError(err, {
          provider: "gemini",
          signal: request.signal,
          secrets,
        });
      }

      if (!upstreamResponse.ok) {
        let rawText = "";
        try {
          rawText = await upstreamResponse.text();
        } catch (err) {
          throw normalizeFetchError(err, {
            provider: "gemini",
            signal: request.signal,
            secrets,
          });
        }

        throw normalizeHttpError({
          provider: "gemini",
          status: upstreamResponse.status,
          headers: upstreamResponse.headers,
          rawText,
          secrets,
          parsed: parseGeminiErrorBody(rawText),
        });
      }

      const contentType = upstreamResponse.headers.get("content-type")?.toLowerCase() ?? "";
      const isSseResponse = contentType.includes("text/event-stream");

      if (request.stream && isSseResponse) {
        if (!upstreamResponse.body) {
          throw new ProviderAdapterError({
            provider: "gemini",
            status: 502,
            type: "server_error",
            code: "upstream_invalid_response",
            message: "Upstream Gemini returned an empty streaming body",
            reason: "invalid_response",
            retryable: true,
          });
        }

        const normalizedStream = upstreamResponse.body.pipeThrough(
          createGeminiToOpenAiSseTransform({
            targetModel: request.targetModel,
            secrets,
          }),
        );

        return {
          kind: "stream",
          status: upstreamResponse.status,
          headers: upstreamResponse.headers,
          stream: normalizedStream,
        };
      }

      let rawText: string;
      try {
        rawText = await upstreamResponse.text();
      } catch (err) {
        throw normalizeFetchError(err, {
          provider: "gemini",
          signal: request.signal,
          secrets,
        });
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        throw new ProviderAdapterError({
          provider: "gemini",
          status: 502,
          type: "server_error",
          code: "upstream_invalid_response",
          message: `Upstream Gemini returned non-JSON response (status ${upstreamResponse.status})`,
          reason: "invalid_response",
          retryable: true,
        });
      }

      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new ProviderAdapterError({
          provider: "gemini",
          status: 502,
          type: "server_error",
          code: "upstream_invalid_response",
          message: "Upstream Gemini returned malformed JSON payload",
          reason: "invalid_response",
          retryable: true,
        });
      }

      const geminiJson = parsed as GeminiGenerateContentResponse;
      if (!Array.isArray(geminiJson.candidates) && !geminiJson.promptFeedback?.blockReason) {
        throw new ProviderAdapterError({
          provider: "gemini",
          status: 502,
          type: "server_error",
          code: "upstream_invalid_response",
          message: "Upstream Gemini response missing candidates",
          reason: "invalid_response",
          retryable: true,
        });
      }

      const normalized = normalizeGeminiToOpenAiResponse(geminiJson, request.targetModel);
      const safeBody =
        secrets.length > 0
          ? (JSON.parse(sanitizeSecretStrings(JSON.stringify(normalized.body), secrets)) as typeof normalized.body)
          : normalized.body;

      return {
        kind: "json",
        status: upstreamResponse.status,
        headers: upstreamResponse.headers,
        body: safeBody,
        usage: normalized.usage,
      };
    },
  };
}
