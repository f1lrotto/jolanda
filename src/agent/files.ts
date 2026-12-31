import { zipSync } from 'fflate';
import type { Db } from 'mongodb';
import { z } from 'zod';
import { createDestinationCipher, type EncryptedDestination } from '../crypto/destination.js';
import { mongoOperationOptions } from '../mongo-context.js';
import type { ReminderDestination } from '../reminders.js';
import { renderPdf } from './file-pdf.js';
import { validateXml, validateYaml } from './file-structured.js';
import { renderTable } from './file-table.js';

const maxInput = 64 * 1024;
const maxOutput = 2 * 1024 * 1024;
export const maximumDownloads = 4;
const extensions = new Set(
  'txt md markdown html htm css js mjs jsx ts tsx py java c h cpp hpp cs go rs rb php swift kt sql r lua vue svelte csv yaml yml xml json pdf xlsx zip'.split(
    ' ',
  ),
);
const extension = (name: string) => name.slice(name.lastIndexOf('.') + 1).toLowerCase();
const filename = z
  .string()
  .max(80)
  .refine(
    (name) =>
      /^[\p{L}\p{N}_][\p{L}\p{N}_. -]*\.[a-zA-Z0-9]+$/u.test(name) &&
      !name.includes('..') &&
      !name.includes(' .') &&
      name.normalize('NFKC') === name &&
      !/^(?:con|prn|aux|nul|com\d|lpt\d)\./i.test(name) &&
      extensions.has(extension(name)),
    'Use a supported leaf filename, without a path',
  )
  .describe(`Leaf filename, no paths. Supported extensions: ${[...extensions].join(', ')}`);
const content = z
  .string()
  .max(maxInput)
  .refine(
    (text) => !/[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u.test(text),
    'Invalid text',
  );
const entry = z.strictObject({ filename, content });

export const fileSchema = z
  .strictObject({
    filename,
    content: content
      .optional()
      .describe(
        'Full UTF-8 text (64 KiB total). Plain text for PDF, comma-separated rows for CSV and XLSX, mapping/list for YAML, simple XML without DTD. Omit only for ZIP.',
      ),
    files: z
      .array(entry)
      .min(1)
      .max(8)
      .optional()
      .describe('ZIP only: 1–8 unique files, no paths or nested archives.'),
  })
  .superRefine((draft, ctx) => {
    const zip = extension(draft.filename) === 'zip';
    if (zip ? !draft.files || draft.content : draft.files || !draft.content) {
      ctx.addIssue({
        code: 'custom',
        message: 'Provide files for ZIP or content for a single file',
      });
      return;
    }
    const names = new Set<string>();
    let bytes = 0;
    for (const file of draft.files ?? [draft]) {
      const key = file.filename.toUpperCase();
      bytes += Buffer.byteLength(file.content ?? '');
      if (!file.content?.trim() || bytes > maxInput || extension(key) === 'zip' || names.has(key)) {
        ctx.addIssue({ code: 'custom', message: 'Empty, oversized, nested or duplicate file' });
        return;
      }
      names.add(key);
    }
  });
const batchSchema = z.array(fileSchema).min(1).max(maximumDownloads);
type Draft = z.infer<typeof fileSchema>;
type Download = { name: string; attachment: Buffer };

// Treat all source code as bytes. In particular HTML, CSS and JS never enter a
// browser, an interpreter, a fetch operation or a filesystem path on the server.
const renderEntry = async (name: string, text: string): Promise<Buffer> => {
  const type = extension(name);
  switch (type) {
    case 'pdf':
      return renderPdf(text);
    case 'csv':
    case 'xlsx':
      return renderTable(text, type === 'xlsx');
    case 'json':
      try {
        JSON.parse(text);
      } catch {
        throw new Error('Invalid JSON');
      }
      break;
    case 'yaml':
    case 'yml':
      validateYaml(text);
      break;
    case 'xml':
      validateXml(text);
      break;
    case 'html':
    case 'htm':
      if (!/<[a-z][\w-]*(?:\s[^<>]*)?\/?>/i.test(text)) throw new Error('Expected HTML markup');
      break;
  }
  return Buffer.from(text);
};

export const renderFile = async (input: Draft): Promise<Download> => {
  const { filename: name, content, files } = fileSchema.parse(input);
  let attachment: Buffer;
  if (files) {
    const entries: Record<string, Buffer> = {};
    let total = 0;
    for (const file of files) {
      const bytes = await renderEntry(file.filename, file.content);
      total += bytes.length;
      if (total > maxOutput) throw new Error('Oversized archive');
      entries[file.filename] = bytes;
    }
    attachment = Buffer.from(zipSync(entries));
  } else {
    attachment = await renderEntry(name, content!);
  }
  if (attachment.length > maxOutput) throw new Error('Oversized download');
  return { name, attachment };
};

export const renderReport = async (name: string, content: string): Promise<Download> => {
  if (name !== 'report.md' && name !== 'report.pdf') throw new Error('Unsupported report name');
  return renderFile({ filename: name, content });
};

export const createFileStore = (db: Db, secret: string) => {
  if (!secret.trim()) throw new Error('File revisions require a deployment secret');
  const drafts = db.collection<{ _id: string; draft: EncryptedDestination; expiresAt: Date }>(
    'agentFiles',
  );
  const cipher = createDestinationCipher<Draft[]>({
    secret,
    namespace: 'jolanda/agent-files/v1',
    aadDomain: 'jolanda/agent-files/draft',
    // Revisions saved before multi-file replies contain a single draft.
    parse: (value) => batchSchema.parse(Array.isArray(value) ? value : [value]),
    reject: () => {
      throw new Error('File draft authentication failed');
    },
  });
  const key = ({ guildId, channelId, userId }: ReminderDestination, conversationId: string) =>
    cipher.hash('conversation', [guildId, channelId, userId, conversationId]);
  return {
    initialize: async () => {
      await drafts.createIndex(
        { expiresAt: 1 },
        { expireAfterSeconds: 0, ...mongoOperationOptions },
      );
    },
    save: async (
      destination: ReminderDestination,
      conversationId: string,
      batch: Draft[],
      expiresAt: Date,
    ) => {
      const _id = key(destination, conversationId);
      const encrypted = cipher.encrypt(
        batchSchema.parse(batch),
        _id,
        z.date().parse(expiresAt).getTime(),
      );
      await drafts.replaceOne(
        { _id },
        { draft: encrypted, expiresAt },
        { upsert: true, ...mongoOperationOptions },
      );
    },
    load: async (
      destination: ReminderDestination,
      conversationId: string,
      now: Date,
    ): Promise<Draft[] | null> => {
      const _id = key(destination, conversationId);
      const record = await drafts.findOne({ _id, expiresAt: { $gt: now } }, mongoOperationOptions);
      return record ? cipher.decrypt(record.draft, _id, record.expiresAt.getTime()) : null;
    },
  };
};
