import {
  ChannelType,
  PermissionFlagsBits,
  SlashCommandSubcommandBuilder,
  type ChatInputCommandInteraction,
} from 'discord.js';
import type { Locale } from '../i18n/index.js';
import { messages } from '../i18n/index.js';
import { formatDateTime } from '../i18n/format.js';
import type { ReminderStore } from '../reminders.js';
import { minimizeDiscordContent } from '../discord-text.js';
import { features, type AgentServices } from './services.js';
import { watchSchema } from './watches.js';

const en = (text: string) => ({ 'en-US': text, 'en-GB': text });
const command = (name: string, sk: string, english: string) =>
  new SlashCommandSubcommandBuilder()
    .setName(name)
    .setDescription(sk)
    .setDescriptionLocalizations(en(english));
const choices = (...values: string[]) => values.map((value) => ({ name: value, value }));

export const researchCommand = () =>
  command('research', 'Prever otázku z viacerých zdrojov', 'Investigate using multiple sources')
    .addStringOption((o) =>
      o
        .setName('question')
        .setDescription('Otázka')
        .setDescriptionLocalizations(en('Question'))
        .setRequired(true)
        .setMaxLength(4000),
    )
    .addStringOption((o) =>
      o
        .setName('report')
        .setDescription('Priložiť správu')
        .setDescriptionLocalizations(en('Attach a report'))
        .addChoices(...choices('md', 'pdf')),
    );
export const memoryCommand = () =>
  command('memory', 'Spravovať uložené fakty', 'Manage saved facts')
    .addStringOption((o) =>
      o
        .setName('action')
        .setDescription('Akcia')
        .setDescriptionLocalizations(en('Action'))
        .setRequired(true)
        .addChoices(...choices('list', 'save', 'forget')),
    )
    .addStringOption((o) =>
      o
        .setName('scope')
        .setDescription('Predvolene osobné')
        .setDescriptionLocalizations(en('Defaults to personal'))
        .addChoices(...choices('personal', 'server')),
    )
    .addStringOption((o) =>
      o
        .setName('key')
        .setDescription('Názov faktu')
        .setDescriptionLocalizations(en('Fact name'))
        .setMaxLength(40),
    )
    .addStringOption((o) =>
      o
        .setName('value')
        .setDescription('Fakt pre verejné odpovede')
        .setDescriptionLocalizations(en('Fact for use in public replies'))
        .setMaxLength(240),
    );
export const tasksCommand = () =>
  command('tasks', 'Spravovať moje kontroly v tomto kanáli', 'Manage my watches in this channel')
    .addStringOption((o) =>
      o
        .setName('action')
        .setDescription('Akcia')
        .setDescriptionLocalizations(en('Action'))
        .setRequired(true)
        .addChoices(...choices('list', 'pause', 'resume', 'cancel')),
    )
    .addStringOption((o) =>
      o
        .setName('id')
        .setDescription('ID úlohy')
        .setDescriptionLocalizations(en('Task ID'))
        .setMaxLength(24),
    );
export const watchCommand = () =>
  command('watch', 'Naplánovať verejnú kontrolu', 'Schedule a public check here')
    .addStringOption((o) =>
      o
        .setName('objective')
        .setDescription('Čo overiť')
        .setDescriptionLocalizations(en('What to check'))
        .setRequired(true)
        .setMaxLength(280),
    )
    .addStringOption((o) =>
      o
        .setName('mode')
        .setDescription('Režim')
        .setDescriptionLocalizations(en('Check once, monitor changes, or summarize'))
        .setRequired(true)
        .addChoices(...choices('once', 'monitor', 'digest')),
    )
    .addStringOption((o) =>
      o
        .setName('first')
        .setDescription('Prvá kontrola, napr. 2027-02-01T09:00:00+01:00')
        .setDescriptionLocalizations(en('First check, e.g. 2027-02-01T09:00:00+01:00')),
    )
    .addIntegerOption((o) =>
      o
        .setName('hours')
        .setDescription('Interval v hodinách')
        .setDescriptionLocalizations(en('Hours between checks'))
        .setMinValue(1)
        .setMaxValue(168),
    )
    .addIntegerOption((o) =>
      o
        .setName('days')
        .setDescription('Platnosť v dňoch')
        .setDescriptionLocalizations(en('Expire after this many days'))
        .setMinValue(1)
        .setMaxValue(90),
    );
export const confirmCommand = () =>
  command(
    'confirm',
    'Potvrdiť navrhnutú zmenu do 5 minút',
    'Confirm a proposed change within 5 minutes',
  ).addStringOption((o) =>
    o
      .setName('id')
      .setDescription('Kód z odpovede')
      .setDescriptionLocalizations(en('Code from the reply'))
      .setRequired(true)
      .setMaxLength(12),
  );
export const socialCommand = () =>
  command(
    'social',
    'Zapojenie do diskusie v tomto kanáli',
    'Occasional participation in this channel',
  )
    .addBooleanOption((o) =>
      o
        .setName('enabled')
        .setDescription('Povoliť vzorky pre AI a oslovenie menom')
        .setDescriptionLocalizations(en('Allow AI sampling and direct name triggers')),
    )
    .addIntegerOption((o) =>
      o
        .setName('cooldown')
        .setDescription('Minúty medzi vstupmi')
        .setDescriptionLocalizations(en('Minutes between interventions'))
        .setMinValue(15)
        .setMaxValue(1440),
    )
    .addIntegerOption((o) =>
      o
        .setName('limit')
        .setDescription('Denný limit')
        .setDescriptionLocalizations(en('Daily limit'))
        .setMinValue(1)
        .setMaxValue(5),
    );
