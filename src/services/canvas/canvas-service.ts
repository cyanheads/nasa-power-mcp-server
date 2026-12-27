/** @fileoverview Bounded explicit-token analytical workspace. @module services/canvas/canvas-service */
import { randomUUID } from 'node:crypto';
import type { Context } from '@cyanheads/mcp-ts-core';
import type {
  CanvasInstance,
  ColumnSchema,
  DataCanvas,
  TableInfo,
} from '@cyanheads/mcp-ts-core/canvas';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { POWER_LIMITS, type ServerConfig } from '@/config/server-config.js';
import {
  type DatasetLimitSurface,
  datasetLimitError,
  type ObservationRow,
  type PowerDataset,
} from '../power/index.js';
import { canvasError, safeCanvasError } from './errors.js';
import { formatFaithfully } from './format.js';
import {
  type ComparisonShape,
  comparisonSplit,
  pointSplit,
  prefixSplit,
  type RegionShape,
  regionSplit,
  type SplitPlanner,
  splitCapacityRecovery,
  splitRecovery,
} from './inline-split.js';
import {
  type ComparisonDataset,
  type DescribedProvenance,
  type DescribedTable,
  type DescribeResult,
  type PresentableDataset,
  type PresentedDataset,
  type Provenance,
  ProvenanceSchema,
  QueryResultSchema,
  type RegionalSummaryDataset,
  type ScientificColumn,
} from './types.js';

type SummaryTable = {
  /** `summaries` returns as `summaryDataset`; `buckets` and `locations` as `summaryDatasets`. */
  key: 'buckets' | 'locations' | 'summaries';
  table: string;
  rows: Record<string, string | number | boolean | null | undefined>[];
  columns: ScientificColumn[];
};

/** Canvas ids are ten characters, so a staged response measured with this one sizes like the real one. */
const PLACEHOLDER_CANVAS_ID = '0000000000';
const INLINE_HANDLE_BUDGET_NOTICE =
  'Adding a staged dataset handle would exceed the 40,000-character inline response budget, so the complete result was returned inline without staging on the supplied canvas_id.';
const newTable = () => `power_${randomUUID().replaceAll('-', '')}`;

/** Join unique non-empty trimmed notice strings with a single space, or undefined when none remain. */
export function composeNotices(...parts: (string | undefined)[]): string | undefined {
  const unique = new Set<string>();
  for (const part of parts) {
    const trimmed = part?.trim();
    if (trimmed) unique.add(trimmed);
  }
  return unique.size ? [...unique].join(' ') : undefined;
}

/** A caller's success notice rides on the response, so every budget check counts it. */
const withNotice = (notice: string | undefined) => (output: object) =>
  notice === undefined ? output : { ...output, notice };

/**
 * Handles for observations staged as `table` beside any related summary tables, and the response
 * that carries them with a row preview.
 */
function staging<T extends PresentableDataset>(
  dataset: T,
  table: string,
  columns: ScientificColumn[],
  related: SummaryTable[],
) {
  const handle = (
    id: string,
    expiresAt: string,
    name: string,
    rowCount: number,
    schema: ScientificColumn[],
  ) => ({
    canvas_id: id,
    table: name,
    rowCount,
    expiresAt,
    columns: schema.map((column) => ({ ...column, nullable: column.nullable ?? true })),
    describeTool: 'nasa_power_dataframe_describe' as const,
    queryTool: 'nasa_power_dataframe_query' as const,
  });
  const relatedHandles = (id: string, expiresAt: string) => {
    const summaries = related.find((item) => item.key === 'summaries');
    if (summaries)
      return {
        summaryDataset: handle(
          id,
          expiresAt,
          summaries.table,
          summaries.rows.length,
          summaries.columns,
        ),
      };
    const buckets = related.find((item) => item.key === 'buckets');
    const locations = related.find((item) => item.key === 'locations');
    return buckets && locations
      ? {
          summaryDatasets: {
            buckets: handle(id, expiresAt, buckets.table, buckets.rows.length, buckets.columns),
            locations: handle(
              id,
              expiresAt,
              locations.table,
              locations.rows.length,
              locations.columns,
            ),
          },
        }
      : {};
  };
  const output = (id: string, expiresAt: string, preview: ObservationRow[]) => ({
    ...dataset,
    ...relatedHandles(id, expiresAt),
    rows: preview,
    rowCount: dataset.rows.length,
    dataset: handle(id, expiresAt, table, dataset.rows.length, columns),
  });
  return { handle, relatedHandles, output };
}

type TableRecord = {
  bytes: number;
  columns: ScientificColumn[];
  provenance: Provenance;
  cleanup: boolean;
  /** Registration batch linking an observation table with its sibling summary tables. */
  registrationId: string;
  role: 'observation' | 'summary';
};
type CanvasRecord = {
  id: string;
  tenant: string;
  ctx: Context;
  created: number;
  /** Last known canvas-level sliding expiry ISO timestamp, updated on acquire/op without sliding on read. */
  expiresAt?: string;
  busy: boolean;
  pending: boolean;
  tables: Map<string, TableRecord>;
};
type Producer = {
  tenant: string;
  /** Reserved in-flight bytes; starts at the call's estimate and only grows. */
  bytes: number;
  controller: AbortController;
  settled: Promise<void>;
  finish: () => void;
};
type Waiter = {
  tenant: string;
  bytes: number;
  /** When the call started waiting, for the overtake window. */
  since: number;
  admit: (producer: Producer) => void;
  refuse: (error: unknown) => void;
};
/**
 * One admitted producing call. Its deadline started at tool entry, so admission wait, fetch,
 * normalization and staging share it. The reservation starts at the caller's estimate and grows
 * atomically when measured bytes exceed it; growth that would breach the tenant or process
 * in-flight ceiling aborts the call with `producer_capacity_exhausted`.
 */
export type ProducerLease = {
  /** Milliseconds left of the call deadline. */
  remainingMs(): number;
  /** Record the decoded upstream body bytes this call holds now; a discarded attempt's body is not held. */
  bodyBytes(total: number): void;
  /** Record the normalized row bytes this call holds so far. */
  rowBytes(total: number): void;
};
/** Presentation inputs beyond the dataset; producers pass their lease and split planner. */
export type PresentOptions = {
  lease?: ProducerLease | undefined;
  /** Sizes `canvas_required` and canvas-count `canvas_capacity_exhausted` splits; defaults to the inline row-prefix capacity alone. */
  split?: SplitPlanner;
  /**
   * All notices active on this response; every inline, preview and post-stage budget check counts
   * it, and a split refusal that replaces that response appends it to its recovery.
   */
  notice?: string | undefined;
  /**
   * Persistent data notices that still apply when a caller re-sends split `calls`; counted by the
   * split planner while excluding non-persistent deferral notices.
   */
  splitNotice?: string | undefined;
  /** Facts a split refusal carries beside its split, such as inputs left unfetched. */
  refusal?: Record<string, unknown> | undefined;
  /** When true and a split exists, emit factored `splitPlan` instead of full `calls`. */
  compactSplit?: boolean | undefined;
};
/** Service dependencies; native lifecycle settings are supplied to the framework at startup. */
export type CanvasServiceOptions = {
  canvas?: DataCanvas;
  storage: StorageService;
  now?: () => number;
  config: ServerConfig;
  canvasLimits?: Pick<AppConfig['canvas'], 'maxCanvasesPerTenant' | 'absoluteCapMs'>;
  reconciliationMs?: number;
};

