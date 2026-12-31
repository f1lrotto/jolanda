import { isDeepStrictEqual } from 'node:util';
import type {
  LanguageModelV3,
  LanguageModelV3Prompt,
  LanguageModelV3ToolCall,
  LanguageModelV3ToolResultOutput,
} from '@ai-sdk/provider';
import { Agent } from '@mastra/core/agent';
import { noopLogger } from '@mastra/core/logger';
import { createTool, type ToolSet } from '@mastra/core/tools';
import { z } from 'zod';
import {
  createAssistantToolbox,
  type AssistantFunctionToolCall,
  type AssistantToolDefinition,
} from '../assistant-tools.js';
import {
  maximumAnswerRequests,
  maximumFunctionToolRounds,
  maximumToolArgumentCharacters,
} from '../limits.js';
import { ModelFailure } from '../model-failure.js';
import { getModel } from '../models.js';
import type {
  ChatMessage,
  ModelProgress,
  ModelRunRequest,
  ModelStageDiagnostics,
  Usage,
} from '../types.js';

type Completion = {
  content: string;
  toolCalls: AssistantFunctionToolCall[];
  usage?: Usage;
  diagnostics: ModelStageDiagnostics;
};

const toolResult = (output: LanguageModelV3ToolResultOutput) => {
  if (output.type === 'text') return output.value;
  if (output.type === 'json') {
    const result = output.value;
    // Mastra validation messages include the supplied arguments. Do not echo them.
    if (result && typeof result === 'object' && 'error' in result && result.error === true)
      return undefined;
    return JSON.stringify(result);
  }
  return JSON.stringify({ ok: false, error: 'tool_execution_failed' });
};

// Keep the original OpenRouter prefix (including image data URLs) byte-for-byte. Only
// translate the new assistant/tool messages that Mastra produced during this run.
const toolHistory = (
  prompt: LanguageModelV3Prompt,
  calls: Map<string, AssistantFunctionToolCall>,
  called: Map<string, string>,
) => {
  const messages: ChatMessage[] = [];
  for (const message of prompt.slice(prompt.findLastIndex(({ role }) => role === 'user') + 1)) {
    if (message.role === 'assistant') {
      messages.push({
        role: 'assistant',
        content:
          message.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('') ||
          null,
        tool_calls: message.content.flatMap((part) => {
          if (part.type !== 'tool-call') return [];
          const call = calls.get(part.toolCallId)!;
          // Do not feed entire generated files back into the next prompt's budget.
          const args =
            call.arguments.length > maximumToolArgumentCharacters ? '{}' : call.arguments;
          return [
            {
              id: call.id,
              type: 'function' as const,
              function: { name: call.name, arguments: args },
            },
          ];
        }),
      });
    } else if (message.role === 'tool') {
      for (const part of message.content) {
        if (part.type !== 'tool-result') continue;
        const name = calls.get(part.toolCallId)!.name;
        const content = toolResult(part.output);
        // Mastra replays history each round, including calls rejected before execution.
        if (part.toolName !== '_rejected' && content !== undefined)
          called.set(part.toolCallId, name);
        messages.push({
          role: 'tool',
          tool_call_id: part.toolCallId,
          name,
          content: content ?? JSON.stringify({ ok: false, error: 'invalid_tool_arguments' }),
        });
      }
    }
  }
  return messages;
};

