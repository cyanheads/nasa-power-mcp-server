/** @fileoverview Safe workspace failures and public recovery instructions. @module services/canvas/errors */
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { describePowerError } from '../power/errors.js';

const serviceErrors = new WeakSet<McpError>();
/** Native messages already redact configured directories. Scan at most 2,048 characters. */
function diagnostic(error: McpError): string {
  const bounded = error.message.slice(0, 2048);
  const end = bounded.search(/[\r\n]/);
  const line = end === -1 ? bounded : bounded.slice(0, end);
  return line
    .replace(/(["'])(?:[A-Za-z]:[\\/]|\/|\\\\)[^"'\r\n]*\1/g, '$1[path]$1')
    .replace(/(?:[A-Za-z]:[\\/]|\/|\\\\)[^\s"'<>]*/g, '[path]')
    .slice(0, 1024);
}
const definitions = {
  canvas_required: [
    JsonRpcErrorCode.ConfigurationError,
    'Re-send the request as the calls or splitPlan listed in the error (pass compactSplit: true for a factored splitPlan), each sized to fit inline, or use the npm or Docker distribution with CANVAS_PROVIDER_TYPE=duckdb.',
  ],
  canvas_unavailable: [
    JsonRpcErrorCode.ConfigurationError,
    'Use the npm or Docker distribution with DuckDB installed and CANVAS_PROVIDER_TYPE=duckdb, or request a smaller inline dataset.',
  ],
  canvas_not_found: [
    JsonRpcErrorCode.NotFound,
    'Check canvas_id against the producing response, or rerun the producing tool to stage a fresh dataset.',
  ],
  canvas_capacity_exhausted: [
    JsonRpcErrorCode.RateLimited,
    'Inspect the error details to follow any listed split calls or splitPlan (pass compactSplit: true for a factored splitPlan), omit canvas_id or use another live canvas when a table cap is reached, narrow the request when retained memory is full, or wait for staged tables to expire before retrying.',
  ],
  canvas_busy: [
    JsonRpcErrorCode.RateLimited,
    'A query or operation is already in flight; retry this call when it returns.',
  ],
  producer_capacity_exhausted: [
    JsonRpcErrorCode.RateLimited,
    'Another data call is in flight and holds the capacity this call needs; retry when it returns.',
  ],
  missing_table: [
    JsonRpcErrorCode.NotFound,
    'Use nasa_power_dataframe_describe with the same canvas_id to inspect active tables, or rerun the producing tool.',
  ],
} as const;
/** Workspace failure reasons the canvas service raises. */
export type CanvasErrorReason = keyof typeof definitions;

type SplitPlanPayload = {
  callCount: number;
  groups: unknown[];
  windows: unknown[];
  skip?: unknown[];
};

function isSplitPlan(value: unknown): value is SplitPlanPayload {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.callCount === 'number' &&
    Array.isArray(record.groups) &&
    Array.isArray(record.windows)
  );
}

/**
 * Create a classified failure without engine paths or private context. Supplied `data` is
 * rendered into the message too, so `content[]` carries the same facts as `error.data`. A
 * `calls` list or factored `splitPlan` renders copyable JSON literal lines so `content[]` shows
 * each patch as an unescaped code span without leaf-by-leaf expansion.
 */
export function canvasError(
  reason: CanvasErrorReason,
  message: string,
  recovery?: string,
  data: Record<string, unknown> = {},
): McpError {
  const [code, hint] = definitions[reason];
  const { calls, splitPlan, ...rest } = data;
  const described = describePowerError(message, rest);
  const extraLines: string[] = [];
  const literals: string[] = [];
  if (Array.isArray(calls)) {
    if (!calls.length) {
      extraLines.push('calls: []');
    } else {
      for (const [index, call] of calls.entries()) {
        const literal = JSON.stringify(call);
        literals.push(literal);
        extraLines.push(`calls[${index}]: ${literal}`);
      }
    }
  }
  if (isSplitPlan(splitPlan)) {
    extraLines.push(`splitPlan.callCount: ${splitPlan.callCount}`);
    for (const [index, group] of splitPlan.groups.entries()) {
      const literal = JSON.stringify(group);
      literals.push(literal);
      extraLines.push(`splitPlan.groups[${index}]: ${literal}`);
    }
    for (const [index, window] of splitPlan.windows.entries()) {
      const literal = JSON.stringify(window);
      literals.push(literal);
      extraLines.push(`splitPlan.windows[${index}]: ${literal}`);
    }
    if (Array.isArray(splitPlan.skip) && splitPlan.skip.length) {
      const skipLiteral = JSON.stringify(splitPlan.skip);
      literals.push(skipLiteral);
      extraLines.push(`splitPlan.skip: ${skipLiteral}`);
    }
  }
  const text = extraLines.length ? `${described}\n${extraLines.join('\n')}` : described;
  const error = new McpError(
    code,
    text,
    {
      ...data,
      reason,
      recovery: { hint: recovery ?? hint },
      ...(code === JsonRpcErrorCode.RateLimited ? { retryable: true } : {}),
    },
    literals.length ? { literals } : undefined,
  );
  serviceErrors.add(error);
  return error;
}
/** Preserve native error classification while bounding caller diagnostics. */
export function safeCanvasError(error: unknown, drop = false): never {
  if (!(error instanceof McpError)) throw error;
  if (serviceErrors.has(error)) throw error;
  const reason = error.data?.reason;
  if (reason === 'canvas_not_found')
    throw canvasError(
      'canvas_not_found',
      'Canvas not found or expired.',
      drop ? 'The canvas has expired or is absent; there is nothing left to remove.' : undefined,
    );
  if (reason === 'canvas_capacity_exhausted')
    throw canvasError(reason, 'Analytical workspace capacity is exhausted.');
  if (reason === 'missing_table') throw canvasError(reason, diagnostic(error));
  if (reason === 'invalid_sql' || reason === 'sql_parse_error')
    throw new McpError(JsonRpcErrorCode.ValidationError, diagnostic(error), {
      reason: 'invalid_sql',
      recovery: {
        hint: 'Check SQL syntax and column names against nasa_power_dataframe_describe using the same canvas_id.',
      },
    });
  if (reason === 'sql_execution_error')
    throw new McpError(error.code, diagnostic(error), {
      reason,
      recovery: {
        hint: 'Use TRY_CAST or filter the offending values before converting them, then retry the SELECT.',
      },
    });
  if (
    typeof reason === 'string' &&
    [
      'non_select_statement',
      'multi_statement',
      'denied_function',
      'system_catalog_access',
      'sql_read_only',
      'plan_operator_not_allowed',
    ].includes(reason)
  )
    throw new McpError(
      error.code,
      reason === 'denied_function'
        ? diagnostic(error)
        : 'The statement is outside the read-only analytical surface.',
      {
        reason,
        recovery: {
          hint: 'Send one read-only SELECT against tables shown by nasa_power_dataframe_describe; remove external data and system catalog access.',
        },
      },
    );
  throw new McpError(
    error.code,
    'The analytical engine could not complete this operation.',
    reason === 'cancelled' ? { reason } : undefined,
  );
}
