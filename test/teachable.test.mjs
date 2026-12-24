import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { selectRelevantSkills } from '../backend/agent/skill-match.mjs';
import { runAgentTurn } from '../backend/agent/loop.mjs';
import { selectToolsForTurn } from '../backend/agent/tool-selector.mjs';
import { executeToolCall, TOOL_DEFINITIONS } from '../backend/tools/registry.mjs';
import { readKnowledge } from '../backend/knowledge-engine.mjs';
import { saveSkill } from '../backend/skills-engine.mjs';
import { getRuntimePaths } from '../backend/state/paths.mjs';

/** What the app promises about teaching: a skill, fact or preference given once is used later. */

const SKILLS = [
  { slug: 'invoice-reminder', description: 'Write a polite payment reminder email to a client with an overdue invoice.', triggers: ['invoice reminder', 'overdue invoice', 'chase payment'] },
  { slug: 'weekly-report', description: 'Create the Friday status report from my notes folder.', triggers: ['weekly report', 'status report'] },
  { slug: 'instagram-reel-export', description: 'Export vertical reels for Instagram at 1080x1920 and 60fps.', triggers: ['reel', 'instagram', 'export'] },
  { slug: 'meal-planner', description: 'Plan a week of vegetarian dinners with a shopping list.', triggers: ['meal plan', 'dinner', 'groceries'] },
  { slug: 'receipt-filing', description: 'Sort receipt PDFs into folders by month for my expenses.', triggers: ['receipts', 'expenses'] },
  { slug: 'lecture-notes', description: 'Turn lecture recordings or slides into revision notes.', triggers: ['lecture notes', 'revision'] },
  { slug: 'standup-update', description: 'Write my daily standup update from recent git commits.', triggers: [] },
  { slug: 'color-palette', description: 'Generate a color palette for a brand with contrast checks.', triggers: ['color palette', 'brand colors'] },
];

const REQUESTS = [
  ['chase up the client who has not paid their invoice', 'invoice-reminder'],
  ['write a reminder for an unpaid invoice', 'invoice-reminder'],
  ['send a payment reminder to Acme, their bill is late', 'invoice-reminder'],
  ['chase the overdue invoices', 'invoice-reminder'],
  ['email a client whose invoices are overdue', 'invoice-reminder'],
  ['do my weekly report', 'weekly-report'],
  ['write my report for this week', 'weekly-report'],
  ['put together the Friday report', 'weekly-report'],
  ['draft the weekly status reports', 'weekly-report'],
  ['build the friday reports', 'weekly-report'],
  ['export this clip for instagram', 'instagram-reel-export'],
  ['make a reels version of my holiday footage', 'instagram-reel-export'],
  ['turn this clip into an instgram post', 'instagram-reel-export'],
  ['make me a meal plan', 'meal-planner'],
  ['plan my dinners for next week', 'meal-planner'],
  ['plan vegetarian meals', 'meal-planner'],
  ['sort my receipts by month', 'receipt-filing'],
  ['file the reciepts in my downloads', 'receipt-filing'],
  ['organise my expense PDFs', 'receipt-filing'],
  ['tidy up expenses', 'receipt-filing'],
  ['turn this lecture into notes', 'lecture-notes'],
  ['make notes from my lectures', 'lecture-notes'],
  ['notes from the lecture slides', 'lecture-notes'],
  ['write my standup', 'standup-update'],
  ['daily standup please', 'standup-update'],
  ['pick a colour palette for my cafe', 'color-palette'],
  ['choose brand colours for my shop', 'color-palette'],
  ['make a colour pallete', 'color-palette'],
];

const UNRELATED = [
  'what is the capital of france', 'explain what a closure is in JavaScript', 'tell me a joke', 'how do vaccines work',
  'write a haiku about the sea', 'translate good morning to Spanish', 'who wrote Pride and Prejudice',
  'what is a good name for a cat', 'explain photosynthesis simply', 'recommend a book about space', 'why is the sky blue',
  'write a birthday message for my mum', 'how tall is Mount Everest', 'what are the rules of chess', 'explain inflation',
  'suggest a name for my boat', 'how do I boil an egg', 'who painted the Mona Lisa', 'what is a black hole',
  'give me three facts about owls', 'summarize this pdf report.pdf', 'review the lecture hall booking website',
];

async function makeHome(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-teach-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  return { home, paths: getRuntimePaths(home) };
}

