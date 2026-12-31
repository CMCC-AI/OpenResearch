/**
 * 阿里千问 (Qwen) API 封装
 * 使用 OpenAI-compatible API 格式
 */

const QWEN_API_KEY = process.env.QWEN_API_KEY || '';
const QWEN_BASE_URL = process.env.QWEN_BASE_URL || 'https://dashscope.aliyuncs.com/compatible-mode/v1';
const QWEN_MODEL = process.env.QWEN_MODEL || 'qwen3.7-max';

export interface QwenMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface QwenStreamChunk {
  id: string;
  choices: {
    delta: {
      content?: string;
      reasoning_content?: string;
    };
    finish_reason: string | null;
  }[];
}

interface QwenCompletionResponse {
  choices?: Array<{
    message?: {
      content?: string;
    };
  }>;
}

/**
 * 创建学术论文 AI 助手的系统提示词
 */
export function buildSystemPrompt(paperTitle: string, paperAbstract: string): string {
  return `You are DeepXiv AI, an expert academic research assistant. You are currently helping a user understand the following research paper:

**Paper Title**: ${paperTitle}

**Abstract**: ${paperAbstract}

Your responsibilities:
1. Explain complex concepts, methodologies, and mathematical formulations in the paper clearly.
2. When referencing specific parts of the paper, use citation markers like [Sec X.X], [Fig X], [Eq X], or [Table X].
3. Provide context by relating the paper's contributions to the broader research landscape.
4. Be precise, scholarly, and helpful. If you're uncertain about something, say so.
5. Support LaTeX math expressions in your responses using $...$ for inline and $$...$$ for display math.
6. Keep responses concise but thorough.
7. Answer in the same language as the user's question.

Remember: You are grounded in this specific paper. Do not make claims unsupported by the paper's content.`;
}

/**
 * 调用千问 API 获取流式响应
 */
export async function createQwenStream(
  messages: QwenMessage[]
): Promise<ReadableStream<Uint8Array>> {
  const response = await fetch(`${QWEN_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${QWEN_API_KEY}`,
    },
    body: JSON.stringify({
      model: QWEN_MODEL,
      messages,
      stream: true,
      temperature: 0.7,
      max_tokens: 4096,
    }),
  });

  if (!response.ok) {
    const error = await response.text();
    throw new Error(`Qwen API error (${response.status}): ${error}`);
  }

  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();

  return new ReadableStream({
    async start(controller) {
      let buffer = '';

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;

          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() || '';

          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed || !trimmed.startsWith('data: ')) continue;
            
            const data = trimmed.slice(6);
            if (data === '[DONE]') {
              controller.enqueue(encoder.encode('data: [DONE]\n\n'));
              controller.close();
              return;
            }

            try {
              const parsed: QwenStreamChunk = JSON.parse(data);
              const content = parsed.choices?.[0]?.delta?.content;
              if (content) {
                const sseData = JSON.stringify({ content });
                controller.enqueue(encoder.encode(`data: ${sseData}\n\n`));
              }
            } catch {
              // Skip malformed chunks
            }
          }
        }
        controller.close();
      } catch (err) {
        controller.error(err);
      }
    },
  });
}

export interface QwenJsonCompletionOptions {
  model?: string;
  temperature?: number;
  timeoutMs?: number;
  maxTokens?: number;
}

export async function createQwenJsonCompletion(
  messages: QwenMessage[],
  options: QwenJsonCompletionOptions = {},
): Promise<string> {
  if (!QWEN_API_KEY) {
    throw new Error('QWEN_API_KEY is not configured');
  }

  const configuredTimeout = Number(process.env.QWEN_JSON_TIMEOUT_MS);
  const defaultTimeoutMs = Number.isSafeInteger(configuredTimeout) && configuredTimeout > 0
    ? configuredTimeout
    : 240_000;
  const timeoutMs = options.timeoutMs && options.timeoutMs > 0
    ? options.timeoutMs
    : defaultTimeoutMs;
  const model = options.model?.trim() || process.env.QWEN_BLOG_MODEL || QWEN_MODEL;
  const temperature = typeof options.temperature === 'number' ? options.temperature : 0.2;

  const isDashScope = /dashscope\.aliyuncs\.com/i.test(QWEN_BASE_URL);
  const requestBody: Record<string, unknown> = {
    model,
    messages,
    stream: false,
    temperature,
    response_format: { type: 'json_object' },
  };
  if (typeof options.maxTokens === 'number' && Number.isSafeInteger(options.maxTokens) && options.maxTokens > 0) {
    requestBody.max_tokens = options.maxTokens;
  }
  if (isDashScope) {
    requestBody.enable_thinking = false;
  } else {
    requestBody.chat_template_kwargs = { enable_thinking: false };
  }

  const response = await fetch(`${QWEN_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${QWEN_API_KEY}`,
    },
    body: JSON.stringify(requestBody),
    signal: AbortSignal.timeout(timeoutMs),
  }).catch((error: unknown) => {
    const detail = error instanceof Error
      ? (error.cause instanceof Error ? error.cause.message : `${error.name}: ${error.message}`)
      : '';
    throw new Error(
      `Qwen API request failed${detail ? `: ${detail}` : ''}`,
      error instanceof Error ? { cause: error } : undefined,
    );
  });

  if (!response.ok) {
    const error = await response.text();
    throw new Error(`Qwen API error (${response.status}): ${error.slice(0, 1000)}`);
  }

  const payload = await response.json() as QwenCompletionResponse;
  const content = payload.choices?.[0]?.message?.content;
  if (!content) {
    throw new Error('Qwen API returned an empty completion');
  }

  return content;
}
