/**
 * The library's shared store tests, typed for the service. They are written
 * against the library's source, and the service sees the built package: the
 * same shapes, but TypeScript treats the two copies of each type as different.
 * The casts here only change which copy the types name.
 */

import type { Attempt, BlockStore, ExternalBlock, HistoryStore, SyncPlan } from "rental-sync";
import type { ExpectStatic, TestAPI } from "vitest";
import * as shared from "../../../test/store-contract.js";

export { calendar, stay } from "../../../test/helpers.js";
export const { A, B } = shared;

type Runner = { readonly it: TestAPI; readonly expect: ExpectStatic };

export const planFor = shared.planFor as unknown as (
  stored: readonly ExternalBlock[],
  text: string,
  sourceId?: string,
  approve?: boolean,
) => SyncPlan;

export const attempt = shared.attempt as unknown as (
  finishedAt: string,
  more?: Partial<Attempt>,
) => Attempt;

export const blockStoreContract = shared.blockStoreContract as unknown as (
  create: () => Promise<BlockStore>,
  runner: Runner,
) => void;

export const historyStoreContract = shared.historyStoreContract as unknown as (
  create: () => Promise<HistoryStore>,
  runner: Runner,
) => void;
