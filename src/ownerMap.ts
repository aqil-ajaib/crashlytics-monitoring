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