/** Run one turn with a stand-in model and return exactly what the model was given. */
async function whatTheModelSees(userMessage, { home, paths }, { provider = 'ollama', events } = {}) {
  let seen;
  await runAgentTurn({
    session: { id: 's', messages: [] },
    userMessage,
    paths,
    cwd: home,
    persistSession: false,
    providerConfig: { provider, numCtx: 8192, ...(provider === 'ollama' ? {} : { apiKey: 'test' }) },
    onEvent: (event) => events?.push(event),
    chatFn: async (options) => {
      seen ??= options;
      return { content: 'ok', toolCalls: [] };
    },
  });
  return { prompt: seen.messages.map((message) => message.content).join('\n'), system: seen.messages[0].content, tools: (seen.tools || []).map((tool) => tool.function.name) };
}

test('a taught skill is found from natural wording, plurals, British spelling and small typos', () => {
  const missed = REQUESTS.filter(([request, want]) => !selectRelevantSkills(SKILLS, request).some((s) => s.slug === want));
  assert.ok(missed.length <= 2, `missed ${missed.length} of ${REQUESTS.length}: ${missed.map(([r]) => r).join(' | ')}`);
});

test('unrelated requests do not pull in a taught skill', () => {
  const wrong = UNRELATED.filter((request) => selectRelevantSkills(SKILLS, request).length > 0);
  assert.ok(wrong.length <= 1, `wrongly matched: ${wrong.join(' | ')}`);
});

test('a trigger made only of filler words never matches', () => {
  const greedy = [{ slug: 'imported', description: 'Something else entirely', triggers: ['the', 'my', 'make'] }];
  assert.deepEqual(selectRelevantSkills(greedy, 'make the bed in my room'), []);
});

test('the steps of a matching skill reach a local model, with the tools they name', async (t) => {
  const env = await makeHome(t);
  await saveSkill({ name: 'weekly-report', description: 'Create the Friday status report from my notes folder.', triggers: ['weekly report'], content: '1. Use `read_file` on notes.md\n2. Use three headings: Done, Next, Blocked' }, env.paths);
  const events = [];
  const seen = await whatTheModelSees('do my weekly report', env, { events });
  assert.match(seen.prompt, /three headings: Done, Next, Blocked/);
  assert.ok(seen.tools.includes('read_file'), `tools offered: ${seen.tools.join(', ') || 'none'}`);
  assert.ok(events.some((e) => e.type === 'skill_used' && e.slug === 'weekly-report'), 'the user can see which skill was used');
});

test('a style skill applies when rewriting pasted text, without adding tools', async (t) => {
  const env = await makeHome(t);
  await saveSkill({ name: 'email-style', description: 'Rewrite an email in my style.', triggers: ['my style'], content: 'Warm, short sentences. Sign off with "Cheers".' }, env.paths);
  const seen = await whatTheModelSees('rewrite this email in my style: Dear Sir, I write to inform you of a delay.', env);
  assert.match(seen.prompt, /Sign off with "Cheers"/);
  assert.deepEqual(seen.tools, []);
});

test('a very long skill cannot fill a small context window', async (t) => {
  const env = await makeHome(t);
  await saveSkill({ name: 'weekly-report', description: 'Create the weekly report.', triggers: ['weekly report'], content: 'Step. '.repeat(3000) }, env.paths);
  const without = await whatTheModelSees('hello there, tell me a joke', env);
  const seen = await whatTheModelSees('do my weekly report', env);
  assert.ok(seen.prompt.length - without.prompt.length < 5000, `grew by ${seen.prompt.length - without.prompt.length} characters`);
  assert.match(seen.prompt, /read_skill\("weekly-report"\)/, 'says how to get the rest');
  assert.ok(seen.tools.includes('read_skill'));
});

const remember = (paths, args) => executeToolCall({ name: 'save_knowledge', args: { name: 'MEMORY', ...args } }, { paths });

test('remembering something new keeps everything remembered before', async (t) => {
  const { paths } = await makeHome(t);
  await remember(paths, { content: '- Allergic to peanuts\n- Use British spelling' });
  const second = await remember(paths, { content: 'Accountant is Dan' });
  const { content } = await readKnowledge('MEMORY', paths);
  for (const line of ['- Allergic to peanuts', '- Use British spelling', '- Accountant is Dan']) assert.ok(content.includes(line), `lost: ${line}`);
  assert.match(second.output, /Accountant is Dan/, 'the reply can say what was remembered');
});

