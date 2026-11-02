import fs from 'fs';
import { config } from './config';

type SlackTarget = { type: 'user'; id: string } | { type: 'usergroup'; id: string };
type MapEntry = SlackTarget | SlackTarget[];

let cachedMap: Record<string, MapEntry> | null = null;

function loadMap(): Record<string, MapEntry> {
  if (cachedMap) return cachedMap;

  if (!fs.existsSync(config.ownersMapPath)) {
    throw new Error(
      `Owners map not found at ${config.ownersMapPath}. Copy config/owners-map.example.json to config/owners-map.json and fill it in.`
    );
  }

  cachedMap = JSON.parse(fs.readFileSync(config.ownersMapPath, 'utf-8'));
  return cachedMap!;
}

function toMention(target: SlackTarget): string | null {
  if (!target?.id || target.id === 'TODO') return null;
  return target.type === 'usergroup' ? `<!subteam^${target.id}>` : `<@${target.id}>`;
}

let cachedVelocityMentions: string[] | null = null;

/**
 * Who to mention on a velocity (crash spike) alert, on top of the code owner:
 * a list of users and/or usergroups in config/velocity-mentions.json. A missing
 * or broken file yields no extra mentions, so the alert reply still goes out.
 */
export function resolveVelocityMentions(): string[] {
  if (cachedVelocityMentions) return cachedVelocityMentions;

  let mentions: string[] = [];
  try {
    const targets: SlackTarget[] = JSON.parse(fs.readFileSync(config.velocityMentionsPath, 'utf-8'));
    // User groups first, then individual users, whatever order the file lists them in.
    const groupsFirst = [...targets.filter((t) => t.type === 'usergroup'), ...targets.filter((t) => t.type !== 'usergroup')];
    mentions = [...new Set(groupsFirst.map(toMention).filter((mention): mention is string => mention !== null))];
  } catch (err) {
    console.warn(`No velocity mentions loaded from ${config.velocityMentionsPath}: ${err}`);
  }

  cachedVelocityMentions = mentions;
  return mentions;
}

/**
 * Resolves a CODEOWNERS entry (e.g. "@octocat" or "@org/team-mobile") to Slack
 * mentions. An entry can be one target or a list, so a team can notify both its
 * usergroup and specific people. Returns null when nothing usable is mapped.
 */
export function resolveSlackMention(githubOwner: string): string[] | null {
  const map = loadMap();
  const handle = githubOwner.replace(/^@/, '');
  const entry = map[handle];
  if (!entry) return null;

  const mentions = (Array.isArray(entry) ? entry : [entry])
    .map(toMention)
    .filter((mention): mention is string => mention !== null);
  return mentions.length > 0 ? mentions : null;
}
