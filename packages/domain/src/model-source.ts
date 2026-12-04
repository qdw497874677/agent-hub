/** Pure model address parsing and source classification; no authorization decisions. */
export const HUB_MODEL_PREFIX = 'hub-';
const SLUG = /^[a-z0-9][a-z0-9-]{0,30}$/;

export function isValidProviderSlug(slug: string): boolean {
  return SLUG.test(slug);
}

export function hubModelId(slug: string, modelId: string): string {
  return `${HUB_MODEL_PREFIX}${slug}/${modelId}`;
}

/** 「hub-<slug>/<model>」拆开；不是 hub 模型返回 null。 */
export function parseHubModel(model: string | undefined | null): { slug: string; modelId: string } | null {
  if (!model?.startsWith(HUB_MODEL_PREFIX)) return null;
  const rest = model.slice(HUB_MODEL_PREFIX.length);
  const slash = rest.indexOf('/');
  if (slash <= 0 || slash === rest.length - 1) return null;
  const slug = rest.slice(0, slash);
  return isValidProviderSlug(slug) ? { slug, modelId: rest.slice(slash + 1) } : null;
}

export type ModelScope = { readonly kind: 'hub'; readonly slug: string } | { readonly kind: 'native' };

export function modelScope(value: string | null | undefined): ModelScope {
  const parsed = parseHubModel(value);
  return parsed ? { kind: 'hub', slug: parsed.slug } : { kind: 'native' };
}

/** Native models share a source; Hub models share one only when their slugs match. */
export function sameModelScope(left: string | null | undefined, right: string | null | undefined): boolean {
  const a = modelScope(left);
  const b = modelScope(right);
  return a.kind === 'native' ? b.kind === 'native' : b.kind === 'hub' && a.slug === b.slug;
}
