# Smarter agent, calmer UI: design

**Date:** 2026-12-23. **Status:** approved in conversation.

## Why

LocalGravity should be dependable enough on free local models that paid AI quotas are saved
for important work. Today the agent fails in ways the model is not to blame for, and the
interface buries the answer.

## Goals

1. Long tasks fit the model's context window and never lose the user's request.
2. The model gets the tools the request needs, whatever the spelling.
3. The model knows today's date and, when it handles time, the current time.
4. Qwen's own tool-call format works when it arrives as plain text.
5. Cut-off replies are flagged, and the step limit ends with a summary.
6. A repeatable quality check measures all this on the user's Mac.
7. In chat, the answer comes first; finished steps fold into one line; failures stay visible.
8. The dashboard shows full alert titles, has no gaps, uses fewer colours and has empty states.
9. When memory is tight, the app offers a smaller installed model. It never switches by itself.

**Non-goals:** a new visual identity, new themes, new navigation, new tools, changing the
user's model setting. **Anti-goals:** npm dependencies, slower first tokens, hidden failures.

## Approaches

- **Fix the runtime around the model (chosen).** The defects are in prompt size, tool choice
  and parsing. Fixing them helps every local model and costs no extra tokens.
- *Use a bigger model by default.* Rejected: 16 GB of memory cannot hold one comfortably.
- *Give every turn all 49 tools.* Rejected: about 5,650 extra tokens in an 8,192-token window.

## Decisions

- **Fitting:** applies to local Ollama turns only, to the copy sent to the model. Saved
  history is untouched. Older tool output shrinks first, then the newest batch shares what is
  left. A shortened output tells the model to read a smaller part, because an identical
  repeat call is blocked by the loop guard.
- **Reply room:** a quarter of the window is kept free for the reply.
- **Date line:** date and time zone always; the clock only when a time-based tool is selected,
  so ordinary chats keep their prompt cache.
- **Plain-text tool calls:** values are converted using the tool's schema, so a string
  argument such as file content is never reinterpreted.
- **Cut-off tool calls** are refused, so half a file is never written.
- **Quality check:** `npm run eval` runs in temporary folders and denies every action outside
  them. It needs Ollama, so it is not part of `npm test`.
- **Chat actions:** Copy, Regenerate and More. More holds the rest.