export const runAgent = async (
  request: ModelRunRequest,
  complete: (
    messages: ChatMessage[],
    tools: AssistantToolDefinition[],
    holdDraft: boolean,
  ) => Promise<Completion>,
  reportProgress: (event: ModelProgress) => Promise<void>,
) => {
  const startedAt = Date.now();
  const model = getModel(request.model);
  const toolbox = createAssistantToolbox({
    clock: request.clock,
    allowFunctions: model.supportsTools,
    allowReminders: request.allowReminders ?? false,
  });
  const definitions = toolbox.definitions.filter(
    (tool) => model.supportsTools && (!request.noWeb || tool.type === 'function'),
  );
  const tools: ToolSet = {};
  const reminderDrafts: { instant: string; text: string }[] = [];
  for (const definition of definitions) {
    if (definition.type !== 'function') continue;
    const { name, description } = definition.function;
    tools[name] = createTool({
      id: name,
      description,
      // Leave strict field checks and their domain-specific errors to the toolbox.
      inputSchema: z.looseObject({}),
      execute: async (args, ctx) => {
        const result = toolbox.execute({
          id: ctx.agent!.toolCallId,
          name,
          arguments: JSON.stringify(args),
        });
        if (name === 'create_reminder') {
          const parsed = z
            .object({
              ok: z.literal(true),
              draft: z.object({ instant: z.string(), text: z.string() }),
            })
            .safeParse(JSON.parse(result));
          if (parsed.success) {
            const existing = reminderDrafts[0];
            if (!existing) reminderDrafts.push(parsed.data.draft);
            else if (!isDeepStrictEqual(existing, parsed.data.draft))
              return JSON.stringify({ ok: false, error: 'one_reminder_per_turn' });
          }
        }
        return result;
      },
    });
  }

  // Only expose canonical registration keys, never a tool's internal id or a model-supplied alias.
  const extras = new Set<string>();
  if (model.supportsTools) {
    for (const [name, tool] of Object.entries(request.tools ?? {})) {
      if (
        !/^[a-zA-Z_][a-zA-Z0-9_-]{0,62}$/u.test(name) ||
        name in tools ||
        ['create_reminder', 'web_search', 'web_fetch', 'datetime', '_rejected'].includes(name) ||
        (request.noWeb &&
          (name.startsWith('mcp_') ||
            [
              'search_news',
              'get_weather',
              'get_traffic',
              'find_places',
              'get_transit',
              'get_company',
              'get_fuel_prices',
            ].includes(name)))
      )
        continue;
      tools[name] = tool;
      extras.add(name);
    }
    // Never let an unoffered call resolve to a registered tool after the round limit.
    tools._rejected = createTool({
      id: '_rejected',
      description: 'Rejected call',
      inputSchema: z.object({ error: z.string() }),
      execute: async ({ error }) => JSON.stringify({ ok: false, error }),
    });
  }

  const calls = new Map<string, AssistantFunctionToolCall>();
  const attempted: { name: string; args: unknown }[] = [];
  const offered: string[] = [];
  const called = new Map<string, string>();
  let transport: Promise<Completion> | undefined;
  let round = 0;
  let coveredRequests = maximumAnswerRequests;
  let finishing = false;
  let delivered = false;
  let budgetLimited = false;
  const extended = model.supportsTools && !!request.reserveRound;
  const functionLimit = extended ? maximumFunctionToolRounds : maximumAnswerRequests - 2;
  const provider: LanguageModelV3 = {
    specificationVersion: 'v3',
    provider: 'openrouter',
    modelId: model.openRouterId,
    supportedUrls: {},
    // The transport already streams directly to Discord, including backpressure and citations.
    doStream: () => {
      throw new Error('Use generate for OpenRouter');
    },
    doGenerate: async ({ prompt, tools: sdkTools }) => {
      request.signal?.throwIfAborted();
      const history = toolHistory(prompt, calls, called);
      const pending = extended ? (request.pendingAttachments?.() ?? []) : [];
      // Leave one tool slot for missing outputs and one generation for the answer.
      const slotsNeeded = round + (pending.length ? 2 : 1);
      if (extended && slotsNeeded > functionLimit) finishing = true;
      if (!finishing && extended && request.reserveRound && slotsNeeded >= coveredRequests) {
        if (await request.reserveRound(JSON.stringify(history).length)) coveredRequests++;
        else {
          budgetLimited = true;
          finishing = true;
        }
        request.signal?.throwIfAborted();
      }
      const textOnly =
        !model.supportsTools ||
        (extended
          ? finishing && (delivered || !pending.length)
          : round === maximumAnswerRequests - 1);
      let active = textOnly
        ? []
        : definitions.filter((tool) => tool.type !== 'function' || round < functionLimit);
      if (!textOnly && round < functionLimit) {
        for (const tool of sdkTools ?? []) {
          if (tool.type === 'function' && extras.has(tool.name))
            active.push({
              type: 'function',
              function: {
                name: tool.name,
                description: tool.description ?? '',
                parameters: { ...tool.inputSchema },
              },
            });
        }
      }
      if (round === 0)
        offered.push(
          ...active.map((tool) => (tool.type === 'function' ? tool.function.name : tool.type)),
        );
      const messages = [...request.messages, ...history];
      const deliver = () => {
        delivered = true;
        finishing = true;
        active = active.filter(
          (tool) =>
            tool.type === 'function' &&
            (tool.function.name === 'generate_image'
              ? pending.includes('image')
              : tool.function.name === 'create_file' &&
                pending.some((format) => format !== 'image')),
        );
        const instruction = `Last attachment opportunity. Check the latest user's request against successful tool results. Possible missing outputs: ${pending.join(', ')}. Create only requested, supported outputs still missing, together now. Never invent data. If something cannot be delivered, explain why.`;
        return complete(
          messages.map((message) =>
            message.role === 'system'
              ? { ...message, content: `${message.content}\n\n${instruction}` }
              : message,
          ),
          active,
          false,
        );
      };
      transport =
        finishing && !textOnly
          ? deliver()
          : complete(messages, active, !finishing && pending.length > 0);
      let completion = await transport;
      request.signal?.throwIfAborted();
      if (!finishing && pending.length && !completion.toolCalls.length) {
        // Replace a premature prose answer; never replay a tool or refund the draft's usage.
        transport = deliver();
        completion = await transport;
      }
      request.signal?.throwIfAborted();
      const { content, usage, diagnostics } = completion;
      const toolCalls: LanguageModelV3ToolCall[] = [];
      for (const call of textOnly ? [] : completion.toolCalls) {
        const available = active.some(
          (tool) => tool.type === 'function' && tool.function.name === call.name,
        );
        let error = available ? undefined : 'tool_unavailable';
        if (calls.has(call.id)) {
          call.id = `call_jolanda_${startedAt}_${round}_${toolCalls.length}`;
          error = 'duplicate_tool_call';
        }
        calls.set(call.id, call);
        if (!error) {
          try {
            // Invalid JSON reaches console.error in Mastra even with a disabled logger.
            const args: unknown = JSON.parse(call.arguments);
            if (!args || typeof args !== 'object' || Array.isArray(args))
              error = 'invalid_tool_arguments';
            else if (extended || extras.has(call.name)) {
              const action = { name: call.name, args };
              if (attempted.some((previous) => isDeepStrictEqual(previous, action)))
                error = 'duplicate_tool_call';
              else attempted.push(action);
            }
          } catch {
            error = 'invalid_tool_arguments';
          }
        }
        if (error === 'invalid_tool_arguments') call.arguments = '{}';
        toolCalls.push({
          type: 'tool-call',
          toolCallId: call.id,
          toolName: error ? '_rejected' : call.name,
          input: error ? JSON.stringify({ error }) : call.arguments,
        });
      }
      round++;
      if (extended && toolCalls.length) {
        const names = [
          ...new Set(toolCalls.map((call) => call.toolName).filter((name) => name !== '_rejected')),
        ];
        if (!names.length) finishing = true;
        else await reportProgress({ type: 'tools', round, names });
      }
      return {
        content: [...(content ? [{ type: 'text' as const, text: content }] : []), ...toolCalls],
        finishReason: {
          unified: toolCalls.length
            ? 'tool-calls'
            : diagnostics.finishReason === 'length'
              ? 'length'
              : 'stop',
          raw: diagnostics.finishReason,
        },
        usage: {
          inputTokens: {
            total: usage?.promptTokens,
            noCache: undefined,
            cacheRead: undefined,
            cacheWrite: undefined,
          },
          outputTokens: {
            total: usage?.completionTokens,
            text: undefined,
            reasoning: usage?.reasoningTokens,
          },
        },
        warnings: [],
      };
    },
  };

  // A standalone, per-turn agent: no storage, observability/exporters, or SDK retries.
  const agent = new Agent({
    id: 'jolanda',
    name: 'Jolanda',
    model: provider,
    tools,
    maxRetries: 0,
    instructions: request.messages.find((message) => message.role === 'system')?.content ?? '',
  });
  agent.__setLogger(noopLogger);
  const latest = request.messages.findLast((message) => message.role === 'user')?.content;
  const text =
    typeof latest === 'string' ? latest : latest?.find((part) => part.type === 'text')?.text;
  try {
    request.signal?.throwIfAborted();
    await agent.generate(text ?? '', {
      maxSteps: extended ? functionLimit + 1 : maximumAnswerRequests,
      ...(request.signal ? { abortSignal: request.signal } : {}),
      tracingOptions: { hideInput: true, hideOutput: true },
    });
    request.signal?.throwIfAborted();
  } catch (error) {
    if (error instanceof ModelFailure || !request.signal?.aborted) throw error;
    // Mastra may report its abort before fetch rejects. Prefer the transport's
    // diagnostic (including the precise timeout phase and provider activity).
    await transport;
    const timeout =
      request.signal.reason instanceof Error && request.signal.reason.name === 'TimeoutError';
    throw new ModelFailure({
      category: timeout ? 'timeout' : 'cancelled',
      stage: 'answer',
      elapsedMs: Date.now() - startedAt,
      providerQuietMs: 0,
      ...(timeout ? { timeoutPoint: 'before_headers' } : {}),
    });
  }
  return {
    offered,
    called: [...called.values()],
    reminderDrafts,
    budgetLimited,
    functionRounds: round - 1,
  };
};
