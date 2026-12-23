/** Conservative map-tag checks, not a guarantee of on-the-ground safety. */
import type { Tags } from './types.ts';

const PEDESTRIAN = new Set(['footway', 'pedestrian', 'path', 'steps']);
const ROADS = new Set(['primary', 'primary_link', 'secondary', 'secondary_link', 'tertiary',
  'tertiary_link', 'residential', 'unclassified', 'service', 'living_street']);
const LOCAL = new Set(['residential', 'unclassified', 'service', 'living_street', 'tertiary']);
const MAJOR = new Set(['primary', 'primary_link', 'secondary', 'secondary_link', 'tertiary_link']);
const ALLOWED = new Set(['yes', 'designated', 'permissive', 'official']);
const YES = new Set(['yes', '1', 'true']);

/** How much map evidence supports running on a way. Lower is better. */
export const Level = { Verified: 0, Local: 1, Major: 2, Excluded: 9 } as const;
export type Level = (typeof Level)[keyof typeof Level];

export interface Verdict { level: Level; reason: string }

const deny = (reason: string): Verdict => ({ level: Level.Excluded, reason });
const NO_SIDEWALK = 'Sidewalk absent, unknown or inaccessible';
const okOrEmpty = (v: string | undefined) => !v || ALLOWED.has(v);

function strictVerdict(tags: Tags): Verdict {
  const highway = tags.highway ?? '', foot = tags.foot ?? '';
  if (/^(motorway|trunk)(_link)?$/.test(highway) || YES.has(tags.motorroad)) return deny('Motorway, trunk or motorroad');
  if (['construction', 'proposed', 'raceway'].includes(highway) || (tags.construction && tags.construction !== 'no'))
    return deny('Construction or not in use');
  if (foot && !ALLOWED.has(foot)) return deny('Walking restricted here, or a separate sidepath must be used');
  if (!okOrEmpty(tags.access) && !ALLOWED.has(foot)) return deny('Public walking access not established');
  for (const key in tags)
    if (tags[key] && key.endsWith(':conditional') && /^(foot|access|sidewalk)/.test(key))
      return deny('Access depends on conditions the map cannot confirm');
  if (!okOrEmpty(tags['foot:forward']) || !okOrEmpty(tags['foot:backward'])) return deny('One-way walking restriction');
  if (['no', 'unmarked', 'informal'].includes(tags.crossing)) return deny('No marked crossing');
  if (PEDESTRIAN.has(highway)) {
    if (['yes', 'designated'].includes(tags.motor_vehicle) || ['yes', 'designated'].includes(tags.motorcar))
      return deny('Path shared with motor traffic');
    return { level: Level.Verified, reason: 'Footpath' };
  }
  if (highway === 'cycleway')
    return ALLOWED.has(foot) ? { level: Level.Verified, reason: 'Shared path' } : deny('Cycleway without confirmed walking access');
  if (!ROADS.has(highway)) return deny('Not a mapped footpath or a road with a sidewalk');

  const base = tags.sidewalk ?? '';
  const [left, right] = ({ both: ['yes', 'yes'], yes: ['yes', 'yes'], left: ['yes', 'no'], right: ['no', 'yes'] } as Record<string, string[]>)[base] ?? [base, base];
  const both = tags['sidewalk:both'];
  const sides = { left: tags['sidewalk:left'] ?? both ?? left, right: tags['sidewalk:right'] ?? both ?? right };
  if (sides.left === 'separate' || sides.right === 'separate') return deny('Use the separately mapped sidewalk, not the road');
  for (const [side, value] of Object.entries(sides)) {
    if (value !== 'yes') continue;
    const access = tags[`sidewalk:${side}:access`] ?? tags['sidewalk:both:access'] ?? tags['sidewalk:access'];
    const footAccess = tags[`sidewalk:${side}:foot`] ?? tags['sidewalk:both:foot'] ?? tags['sidewalk:foot'];
    if (okOrEmpty(access) && okOrEmpty(footAccess)) return { level: Level.Verified, reason: 'Road with a sidewalk' };
  }
  return deny(NO_SIDEWALK);
}

/**
 * Roads that merely lack sidewalk tags are usable but unverified. Explicit
 * restrictions, separate sidewalks and `sidewalk=no` always stay excluded.
 */
export function assessWay(tags: Tags): Verdict {
  const verdict = strictVerdict(tags);
  if (verdict.reason !== NO_SIDEWALK) return verdict;
  for (const key in tags) if (key.startsWith('sidewalk')) return verdict;
  if (LOCAL.has(tags.highway)) return { level: Level.Local, reason: 'No sidewalk information on the map' };
  if (MAJOR.has(tags.highway)) return { level: Level.Major, reason: 'Main road with no sidewalk information' };
  return verdict;
}
