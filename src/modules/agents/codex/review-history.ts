import { randomBytes, randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { sourceReviewQuery, sourceReviewTool } from '../../../runtime/review-sources.js';
import {
  publishedReviewQuery,
  publishedReviewTool,
  reviewDecisionQuery,
  reviewDecisionTool,
} from '../../../core/review-decisions.js';
import { redact, safeEqual } from '../../../core/security.js';
import { coverageQuery, coverageTool } from '../../../core/review-coverage.js';
import type { SessionInput } from '../../../runtime/agent.js';

export async function startReviewHistory(input: SessionInput) {
  const authorization = 'Bearer ' + randomBytes(32).toString('hex');
  const mcp = new McpServer({ name: 'daddyloop_history', version: '1' });
  const read = async (name: string, args: unknown) => {
    try {
      input.signal.throwIfAborted();
      const page = await input.onTool(name, args);
      return { content: [{ type: 'text' as const, text: JSON.stringify(page) }] };
    } catch (error) {
      return { isError: true, content: [{ type: 'text' as const, text: redact(String(error)) }] };
    }
  };
  if (input.tools?.some((tool) => tool.name === reviewDecisionTool.name)) {
    mcp.registerTool(
      reviewDecisionTool.name,
      {
        description: reviewDecisionTool.description,
        inputSchema: reviewDecisionQuery,
        annotations: { readOnlyHint: true },
      },
      (args) => read(reviewDecisionTool.name, args),
    );
  }
  if (input.tools?.some((tool) => tool.name === coverageTool.name)) {
    mcp.registerTool(
      coverageTool.name,
      {
        description: coverageTool.description,
        inputSchema: coverageQuery,
        annotations: { readOnlyHint: true },
      },
      (args) => read(coverageTool.name, args),
    );
  }
  if (input.tools?.some((tool) => tool.name === publishedReviewTool.name)) {
    mcp.registerTool(
      publishedReviewTool.name,
      {
        description: publishedReviewTool.description,
        inputSchema: publishedReviewQuery,
        annotations: { readOnlyHint: true },
      },
      (args) => read(publishedReviewTool.name, args),
    );
  }
  if (input.tools?.some((tool) => tool.name === sourceReviewTool.name)) {
    mcp.registerTool(
      sourceReviewTool.name,
      {
        description: sourceReviewTool.description,
        inputSchema: sourceReviewQuery,
        annotations: { readOnlyHint: true },
      },
      (args) => read(sourceReviewTool.name, args),
    );
  }
  const transport = new WebStandardStreamableHTTPServerTransport({
    enableJsonResponse: true,
    sessionIdGenerator: randomUUID,
  });
  const http = Fastify({ bodyLimit: 16_384, forceCloseConnections: true });
  http.all('/', async (request, reply) => {
    if (input.signal.aborted || !safeEqual(request.headers.authorization ?? '', authorization))
      return reply.code(403).send();
    const headers = new Headers();
    for (const [name, value] of Object.entries(request.headers))
      if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : value);
    return reply.send(
      await transport.handleRequest(
        new Request('http://127.0.0.1/', {
          method: request.method,
          headers,
        }),
        { parsedBody: request.body },
      ),
    );
  });
  const close = async () => {
    await mcp.close();
    await http.close();
  };
  try {
    await mcp.connect(transport);
    const url = await http.listen({ host: '127.0.0.1', port: 0 });
    return {
      config: {
        daddyloop_history: {
          url,
          http_headers: { Authorization: authorization },
          required: true,
        },
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
