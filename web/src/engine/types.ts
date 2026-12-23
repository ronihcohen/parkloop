/** [latitude, longitude] */
export type LL = [number, number];
/** A track point; elevation is kept when a GPX file had one. */
export type Pt = [number, number] | [number, number, number | null];

export type Tags = Record<string, string>;

export interface Way {
  id: number;
  nodes: number[];
  /** Flat lat, lon, lat, lon… */
  pts: number[];
  tags: Tags;
}

/** One mapped green area: closed rings, flat lat/lon. */
export interface Green {
  outer: number[][];
  inner: number[][];
}

/** The part of an Overpass response that routing needs. */
export interface Extract {
  id: string;
  center: LL;
  radius: number;
  fetchedAt: number;
  source: string;
  ways: Way[];
  greens: Green[];
}

export type Preference = 'park' | 'strict' | 'any';

/** Map evidence for one stretch of route. */
export const Status = { Checked: 0, Unverified: 1, Excluded: 2, Unmatched: 3 } as const;
export type Status = (typeof Status)[keyof typeof Status];

/** Per-edge facts about a route, in travel order. One entry per track edge. */
export interface Profile {
  length: number;
  greenM: number;
  checkedM: number;
  unverifiedM: number;
  excludedM: number;
  len: number[];
  green: number[];
  status: Status[];
  /** Index into `names`, or -1. */
  name: number[];
  names: string[];
  /** Reason for anything that is not checked, by edge index. */
  reasons: Record<number, string>;
}

export interface Alternative {
  id: string;
  points: LL[];
  targetM: number;
  turns: number;
  startOffsetM: number;
  profile: Profile;
}

export type ErrorCode =
  | 'cancelled' | 'network' | 'no-map' | 'start-outside' | 'too-small'
  | 'search-limit' | 'no-loop' | 'too-far' | 'no-connection' | 'invalid';

export class RouteError extends Error {
  code: ErrorCode;
  /** A nearby start that should work, when one is known. */
  suggest?: LL;
  constructor(code: ErrorCode, message: string, suggest?: LL) {
    super(message);
    this.code = code;
    this.suggest = suggest;
  }
}

/** Lets long searches yield to the event loop, report, and be cancelled. */
export interface Ctx {
  /** Resolves after a pause when one is due; throws when cancelled. */
  tick(): Promise<void> | void;
  progress?(message: string): void;
  /** A promising loop found mid-search, for display only. */
  candidate?(points: LL[]): void;
}
export const noCtx: Ctx = { tick() {} };
