import { App, LogLevel } from '@slack/bolt';
import type { WebClient } from '@slack/web-api';
import { config } from './config';
import { TTLCache } from './cache';
import { parseCrashMessage, type CrashInfo } from './crashMessageParser';
import { dispatchDetailWorkflow, findFullPath, getCodeownersContent, getFileAtRef, getLastChangeInRange, getLastEditor } from './github';
import { locateFunction } from './functionLocator';
import { parseCodeowners, findOwners } from './codeowners';
import { resolveSlackMention, resolveVelocityMentions } from './ownerMap';

const app = new App({
  token: config.slackBotToken,
  appToken: config.slackAppToken,
  socketMode: true,
  logLevel: LogLevel.DEBUG,
});

const ACK_ACTION_ID = 'ack_investigate';
const ACK_EMOJI = 'ackw';

const DETAIL_ACTION_ID = 'detail_investigate';
// Slack rejects the whole message when a button value is longer than this.
const MAX_BUTTON_VALUE_LENGTH = 2000;
// The link is parsed out of the alert text and ends up as a workflow input, so only plain URL characters pass.
const SAFE_CRASH_LINK = /^https:\/\/console\.firebase\.google\.com\/[\w\-.:\/%]+$/;

/** What the "Suggest repro and fix" button hands to the crash-detail workflow. */
interface DetailTarget {
  filePath: string;
  line?: number;
  methodName?: string;
  version?: string;
  crashLink?: string;
}

/**
 * Kotlin compiles top-level functions/properties (ones not inside a class)
 * into a synthetic facade class named "<FileName>Kt" — e.g. top-level
 * functions in "DoneDetailsTableRow.kt" end up under class
 * "DoneDetailsTableRowKt". So when the derived class name ends in "Kt", the
 * real source file is most likely the name with that suffix stripped.
 */
function stripKtFacadeSuffix(className: string): string | undefined {
  if (className.length > 2 && className.endsWith('Kt')) {
    return className.slice(0, -2);
  }
  return undefined;
}

/**
 * Kotlin also compiles lambdas/anonymous classes/coroutine continuations as
 * "OuterClass$1", "OuterClass$methodName$1", etc. — everything after the
 * first "$" is synthetic, so the real source file belongs to whatever comes
 * before it (which may itself be a "Kt" facade, e.g. "ExtensionsKt$foo$1").
 */
function candidateFilenamesForClass(className: string): string[] {
  const candidates: string[] = [];

  const dollarIndex = className.indexOf('$');
  const outerClass = dollarIndex > 0 ? className.slice(0, dollarIndex) : className;

  const facadeStripped = stripKtFacadeSuffix(outerClass);
  if (facadeStripped) {
    candidates.push(`${facadeStripped}.kt`);
  }
  if (outerClass !== className) {
    candidates.push(`${outerClass}.kt`, `${outerClass}.java`);
  }

  candidates.push(`${className}.kt`, `${className}.java`);
  return candidates;
}

// Git commit emails rarely change identity, so this is safe to cache for the
// life of the process (unlike the file/CODEOWNERS caches in github.ts, which
// expire because repo content changes).
const emailToSlackId = new Map<string, string | null>();

async function lookupSlackIdByEmail(client: WebClient, email: string): Promise<string | null> {
  try {
    const result = await client.users.lookupByEmail({ email });
    return result.user?.id ?? null;
  } catch {
    return null;
  }
}

// "name+1@company.com" -> "name@company.com". GitHub noreply addresses are
// excluded since their "+" part is a username, not a mail alias.
function stripPlusAlias(email: string): string | null {
  const [local, domain] = email.split('@');
  if (!domain || domain.toLowerCase() === 'users.noreply.github.com') return null;

  const plusIndex = local.indexOf('+');
  return plusIndex > 0 ? `${local.slice(0, plusIndex)}@${domain}` : null;
}

async function resolveSlackIdByEmail(client: WebClient, email: string): Promise<string | null> {
  if (emailToSlackId.has(email)) return emailToSlackId.get(email)!;

  // No Slack account for the exact email (e.g. a GitHub noreply email, or an
  // external contributor) — try without a "+alias", else the caller falls
  // back to showing the plain name instead.
  let id = await lookupSlackIdByEmail(client, email);
  if (!id) {
    const withoutAlias = stripPlusAlias(email);
    if (withoutAlias) id = await lookupSlackIdByEmail(client, withoutAlias);
  }

  emailToSlackId.set(email, id);
  return id;
}

