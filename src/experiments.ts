/**
 * Experiment versions (remote config key `experiment_tracking`): which version of a page a
 * visitor saw FIRST. The page names it in one of three ways, whatever tool runs the test:
 *   - `?dl_exp=<experiment>.<variant>` on the link;
 *   - `<meta name="datalyr-experiment" content="<experiment>.<variant>">`;
 *   - `datalyr.experiment(experiment, variant)`.
 * The SDK then sends `$experiment_viewed` once per visitor per experiment.
 */
import { storage } from './storage';

export const EXPERIMENT_PARAM = 'dl_exp';
export const EXPERIMENTS_KEY = 'dl_experiments';
export const MAX_EXPERIMENTS = 50;
/** The most versions one page can name: a crafted link must not send hundreds of events. */
export const MAX_PAGE_EXPERIMENTS = 10;
/** The second question, when the first config came without any switch. */
export const EXPERIMENTS_ASK_AGAIN_MS = 1500;
export const EXPERIMENTS_READ_AGAIN_MS = 1000;

export type ExperimentSource = 'link' | 'tag' | 'call';
export type ExperimentView = [experiment: string, variant: string, source: ExperimentSource];

interface FirstVersions {
  /** The visitor they belong to: after a logout the next visitor starts empty. */
  visitor: string;
  seen: Record<string, string>;
}

/** Names are compared in lower case. Anything but the documented form is ignored. */
export function experimentView(mark: unknown, source: ExperimentSource): ExperimentView | null {
  const match = /^([a-z0-9_-]{1,64})\.([a-z0-9_-]{1,32})$/.exec(String(mark ?? '').trim().toLowerCase());
  return match && [match[1], match[2], source];
}

/** Every version the address and the page's tags name now. */
export function pageExperimentViews(): ExperimentView[] {
  const views: Array<ExperimentView | null> = [];
  try {
    for (const mark of new URLSearchParams(window.location.search).getAll(EXPERIMENT_PARAM)) views.push(experimentView(mark, 'link'));
    document.querySelectorAll('meta[name="datalyr-experiment"]').forEach((tag) => {
      views.push(experimentView(tag.getAttribute('content'), 'tag'));
    });
  } catch {
    // best-effort: never break the page
  }
  return views.filter((view): view is ExperimentView => !!view).slice(0, MAX_PAGE_EXPERIMENTS);
}

/** True when this is the visitor's first version of the experiment here; it is then remembered. */
export function isFirstVersion(visitor: string, experiment: string, variant: string): boolean {
  const saved = storage.get(EXPERIMENTS_KEY, null) as FirstVersions | null;
  const seen = saved && saved.visitor === visitor && saved.seen && typeof saved.seen === 'object' ? saved.seen : {};
  if (Object.prototype.hasOwnProperty.call(seen, experiment)) return false;
  // The oldest go first. An experiment sent again after that is harmless: its earliest view counts.
  const kept = Object.entries(seen).slice(1 - MAX_EXPERIMENTS);
  storage.set(EXPERIMENTS_KEY, { visitor, seen: Object.fromEntries([...kept, [experiment, variant]]) });
  return true;
}
