export interface SseUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface SseStreamMetrics {
  ttftMs: number | null;
  totalLatencyMs: number;
  usage: SseUsage | null;
  estimatedCompletionTokens: number;
  chunkCount: number;
  completed: boolean;
  aborted: boolean;
  sawDone: boolean;
  error?: string;
}

export interface CreateSsePassthroughOptions {
  upstreamDispatchAt: number;
  now?: () => number;
  captureChunks?: boolean;
  maxCaptureBytes?: number;
  onBeforeClose?: (payload: { metrics: SseStreamMetrics; rawSse: string }) => void | Promise<void>;
  onCancel?: (reason: unknown) => void;
  onComplete?: (metrics: SseStreamMetrics) => void | Promise<void>;
}

export interface PipeSseStreamOptions extends CreateSsePassthroughOptions {
  signal?: AbortSignal;
  isAborted?: () => boolean;
}

export function supportsStreamOptions(provider: string): boolean {
  return provider === "mock" || provider === "openai";
}

export function injectStreamOptions(
  body: Record<string, unknown>,
  provider: string,
): Record<string, unknown> {
  if (!supportsStreamOptions(provider)) {
    return body;
  }

  const existing =
    body.stream_options &&
    typeof body.stream_options === "object" &&
    !Array.isArray(body.stream_options)
      ? (body.stream_options as Record<string, unknown>)
      : {};

  return {
    ...body,
    stream_options: {
      ...existing,
      include_usage: true,
    },
  };
}

function parseUsageObject(candidate: unknown): SseUsage | null {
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

function countDeltaChars(chunkObj: Record<string, unknown>): number {
  if (!Array.isArray(chunkObj.choices)) {
    return 0;
  }

  let chars = 0;
  for (const choice of chunkObj.choices) {
    if (!choice || typeof choice !== "object" || Array.isArray(choice)) {
      continue;
    }
    const delta = (choice as Record<string, unknown>).delta;
    if (!delta || typeof delta !== "object" || Array.isArray(delta)) {
      continue;
    }
    const deltaObj = delta as Record<string, unknown>;
    if (typeof deltaObj.content === "string") {
      chars += deltaObj.content.length;
    }
    if (Array.isArray(deltaObj.tool_calls)) {
      chars += JSON.stringify(deltaObj.tool_calls).length;
    }
  }
  return chars;
}

export function createSsePassthroughTransform(options: CreateSsePassthroughOptions): {
  transform: TransformStream<Uint8Array, Uint8Array>;
  finalize: (completed: boolean, aborted: boolean, error?: string) => void;
} {
  const now = options.now ?? (() => performance.now());
  const decoder = new TextDecoder("utf-8");
  const captureChunks = options.captureChunks === true;
  const maxCaptureBytes = Math.max(1024, options.maxCaptureBytes ?? 4 * 1024 * 1024);

  let lineBuffer = "";
  let ttftMs: number | null = null;
  let usage: SseUsage | null = null;
  let streamedChars = 0;
  let chunkCount = 0;
  let sawDone = false;
  let finalized = false;

  const capturedChunks: Uint8Array[] = [];
  let capturedBytes = 0;
  let captureOverflow = false;

  const finalizeInternal = (
    completed: boolean,
    aborted: boolean,
    error?: string,
  ): SseStreamMetrics | null => {
    if (finalized) {
      return null;
    }
    finalized = true;

    const metrics: SseStreamMetrics = {
      ttftMs,
      totalLatencyMs: Math.max(0, now() - options.upstreamDispatchAt),
      usage,
      estimatedCompletionTokens: streamedChars > 0 ? Math.ceil(streamedChars / 4) : 0,
      chunkCount,
      completed,
      aborted,
      sawDone,
      ...(error !== undefined ? { error } : {}),
    };

    if (options.onComplete) {
      try {
        Promise.resolve(options.onComplete(metrics)).catch(() => {});
      } catch {
        // Ignore synchronous errors from telemetry callbacks to avoid breaking streams.
      }
    }

    return metrics;
  };

  const finalize = (completed: boolean, aborted: boolean, error?: string) => {
    finalizeInternal(completed, aborted, error);
  };

  const processLine = (rawLine: string) => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (!line.startsWith("data:")) {
      return;
    }

    const data = line.slice(5).trim();
    if (data.length === 0) {
      return;
    }

    if (data === "[DONE]") {
      sawDone = true;
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      return;
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return;
    }

    const chunkObj = parsed as Record<string, unknown>;
    chunkCount += 1;

    if (ttftMs === null) {
      ttftMs = Math.max(0, now() - options.upstreamDispatchAt);
    }

    streamedChars += countDeltaChars(chunkObj);

    const parsedUsage = parseUsageObject(chunkObj.usage);
    if (parsedUsage) {
      usage = parsedUsage;
    }
  };

  const transform = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      // Forward raw upstream bytes immediately without buffering SSE frames.
      controller.enqueue(chunk);

      if (captureChunks && !captureOverflow) {
        if (capturedBytes + chunk.byteLength <= maxCaptureBytes) {
          capturedChunks.push(chunk);
          capturedBytes += chunk.byteLength;
        } else {
          captureOverflow = true;
          capturedChunks.length = 0;
        }
      }

      lineBuffer += decoder.decode(chunk, { stream: true });
      let newlineIndex = lineBuffer.indexOf("\n");
      while (newlineIndex !== -1) {
        const line = lineBuffer.slice(0, newlineIndex);
        lineBuffer = lineBuffer.slice(newlineIndex + 1);
        processLine(line);
        newlineIndex = lineBuffer.indexOf("\n");
      }
    },
    async flush() {
      lineBuffer += decoder.decode();
      if (lineBuffer.length > 0) {
        processLine(lineBuffer);
        lineBuffer = "";
      }
      const metrics = finalizeInternal(true, false);

      if (
        options.onBeforeClose &&
        captureChunks &&
        !captureOverflow &&
        metrics &&
        metrics.completed &&
        !metrics.aborted &&
        metrics.sawDone &&
        metrics.chunkCount > 0
      ) {
        const rawSse = Buffer.concat(capturedChunks).toString("utf8");
        capturedChunks.length = 0;
        try {
          await options.onBeforeClose({ metrics, rawSse });
        } catch {
          // Ignore cache persistence errors so completed streams never fail at EOF.
        }
      } else {
        capturedChunks.length = 0;
      }
    },
    cancel(reason) {
      capturedChunks.length = 0;
      options.onCancel?.(reason);
      finalizeInternal(false, true);
    },
  });

  return { transform, finalize };
}

export function pipeSseResponseStream(
  upstreamBody: ReadableStream<Uint8Array>,
  options: PipeSseStreamOptions,
): ReadableStream<Uint8Array> {
  const { transform, finalize } = createSsePassthroughTransform(options);

  upstreamBody
    .pipeTo(transform.writable, {
      signal: options.signal,
    })
    .then(
      () => {
        finalize(true, false);
      },
      (err: unknown) => {
        const aborted = options.isAborted
          ? options.isAborted()
          : Boolean(options.signal?.aborted);
        const errorMessage = aborted
          ? undefined
          : err instanceof Error
            ? err.message
            : typeof err === "string"
              ? err
              : "Upstream stream failed";
        finalize(false, aborted, errorMessage);
      },
    );

  return transform.readable;
}
