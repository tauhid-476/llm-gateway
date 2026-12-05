export type OpenAiChatRole = "system" | "developer" | "user" | "assistant" | "tool";

export interface OpenAiContentPartText {
  type: "text" | "input_text";
  text: string;
}

export interface OpenAiContentPartImageUrl {
  type: "image_url";
  image_url: {
    url: string;
    detail?: string;
  };
}

export type OpenAiContentPart =
  | OpenAiContentPartText
  | OpenAiContentPartImageUrl
  | { type: string; [key: string]: unknown };

export interface OpenAiToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

export interface OpenAiChatMessage {
  role: string;
  content?: string | OpenAiContentPart[] | null;
  name?: string;
  tool_calls?: OpenAiToolCall[];
  tool_call_id?: string;
  [key: string]: unknown;
}

export interface OpenAiToolDefinition {
  type: "function";
  function: {
    name: string;
    description?: string;
    parameters?: Record<string, unknown>;
    strict?: boolean;
  };
}

export interface OpenAiResponseFormat {
  type: "text" | "json_object" | "json_schema";
  json_schema?: {
    name?: string;
    description?: string;
    schema?: Record<string, unknown>;
    strict?: boolean;
  };
}

export interface OpenAiChatCompletionRequest {
  model: string;
  messages: OpenAiChatMessage[];
  stream?: boolean | null;
  stream_options?: {
    include_usage?: boolean;
    [key: string]: unknown;
  };
  temperature?: number;
  top_p?: number;
  max_tokens?: number;
  max_completion_tokens?: number;
  stop?: string | string[] | null;
  n?: number;
  seed?: number;
  presence_penalty?: number;
  frequency_penalty?: number;
  response_format?: OpenAiResponseFormat;
  tools?: OpenAiToolDefinition[];
  tool_choice?:
    | "none"
    | "auto"
    | "required"
    | { type: "function"; function: { name: string } };
  [key: string]: unknown;
}

export interface OpenAiUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  prompt_tokens_details?: {
    cached_tokens?: number;
  };
}

export interface OpenAiChatCompletionChoice {
  index: number;
  message: {
    role: "assistant";
    content: string | null;
    tool_calls?: OpenAiToolCall[];
  };
  finish_reason: string | null;
}

export interface OpenAiChatCompletionResponse {
  id: string;
  object: "chat.completion";
  created: number;
  model: string;
  choices: OpenAiChatCompletionChoice[];
  usage?: OpenAiUsage;
  [key: string]: unknown;
}

export interface OpenAiChunkDeltaToolCall {
  index: number;
  id?: string;
  type?: "function";
  function?: {
    name?: string;
    arguments?: string;
  };
}

export interface OpenAiChatCompletionChunkChoice {
  index: number;
  delta: {
    role?: "assistant";
    content?: string;
    tool_calls?: OpenAiChunkDeltaToolCall[];
  };
  finish_reason: string | null;
}

export interface OpenAiChatCompletionChunk {
  id: string;
  object: "chat.completion.chunk";
  created: number;
  model: string;
  choices: OpenAiChatCompletionChunkChoice[];
  usage?: OpenAiUsage | null;
}

export interface ProviderExecuteRequest {
  targetModel: string;
  body: OpenAiChatCompletionRequest;
  stream: boolean;
  passthroughHeaders: Headers;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

export interface ProviderJsonResult {
  kind: "json";
  status: number;
  headers: Headers;
  body: OpenAiChatCompletionResponse;
  usage: OpenAiUsage | null;
}

export interface ProviderStreamResult {
  kind: "stream";
  status: number;
  headers: Headers;
  stream: ReadableStream<Uint8Array>;
}

export type ProviderCompletionResult = ProviderJsonResult | ProviderStreamResult;

export interface ProviderAdapter {
  readonly name: string;
  chatCompletion(request: ProviderExecuteRequest): Promise<ProviderCompletionResult>;
}