/** A person to credit in the reply: a Slack mention when we could match them, else their git name. */
interface Editor {
  who: string;
  /** Where the answer came from, already formatted for the normal reply (e.g. ` _(release/2.108.0)_`). */
  note: string;
  /** What they last changed, e.g. "Function `onCreate`" or "Line 45". Only set for the line/function lookup. */
  label?: string;
}

async function findLastEditor(client: WebClient, filePath: string, version?: string): Promise<Editor | undefined> {
  const editor = await getLastEditor(filePath, version).catch(() => null);
  if (!editor) return undefined;

  const slackId = await resolveSlackIdByEmail(client, editor.email);
  const note = editor.releaseBranch
    ? ` _(${editor.releaseBranch})_`
    : editor.missingReleaseBranch
      ? ` _(${editor.missingReleaseBranch} not found, using ${config.githubBranch ?? 'default branch'})_`
      : '';
  return { who: slackId ? `<@${slackId}>` : editor.name, note };
}

type Log = { info: (msg: string) => void; warn: (msg: string) => void };

/**
 * Who last changed the specific line (when the alert has one) or function (when
 * we can find it in the source) that crashed, read from the alert version's
 * release branch. Returns nothing when the target can't be pinned down.
 */
async function findChangedTargetEditor(
  client: WebClient,
  filePath: string,
  crash: CrashInfo,
  logger: Log,
): Promise<Editor | undefined> {
  if (!crash.line && !crash.methodName) return undefined;

  try {
    const file = await getFileAtRef(filePath, crash.version);
    if (!file) return undefined;

    let startLine: number;
    let endLine: number;
    let label: string;

    if (crash.line) {
      startLine = endLine = crash.line;
      label = `Line ${crash.line}`;
    } else {
      const located = locateFunction(file.content, filePath, crash.methodName!);
      if (!located) {
        logger.info(`[debug] could not pin down a single declaration of ${crash.methodName} in ${filePath}`);
        return undefined;
      }
      ({ startLine, endLine } = located);
      label = `Function \`${crash.methodName}\``;
    }

    const change = await getLastChangeInRange(filePath, file.ref, startLine, endLine);
    if (!change) return undefined;

    const slackId = await resolveSlackIdByEmail(client, change.email);
    return { who: slackId ? `<@${slackId}>` : change.name, note: ` _(${change.date.slice(0, 10)})_`, label };
  } catch (err) {
    logger.warn(`Failed to blame ${crash.methodName ?? `line ${crash.line}`} in ${filePath}: ${err}`);
    return undefined;
  }
}

const formatLastEditedLine = (editor: Editor) => `📝 *Last edited by:* ${editor.who}${editor.note}`;
const formatChangedTargetLine = (editor: Editor) => `🔧 *${editor.label} last changed by:* ${editor.who}${editor.note}`;

/**
 * The compact details block for a velocity alert: just where, who owns it and
 * who touched it last, then the link and full path, so the ACK request stays
 * easy to spot.
 */
function buildVelocityDetails(p: {
  filePath: string;
  crash: CrashInfo;
  ownerMentions: string[];
  lastEdited?: Editor;
  changedTarget?: Editor;
  linkLine?: string;
}): string[] {
  const fileName = p.filePath.split('/').pop()!;
  const where = [
    `\`${fileName}${p.crash.line ? `:${p.crash.line}` : ''}\``,
    ...(p.crash.methodName ? [`\`${p.crash.methodName}\``] : []),
    ...(p.crash.version ? [`v${p.crash.version}`] : []),
  ].join(' · ');

  const changedBy = [
    ...(p.lastEdited ? [`${p.lastEdited.who} (file)`] : []),
    ...(p.changedTarget ? [`${p.changedTarget.who} (${p.crash.line ? 'line' : 'function'})`] : []),
  ];

  return [
    `• *Where:* ${where}`,
    `• *Code owner:* ${p.ownerMentions.length > 0 ? p.ownerMentions.join(', ') : '_no CODEOWNERS entry matches this path_'}`,
    ...(changedBy.length > 0 ? [`• *Last changed by:* ${changedBy.join(', ')}`] : []),
    [p.linkLine, `\`${p.filePath}\``].filter(Boolean).join(' · '),
    buildFooter(false, true),
  ];
}