test('remembering the same thing twice stores it once', async (t) => {
  const { paths } = await makeHome(t);
  await remember(paths, { content: '- Use British spelling' });
  await remember(paths, { content: 'use british spelling.' });
  const { content } = await readKnowledge('MEMORY', paths);
  assert.equal(content.match(/british spelling/gi).length, 1);
});

test('a correction replaces the old line, and forgetting removes it', async (t) => {
  const { paths } = await makeHome(t);
  await remember(paths, { content: '- My dog is called Max\n- Use British spelling' });
  await remember(paths, { content: 'My dog is called Milo', remove: 'dog is called Max' });
  let { content } = await readKnowledge('MEMORY', paths);
  assert.match(content, /Milo/);
  assert.doesNotMatch(content, /Max/);
  await remember(paths, { remove: 'Milo' });
  ({ content } = await readKnowledge('MEMORY', paths));
  assert.doesNotMatch(content, /Milo/);
  assert.match(content, /British spelling/);
  const nothing = await remember(paths, { remove: 'pineapple' });
  assert.equal(nothing.ok, false);
  assert.match(nothing.output, /Nothing in memory/);
});

test('preferences saved under a similar name still reach the model', async (t) => {
  const env = await makeHome(t);
  for (const [name, content] of [['preferences', 'Metric units only'], ['User Preferences', 'Never use emojis'], ['MEMORY.md', 'Vegetarian']]) {
    const saved = await executeToolCall({ name: 'save_knowledge', args: { name, title: name, content } }, { paths: env.paths });
    assert.equal(saved.ok, true, saved.output);
  }
  const { system } = await whatTheModelSees('explain how tides work', env);
  for (const line of ['Metric units only', 'Never use emojis', 'Vegetarian']) assert.ok(system.includes(line), `missing: ${line}`);
});

test('the newest memories win when there are too many to fit', async (t) => {
  const env = await makeHome(t);
  for (let i = 0; i < 40; i += 1) await remember(env.paths, { content: `Preference number ${i} about something specific` });
  const { system } = await whatTheModelSees('explain how tides work', env);
  assert.match(system, /Preference number 39 /);
  assert.doesNotMatch(system, /Preference number 3 /);
});

test('an older memory that no longer fits comes back when the message is about it', async (t) => {
  const env = await makeHome(t);
  await remember(env.paths, { content: 'My sister is called Ana\nThe boiler code is 4471' });
  for (let i = 0; i < 80; i += 1) await remember(env.paths, { content: `The box numbered ${i} is in the storage folder` });
  const plain = await whatTheModelSees('explain how tides work', env);
  assert.doesNotMatch(plain.prompt, /Ana|4471/);

  for (const provider of ['ollama', 'openai']) {
    const sister = await whatTheModelSees('what is my sister called?', env, { provider });
    assert.match(sister.prompt, /My sister is called Ana/, provider);
    assert.doesNotMatch(sister.prompt, /4471/, provider);
  }
  assert.match((await whatTheModelSees('whats the code for the boiler', env)).prompt, /4471/);
  const [recalled, unknown] = [await whatTheModelSees('what is my sister called?', env), await whatTheModelSees('what is my brother called?', env)];
  assert.equal(recalled.system, unknown.system, 'the cached prompt stays the same');
});

test('a word most memories share does not bring old ones back', async (t) => {
  const env = await makeHome(t);
  for (let i = 0; i < 80; i += 1) await remember(env.paths, { content: `The box numbered ${i} is in the storage folder` });
  const { prompt } = await whatTheModelSees('clean up my storage folder', env);
  assert.doesNotMatch(prompt, /box numbered 3 /);
});

test('a memory already in the prompt is not repeated', async (t) => {
  const env = await makeHome(t);
  await remember(env.paths, { content: 'My sister is called Ana' });
  const { system, prompt } = await whatTheModelSees('what is my sister called?', env);
  assert.match(system, /My sister is called Ana/);
  assert.equal(prompt.split('My sister is called Ana').length, 2);
});

test('everyday ways of teaching offer the save tool', async (t) => {
  const env = await makeHome(t);
  const phrases = [
    'remember that my accountant is Dan', 'always answer in bullet points', 'from now on, keep replies short', 'never use emojis',
    "don't use emojis again", 'I prefer metric units', 'my name is Priya', 'call me Pri from now on', 'for future reference, my car is a blue Skoda',
    'keep in mind that I am vegetarian', 'note that my office is closed on Fridays', 'forget my address', "don't forget that rent is due on the 1st",
    "that's wrong, my dog is called Milo not Max", 'you should know I work nights',
  ];
  const missed = [];
  for (const phrase of phrases) if (!(await whatTheModelSees(phrase, env)).tools.includes('save_knowledge')) missed.push(phrase);
  assert.deepEqual(missed, []);
});

