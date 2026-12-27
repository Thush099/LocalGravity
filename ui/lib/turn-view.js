/**
 * How a finished assistant turn is summarised in the chat. DOM-free so it can be unit-tested;
 * ui/app.js turns these answers into markup.
 */

const LONG_REPLY_CHARS = 1200;
const CHANGING_TOOLS = new Set(['edit_file', 'write_file', 'run_command']);

/** The steps worth listing. A published plan has its own panel, so it is listed only if it failed. */
export function stepsOf(item) {
  return (item.tools || []).filter((tool) => tool.name !== 'update_plan' || tool.status === 'fail');
}

/** One line for the whole turn, such as "4 steps · 1 failed". */
export function turnStepsLabel(item) {
  const steps = stepsOf(item);
  const count = steps.length;
  const failed = steps.filter((tool) => tool.status === 'fail').length;
  const plan = item.plan || [];
  const done = plan.filter((step) => step.status === 'done').length;
  if (count === 0) return `Plan · ${done} of ${plan.length} done`;
  const parts = [`${count} ${count === 1 ? 'step' : 'steps'}`];
  if (failed > 0) parts.push(`${failed} failed`);
  if (done < plan.length) parts.push(`plan ${done} of ${plan.length} done`);
  return parts.join(' · ');
}

/** Folding must never hide a failure or a picture the user asked for. */
export function visibleWhenFolded(tool) {
  return tool.status === 'fail' || (tool.images || []).length > 0;
}

export function canFoldTurn(item) {
  const tools = item.tools || [];
  if (item.isStreaming || (tools.length === 0 && !item.plan?.length)) return false;
  return !tools.some((tool) => tool.status === 'wait' || tool.status === 'running');
}

export function followupsFor(item) {
  if (item.truncated || item.stoppedEarly) {
    return [{ label: 'Continue', prompt: 'Continue from where you stopped. Do not repeat what you already did or wrote.' }];
  }
  const followups = [];
  const text = String(item.content || '');
  if (text.length > LONG_REPLY_CHARS) {
    followups.push({ label: 'Summarize in 3 bullets', prompt: 'Summarize the previous answer in 3 crisp bullet points.' });
  }
  const hasChangingTool = (item.tools || []).some((tool) => CHANGING_TOOLS.has(tool.name));
  if (/```[\s\S]+?```/.test(text)) {
    followups.push({
      label: 'Explain code step by step',
      prompt: 'Walk through the code above step by step and highlight key edge cases.',
    });
    if (!hasChangingTool) {
      followups.push({
        label: 'Write unit tests',
        prompt: 'Write clean, runnable unit tests covering the code above including edge cases.',
      });
    }
  } else if (/\|[^\n]+\|\n\|[\s:-]+\|/.test(text)) {
    followups.push({
      label: 'Recommend best option for me',
      prompt: 'Based on that comparison, give me a concrete recommendation with next steps.',
    });
  } else if (/^#{1,3}\s+\S/m.test(text) && text.length >= 240) {
    followups.push({
      label: 'Give a practical example',
      prompt: 'Show a concrete, real-world example of this in action.',
    });
  }
  if (hasChangingTool) {
    followups.push({ label: 'Verify & run tests', prompt: 'Verify the changes and run the relevant checks or tests cleanly.' });
  }
  return followups.slice(0, 3);
}
