// The usage route that is not a contract procedure: an upload with a byte cap.
import type { PlainOperations } from '@/lib/openapi-document';

export const plainOperations: PlainOperations = {
  paths: {
    '/usage/contributions': {
      post: {
        tags: ['History'],
        summary: "Store a PC's usage contribution",
        description:
          "A PC's usage metrics for this hub's `/usage/stats` (usage dashboard Phase 4b), sent by a PC's hub configured with this hub as its control box. Body: `UsageContribution` from `@agentbox/usage-view` (`v`, `machineId`, `window`, `tz`, `intervals`, `tokens`, `shipped`, `boxes`, `boxRuns`): ids, enums, dates and numbers only, parsed strict. It replaces what that machine sent for the same days. `/usage/stats` merges it with this hub's rows (intervals unioned; a box this hub holds itself counted once), except under `subscription`.",
        requestBody: {
          required: true,
          content: { 'application/json': { schema: { type: 'object' } } },
        },
        responses: {
          '200': {
            description: 'What is now stored for that machine (counts).',
            content: { 'application/json': { schema: { type: 'object' } } },
          },
          '400': {
            description:
              'Not a valid contribution (unknown key, free text, bad id, window over 400 days).',
          },
          '409': { description: 'This hub already holds contributions from 64 machines.' },
          '413': { description: 'Body over 8 MB.' },
        },
      },
    },
  },
};
