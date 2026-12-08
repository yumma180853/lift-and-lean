/**
 * MCPサーバーの組み立て。
 *
 * 道具の中身は `tools.ts`、実際の処理は `LiftAndLeanService`。
 * ここは「MCPの形に載せる」だけで、業務の判断は一切しない。
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { AppError } from '../_core/errors.js';
import { LiftAndLeanService } from '../_core/service.js';
import { AppwriteRepository } from '../_appwrite/repository.js';
import { TOOLS, WORKOUT_TOOLS } from './tools.js';
import type { ToolContext, ToolResult } from './tools.js';

export const MCP_SERVER_INFO = {
  name: 'lift-and-lean',
  title: 'Lift & Lean',
  version: '1.1.0',
} as const;

/** 利用者1人分の文脈。アクセストークンから解決した値だけを渡す */
export interface McpSession {
  userId: string;
  /** 本人のセッション。読み取りはこの権限で行う（APIキーで代替しない） */
  sessionSecret: string;
}

export function createServiceForSession(session: McpSession): LiftAndLeanService {
  return new LiftAndLeanService({
    repository: new AppwriteRepository({ sessionSecret: session.sessionSecret }),
  });
}

/**
 * 失敗をChatGPTに伝える形へ変換する。
 * 利用者に見せてよい文言だけを返し、内部の詳細は出さない。
 */
function toToolError(error: unknown): { content: { type: 'text'; text: string }[]; isError: true } {
  const message = error instanceof AppError
    ? error.message
    : '処理に失敗しました。時間をおいて試してください。';
  if (!(error instanceof AppError)) console.error('mcp tool error:', error);
  return { content: [{ type: 'text', text: message }], isError: true };
}

export function buildMcpServer(makeContext: () => ToolContext, grantedScopes: readonly string[], workoutOnly = false): McpServer {
  const server = new McpServer(MCP_SERVER_INFO, {
    capabilities: { tools: {} },
    instructions:
      (workoutOnly
        ? 'Lift & Lean は本人の筋トレ記録です。記録には log_workout、前回の種目・重量・回数には get_recent_workouts を使ってください。今週と先週を比べるときは get_workout_progress を各期間について呼んでください。'
        : 'Lift & Lean は本人の食事・体重・筋トレを記録するアプリです。'
        + '記録の追加は log_ で始まる道具、状況の確認は get_ で始まる道具を使ってください。'
        + '期間の比較にはget_progressを各期間について呼び、記録日数と平均を一緒に示してください。')
      + '日付は日本時間で扱われ、省略すると今日になります。'
      + '同じ内容を続けて送り直す必要がある場合は、同じ clientRequestId を付けてください。',
  });

  for (const tool of (workoutOnly ? WORKOUT_TOOLS : TOOLS)) {
    const requiredScope = tool.annotations.readOnlyHint ? 'data:read' : 'log:write';
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.inputShape,
        annotations: { title: tool.title, ...tool.annotations },
        _meta: { securitySchemes: [{ type: 'oauth2', scopes: [requiredScope] }] },
      },
      async (args: any) => {
        // 表示上の注釈だけでは権限制御にならない。サービスを作る前に拒否する。
        if (!grantedScopes.includes(requiredScope)) {
          return {
            isError: true,
            content: [{ type: 'text' as const, text: 'この操作は許可されていません。必要な権限で連携し直してください。' }],
            _meta: { 'mcp/www_authenticate': [`Bearer error="insufficient_scope", scope="${requiredScope}"`] },
          };
        }
        try {
          const result: ToolResult = await tool.run(makeContext(), args ?? {});
          return {
            content: [{ type: 'text' as const, text: result.text }],
            structuredContent: result.data,
          };
        } catch (error) {
          return toToolError(error);
        }
      },
    );
  }

  return server;
}
