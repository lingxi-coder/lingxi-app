import { acceptsToolImages, toolImageSources } from '../../shared/toolImages';
import type { ToolRunItem } from '../model/runItem';

// Both grouping passes and the row inspect the same immutable result.
const cache = new WeakMap<ToolRunItem, readonly string[]>();
const empty: readonly string[] = [];
export function toolImages(item: ToolRunItem): readonly string[] {
  if (item.status !== 'done' || !acceptsToolImages(item.tool)) return empty;
  let images = cache.get(item);
  if (!images) {
    images = toolImageSources(item.nativeOutput, true);
    cache.set(item, images);
  }
  return images;
}
