import { defineStep, type StepDefinition } from "@dee/core";
import type { DaySummary, SourceRow, TargetRow, Warehouse } from "./warehouse.ts";

/**
 * What the transform step produces: the rows that passed and the number that
 * were rejected.
 */
export interface Transformed {
  readonly rows: readonly TargetRow[];
  readonly rejected: number;
}

/**
 * What the summarize step needs: the per partition counts of one day.
 */
export interface SummaryInput {
  readonly day: string;
  readonly partitions: readonly {
    readonly extracted: number;
    readonly loaded: number;
    readonly rejected: number;
  }[];
}

/**
 * What one load step did: the rows it was given and how many were new.
 */
export interface LoadOutcome {
  readonly inserted: number;
  readonly attempted: number;
}

/**
 * Lists the source partitions of a day.
 */
export const listPartitions = defineStep<{ readonly day: string }, readonly string[]>(
  "etl.list-partitions",
);

/**
 * Reads the rows of one partition from the source.
 */
export const extractPartition = defineStep<{ readonly partition: string }, readonly SourceRow[]>(
  "etl.extract",
);

/**
 * Turns source rows into target rows and drops the invalid ones.
 */
export const transformRows = defineStep<
  { readonly day: string; readonly rows: readonly SourceRow[] },
  Transformed
>("etl.transform");

/**
 * Writes rows to the destination.
 */
export const loadRows = defineStep<{ readonly rows: readonly TargetRow[] }, LoadOutcome>(
  "etl.load",
);

/**
 * Adds up the partitions of a day and stores the summary.
 */
export const summarizeDay = defineStep<SummaryInput, DaySummary>("etl.summarize");

function formatAmount(amountCents: number): string {
  return `${String(Math.trunc(amountCents / 100))}.${String(amountCents % 100).padStart(2, "0")}`;
}

/**
 * Gives the steps of the pipeline their handlers over `warehouse`. Extract retries a
 * flaky source with a short backoff; load is an upsert, so a step that runs
 * twice leaves the destination as it was.
 */
export function createEtlSteps(warehouse: Warehouse): readonly StepDefinition<never>[] {
  const list = defineStep(listPartitions, {
    handler: (input) => warehouse.listPartitions(input.day),
  });
  const extract = defineStep(extractPartition, {
    retry: { initialIntervalMs: 100, backoffCoefficient: 2, maxAttempts: 4 },
    handler: (input) => warehouse.extract(input.partition),
  });
  const transform = defineStep(transformRows, {
    handler: (input) => {
      const valid = input.rows.filter((row) => row.amountCents > 0);
      return {
        rows: valid.map((row) => ({
          id: row.id,
          amount: formatAmount(row.amountCents),
          currency: row.currency,
          day: input.day,
        })),
        rejected: input.rows.length - valid.length,
      };
    },
  });
  const load = defineStep(loadRows, {
    handler: (input) => ({
      inserted: warehouse.load(input.rows),
      attempted: input.rows.length,
    }),
  });
  const summarize = defineStep(summarizeDay, {
    handler: (input) => {
      const summary: DaySummary = {
        day: input.day,
        partitions: input.partitions.length,
        extracted: input.partitions.reduce((sum, entry) => sum + entry.extracted, 0),
        loaded: input.partitions.reduce((sum, entry) => sum + entry.loaded, 0),
        rejected: input.partitions.reduce((sum, entry) => sum + entry.rejected, 0),
      };
      warehouse.writeSummary(input.day, summary);
      return summary;
    },
  });
  return [list, extract, transform, load, summarize];
}