// Slack redelivers the same event (same event_id) if we don't ack within its
// timeout window — without this, a slow lookup means Slack retries and we
// process (and reply to) the identical alert multiple times. Bounded so it
// doesn't grow unbounded over a long-running process.
const processedEventIds = new Set<string>();
const MAX_PROCESSED_EVENT_IDS = 1000;

function alreadyProcessed(eventId: string | undefined): boolean {
  if (!eventId) return false;
  if (processedEventIds.has(eventId)) return true;

  processedEventIds.add(eventId);
  if (processedEventIds.size > MAX_PROCESSED_EVENT_IDS) {
    const oldest = processedEventIds.values().next().value;
    if (oldest !== undefined) processedEventIds.delete(oldest);
  }
  return false;
}

const BLAME_DISCLAIMER =
  'Last edited and function details come from git blame on the release branch. They show who last touched the code, not necessarily who caused the crash.';
const INVESTIGATE_REQUEST = 'Please check this issue and share your findings in this thread.';

// Blank line(s) kept in front of the footer so it reads as a separate note.
const FOOTER_SPACING = '\n';

const VELOCITY_HEADER = ':rotating-light-red: *Crash spike: needs attention now*';
const VELOCITY_SUMMARY = 'Crashes for this issue are rising fast in the last hour.';
const VELOCITY_REQUEST = 'Please click the ACK button so we know someone is on it, then share your findings in this thread.';

function buildFooter(hasBlame: boolean, urgent: boolean): string {
  const request = urgent ? VELOCITY_REQUEST : INVESTIGATE_REQUEST;
  return `${FOOTER_SPACING}_${hasBlame ? `${BLAME_DISCLAIMER} ` : ''}${request}_`;
}

/** Heading and extra mentions put in front of the reply to a velocity alert. */
function buildVelocityIntro(): string[] {
  const mentions = resolveVelocityMentions();
  return [VELOCITY_HEADER, ...(mentions.length > 0 ? [mentions.join(' ')] : []), VELOCITY_SUMMARY, ''];
}

function buildOwnerReplyBlocks(text: string, channel: string, parentTs: string, detail?: DetailTarget) {
  // The detail button is optional: it never gets to break the owner reply.
  const detailValue = config.detailWorkflow && detail ? JSON.stringify({ channel, parentTs, ...detail }) : undefined;
  const showDetail = !!detailValue && detailValue.length <= MAX_BUTTON_VALUE_LENGTH;

  return [
    { type: 'section', text: { type: 'mrkdwn', text } },
    {
      type: 'actions',
      block_id: 'crash_ack_actions',
      elements: [
        {
          type: 'button',
          action_id: ACK_ACTION_ID,
          text: { type: 'plain_text', text: 'ACK and will investigate', emoji: true },
          value: JSON.stringify({ channel, parentTs }),
        },
        ...(showDetail
          ? [{
              type: 'button',
              action_id: DETAIL_ACTION_ID,
              text: { type: 'plain_text', text: 'Suggest repro and fix', emoji: true },
              value: detailValue,
            }]
          : []),
      ],
    },
  ];
}

