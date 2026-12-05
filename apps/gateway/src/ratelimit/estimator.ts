import type {
  OpenAiChatCompletionRequest,
  OpenAiChatCompletionResponse,
  OpenAiChatMessage,
} from "../providers/types.js";
import {
  calculateCostNanodollars,
  getModelPricing,
  type ModelPricing,
} from "./pricing.js";

const CHARS_PER_TOKEN = 4;
const TOKENS_PER_MESSAGE_OVERHEAD = 4;
const REPLY_PRIMING_TOKENS = 3;
const TOKENS_PER_IMAGE_PART = 85;

export interface RequestConsumptionEstimate {
  estimatedPromptTokens: number;
  estimatedCompletionTokens: number;
  estimatedTotalTokens: number;
  estimatedCostNanodollars: number;
  pricing: ModelPricing;
}

export function estimateTextTokens(text: string): number {
  if (!text) {
    return 0;
  }
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

function estimateMessageTokens(message: OpenAiChatMessage): number {
  let tokens = TOKENS_PER_MESSAGE_OVERHEAD;

  if (typeof message.name === "string" && message.name.length > 0) {
    tokens += estimateTextTokens(message.name);
  }

  if (typeof message.content === "string") {
    tokens += estimateTextTokens(message.content);
  } else if (Array.isArray(message.content)) {
    for (const part of message.content) {
      if (!part || typeof part !== "object") {
        continue;
      }
      if ((part.type === "text" || part.type === "input_text") && typeof part.text === "string") {
        tokens += estimateTextTokens(part.text);
      } else if (part.type === "image_url") {
        tokens += TOKENS_PER_IMAGE_PART;
      }
    }
  }

  if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
    tokens += estimateTextTokens(JSON.stringify(message.tool_calls));
  }

  return tokens;
}

export function estimatePromptTokens(request: OpenAiChatCompletionRequest): number {
  let total = REPLY_PRIMING_TOKENS;

  if (Array.isArray(request.messages)) {
    for (const message of request.messages) {
      if (message && typeof message === "object") {
        total += estimateMessageTokens(message);
      }
    }
  }

  if (Array.isArray(request.tools) && request.tools.length > 0) {
    total += estimateTextTokens(JSON.stringify(request.tools));
  }

  return Math.max(1, total);
}

export function resolveEstimatedCompletionTokens(
  request: OpenAiChatCompletionRequest,
  defaultMaxTokens: number,
): number {
  const rawMax =
    typeof request.max_completion_tokens === "number" &&
    Number.isFinite(request.max_completion_tokens) &&
    request.max_completion_tokens > 0
      ? Math.ceil(request.max_completion_tokens)
      : typeof request.max_tokens === "number" &&
          Number.isFinite(request.max_tokens) &&
          request.max_tokens > 0
        ? Math.ceil(request.max_tokens)
        : Math.max(1, Math.ceil(defaultMaxTokens));

  const n =
    typeof request.n === "number" && Number.isFinite(request.n) && request.n > 1
      ? Math.ceil(request.n)
      : 1;

  return rawMax * n;
}

export function estimateChoiceTextTokens(body: OpenAiChatCompletionResponse): number {
  if (!Array.isArray(body.choices) || body.choices.length === 0) {
    return 0;
  }

  let total = 0;
  for (const choice of body.choices) {
    if (typeof choice.message?.content === "string") {
      total += estimateTextTokens(choice.message.content);
    }
    if (Array.isArray(choice.message?.tool_calls) && choice.message.tool_calls.length > 0) {
      total += estimateTextTokens(JSON.stringify(choice.message.tool_calls));
    }
  }
  return total;
}

export function estimateRequestConsumption(options: {
  request: OpenAiChatCompletionRequest;
  provider: string;
  model: string;
  defaultMaxTokens: number;
  pricingOverrides?: Record<string, ModelPricing>;
}): RequestConsumptionEstimate {
  const estimatedPromptTokens = estimatePromptTokens(options.request);
  const estimatedCompletionTokens = resolveEstimatedCompletionTokens(
    options.request,
    options.defaultMaxTokens,
  );
  const estimatedTotalTokens = estimatedPromptTokens + estimatedCompletionTokens;
  const pricing = getModelPricing(options.provider, options.model, options.pricingOverrides);
  const estimatedCostNanodollars = calculateCostNanodollars(
    pricing,
    estimatedPromptTokens,
    estimatedCompletionTokens,
  );

  return {
    estimatedPromptTokens,
    estimatedCompletionTokens,
    estimatedTotalTokens,
    estimatedCostNanodollars,
    pricing,
  };
}