/** Explicit token access, atomic admission, and native-lifecycle reconciliation. */
export class CanvasService {
  private readonly canvas: DataCanvas | undefined;
  private readonly storage: StorageService;
  private readonly now: () => number;
  private readonly config: ServerConfig;
  private readonly canvasLimits: NonNullable<CanvasServiceOptions['canvasLimits']>;
  private readonly records = new Map<string, CanvasRecord>();
  private readonly producers = new Set<Producer>();
  private readonly waiters: Waiter[] = [];
  private readonly operations = new Set<Promise<unknown>>();
  private readonly shutdownController = new AbortController();
  private queryCount = 0;
  private stopped = false;
  private reconciliation: Promise<void> | undefined;
  private readonly timer: ReturnType<typeof setInterval>;

  constructor(options: CanvasServiceOptions) {
    this.canvas = options.canvas;
    this.storage = options.storage;
    this.now = options.now ?? Date.now;
    this.config = options.config;
    this.canvasLimits = options.canvasLimits ?? {
      maxCanvasesPerTenant: POWER_LIMITS.canvasesPerTenant,
      absoluteCapMs: POWER_LIMITS.canvasAbsoluteTtlMs,
    };
    this.timer = setInterval(() => {
      void this.reconcile().catch(() => {
        /* Individual records retain reservations and log failures. */
      });
    }, options.reconciliationMs ?? 30_000);
    this.timer.unref();
  }

  /** Availability is a configuration fact; native initialization can still fail. */
  get enabled(): boolean {
    return this.canvas !== undefined;
  }

  /**
   * Verify a caller-supplied canvas token before producer admission or upstream requests.
   * No-op when `canvasId` is omitted or the analytical workspace is disabled. Verifies ownership,
   * `!pending`, pre-sweep sliding and absolute expiry, and live provider existence via
   * `provider.describe()` without calling `acquire()` or sliding canvas TTL, and without
   * rejecting for `canvas_busy` or table/byte caps.
   */
  async verifyCanvasToken(canvasId: string | undefined, ctx: Context): Promise<void> {
    if (canvasId === undefined || !this.canvas) return;
    this.assertRunning();
    ctx.signal.throwIfAborted();
    const record = this.records.get(canvasId);
    if (
      !record ||
      record.tenant !== ctx.tenantId ||
      record.pending ||
      this.now() >= Date.parse(this.canvasExpiresAt(record))
    )
      throw canvasError('canvas_not_found', 'Canvas not found or expired.');
    if (record.busy) return;
    try {
      await this.canvas.getProvider().describe(canvasId, record.ctx, { signal: ctx.signal });
    } catch (error) {
      safeCanvasError(error);
    }
  }
  /**
   * Run one producing call under an in-flight reservation of `estimateBytes`, an upper bound the
   * caller computes from its request before fetching (see `producer-estimate.ts`). The call's
   * deadline starts here, at tool entry. When the producer count or the tenant or process byte
   * ceiling is exhausted, admission waits up to the queue wait inside that deadline, admitting
   * waiters in arrival order as capacity frees. A call that fits may overtake a waiting one until
   * the oldest waiter has waited the overtake window; after that, calls queue behind it, so it
   * cannot be starved by smaller calls that keep its bytes in use. A call still waiting is refused with
   * `producer_capacity_exhausted`. A waiting call aborted by its caller rejects with the caller's
   * reason and holds no reservation; shutdown rejects every waiter.
   */
  async withProducer<T>(
    estimateBytes: number,
    ctx: Context,
    run: (ctx: Context, lease: ProducerLease) => Promise<T>,
  ): Promise<T> {
    this.assertRunning();
    ctx.signal.throwIfAborted();
    const tenant = this.tenant(ctx);
    const entered = this.now();
    const deadline = new AbortController();
    const timer = setTimeout(
      () => deadline.abort(new DOMException('The operation timed out.', 'TimeoutError')),
      POWER_LIMITS.deadlineMs,
    );
    let producer: Producer | undefined;
    try {
      producer = await this.admit(tenant, estimateBytes, ctx.signal);
      const admitted = producer;
      const signal = AbortSignal.any([
        ctx.signal,
        admitted.controller.signal,
        this.shutdownController.signal,
        deadline.signal,
      ]);
      const measured = { body: 0, rows: 0 };
      const grow = () => {
        const total = measured.body + measured.rows;
        if (total <= admitted.bytes) return;
        const others = [...this.producers].filter((item) => item !== admitted);
        const sum = (items: Producer[]) => items.reduce((acc, item) => acc + item.bytes, 0);
        if (
          sum(others) + total > POWER_LIMITS.processInflightBytes ||
          sum(others.filter((item) => item.tenant === admitted.tenant)) + total >
            POWER_LIMITS.tenantInflightBytes
        ) {
          const error = canvasError(
            'producer_capacity_exhausted',
            'This data call outgrew its in-flight reservation while other data calls hold the remaining capacity.',
          );
          admitted.controller.abort(error);
          throw error;
        }
        admitted.bytes = total;
      };
      return await run(
        { ...ctx, signal },
        {
          remainingMs: () => Math.max(0, entered + POWER_LIMITS.deadlineMs - this.now()),
          bodyBytes: (total) => {
            measured.body = total;
            grow();
          },
          rowBytes: (total) => {
            measured.rows = total;
            grow();
          },
        },
      );
    } finally {
      clearTimeout(timer);
      if (producer) {
        this.producers.delete(producer);
        producer.finish();
        this.admitWaiters();
      }
    }
  }

  /** Reserve atomically when both counts and byte ceilings allow it; otherwise nothing changes. */
  private tryAdmit(tenant: string, bytes: number): Producer | undefined {
    const active = [...this.producers];
    const total = active.reduce((sum, item) => sum + item.bytes, 0);
    const owned = active
      .filter((item) => item.tenant === tenant)
      .reduce((sum, item) => sum + item.bytes, 0);
    if (
      active.length >= POWER_LIMITS.producers ||
      total + bytes > POWER_LIMITS.processInflightBytes ||
      owned + bytes > POWER_LIMITS.tenantInflightBytes
    )
      return undefined;
    const { promise: settled, resolve: finish } = Promise.withResolvers<void>();
    const producer: Producer = {
      tenant,
      bytes,
      controller: new AbortController(),
      settled,
      finish,
    };
    this.producers.add(producer);
    return producer;
  }