app.message(async ({ message, logger, client, body }) => {
  const msg = message as Record<string, any>;

  logger.info(`[debug] received message event: channel=${msg.channel} subtype=${msg.subtype} text=${JSON.stringify(msg.text ?? '').slice(0, 200)}`);

  const eventId = (body as Record<string, any>)?.event_id;
  if (alreadyProcessed(eventId)) {
    logger.info(`[debug] skipping retried delivery of event ${eventId}`);
    return;
  }

  // Ignore anything outside the crash channel (if configured).
  if (config.crashChannelId && msg.channel !== config.crashChannelId) return;

  const crash = parseCrashMessage(msg);
  if (!crash.isCrashlyticsAlert) {
    logger.info('[debug] message did not look like a Crashlytics alert, ignoring');
    return;
  }

  const threadTs = msg.thread_ts || msg.ts;

  const urgent = crash.isVelocityAlert;
  const linkLine = crash.crashLink ? `🔗 <${crash.crashLink}|Open in Crashlytics>` : undefined;

  // A velocity alert always gets a reply with the ACK button, broadcast to the
  // channel, even when we can't resolve the file or owner: the spike itself is
  // the news.
  const reply = (lines: string[], withAck: boolean, detail?: DetailTarget) => {
    const text = [...(urgent ? buildVelocityIntro() : []), ...lines].join('\n');
    const base = { channel: msg.channel, text, thread_ts: threadTs, reply_broadcast: urgent };
    return withAck || urgent
      ? client.chat.postMessage({ ...base, blocks: buildOwnerReplyBlocks(text, msg.channel, threadTs, detail) })
      : client.chat.postMessage(base);
  };

  const candidateFilenames = crash.file
    ? [crash.file]
    : crash.className
      ? candidateFilenamesForClass(crash.className)
      : [];

  try {
    if (candidateFilenames.length === 0) {
      logger.info('Crashlytics alert detected but no file/class name could be extracted from the message text.');
      if (urgent) {
        await reply([
          "Couldn't work out the crashing file from this alert.",
          ...(linkLine ? [linkLine] : []),
          buildFooter(false, true),
        ], true);
      }
      return;
    }

    let candidatePaths: string[] = [];
    let matchedFilename = candidateFilenames[0];
    for (const filename of candidateFilenames) {
      candidatePaths = await findFullPath(filename);
      if (candidatePaths.length > 0) {
        matchedFilename = filename;
        break;
      }
    }

    if (candidatePaths.length === 0) {
      await reply([
        `Couldn't find \`${candidateFilenames.join('` or `')}\` in ${config.githubOwner}/${config.githubRepo} to resolve a code owner.`,
        ...(linkLine ? [linkLine] : []),
        ...(urgent ? [buildFooter(false, true)] : []),
      ], false);
      return;
    }

    if (candidatePaths.length > 1) {
      logger.warn(`Multiple files named ${matchedFilename} found; using the first match: ${candidatePaths[0]}`);
    }

    const filePath = candidatePaths[0];
    const codeownersContent = await getCodeownersContent();
    const entries = parseCodeowners(codeownersContent);
    const owners = findOwners(filePath, entries);

    const [lastEdited, changedTarget] = await Promise.all([
      findLastEditor(client, filePath, crash.version),
      findChangedTargetEditor(client, filePath, crash, logger),
    ]);

    const mentions = [...new Set(owners.flatMap(
      (owner) => resolveSlackMention(owner) ?? [`\`${owner}\` _(no Slack mapping — add to config/owners-map.json)_`]
    ))];

    // Drop the utm_* query string: the issue URL alone identifies the crash.
    const issueUrl = crash.crashLink?.split('?')[0];
    // With several files of this name, filePath is only a guess: no detail button, since the job would take it as exact.
    const detail: DetailTarget | undefined = candidatePaths.length === 1
      ? {
          filePath,
          line: crash.line,
          methodName: crash.methodName,
          version: crash.version,
          crashLink: issueUrl && SAFE_CRASH_LINK.test(issueUrl) ? issueUrl : undefined,
        }
      : undefined;

    if (urgent) {
      await reply(buildVelocityDetails({ filePath, crash, ownerMentions: mentions, lastEdited, changedTarget, linkLine }), true, detail);
      return;
    }

    const lastEditedLine = lastEdited && formatLastEditedLine(lastEdited);
    const changedTargetLine = changedTarget && formatChangedTargetLine(changedTarget);

    if (owners.length === 0) {
      await reply([
        `Crash traced to \`${filePath}\`, but no CODEOWNERS entry matches this path.`,
        ...(linkLine ? [linkLine] : []),
        ...(lastEditedLine ? [lastEditedLine] : []),
        ...(changedTargetLine ? [changedTargetLine] : []),
        buildFooter(!!(lastEditedLine || changedTargetLine), false),
      ], false);
      return;
    }

    await reply([
      `📂 *Crash traced to* \`${filePath}\`${crash.line ? `:${crash.line}` : ''}`,
      ...(linkLine ? [linkLine] : []),
      `👥 *Code owner:* ${mentions.join(', ')}`,
      ...(lastEditedLine ? [lastEditedLine] : []),
      ...(changedTargetLine ? [changedTargetLine] : []),
      buildFooter(!!(lastEditedLine || changedTargetLine), false),
    ], true, detail);
  } catch (err) {
    logger.error('Failed to resolve code owner for crash alert', err);
  }
});

