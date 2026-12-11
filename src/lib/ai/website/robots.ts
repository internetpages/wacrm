// ============================================================
// robots.txt: which paths the sync may read, and the sitemaps it lists.
//
// Follows RFC 9309: the group for our product token wins over `*`;
// within a group the longest matching rule wins and Allow wins a tie;
// `*` and a trailing `$` are supported. A missing or unreadable
// robots.txt allows everything.
// ============================================================

/** The product token our user agent identifies as. */
export const ROBOTS_AGENT_TOKEN = 'wacrm-website-sync'

interface Rule {
  allow: boolean
  pattern: string
}

export interface RobotsRules {
  isAllowed(url: string): boolean
  sitemaps: string[]
}

export const ALLOW_ALL: RobotsRules = { isAllowed: () => true, sitemaps: [] }

function ruleMatches(pattern: string, path: string): boolean {
  const anchored = pattern.endsWith('$')
  const body = (anchored ? pattern.slice(0, -1) : pattern)
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*')
  return new RegExp(`^${body}${anchored ? '$' : ''}`).test(path)
}

/** Parse robots.txt for `agentToken` (falls back to the `*` group). */
export function parseRobots(text: string, agentToken = ROBOTS_AGENT_TOKEN): RobotsRules {
  const sitemaps: string[] = []
  const groups: { agents: string[]; rules: Rule[] }[] = []
  let current: { agents: string[]; rules: Rule[] } | null = null
  let lastWasAgent = false

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim()
    if (!line) continue
    const colon = line.indexOf(':')
    if (colon === -1) continue
    const field = line.slice(0, colon).trim().toLowerCase()
    const value = line.slice(colon + 1).trim()

    if (field === 'sitemap') {
      if (value) sitemaps.push(value)
      continue
    }
    if (field === 'user-agent') {
      if (!current || !lastWasAgent) {
        current = { agents: [], rules: [] }
        groups.push(current)
      }
      current.agents.push(value.toLowerCase())
      lastWasAgent = true
      continue
    }
    lastWasAgent = false
    if (!current) continue
    if (field === 'allow' || field === 'disallow') {
      // An empty Disallow allows everything; it adds no rule.
      if (value) current.rules.push({ allow: field === 'allow', pattern: value })
    }
  }

  const token = agentToken.toLowerCase()
  const mine = groups.filter((g) => g.agents.some((a) => a !== '*' && token.startsWith(a)))
  const chosen = mine.length > 0 ? mine : groups.filter((g) => g.agents.includes('*'))
  const rules = chosen.flatMap((g) => g.rules)

  return {
    sitemaps,
    isAllowed(url: string): boolean {
      let path: string
      try {
        const u = new URL(url)
        path = u.pathname + u.search
      } catch {
        return false
      }
      let best: Rule | null = null
      for (const rule of rules) {
        if (!ruleMatches(rule.pattern, path)) continue
        if (
          !best ||
          rule.pattern.length > best.pattern.length ||
          (rule.pattern.length === best.pattern.length && rule.allow)
        ) {
          best = rule
        }
      }
      return best ? best.allow : true
    },
  }
}
