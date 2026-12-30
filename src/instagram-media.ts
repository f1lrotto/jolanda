import { z } from 'zod';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { createInstagramPageFetcher, createMediaTransfer, validateMediaUrl } from './media-http.js';
import { downloadMediaPhotos, photoExtension, type PhotoDownloadInput } from './media-photos.js';
import { reelLimits } from './reel-limits.js';
import { ReelError, type Reel } from './reel-types.js';

const imageSchema = z.object({
  is_video: z.literal(false),
  display_url: z.string(),
});
const mediaSchema = z.discriminatedUnion('is_video', [
  imageSchema,
  z.object({ is_video: z.literal(true), video_url: z.string() }),
]);
const postSchema = mediaSchema.and(
  z.object({
    shortcode: z.string(),
    edge_sidecar_to_children: z
      .object({
        edges: z
          .array(z.object({ node: mediaSchema }))
          .min(1)
          .max(100),
      })
      .optional(),
  }),
);

type InstagramMedia = { kind: 'image' | 'video'; url: string }[];

export const extractInstagramMedia = (page: string, reel: Reel): InstagramMedia => {
  try {
    if (Buffer.byteLength(page) > reelLimits.pageBytes) throw new Error('page too large');
    // Embed metadata is a JSON string inside the page's bootstrap data, never executable code.
    const encoded = /"contextJSON"\s*:\s*("(?:[^"\\]|\\.)*")/.exec(page)?.[1];
    if (!encoded) throw new Error('missing metadata');
    const context = JSON.parse(JSON.parse(encoded));
    if (context.context?.copyright_blocked) throw new Error('unavailable post');
    const post = postSchema.parse(context.gql_data?.shortcode_media);
    if (post.shortcode !== reel.shortcode) throw new Error('wrong post');
    const items = post.edge_sidecar_to_children?.edges.map(({ node }) => node) ?? [post];
    if (items.length > reelLimits.maximumPhotos) throw new ReelError('too_many_photos');
    return items.map((item) => {
      const url = validateMediaUrl(item.is_video ? item.video_url : item.display_url, 'instagram');
      if (!(item.is_video ? /\.mp4$/i : /\.(jpe?g|png|webp)$/i).test(url.pathname))
        throw new Error('unsupported media');
      return { kind: item.is_video ? 'video' : 'image', url: url.href };
    });
  } catch (error) {
    if (error instanceof ReelError && error.category === 'too_many_photos') throw error;
    throw new ReelError('photos_unavailable');
  }
};

export const downloadInstagramMedia = async (
  input: PhotoDownloadInput & {
    inspectVideo: (path: string) => Promise<unknown>;
    extractWithoutEmbed: () => Promise<InstagramMedia>;
  },
  dependencies = { fetchPage: createInstagramPageFetcher(), transfer: createMediaTransfer() },
) => {
  const page = await dependencies.fetchPage(input.reel.url, input.extractionSignal);
  // Public posts whose owner disabled embedding render an embed without any post metadata.
  const items = /"contextJSON"\s*:\s*null/.test(page)
    ? await input.extractWithoutEmbed()
    : extractInstagramMedia(page, input.reel);
  if (items.every(({ kind }) => kind === 'image'))
    return downloadMediaPhotos(
      input,
      items.map(({ url }) => [url]),
      dependencies.transfer,
    );

  input.onStage?.('download');
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(reelLimits.downloadMs)]);
  const files = [];
  let bytes = 0;
  for (const [index, item] of items.entries()) {
    const remaining = input.maximumBytes - bytes;
    if (remaining <= 0) throw new ReelError('too_large', { bytes, atLeast: true });
    const path = join(input.cwd, `media-${index + 1}`);
    try {
      await dependencies.transfer({
        url: item.url,
        path,
        maximumBytes: remaining,
        signal,
        platform: 'instagram',
        ...(item.kind === 'image' ? { kind: 'image' } : {}),
      });
      const size = (await stat(path)).size;
      if (size > remaining) throw new ReelError('too_large', { bytes: size });
      const extension = item.kind === 'image' ? await photoExtension(path) : 'mp4';
      if (item.kind === 'video') await input.inspectVideo(path);
      if (signal.aborted) throw new ReelError(input.signal.aborted ? 'cancelled' : 'timeout');
      files.push({
        path,
        name: `instagram-${item.kind === 'image' ? 'photo' : 'video'}-${String(index + 1).padStart(2, '0')}.${extension}`,
      });
      bytes += size;
    } catch (error) {
      if (signal.aborted) throw new ReelError(input.signal.aborted ? 'cancelled' : 'timeout');
      if (error instanceof ReelError && error.category === 'too_large' && error.size)
        throw new ReelError('too_large', { ...error.size, bytes: bytes + error.size.bytes });
      throw error;
    }
  }
  return { kind: 'album' as const, files, bytes, url: input.reel.url };
};