  /** Admit at once, or queue until capacity frees, the caller aborts, the wait ends, or shutdown. */
  private admit(tenant: string, bytes: number, signal: AbortSignal): Promise<Producer> {
    const head = this.waiters[0];
    const immediate =
      !head || !this.overtakeClosed(head) ? this.tryAdmit(tenant, bytes) : undefined;
    if (immediate) return Promise.resolve(immediate);
    return new Promise<Producer>((resolve, reject) => {
      const settle = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        this.waiters.splice(this.waiters.indexOf(waiter), 1);
      };
      const waiter: Waiter = {
        tenant,
        bytes,
        since: this.now(),
        admit: (producer) => {
          settle();
          resolve(producer);
        },
        refuse: (error) => {
          settle();
          reject(error);
        },
      };
      /** A waiter that leaves may have been the head holding later calls that already fit. */
      const leave = (error: unknown) => {
        waiter.refuse(error);
        this.admitWaiters();
      };
      const onAbort = () => leave(signal.reason);
      const timer = setTimeout(
        () =>
          leave(
            canvasError(
              'producer_capacity_exhausted',
              'Other data calls held the producer capacity for the whole admission wait.',
            ),
          ),
        POWER_LIMITS.queueWaitMs,
      );
      signal.addEventListener('abort', onAbort, { once: true });
      this.waiters.push(waiter);
    });
  }

  /** Whether a waiter has waited long enough that later calls may no longer overtake it. */
  private overtakeClosed(waiter: Waiter): boolean {
    return this.now() - waiter.since >= POWER_LIMITS.queueOvertakeMs;
  }

  /**
   * Release and waiter-exit path: admit each queued call, in arrival order, that now fits,
   * stopping at a waiter that does not fit once later calls may no longer overtake it.
   */
  private admitWaiters() {
    for (const waiter of [...this.waiters]) {
      const producer = this.tryAdmit(waiter.tenant, waiter.bytes);
      if (producer) waiter.admit(producer);
      else if (this.overtakeClosed(waiter)) return;
    }
  }

  /**
   * Whether `present()` answers with these observations as they are: inline, or staged beside a
   * one-row preview. When neither fits, a producer with summaries stages those too rather than
   * refusing.
   */
  private observationsFit(dataset: PresentableDataset, notice: string | undefined): boolean {
    const measured = withNotice(notice);
    const inline = { ...dataset, rowCount: dataset.rows.length, dataset: null };
    if (!this.fits(measured({ ...inline, rows: [] }))) return false;
    if (this.fits(measured(inline))) return true;
    const { output } = staging(dataset, newTable(), this.columns(dataset), []);
    return this.fits(
      measured(
        output(PLACEHOLDER_CANVAS_ID, new Date(this.now()).toISOString(), dataset.rows.slice(0, 1)),
      ),
    );
  }

  /**
   * Stage comparison summaries beside the observations when the observations fit neither inline
   * nor beside a one-row preview. Active `notice` text counts in every budget check, while
   * `splitNotice` carries only persistent data notices into split sizing. A split refusal carries
   * `deferredLocations` when present and appends `notice` to its recovery.
   */
  presentComparison<T extends ComparisonDataset & ComparisonShape>(
    dataset: T,
    canvasId: string | undefined,
    ctx: Context,
    sourceTool: string,
    lease?: ProducerLease,
    notice?: string,
    splitNotice?: string,
    compactSplit?: boolean,
  ) {
    const { deferredLocations } = dataset;
    const activeNotice = composeNotices(notice);
    const options: PresentOptions = {
      lease,
      split: comparisonSplit(dataset),
      notice: activeNotice,
      splitNotice: composeNotices(splitNotice),
      refusal: deferredLocations?.length ? { deferredLocations } : undefined,
      compactSplit,
    };
    if (this.observationsFit(dataset, activeNotice))
      return this.present(dataset, canvasId, ctx, sourceTool, options);
    const summaryRows = {
      buckets: dataset.summaries.map((summary, summaryIndex) => ({ ...summary, summaryIndex })),
      locations: dataset.locations
        .flatMap((location) =>
          location.summaries.map((summary) => ({ locationId: location.locationId, ...summary })),
        )
        .map((summary, summaryIndex) => ({ ...summary, summaryIndex })),
    };
    const tables = (['buckets', 'locations'] as const).map((key) =>
      this.summaryTable(key, summaryRows[key]),
    );
    const compact = {
      ...dataset,
      summaries: dataset.summaries.slice(0, 1),
      locations: dataset.locations.map((location) => ({
        ...location,
        summaries: location.summaries.slice(0, 1),
        summaryCount: location.summaries.length,
      })),
    };
    return this.present(compact, canvasId, ctx, sourceTool, options, tables);
  }

  /** Stage complete cross-cell summaries when the observations fit neither inline nor beside a one-row preview. */
  presentRegion<T extends RegionalSummaryDataset & RegionShape>(
    dataset: T,
    canvasId: string | undefined,
    ctx: Context,
    sourceTool: string,
    lease?: ProducerLease,
    notice?: string,
    splitNotice?: string,
    compactSplit?: boolean,
  ) {
    return this.presentSummarized(dataset, canvasId, ctx, sourceTool, {
      lease,
      split: regionSplit(dataset),
      notice: composeNotices(notice),
      splitNotice: composeNotices(splitNotice),
      compactSplit,
    });
  }

  /** Stage complete per-column summaries when the observations fit neither inline nor beside a one-row preview. */
  presentPoint<T extends PowerDataset>(
    dataset: T,
    canvasId: string | undefined,
    ctx: Context,
    sourceTool: string,
    lease?: ProducerLease,
    notice?: string,
    splitNotice?: string,
    compactSplit?: boolean,
  ) {
    return this.presentSummarized(dataset, canvasId, ctx, sourceTool, {
      lease,
      split: pointSplit(dataset),
      notice: composeNotices(notice),
      splitNotice: composeNotices(splitNotice),
      compactSplit,
    });
  }

  /**
   * Present unchanged when the observations fit inline or beside a one-row preview. Otherwise one
   * summary stays inline beside the exact `summaryCount`, and the complete summaries stage as a
   * related table ordered by `summaryIndex`. The split planner always sees the complete dataset.
   */
  private presentSummarized<T extends PresentableDataset & { summaries: SummaryTable['rows'] }>(
    dataset: T,
    canvasId: string | undefined,
    ctx: Context,
    sourceTool: string,
    options: PresentOptions,
  ) {
    if (this.observationsFit(dataset, options.notice))
      return this.present(dataset, canvasId, ctx, sourceTool, options);
    const summaries = this.summaryTable(
      'summaries',
      dataset.summaries.map((summary, summaryIndex) => ({ ...summary, summaryIndex })),
    );
    return this.present(
      {
        ...dataset,
        summaries: dataset.summaries.slice(0, 1),
        summaryCount: dataset.summaries.length,
      },
      canvasId,
      ctx,
      sourceTool,
      options,
      [summaries],
    );
  }

  private summaryTable(key: SummaryTable['key'], rows: SummaryTable['rows']): SummaryTable {
    const strings = new Set([
      'parameter',
      'locationId',
      'units',
      'bucket',
      'method',
      'periodKind',
      'periodKey',
      'firstReturnedKey',
      'lastReturnedKey',
      'lastValidPeriodKey',
      'lastValidDate',
    ]);
    const booleans = new Set(['complete', 'windowClipped']);
    const names = new Set(rows.flatMap((row) => Object.keys(row)));
    return {
      key,
      table: newTable(),
      rows,
      columns: [...names].map((name) => ({
        name,
        type: strings.has(name)
          ? 'VARCHAR'
          : booleans.has(name)
            ? 'BOOLEAN'
            : name === 'summaryIndex'
              ? 'INTEGER'
              : 'DOUBLE',
        nullable: true,
      })),
    };
  }

  /** Preserve the scientific envelope with complete staging and bounded whole-row previews. */
  async present<T extends PresentableDataset>(
    dataset: T,
    canvasId: string | undefined,
    ctx: Context,
    sourceTool: string,
    options: PresentOptions = {},
    related: SummaryTable[] = [],
  ): Promise<PresentedDataset<T>> {
    this.assertRunning();
    ctx.signal.throwIfAborted();
    const surface = this.surfaceForTool(sourceTool);
    if (dataset.rows.length > POWER_LIMITS.rows)
      throw datasetLimitError({
        message: 'Normalized dataset exceeds the observation row limit.',
        limit: 'rows',
        unit: 'rows',
        threshold: POWER_LIMITS.rows,
        measured: dataset.rows.length,
        surface,
      });
    const maxRelatedRows = related.reduce((max, item) => Math.max(max, item.rows.length), 0);
    if (maxRelatedRows > POWER_LIMITS.rows)
      throw datasetLimitError({
        message: 'Normalized summary table exceeds the row limit.',
        limit: 'rows',
        unit: 'rows',
        threshold: POWER_LIMITS.rows,
        measured: maxRelatedRows,
        surface,
      });
    if (dataset.parameters.length > POWER_LIMITS.columns)
      throw datasetLimitError({
        message: 'Normalized dataset exceeds the scientific column limit.',
        limit: 'columns',
        unit: 'columns',
        threshold: POWER_LIMITS.columns,
        measured: dataset.parameters.length,
        surface,
      });
    const bytes = Buffer.byteLength(JSON.stringify(dataset.rows));
    const relatedEntries = related.map((item) => ({
      item,
      bytes: Buffer.byteLength(JSON.stringify(item.rows)),
    }));
    const relatedBytes = relatedEntries.reduce((sum, entry) => sum + entry.bytes, 0);
    if (bytes + relatedBytes > POWER_LIMITS.rowBytes)
      throw datasetLimitError({
        message: 'Normalized dataset exceeds the analytical row byte limit.',
        limit: 'rowBytes',
        unit: 'bytes',
        threshold: POWER_LIMITS.rowBytes,
        measured: bytes + relatedBytes,
        surface,
      });
    options.lease?.rowBytes(bytes + relatedBytes);
    const baseNotice = composeNotices(options.notice);
    const splitMeasured = withNotice(composeNotices(options.splitNotice));
    const measured = withNotice(baseNotice);
    const inline = { ...dataset, rowCount: dataset.rows.length, dataset: null };
    const fitsInline = !related.length && this.fits(measured(inline));
    const emitInline = (stagingNotice?: string) => {
      const finalNotice = composeNotices(baseNotice, stagingNotice);
      if (finalNotice) ctx.enrich.notice(finalNotice);
      return inline;
    };
    const canvas = this.canvas;
    if (fitsInline && (!canvasId || !canvas)) return emitInline();
    if (!fitsInline) {
      const metadataEnvelope = measured({ ...inline, rows: [] });
      if (!this.fits(metadataEnvelope))
        throw datasetLimitError({
          message: 'Scientific metadata exceeds the complete response budget.',
          limit: 'inlineCharacters',
          unit: 'characters',
          threshold: POWER_LIMITS.inlineCharacters,
          measured: this.responseCharacters(metadataEnvelope),
          surface,
        });
    }
    if (!canvas) {
      const rowCount = dataset.rows.length;
      const split = await (options.split ?? prefixSplit(dataset))(
        (candidate) => this.fits(splitMeasured(candidate)),
        ctx.signal,
      );
      const compact = Boolean(options.compactSplit && split.splitPlan);
      const recovery = splitRecovery(rowCount, split, compact);
      throw canvasError(
        'canvas_required',
        'This complete dataset requires an analytical workspace.',
        baseNotice === undefined ? recovery : `${recovery} ${baseNotice}`,
        {
          rowCount,
          inlineRows: split.inlineRows,
          ...options.refusal,
          ...(compact ? { splitPlan: split.splitPlan } : { calls: split.calls }),
        },
      );
    }
    if (fitsInline && canvasId) {
      await this.reconcile();
      await this.verifyCanvasToken(canvasId, ctx);
      if (dataset.rows.length === 0)
        return emitInline(
          'The result contains 0 rows, so it was returned inline without staging on the supplied canvas_id.',
        );
    }
    const columns = this.columns(dataset);
    const table = newTable();
    const { handle, relatedHandles, output } = staging(dataset, table, columns, related);
    const sample = (rows: ObservationRow[]) =>
      measured(output(canvasId ?? PLACEHOLDER_CANVAS_ID, new Date(this.now()).toISOString(), rows));
    let preview: ObservationRow[];
    if (fitsInline) {
      const chosen = this.fits(sample(dataset.rows))
        ? dataset.rows
        : this.tryPreview(dataset.rows, sample);
      if (!chosen) return emitInline(INLINE_HANDLE_BUDGET_NOTICE);
      preview = chosen;
    } else {
      preview = this.preview(dataset.rows, sample, surface);
    }
    if (!fitsInline) {
      await this.reconcile();
      ctx.signal.throwIfAborted();
    }
    let reserved: { kind: 'reserved'; record: CanvasRecord } | { kind: 'canvas_count_exhausted' };
    try {
      reserved = this.reserve(
        canvasId,
        ctx,
        table,
        bytes,
        columns,
        dataset,
        sourceTool,
        relatedEntries,
      );
    } catch (error) {
      if (fitsInline && !ctx.signal.aborted && error instanceof McpError) {
        if (error.data?.reason === 'canvas_busy')
          return emitInline(
            'The supplied canvas_id was busy with another operation, so the complete result was returned inline without staging.',
          );
        if (error.data?.reason === 'canvas_capacity_exhausted')
          return emitInline(
            'The supplied canvas_id or workspace reached its table or retained-memory capacity, so the complete result was returned inline without staging.',
          );
      }
      throw error;
    }
    if (reserved.kind === 'canvas_count_exhausted') {
      const rowCount = dataset.rows.length;
      const split = await (options.split ?? prefixSplit(dataset))(
        (candidate) => this.fits(splitMeasured(candidate)),
        ctx.signal,
      );
      const compact = Boolean(options.compactSplit && split.splitPlan);
      const baseRecovery = splitCapacityRecovery(
        rowCount,
        split,
        this.config.dataframeDropEnabled,
        compact,
      );
      const recovery =
        split.calls.length && baseNotice !== undefined
          ? `${baseRecovery} ${baseNotice}`
          : baseRecovery;
      const data = split.calls.length
        ? {
            rowCount,
            inlineRows: split.inlineRows,
            ...options.refusal,
            ...(compact ? { splitPlan: split.splitPlan } : { calls: split.calls }),
          }
        : { rowCount, inlineRows: split.inlineRows, calls: [] };
      throw canvasError(
        'canvas_capacity_exhausted',
        'The process or tenant canvas-count limit is exhausted.',
        recovery,
        data,
      );
    }
    const record = reserved.record;
    const expiry = (instance: CanvasInstance, info: TableInfo) =>
      new Date(
        Math.min(Date.parse(info.expiresAt ?? instance.expiresAt), Date.parse(instance.expiresAt)),
      ).toISOString();
    const operation = this.stage(
      canvas,
      record,
      table,
      dataset.rows,
      ctx,
      (instance, info) => {
        const references = relatedHandles(instance.canvasId, expiry(instance, info));
        if (related.length)
          Object.assign(references, {
            dataset: handle(
              instance.canvasId,
              expiry(instance, info),
              table,
              dataset.rows.length,
              columns,
            ),
          });
        for (const name of [table, ...related.map((item) => item.table)])
          Object.assign(this.registration(record, name).provenance.envelope, references);
        const stagedEnvelope = measured(output(instance.canvasId, expiry(instance, info), preview));
        if (!this.fits(stagedEnvelope))
          throw datasetLimitError({
            message: 'The complete staged response exceeds the response budget.',
            limit: 'inlineCharacters',
            unit: 'characters',
            threshold: POWER_LIMITS.inlineCharacters,
            measured: this.responseCharacters(stagedEnvelope),
            surface,
          });
      },
      related,
    );
    this.operations.add(operation);
    try {
      const { instance, info } = await operation;
      if (baseNotice) ctx.enrich.notice(baseNotice);
      return output(instance.canvasId, expiry(instance, info), preview);
    } catch (error) {
      if (
        fitsInline &&
        !ctx.signal.aborted &&
        error instanceof McpError &&
        error.data?.reason === 'dataset_limit'
      )
        return emitInline(INLINE_HANDLE_BUDGET_NOTICE);
      throw error;
    } finally {
      this.operations.delete(operation);
    }
  }

  /**
   * Inspect only the supplied canvas, including original scientific provenance. A whole-canvas
   * describe returns every active table; when `compactProvenance` is true without `table`, each
   * producing call emits full provenance on one canonical table and references it via `sameAs` on
   * sibling tables.
   */
  describe(
    canvasId: string,
    input: { table?: string; compactProvenance?: false },
    ctx: Context,
  ): Promise<DescribeResult<Provenance>>;
  describe(
    canvasId: string,
    input: { table: string; compactProvenance?: boolean },
    ctx: Context,
  ): Promise<DescribeResult<Provenance>>;
  describe(
    canvasId: string,
    input: { table?: string; compactProvenance?: boolean },
    ctx: Context,
  ): Promise<DescribeResult<DescribedProvenance>>;
  describe(
    canvasId: string,
    input: { table?: string; compactProvenance?: boolean },
    ctx: Context,
  ): Promise<DescribeResult<DescribedProvenance>> {
    return this.operate(canvasId, ctx, async (instance, record) => {
      const tables = await instance.describe({
        ...(input.table ? { tableName: input.table } : {}),
        signal: ctx.signal,
      });
      if (input.table && !tables.length)
        throw canvasError('missing_table', 'The requested table is absent.');
      const active = tables.flatMap((info) => {
        const staged = record.tables.get(info.name);
        return staged && !staged.cleanup ? [{ info, staged }] : [];
      });
      const compact = !input.table && input.compactProvenance === true;
      const canonicalByRegistration = new Map<string, string>();
      if (compact) {
        for (const { info, staged } of active) {
          if (staged.role === 'observation' || !canonicalByRegistration.has(staged.registrationId))
            canonicalByRegistration.set(staged.registrationId, info.name);
        }
      }
      const described: DescribedTable[] = [];
      for (const { info, staged } of active) {
        ctx.signal.throwIfAborted();
        const provenance = await this.storage.get<Provenance>(this.key(record, info.name), ctx);
        ctx.signal.throwIfAborted();
        if (!provenance)
          throw new McpError(
            JsonRpcErrorCode.InternalError,
            'Staged table provenance is unavailable.',
          );
        const canonicalTable = compact
          ? canonicalByRegistration.get(staged.registrationId)
          : undefined;
        const describedProvenance: DescribedProvenance =
          canonicalTable !== undefined && canonicalTable !== info.name
            ? {
                sourceTool: provenance.sourceTool,
                createdAt: provenance.createdAt,
                sameAs: canonicalTable,
              }
            : provenance;
        described.push({
          table: info.name,
          rowCount: info.rowCount,
          expiresAt: info.expiresAt ?? null,
          columns: info.columns.map(({ name, type, nullable }) => {
            const scientific = staged.columns.find((item) => item.name === name);
            return {
              name,
              type,
              nullable: nullable ?? true,
              ...(scientific?.units === undefined ? {} : { units: scientific.units }),
              ...(scientific?.valueKind === undefined ? {} : { valueKind: scientific.valueKind }),
            };
          }),
          provenance: describedProvenance,
        });
      }
      return { canvas_id: canvasId, expiresAt: instance.expiresAt, tables: described };
    });
  }

  /**
   * Run one read-only SELECT. The effective row limit and the query deadline bound the result;
   * the tool's input schema rejects oversized SQL and non-positive or fractional row limits.
   * Cancellation waits for native completion.
   */
  async query(canvasId: string, input: { sql: string; rowLimit?: number }, ctx: Context) {
    const rowLimit = Math.min(input.rowLimit ?? 100, POWER_LIMITS.queryRows);
    const capNotice =
      input.rowLimit !== undefined && input.rowLimit > rowLimit
        ? 'The effective row limit is 1000; larger requested limits are capped.'
        : undefined;
    if (this.queryCount >= POWER_LIMITS.queries)
      throw canvasError('canvas_busy', 'Analytical query concurrency is exhausted.');
    this.queryCount++;
    try {
      return await this.operate(canvasId, ctx, async (instance) => {
        const signal = AbortSignal.any([
          ctx.signal,
          this.shutdownController.signal,
          AbortSignal.timeout(POWER_LIMITS.queryMs),
        ]);
        const result = await instance.query(input.sql, {
          rowLimit,
          denySystemCatalogs: true,
          signal,
        });
        const output = QueryResultSchema.parse({
          canvas_id: canvasId,
          columns: result.columns,
          rows: result.rows,
          rowCount: result.rowCount,
          shownCount: result.rows.length,
          truncated: result.truncated ?? false,
          countSemantics: result.truncated ? 'materialized_prefix' : 'exact',
        });
        const continuationNotice = output.truncated
          ? `Result truncated at ${output.shownCount} rows. To continue reading, ensure a deterministic ORDER BY that uniquely identifies each row, omit any trailing semicolon or -- comment, and append OFFSET ${output.shownCount} if the outer query has neither LIMIT nor OFFSET; if it already has LIMIT or OFFSET, adjust them in place by advancing OFFSET by ${output.shownCount} while respecting any overall LIMIT (omit any page-sized LIMIT equal to ${rowLimit} so truncated stays accurate). To size the full result, run SELECT COUNT(*) FROM (unpaged_query) over the unpaged query without a trailing semicolon or -- comment.`
          : undefined;
        const notice = composeNotices(capNotice, continuationNotice);
        if (notice) ctx.enrich.notice(notice);
        return output;
      });
    } finally {
      this.queryCount--;
    }
  }

  /** Remove a table idempotently; a missing token has drop-specific guidance. */
  async drop(canvasId: string, input: { table: string }, ctx: Context) {
    if (!this.config.dataframeDropEnabled)
      throw new McpError(JsonRpcErrorCode.Forbidden, 'Explicit dataframe removal is disabled.');
    return await this.operate(
      canvasId,
      ctx,
      async (instance, record) => {
        const staged = record.tables.get(input.table);
        if (staged) staged.cleanup = true;
        const dropped = await instance.drop(input.table);
        await this.removeMetadata(record, input.table);
        if (record.tables.size === 0 && (await instance.describe()).length === 0) {
          await this.canvas?.drop(record.id, record.ctx);
          await this.confirmAbsent(record);
        }
        return { canvas_id: canvasId, table: input.table, dropped };
      },
      true,
    );
  }

  /** Reconcile bounded owned records without touching canvas or table TTL clocks. */
  reconcile(): Promise<void> {
    if (this.reconciliation) return this.reconciliation;
    this.reconciliation = this.sweep().finally(() => {
      this.reconciliation = undefined;
    });
    return this.reconciliation;
  }

  /** Stop admissions, settle owned work, then let framework teardown release natives. */
  async shutdown(): Promise<void> {
    this.stopped = true;
    clearInterval(this.timer);
    this.shutdownController.abort();
    for (const waiter of [...this.waiters])
      waiter.refuse(
        new McpError(JsonRpcErrorCode.ServiceUnavailable, 'Analytical workspace is shutting down.'),
      );
    for (const producer of this.producers) producer.controller.abort();
    await Promise.allSettled([...this.producers].map((producer) => producer.settled));
    await Promise.allSettled([...this.operations]);
    await this.reconciliation;
    await this.reconcile();
  }

  private assertRunning() {
    if (this.stopped)
      throw new McpError(
        JsonRpcErrorCode.ServiceUnavailable,
        'Analytical workspace is shutting down.',
      );
  }
  private tenant(ctx: Context): string {
    if (!ctx.tenantId)
      throw new McpError(
        JsonRpcErrorCode.InternalError,
        'Tenant identity is required for analytical work.',
      );
    return ctx.tenantId;
  }
  private cleanContext(ctx: Context): Context {
    return { ...ctx, signal: new AbortController().signal };
  }
  private key(record: CanvasRecord, table: string) {
    return `power/canvas/${encodeURIComponent(record.tenant)}/${record.id}/${table}`;
  }

  private columns(dataset: PresentableDataset): ScientificColumn[] {
    const names = new Set<string>();
    for (const row of dataset.rows) for (const name of Object.keys(row)) names.add(name);
    const strings = new Set(['periodKey', 'periodKind', 'date', 'locationId', 'label', 'cellId']);
    const integers = new Set(['year', 'month', 'hour']);
    const required = new Set(['periodKey', 'periodKind', 'cellId', 'locationId']);
    const schema = [...names].map((name) => {
      const parameter = dataset.parameters.find((item) => item.code === name);
      const type =
        strings.has(name) || parameter?.valueKind === 'orientation'
          ? 'VARCHAR'
          : integers.has(name)
            ? 'INTEGER'
            : 'DOUBLE';
      return {
        name,
        type,
        nullable: !required.has(name),
        ...(parameter
          ? {
              ...(parameter.units !== undefined ? { units: parameter.units } : {}),
              valueKind: parameter.valueKind,
            }
          : {}),
      } satisfies ScientificColumn;
    });
    for (const row of dataset.rows)
      for (const column of schema) {
        const value = row[column.name];
        if (
          ((value === null || value === undefined) && !column.nullable) ||
          (value !== null &&
            value !== undefined &&
            ((column.type === 'DOUBLE' && (typeof value !== 'number' || !Number.isFinite(value))) ||
              (column.type === 'INTEGER' &&
                (typeof value !== 'number' || !Number.isInteger(value))) ||
              (column.type === 'VARCHAR' && typeof value !== 'string')))
        )
          throw new McpError(
            JsonRpcErrorCode.SerializationError,
            'Observation value does not match its explicit scientific column type.',
          );
      }
    return schema;
  }

  /** Whether a producing response's structured JSON and rendered text each fit the inline budget. */
  private fits(output: object): boolean {
    return (
      JSON.stringify(output).length <= POWER_LIMITS.inlineCharacters &&
      formatFaithfully(output).reduce((sum, block) => sum + block.text.length, 0) <=
        POWER_LIMITS.inlineCharacters
    );
  }

  /** Maximum character length across structured JSON and rendered text for one response. */
  private responseCharacters(output: object): number {
    return Math.max(
      JSON.stringify(output).length,
      formatFaithfully(output).reduce((sum, block) => sum + block.text.length, 0),
    );
  }

  private surfaceForTool(sourceTool: string): DatasetLimitSurface {
    if (sourceTool === 'nasa_power_get_timeseries') return 'point';
    if (sourceTool === 'nasa_power_get_climatology') return 'climatology';
    if (sourceTool === 'nasa_power_get_region') return 'region';
    if (sourceTool === 'nasa_power_compare_locations') return 'comparison';
    return 'generic';
  }

  private tryPreview(
    rows: ObservationRow[],
    output: (preview: ObservationRow[]) => object,
  ): ObservationRow[] | undefined {
    for (let count = Math.min(20, rows.length); count > 0; count--) {
      const preview = rows.slice(0, count);
      if (this.fits(output(preview))) return preview;
    }
    return undefined;
  }

  private preview(
    rows: ObservationRow[],
    output: (preview: ObservationRow[]) => object,
    surface: DatasetLimitSurface,
  ): ObservationRow[] {
    const preview = this.tryPreview(rows, output);
    if (preview) return preview;
    const candidate = output(rows.slice(0, 1));
    throw datasetLimitError({
      message: 'Scientific metadata and one complete observation exceed the response budget.',
      limit: 'inlineCharacters',
      unit: 'characters',
      threshold: POWER_LIMITS.inlineCharacters,
      measured: this.responseCharacters(candidate),
      surface,
    });
  }

  /** Current canvas expiry bounded by `absoluteCapMs`, read without sliding any TTL. */
  private canvasExpiresAt(record: CanvasRecord): string {
    const absolute = record.created + this.canvasLimits.absoluteCapMs;
    const tracked = record.expiresAt ? Date.parse(record.expiresAt) : absolute;
    return new Date(Math.min(tracked, absolute)).toISOString();
  }

  private reserve<T extends PresentableDataset>(
    id: string | undefined,
    ctx: Context,
    table: string,
    bytes: number,
    columns: ScientificColumn[],
    dataset: T,
    sourceTool: string,
    relatedEntries: { item: SummaryTable; bytes: number }[] = [],
  ): { kind: 'reserved'; record: CanvasRecord } | { kind: 'canvas_count_exhausted' } {
    this.assertRunning();
    const records = [...this.records.values()];
    let record = id ? this.records.get(id) : undefined;
    if (
      id &&
      (!record ||
        record.tenant !== ctx.tenantId ||
        record.pending ||
        this.now() >= Date.parse(this.canvasExpiresAt(record)))
    )
      throw canvasError('canvas_not_found', 'Canvas not found or expired.');
    const canvasBytes = (item: CanvasRecord) =>
      [...item.tables.values()].reduce((subtotal, entry) => subtotal + entry.bytes, 0);
    const retained = (items: CanvasRecord[]) =>
      items.reduce((sum, item) => sum + canvasBytes(item), 0);
    const tenantRecords = records.filter((item) => item.tenant === ctx.tenantId);
    const relatedBytes = relatedEntries.reduce((sum, entry) => sum + entry.bytes, 0);
    const requiredBytes = bytes + relatedBytes;
    const requiredTables = 1 + relatedEntries.length;
    if (
      !record &&
      (records.length >= this.config.maxCanvasesPerProcess ||
        tenantRecords.length >= this.canvasLimits.maxCanvasesPerTenant)
    )
      return { kind: 'canvas_count_exhausted' };
    if (record?.busy)
      throw canvasError('canvas_busy', 'Another operation is active on this canvas.');
    const retainedScope =
      retained(tenantRecords) + requiredBytes > POWER_LIMITS.tenantRetainedBytes
        ? ('tenant' as const)
        : retained(records) + requiredBytes > POWER_LIMITS.processRetainedBytes
          ? ('process' as const)
          : undefined;
    if (retainedScope) {
      const limitBytes =
        retainedScope === 'tenant'
          ? POWER_LIMITS.tenantRetainedBytes
          : POWER_LIMITS.processRetainedBytes;
      const message =
        retainedScope === 'tenant'
          ? 'Tenant retained analytical staging memory limit is exhausted.'
          : 'Process retained analytical staging memory limit is exhausted.';
      const recovery = this.config.dataframeDropEnabled
        ? record
          ? 'Drop unneeded staged tables with nasa_power_dataframe_drop, narrow the request (smaller date window, region, fewer parameters or locations) so it fits inline or requires less retained memory, or wait for staged tables to expire before retrying; waiting for expiry may still not free enough capacity if the request is large or other workspaces hold retained memory.'
          : 'Narrow the request (smaller date window, region, fewer parameters or locations) so it fits inline or requires less retained memory, drop unneeded staged tables on any live canvas you hold with nasa_power_dataframe_drop, or wait for staged tables to expire before retrying; waiting for expiry may still not free enough capacity if the request is large or other workspaces hold retained memory.'
        : 'Narrow the request (smaller date window, region, fewer parameters or locations) so it fits inline or requires less retained memory, or wait for staged tables to expire before retrying; waiting for expiry may still not free enough capacity if the request is large or other workspaces hold retained memory.';
      throw canvasError('canvas_capacity_exhausted', message, recovery, {
        scope: retainedScope,
        limitBytes,
        requiredBytes,
        ...(record
          ? {
              canvasRetainedBytes: canvasBytes(record),
              canvasExpiresAt: this.canvasExpiresAt(record),
            }
          : {}),
      });
    }
    if (record && record.tables.size + requiredTables > POWER_LIMITS.tablesPerCanvas) {
      const recovery = this.config.dataframeDropEnabled
        ? 'Omit canvas_id to stage on a new canvas, pass a different live canvas_id with available table slots, drop unneeded tables on this canvas with nasa_power_dataframe_drop, or wait for staged tables on this canvas to expire before retrying.'
        : 'Omit canvas_id to stage on a new canvas, pass a different live canvas_id with available table slots, or wait for staged tables on this canvas to expire before retrying.';
      throw canvasError(
        'canvas_capacity_exhausted',
        'The supplied canvas has reached its staged table limit.',
        recovery,
        {
          heldTables: record.tables.size,
          maxTables: POWER_LIMITS.tablesPerCanvas,
          requiredTables,
        },
      );
    }
    const { rows: _rows, ...envelope } = dataset;
    const provenance = ProvenanceSchema.parse({
      sourceTool,
      envelope: JSON.parse(JSON.stringify(envelope)),
      createdAt: new Date(this.now()).toISOString(),
    });
    record ??= {
      id: randomUUID(),
      tenant: this.tenant(ctx),
      ctx: this.cleanContext(ctx),
      created: this.now(),
      busy: false,
      pending: true,
      tables: new Map(),
    };
    const registrationId = randomUUID();
    record.busy = true;
    record.tables.set(table, {
      bytes,
      columns,
      provenance,
      cleanup: true,
      registrationId,
      role: 'observation',
    });
    for (const { item, bytes: summaryBytes } of relatedEntries)
      record.tables.set(item.table, {
        bytes: summaryBytes,
        columns: item.columns,
        provenance: ProvenanceSchema.parse(provenance),
        cleanup: true,
        registrationId,
        role: 'summary',
      });
    this.records.set(record.id, record);
    return { kind: 'reserved', record };
  }

  private async stage(
    canvas: DataCanvas,
    record: CanvasRecord,
    table: string,
    rows: ObservationRow[],
    ctx: Context,
    validate: (instance: CanvasInstance, info: TableInfo) => void,
    related: SummaryTable[] = [],
  ): Promise<{ instance: CanvasInstance; info: TableInfo }> {
    let instance: CanvasInstance | undefined;
    const registrations = [{ table, rows }, ...related];
    const started = new Set<string>();
    let finalizing = false;
    let info: TableInfo | undefined;
    try {
      instance = await canvas.acquire(record.pending ? undefined : record.id, ctx, {
        signal: ctx.signal,
      });
      record.expiresAt = instance.expiresAt;
      if (record.pending) {
        this.records.delete(record.id);
        record.id = instance.canvasId;
        record.pending = false;
        this.records.set(record.id, record);
      }
      if ((await instance.describe()).some((info) => info.name === table))
        throw new McpError(
          JsonRpcErrorCode.Conflict,
          'Generated analytical table name already exists.',
        );
      for (const registration of registrations) {
        const entry = this.registration(record, registration.table);
        const schema: ColumnSchema[] = entry.columns.map(({ name, type, nullable }) => ({
          name,
          type,
          nullable: nullable ?? true,
        }));
        started.add(registration.table);
        await instance.registerTable(registration.table, registration.rows, {
          schema,
          ttlMs: POWER_LIMITS.tableTtlMs,
          signal: ctx.signal,
        });
        ctx.signal.throwIfAborted();
        const registered = (await instance.describe({ tableName: registration.table }))[0];
        if (!registered || registered.rowCount !== registration.rows.length)
          throw new McpError(
            JsonRpcErrorCode.DatabaseError,
            'Registered table does not contain the complete dataset.',
          );
        if (registration.table === table) info = registered;
      }
      if (!info) throw new Error('Missing registered observation table');
      finalizing = true;
      validate(instance, info);
      finalizing = false;
      for (const registration of registrations) {
        const entry = this.registration(record, registration.table);
        await this.storage.set(this.key(record, registration.table), entry.provenance, ctx, {
          ttl: this.canvasLimits.absoluteCapMs / 1_000,
        });
        ctx.signal.throwIfAborted();
      }
      for (const registration of registrations)
        this.registration(record, registration.table).cleanup = false;
      return { instance, info };
    } catch (error) {
      if (!instance) {
        if (record.pending) this.records.delete(record.id);
      } else {
        for (const registration of registrations) {
          try {
            if (started.has(registration.table))
              await this.canvas?.getProvider().drop(record.id, registration.table, record.ctx);
            await this.removeMetadata(record, registration.table);
          } catch (cleanupError) {
            record.ctx.log.error(
              'Analytical table cleanup deferred; reservations retained.',
              cleanupError instanceof Error ? cleanupError : new Error(String(cleanupError)),
            );
          }
        }
        try {
          if (instance.isNew && record.tables.size === 0) {
            await canvas.drop(record.id, record.ctx);
            await this.confirmAbsent(record);
          }
        } catch (cleanupError) {
          record.ctx.log.error(
            'Analytical registration cleanup deferred; reservations retained.',
            cleanupError instanceof Error ? cleanupError : new Error(String(cleanupError)),
          );
        }
      }
      if (finalizing) throw error;
      safeCanvasError(error);
    } finally {
      if (instance) record.expiresAt = instance.expiresAt;
      record.busy = false;
    }
  }

  private registration(record: CanvasRecord, table: string): TableRecord {
    const entry = record.tables.get(table);
    if (!entry) throw new Error('Missing reserved registration');
    return entry;
  }

  private async operate<T>(
    id: string,
    ctx: Context,
    run: (instance: CanvasInstance, record: CanvasRecord) => Promise<T>,
    drop = false,
  ): Promise<T> {
    this.assertRunning();
    ctx.signal.throwIfAborted();
    const canvas = this.canvas;
    if (!canvas) throw canvasError('canvas_unavailable', 'Analytical workspace is not enabled.');
    const record = this.records.get(id);
    if (!record || record.tenant !== ctx.tenantId || record.pending)
      throw canvasError(
        'canvas_not_found',
        'Canvas not found or expired.',
        drop ? 'The canvas has expired or is absent; there is nothing left to remove.' : undefined,
      );
    if (record.busy)
      throw canvasError('canvas_busy', 'Another operation is active on this canvas.');
    record.busy = true;
    let instance: CanvasInstance | undefined;
    const operation = (async () => {
      try {
        instance = await canvas.acquire(id, ctx, { signal: ctx.signal });
        record.expiresAt = instance.expiresAt;
        return await run(instance, record);
      } catch (error) {
        safeCanvasError(error, drop);
      } finally {
        if (instance) record.expiresAt = instance.expiresAt;
        record.busy = false;
      }
    })();
    this.operations.add(operation);
    try {
      return await operation;
    } finally {
      this.operations.delete(operation);
    }
  }

  private async removeMetadata(record: CanvasRecord, table: string) {
    await this.storage.delete(this.key(record, table), record.ctx);
    record.tables.delete(table);
  }
  private async confirmAbsent(record: CanvasRecord) {
    try {
      await this.canvas?.getProvider().describe(record.id, record.ctx);
    } catch (error) {
      if (error instanceof McpError && error.data?.reason === 'canvas_not_found') {
        for (const table of record.tables.keys()) await this.removeMetadata(record, table);
        this.records.delete(record.id);
        return;
      }
      throw error;
    }
  }
  private async sweep() {
    if (!this.canvas) return;
    for (const record of this.records.values()) {
      if (record.busy || record.pending) continue;
      record.busy = true;
      try {
        const provider = this.canvas.getProvider();
        let actual: TableInfo[];
        try {
          actual = await provider.describe(record.id, record.ctx);
        } catch (error) {
          if (!(error instanceof McpError) || error.data?.reason !== 'canvas_not_found')
            throw error;
          for (const table of record.tables.keys()) await this.removeMetadata(record, table);
          this.records.delete(record.id);
          continue;
        }
        for (const [table, staged] of record.tables) {
          if (staged.cleanup && actual.some((info) => info.name === table)) {
            await provider.drop(record.id, table, record.ctx);
            actual = await provider.describe(record.id, record.ctx);
          }
          if (!actual.some((info) => info.name === table)) await this.removeMetadata(record, table);
        }
        if (
          (record.tables.size === 0 && actual.length === 0) ||
          this.now() - record.created >= this.canvasLimits.absoluteCapMs
        ) {
          await this.canvas.drop(record.id, record.ctx);
          await provider.destroyCanvas(record.id, record.ctx);
          await this.confirmAbsent(record);
        }
      } catch (error) {
        record.ctx.log.error(
          'Analytical reconciliation deferred; reservations retained.',
          error instanceof Error ? error : new Error(String(error)),
        );
      } finally {
        record.busy = false;
      }
    }
  }
}

/** Construct an isolated service instance for setup or boundary tests. */
export function createCanvasService(options: CanvasServiceOptions): CanvasService {
  return new CanvasService(options);
}
let service: CanvasService | undefined;
/** Install the process workspace during runtime setup. */
export function initCanvasService(options: CanvasServiceOptions): CanvasService {
  service = createCanvasService(options);
  return service;
}
/** Resolve the initialized workspace at request time. */
export function getCanvasService(): CanvasService {
  if (!service) throw new Error('CanvasService is not initialized');
  return service;
}