export const featureCommand = () =>
  command('feature', 'Nastaviť funkcie na serveri', 'Control features for this server')
    .addStringOption((o) =>
      o
        .setName('name')
        .setDescription('Funkcia')
        .setDescriptionLocalizations(en('Feature'))
        .setRequired(true)
        .addChoices(...choices(...features)),
    )
    .addBooleanOption((o) =>
      o.setName('enabled').setDescription('Zapnúť').setDescriptionLocalizations(en('Enable')),
    );

export const handleAgentCommand = async (
  i: ChatInputCommandInteraction,
  agent: AgentServices,
  locale: Locale,
  timeZone: string,
  reminders?: ReminderStore,
) => {
  const d = { guildId: i.guildId!, userId: i.user.id, channelId: i.channelId };
  const options = i.options;
  const admin = i.memberPermissions?.has(PermissionFlagsBits.ManageGuild) ?? false;
  const copy = messages(locale);
  const name = options.getSubcommand();
  const sk = locale === 'sk';
  const invalid = sk
    ? 'Zmenu sa nepodarilo vykonať. Skontroluj údaje, oprávnenia a limity.'
    : 'No change. Check the details, permissions and limits.';
  const receipt = (result: boolean | string | null) =>
    result
      ? `${sk ? 'Hotovo' : 'Done'}${typeof result === 'string' ? ` · ID: ${result}` : ''}`
      : invalid;
  const id = options.getString('id') ?? '';
  const action = options.getString('action');
  const now = new Date();
  if (name === 'confirm') return receipt(await agent.confirm(d, id, admin, now, reminders));
  if (name === 'social' || name === 'feature') {
    if (!admin) return copy.commands.needsManageServer;
    const enabled = options.getBoolean('enabled');
    if (name === 'social') {
      if (i.channel?.type !== ChannelType.GuildText) return invalid;
      if (enabled !== null) {
        const cooldownMinutes = options.getInteger('cooldown');
        const dailyLimit = options.getInteger('limit');
        await agent.social.set(d.guildId, d.channelId, enabled, {
          ...(cooldownMinutes ? { cooldownMinutes } : {}),
          ...(dailyLimit ? { dailyLimit } : {}),
        });
      }
      const settings = await agent.social.setting(d.guildId, d.channelId);
      return settings
        ? `Social: ${copy.common.enabled} · ${settings.cooldownMinutes} min · ${settings.dailyLimit}/${sk ? 'deň' : 'day'}`
        : `Social: ${copy.common.disabled}`;
    }
    const feature = features.find((f) => f === options.getString('name'));
    if (!feature) return invalid;
    if (enabled !== null) await agent.configure(d.guildId, feature, enabled);
    return `${feature}: ${(await agent.disabled(d.guildId)).includes(feature) ? copy.common.disabled : copy.common.enabled}`;
  }
  const disabled = await agent.disabled(d.guildId);
  if (name === 'memory') {
    const scope = options.getString('scope') === 'server' ? 'server' : 'personal';
    const key = options.getString('key')?.trim();
    if (action === 'list')
      return (
        (await agent.memory.list(d, scope))
          .map((entry) => `${entry.key}: ${entry.value}`)
          .join('\n') || copy.common.none
      );
    if (scope === 'server' && !admin) return copy.commands.needsManageServer;
    if (!key) return invalid;
    if (action === 'forget') return receipt(await agent.memory.remove(d, scope, key, admin));
    if (disabled.includes('memory')) return copy.common.disabled;
    const value = options.getString('value');
    return value && action === 'save'
      ? receipt(await agent.memory.set(d, scope, key, minimizeDiscordContent(value), admin))
      : invalid;
  }
  if (name === 'tasks') {
    if (action === 'list')
      return (
        (await agent.watches.list(d, now))
          .map(
            (task) =>
              `${task.id} · ${task.status} · ${formatDateTime(locale, task.nextAt, timeZone)} · ${task.objective}`,
          )
          .join('\n') || copy.common.none
      );
    if (action === 'resume' && disabled.includes('watches')) return copy.common.disabled;
    return id && (action === 'pause' || action === 'cancel' || action === 'resume')
      ? receipt(await agent.watches.manage(d, id, action, now))
      : invalid;
  }
  if (disabled.includes('watches')) return copy.common.disabled;
  if (
    !i.channel ||
    ![ChannelType.GuildText, ChannelType.GuildAnnouncement].includes(i.channel.type)
  )
    return invalid;
  const spec = watchSchema.safeParse({
    mode: options.getString('mode'),
    objective: minimizeDiscordContent(options.getString('objective', true)),
    firstAt: options.getString('first') ?? new Date(+now + 120_000).toISOString(),
    intervalHours: options.getInteger('hours') ?? 24,
    days: options.getInteger('days') ?? 30,
  });
  return spec.success ? receipt(await agent.watches.create(d, spec.data, now)) : invalid;
};
