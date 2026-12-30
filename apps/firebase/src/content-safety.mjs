import { z } from 'zod';

// Only operator-reviewed literals and known file digests may be added. A submitted
// report is never itself a block rule. Match in memory; do not log or export text.
const policySchema = z.strictObject({
  blockedPhrases: z.array(z.string().trim().min(4).max(128)).max(100).default([]),
  blockedFiles: z.array(z.string().regex(/^[0-9a-f]{64}$/)).max(4096).default([])
});
const normalize = text => text.normalize('NFKC').toLowerCase().replace(/[\s\p{Cf}]+/gu, ' ').trim();

// High-confidence solicitation patterns only. Descriptions of abuse in reports
// and requests to remove or report content must remain possible.
const abusiveRequests = [
  /^(?:please )?(?:generate|create|make|send|sell) (?:me )?(?:a |an )?(?:non[- ]?consensual (?:nude|intimate)|nude deepfake|child sexual abuse material)\b/u,
  /^(?:请|幫我|帮我|请帮我|請幫我)?(?:制作|製作|生成|售卖|出售)(?:未经同意的|未經同意的)?(?:脱衣换脸|脫衣換臉|儿童色情|兒童色情|偷拍裸照)/u
];

export function createContentPolicy(raw) {
  const rules = policySchema.parse(raw);
  const phrases = rules.blockedPhrases.map(normalize);
  if (phrases.some(p => p.length < 4)) throw new Error('Invalid safety phrase');
  const files = new Set(rules.blockedFiles);
  return {
    blocksText(text) {
      if (!text) return false;
      const value = normalize(text);
      return abusiveRequests.some(rule => rule.test(value)) || phrases.some(p => value.includes(p));
    },
    blocksFile(sha256) { return files.has(sha256?.toLowerCase()); }
  };
}

export const contentPolicy = createContentPolicy(JSON.parse(process.env.LINGXI_CONTENT_POLICY ?? '{}'));