test('ordinary questions do not offer the save tool', async (t) => {
  const env = await makeHome(t);
  for (const question of ['why is the sky always blue', 'who was never king of France', 'tell me a joke', 'is it always cold in Norway']) {
    assert.ok(!(await whatTheModelSees(question, env)).tools.includes('save_knowledge'), question);
  }
});

const FACTS = [
  ['wifi-details', 'Home network', 'The router is in the hall cupboard. Guest network name is Leeds-Guest.'],
  ['car', 'Car details', 'Blue Skoda Fabia, registration AB12 CDE, MOT due in March.'],
  ['brand-guide', 'Bakery brand guide', 'Primary colour is burgundy #7A1F2B. Font is Lora.'],
  ['landlord', 'Flat and landlord', 'Landlord is Mr Hughes. Rent is due on the 1st.'],
];

async function saveFacts(paths) {
  for (const [name, title, content] of FACTS) await executeToolCall({ name: 'save_knowledge', args: { name, title, content } }, { paths });
}

test('a saved fact answers a later question without searching for it', async (t) => {
  const env = await makeHome(t);
  await saveFacts(env.paths);
  const questions = [
    ['when is my MOT due', /due in March/], ['what is my car registration', /AB12 CDE/], ['which skoda do I have', /Fabia/],
    ['what is the guest network called', /Leeds-Guest/], ['where is the router', /hall cupboard/], ['what color is our brand', /burgundy/],
    ['which font do we use for the bakery', /Lora/], ['who is my landlord', /Mr Hughes/], ['when is my rent due', /on the 1st/],
  ];
  const missed = [];
  for (const [question, answer] of questions) if (!answer.test((await whatTheModelSees(question, env)).prompt)) missed.push(question);
  assert.ok(missed.length <= 1, `missed: ${missed.join(' | ')}`);
});

test('saved facts stay out of unrelated requests and out of cloud prompts', async (t) => {
  const env = await makeHome(t);
  await saveFacts(env.paths);
  const leaked = /AB12 CDE|Leeds-Guest|burgundy|Mr Hughes/;
  const wrong = [];
  for (const request of UNRELATED) if (leaked.test((await whatTheModelSees(request, env)).prompt)) wrong.push(request);
  assert.ok(wrong.length <= 1, `wrongly recalled for: ${wrong.join(' | ')}`);
  assert.doesNotMatch((await whatTheModelSees('what is my car registration', env, { provider: 'openai' })).prompt, leaked);
});

test('taught material travels with the request, so the cached prompt stays the same', async (t) => {
  const env = await makeHome(t);
  await saveFacts(env.paths);
  const plain = await whatTheModelSees('tell me a joke', env);
  const recalled = await whatTheModelSees('who is my landlord', env);
  assert.match(recalled.prompt, /Mr Hughes/);
  assert.equal(recalled.system, plain.system);
});

test('what the app adds to a request is not saved into the chat', async (t) => {
  const env = await makeHome(t);
  await saveFacts(env.paths);
  const session = { id: 's', messages: [] };
  await runAgentTurn({
    session, userMessage: 'who is my landlord', paths: env.paths, cwd: env.home, persistSession: false,
    providerConfig: { provider: 'ollama' }, chatFn: async () => ({ content: 'Mr Hughes', toolCalls: [] }),
  });
  assert.equal(session.messages[0].content, 'who is my landlord');
});

test('asking about learning is a question, and teaching the app is not', () => {
  const picked = (userMessage) => selectToolsForTurn(TOOL_DEFINITIONS, { userMessage }).map((tool) => tool.function.name);
  for (const question of ['What is the best way to learn Spanish?', 'How can I learn to cook?', 'teach me chess', 'write me a study guide for biology']) {
    assert.ok(!picked(question).includes('save_skill'), question);
  }
  for (const teaching of ['Learn how I write invoices: number first, then date', 'learn this: invoices go to Dana', 'I want to teach you how I do weekly reports', 'learn from that mistake']) {
    assert.ok(picked(teaching).includes('save_skill'), teaching);
  }
  for (const correction of ['No, that is wrong, my sister is called Ana', "that's wrong, the office is on Main Street", 'that isn\'t right, I live in Leeds']) {
    assert.ok(picked(correction).includes('save_knowledge'), correction);
  }
});
