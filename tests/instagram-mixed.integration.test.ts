import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { ChannelType, type Message } from 'discord.js';
import pino from 'pino';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDiscordReels } from '../src/discord-reels.js';
import { downloadInstagramMedia } from '../src/instagram-media.js';
import { runMediaProcess } from '../src/media-process.js';
import { createReelDownloader } from '../src/reel-downloader.js';
import { parseInstagramReels } from '../src/instagram-links.js';
import { ReelError, type ReelStore } from '../src/reel-types.js';
import { downloadTikTokPhotos } from '../src/tiktok-photos.js';
import { parseTikTokPosts } from '../src/tiktok-links.js';

const binary = (name: string) =>
  (process.env.PATH ?? '')
    .split(delimiter)
    .map((directory) => join(directory, name))
    .find(existsSync);
const ffmpeg = process.env.INSTAGRAM_FFMPEG_PATH ?? binary('ffmpeg');
const ffprobe = process.env.INSTAGRAM_FFPROBE_PATH ?? binary('ffprobe');
const url = 'https://www.instagram.com/p/mixed/';
const imageUrl = 'https://scontent.cdninstagram.com/photo.jpg';
const videoUrl = 'https://scontent.cdninstagram.com/video.mp4';
const photo = { is_video: false, display_url: imageUrl };
const video = { is_video: true, display_url: imageUrl, video_url: videoUrl };
const embed = (items: unknown[]) =>
  JSON.stringify({
    contextJSON: JSON.stringify({
      gql_data: {
        shortcode_media: {
          ...photo,
          shortcode: 'mixed',
          edge_sidecar_to_children: { edges: items.map((node) => ({ node })) },
        },
      },
    }),
  });

