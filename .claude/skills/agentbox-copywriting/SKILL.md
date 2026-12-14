---
name: agentbox-copywriting
description: How to write any copy an AgentBox user reads (public docs pages, CLI output, hub and tray UI text, error messages, onboarding, release notes). Draft with /ux-writing in a subagent, then /unslop, then check with /writing-guidelines. Also holds the owner's glossary and words to avoid. Use it before writing or rewriting user-facing text.
---

# AgentBox copywriting

Use this for any text an AgentBox user reads: new docs pages under `apps/web/content/docs/`,
CLI messages, hub and tray labels, empty states, errors, dialogs, onboarding, changelog lines.
Code comments and internal plans don't need it.

The existing docs guides were refined by hand. Reorganize them, don't rewrite them, unless the
owner asks.

## The workflow

Run these in order. Don't skip a step because the copy looks short.

1. **Draft with `/ux-writing`, in a subagent.** Give the subagent:
   - the screen, message or page, and what the person is trying to do there;
   - what they must know or do next;
   - the current text, if any, and the glossary and words to avoid below.

   It returns the copy only. Drafting in a subagent keeps the draft separate from the code you
   are writing. A long docs page can be drafted directly, from facts checked against the code
   and the existing guides.
2. **Run `/unslop` on the draft.** It removes AI tells and mannered prose.
3. **Check it with `/writing-guidelines`.** Fix what it flags, then use the text.

## The owner's voice

Plain, simple English with no mannered prose. The owner adds to the two lists below when he
asks for copy to match his voice; add only what he asks for.

### Glossary

One name per thing.

| Use                 | Not                                  |
| ------------------- | ------------------------------------ |
| coordinator session | "ask for parallel boxes" as a title  |

### Words and patterns to avoid

(none yet)