app.action(ACK_ACTION_ID, async ({ ack, body, client, logger }) => {
  await ack();

  const actionBody = body as Record<string, any>;
  const rawValue = actionBody.actions?.[0]?.value;
  const clickerId = actionBody.user?.id;
  if (!rawValue || !clickerId) return;

  let payload: { channel: string; parentTs: string };
  try {
    payload = JSON.parse(rawValue);
  } catch {
    logger.error(`Failed to parse ACK button value: ${rawValue}`);
    return;
  }

  try {
    await client.reactions.add({
      channel: payload.channel,
      timestamp: payload.parentTs,
      name: ACK_EMOJI,
    });
  } catch (err: any) {
    if (err?.data?.error !== 'already_reacted') {
      logger.error('Failed to add ACK reaction', err);
    }
  }

  await client.chat.postMessage({
    channel: payload.channel,
    thread_ts: payload.parentTs,
    text: `<@${clickerId}> ACK and will investigate this issue :siappak:`,
    reply_broadcast: true,
  });
});

// One detail run per alert thread at a time: each run costs a model call and
// a second one would only repeat the answer. A dispatch that GitHub accepted
// can still fail later inside the job, and the bot never hears about it, so
// the lock expires instead of holding forever.
const DETAIL_RETRY_AFTER_MS = 15 * 60 * 1000;
const detailRequested = new TTLCache<boolean>(DETAIL_RETRY_AFTER_MS);

const asInput = (value: unknown): string => (value == null ? '' : String(value));

app.action(DETAIL_ACTION_ID, async ({ ack, body, client, logger }) => {
  await ack();

  const actionBody = body as Record<string, any>;
  const rawValue = actionBody.actions?.[0]?.value;
  const clickerId = actionBody.user?.id;
  if (!rawValue || !clickerId || !config.detailWorkflow) return;

  let payload: { channel: string; parentTs: string } & DetailTarget;
  try {
    payload = JSON.parse(rawValue);
  } catch {
    logger.error(`Failed to parse detail button value: ${rawValue}`);
    return;
  }

  const { channel, parentTs } = payload;
  if (typeof channel !== 'string' || typeof parentTs !== 'string' || typeof payload.filePath !== 'string') {
    logger.error(`Detail button value is missing channel, parentTs or filePath: ${rawValue}`);
    return;
  }

  const key = `${channel}:${parentTs}`;
  if (detailRequested.get(key)) {
    await client.chat.postEphemeral({
      channel,
      user: clickerId,
      thread_ts: parentTs,
      text: 'A crash detail run was already requested for this alert. The answer lands in this thread; if nothing shows up in 15 minutes, click again.',
    });
    return;
  }
  detailRequested.set(key, true);

  try {
    await dispatchDetailWorkflow(config.detailWorkflow, {
      channel,
      thread_ts: parentTs,
      file_path: payload.filePath,
      line: asInput(payload.line),
      method: asInput(payload.methodName),
      version: asInput(payload.version),
      issue_url: asInput(payload.crashLink),
      requested_by: clickerId,
    });
  } catch (err) {
    // Let the next click try again.
    detailRequested.set(key, false);
    logger.error('Failed to dispatch the crash detail workflow', err);
    await client.chat.postMessage({
      channel,
      thread_ts: parentTs,
      text: `<@${clickerId}> couldn't start the crash detail run. Check the bot logs.`,
    });
    return;
  }

  await client.chat.postMessage({
    channel,
    thread_ts: parentTs,
    text: `🔎 <@${clickerId}> asked for steps to reproduce and a suggested fix. The answer lands in this thread in a few minutes.`,
  });
});

(async () => {
  await app.start();
  console.log('⚡️ Crashlytics CODEOWNERS bot is running (Socket Mode)');
})();
