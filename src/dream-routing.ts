import { validateNamespace } from "./memory-scopes.js";

const DREAM_COLLECTION_PREFIX = "dream:";

const diaryLookup = /^\s*(?:which\s+(?:of\s+)?(?:(?:my|your|our|the)\s+)?dreams?\b(?:\s+(?:was|were|is|are))?(?:\s+about)?|what\s+did\s+(?:you|i)\s+dream\s+about\b|dream\s+(?:diary|journal)\b)\s*/i;

/** Return the topic for direct diary lookups, preserving broad recall prompts. */
export function diarySearchText(query: string): string | undefined {
  if (!diaryLookup.test(query)) return undefined;
  const topic = query.replace(diaryLookup, "").replace(/^the\s+/i, "").replace(/[?!.]+$/, "").trim();
  return topic || query;
}

const DREAM_PATTERN_RULES: Array<{ label: string; patterns: RegExp[] }> = [
  {
    label: "dream",
    patterns: [
      diaryLookup,
      // Direct questions about dreams / dreaming (memory-recall intent)
      /\btell\s+me\s+about\s+(?:your\s+)?dreams?\b/i,
      /\bwhat\s+did\s+(?:i|you)\s+dream\s+about\b/i,
      /\bwhat\s+was\s+i\s+dreaming\s+about\b/i,
      /\b(?:do\s+you\s+)?remember\s+(?:\w+\s+)?(?:the\s+)?dreams?\b/i,
      /\brecall\s+(?:\w+\s+)?(?:the\s+)?dreams?\b/i,
      /\bhad\s+a\s+dream\b/i,
      /\bdreams?\s+(?:about|from|last|this|yesterday|recent)\b/i,
      /\bdream(?:ed|ing)\s+about\b/i,
      /\bdream\s+diary\b/i,
      /\bdream\s+(?:journal|log|record|recall|memory|memories)\b/i,
    ],
  },
];

/** Phrases that contain "dream" but are idiomatic (not memory-recall intent). */
const DREAM_FALSE_POSITIVE_PATTERNS: RegExp[] = [
  /\bpipe\s+dreams?\b/gi,
  /\bdream\s+team\b/gi,
  /\bamerican\s+dream\b/gi,
  /\bdream\s+(?:house|home|car|wedding|vacation|job|school)\b/gi,
  /\bin\s+(?:my|our|your)\s+dreams\b/gi,
];

const DREAM_MATCHED_PATTERNS = ["dream"] as const;

export interface DreamQuerySignal {
  active: boolean;
  matchedPatterns: readonly string[];
}

export function detectDreamQuerySignal(queryText: string): DreamQuerySignal {
  const candidateText = DREAM_FALSE_POSITIVE_PATTERNS.reduce(
    (text, pattern) => text.replace(pattern, " "),
    queryText,
  );

  for (const rule of DREAM_PATTERN_RULES) {
    if (rule.patterns.some((pattern) => pattern.test(candidateText))) {
      return {
        active: true,
        matchedPatterns: [...DREAM_MATCHED_PATTERNS],
      };
    }
  }
  return {
    active: false,
    matchedPatterns: [],
  };
}

export function resolveDreamCollection(userId: string): string {
  const namespace = validateNamespace(userId.trim());
  return validateNamespace(`${DREAM_COLLECTION_PREFIX}${namespace}`);
}

export function isDreamPrompt(text: string): boolean {
  return /^\s*write a dream diary entry from these memory fragments:/i.test(text);
}

/** Internal maintenance turns can include copies of recent private recall. */
export function isMaintenanceText(text: string): boolean {
  return /^\s*(?:This is a (?:pre-compaction )?memory flush turn\b|Pre-compaction memory flush\b|Previous session continuity pointer for session\b|Skill review\. The turn above has ended|\[tool:write\]\s*\{[^\n]{0,180}flush log\b)/i.test(text);
}

export function ordinaryTurnMessages<T extends { role: string; content: string }>(messages: T[]): T[] {
  let generating = false;
  return messages.filter(message => {
    if (message.role === "user") generating = false;
    if (isDreamPrompt(message.content) || isMaintenanceText(message.content)) generating = true;
    return !generating;
  });
}

export function isDreamSession(key?: string): boolean {
  return /(?:^|:)dreaming-narrative-/.test(key?.trim() ?? "");
}