// Offline flow: real files and ffprobe; anonymous HTTP and Discord transport are mocked.
describe.skipIf(!ffmpeg || !ffprobe)('Instagram mixed media reposting', () => {
  let root: string;
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'instagram-mixed-'));
    await sharp({ create: { width: 32, height: 32, channels: 3, background: '#765432' } })
      .jpeg()
      .toFile(join(root, 'photo.jpg'));
    await runMediaProcess({
      executable: ffmpeg!,
      cwd: root,
      signal: AbortSignal.timeout(5000),
      args: [
        '-hide_banner',
        '-loglevel',
        'error',
        '-nostdin',
        '-f',
        'lavfi',
        '-i',
        'testsrc2=size=64x64:rate=12',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440',
        '-t',
        '1',
        '-c:v',
        'libx264',
        '-threads',
        '1',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        join(root, 'video.mp4'),
      ],
    });
    for (const [name, codec, seconds] of [
      ['silent', 'libx264', '1'],
      ['incompatible', 'mpeg4', '1'],
      ['long', 'libx264', '301'],
    ])
      await runMediaProcess({
        executable: ffmpeg!,
        cwd: root,
        signal: AbortSignal.timeout(5000),
        args: [
          '-hide_banner',
          '-loglevel',
          'error',
          '-nostdin',
          '-f',
          'lavfi',
          '-i',
          'testsrc2=size=64x64:rate=1',
          '-t',
          seconds!,
          '-c:v',
          codec!,
          '-threads',
          '1',
          '-pix_fmt',
          'yuv420p',
          '-an',
          join(root, `${name}.mp4`),
        ],
      });
    for (let index = 1; index <= 12; index++) {
      if (index % 2)
        await sharp({
          create: {
            width: 32,
            height: 32,
            channels: 3,
            background: { r: index * 10, g: 100, b: 200 },
          },
        })
          .jpeg()
          .toFile(join(root, `photo-${index}.jpg`));
      else
        await runMediaProcess({
          executable: ffmpeg!,
          cwd: root,
          signal: AbortSignal.timeout(5000),
          args: [
            '-hide_banner',
            '-loglevel',
            'error',
            '-nostdin',
            '-i',
            join(root, 'video.mp4'),
            '-c',
            'copy',
            '-metadata',
            `title=Slide ${index}`,
            join(root, `video-${index}.mp4`),
          ],
        });
    }
  });
  afterAll(async () => {
    if (root) await rm(root, { recursive: true, force: true });
  });

  const setup = async (items: unknown[] = [photo, video], maximumBytes = 1024 * 1024) => {
    const scratchRoot = await mkdtemp(join(root, 'jobs-'));
    const transfer = vi.fn(
      async ({ url, path, maximumBytes }: { url: string; path: string; maximumBytes: number }) => {
        const source = join(root, new URL(url).pathname.slice(1));
        const bytes = (await stat(source)).size;
        if (bytes > maximumBytes) throw new ReelError('too_large', { bytes });
        await copyFile(source, path);
        return bytes;
      },
    );
    const downloader = createReelDownloader(
      { ytDlpPath: '/unused', ffprobePath: ffprobe!, ffmpegPath: ffmpeg!, scratchRoot },
      {
        run: runMediaProcess,
        transfer,
        resolveTikTok: async (url) => parseTikTokPosts(url)[0]!,
        downloadPhotos: downloadTikTokPhotos,
        downloadInstagramMedia: (input) =>
          downloadInstagramMedia(input, {
            fetchPage: async () => embed(items),
            transfer,
          }),
      },
    );
    const store: ReelStore = {
      getEnabled: vi.fn(async () => true),
      setEnabled: vi.fn(async () => undefined),
      claim: vi.fn(async () => ({ key: 'mixed-claim', owner: 'owner' })),
      transition: vi.fn(async () => true),
    };
    let uploaded = 0;
    const reply = vi.fn(
      async (options: { content: string; files?: { attachment: string; name: string }[] }) => {
        for (const file of options.files ?? []) {
          const item = items[uploaded++] as typeof video;
          expect(await readFile(file.attachment)).toEqual(
            await readFile(
              join(
                root,
                new URL(item.is_video ? item.video_url : item.display_url).pathname.slice(1),
              ),
            ),
          );
        }
        return { id: 'delivered' };
      },
    );
    const message = {
      type: 0,
      id: 'source',
      guildId: 'guild',
      channelId: 'channel',
      content: `${url}?mdxt=tracking`,
      author: { id: 'human', bot: false },
      guild: { members: { me: { id: 'bot' } } },
      channel: {
        type: ChannelType.GuildText,
        permissionsFor: () => ({ has: () => true }),
        messages: { fetch: vi.fn() },
      },
      inGuild: () => true,
      reply,
    };
    message.channel.messages.fetch.mockResolvedValue(message);
    const reels = createDiscordReels({
      enabled: true,
      maximumBytes,
      store,
      downloader,
      logger: pino({ enabled: false }),
      resolveLocale: async () => 'en',
      protectIdentifier: (value) => createHash('sha256').update(value).digest('hex'),
    });
    const run = async () => {
      reels.offer(message as unknown as Message);
      try {
        await vi.waitFor(() => expect(store.transition).toHaveBeenCalledTimes(2), {
          timeout: 10000,
        });
      } finally {
        await reels.shutdown();
      }
      expect(await readdir(scratchRoot)).toEqual([]);
    };
    return { run, downloader, scratchRoot, reply, store, transfer };
  };

  it('publishes a photo and an inspected video in their original order', async () => {
    const s = await setup();
    await s.run();
    expect(s.reply).toHaveBeenCalledOnce();
    expect(s.reply.mock.calls[0]![0]).toMatchObject({
      content: `Instagram post · <${url}>`,
      files: [{ name: 'instagram-photo-01.jpg' }, { name: 'instagram-video-02.mp4' }],
    });
    expect(s.transfer.mock.calls.map(([input]) => input.url)).toEqual([imageUrl, videoUrl]);
    expect(s.store.transition).toHaveBeenLastCalledWith(
      expect.anything(),
      'publishing',
      'sent',
      'sent',
      'delivered',
    );
  });

  it.each(['sent', 'disabled', 'ambiguous'])(
    'handles a 12-item album across batches: %s',
    async (outcome) => {
      const s = await setup(
        Array.from({ length: 12 }, (_, i) =>
          i % 2
            ? { ...video, video_url: videoUrl.replace('video.mp4', `video-${i + 1}.mp4`) }
            : { ...photo, display_url: imageUrl.replace('photo.jpg', `photo-${i + 1}.jpg`) },
        ),
      );
      if (outcome === 'disabled')
        s.reply.mockImplementationOnce(async () => {
          vi.mocked(s.store.getEnabled).mockResolvedValue(false);
          return { id: 'first' };
        });
      if (outcome === 'ambiguous')
        s.reply
          .mockResolvedValueOnce({ id: 'first' })
          .mockRejectedValueOnce(new Error('ambiguous upload'));
      await s.run();
      expect(s.reply).toHaveBeenCalledTimes(outcome === 'disabled' ? 1 : 2);
      expect(s.reply.mock.calls[0]![0].files).toHaveLength(10);
      expect(s.reply.mock.calls[0]![0].content).toContain('Media 1–10 of 12');
      if (outcome === 'sent') {
        expect(s.reply.mock.calls[1]![0].files).toHaveLength(2);
        expect(s.reply.mock.calls[1]![0].content).toContain('Media 11–12 of 12');
        expect(s.reply.mock.calls[1]![0].files!.map(({ name }) => name)).toEqual([
          'instagram-photo-11.jpg',
          'instagram-video-12.mp4',
        ]);
        expect(s.store.transition).toHaveBeenLastCalledWith(
          expect.anything(),
          'publishing',
          'sent',
          'sent',
          'delivered',
        );
      } else
        expect(s.store.transition).not.toHaveBeenCalledWith(
          expect.anything(),
          'publishing',
          'sent',
          'sent',
          expect.anything(),
        );
    },
  );

  it('rejects the whole album when its aggregate size exceeds the cap', async () => {
    const cap = (await stat(join(root, 'video.mp4'))).size;
    const s = await setup([photo, video], cap);
    await s.run();
    expect(s.reply.mock.calls[0]![0].files).toBeUndefined();
    expect(s.reply.mock.calls[0]![0].content).toContain('too large');
  });

  it('rejects an invalid video before publishing any attachments', async () => {
    const s = await setup();
    s.transfer.mockImplementation(async ({ path }) => {
      await copyFile(join(root, 'photo.jpg'), path);
      return 100;
    });
    await s.run();
    expect(s.reply.mock.calls[0]![0].files).toBeUndefined();
    expect(s.reply.mock.calls[0]![0].content).toContain('couldn’t');
  });

  it('supports an original silent MP4 video without any image slides', async () => {
    const s = await setup([{ ...video, video_url: videoUrl.replace('video.mp4', 'silent.mp4') }]);
    await s.run();
    expect(s.reply.mock.calls[0]![0].files).toHaveLength(1);
    expect(s.reply.mock.calls[0]![0].files![0]!.name).toBe('instagram-video-01.mp4');
    expect(s.store.transition).toHaveBeenLastCalledWith(
      expect.anything(),
      'publishing',
      'sent',
      'sent',
      'delivered',
    );
  });

  it.each(['incompatible', 'long'])(
    'rejects an %s video before uploading the album',
    async (name) => {
      const s = await setup([
        photo,
        { ...video, video_url: videoUrl.replace('video.mp4', `${name}.mp4`) },
      ]);
      await s.run();
      expect(s.transfer).toHaveBeenCalledTimes(2);
      expect(s.reply.mock.calls[0]![0].files).toBeUndefined();
      expect(s.store.transition).not.toHaveBeenCalledWith(
        expect.anything(),
        'publishing',
        'sent',
        'sent',
        expect.anything(),
      );
    },
  );

  it.each([
    ['too many items', Array.from({ length: 36 }, () => video)],
    ['missing video URL', [photo, { is_video: true }]],
    ['untrusted video host', [photo, { ...video, video_url: 'https://evil.test/video.mp4' }]],
    ['unsupported video format', [{ ...video, video_url: videoUrl.replace('.mp4', '.webm') }]],
  ])('rejects %s without downloading or uploading attachments', async (_label, items) => {
    const s = await setup(items);
    await s.run();
    expect(s.transfer).not.toHaveBeenCalled();
    expect(s.reply.mock.calls[0]![0].files).toBeUndefined();
    expect(s.store.transition).not.toHaveBeenCalledWith(
      expect.anything(),
      'publishing',
      'sent',
      'sent',
      expect.anything(),
    );
  });

  it('cleans an interrupted download without invoking the consumer', async () => {
    const s = await setup();
    const controller = new AbortController();
    s.transfer.mockImplementation(async () => {
      controller.abort();
      throw new ReelError('cancelled');
    });
    const consume = vi.fn();
    await expect(
      s.downloader.withDownloadedReel(
        { reel: parseInstagramReels(url)[0]!, maximumBytes: 10000, signal: controller.signal },
        consume,
      ),
    ).rejects.toThrow();
    expect(consume).not.toHaveBeenCalled();
    expect(await readdir(s.scratchRoot)).toEqual([]);
  });
});
