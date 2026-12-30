/** Which screen the URL hash names, so back, forward and shared links work.
 *  A hash rather than a path: the static host needs no rewrite rule. */

export const VIEWS = ['map', 'drive', 'overview', 'routes', 'model'] as const;
export type View = (typeof VIEWS)[number];

const HASHES: Record<View, string> = {
  map: '#/',
  drive: '#/drive',
  overview: '#/accuracy',
  routes: '#/accuracy/routes',
  model: '#/accuracy/model',
};

export const hashFor = (view: View): string => HASHES[view];

export function viewFromHash(hash: string): View {
  return VIEWS.find((view) => HASHES[view] === hash) ?? 'map';
}
