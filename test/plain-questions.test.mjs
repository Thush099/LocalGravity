import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { detectLargeFilesQuery, detectOnDemandLookup, detectSystemStatusMetric, detectWeatherQuery } from '../backend/agent/direct-status.mjs';
import { runAgentTurn } from '../backend/agent/loop.mjs';
import { getRuntimePaths } from '../backend/state/paths.mjs';
import { isHereListRequest, matchNamedHomeList, tryFastAnswer } from '../backend/tools/fast-answer.mjs';

/** The shortcut that would answer this message without the model, or null. */
function shortcutFor(message) {
  const lookup = detectOnDemandLookup(message);
  if (lookup) return `lookup:${lookup}`;
  const metric = detectSystemStatusMetric(message);
  if (metric) return `status:${metric}`;
  if (detectWeatherQuery(message)) return 'weather';
  if (detectLargeFilesQuery(message)) return 'large-files';
  const fast = tryFastAnswer(message);
  if (fast) return `fast:${fast.kind}`;
  const home = matchNamedHomeList(message);
  if (home) return `home:${home.label}`;
  return isHereListRequest(message) ? 'here' : null;
}

// Each of these was answered with a listing, a system value or a sum instead of being done,
// or reads close enough to a plain question that it could be.
const NEEDS_THE_MODEL = [
  // Work on files that mentions a folder
  'Move the files in my Downloads to Documents',
  'Delete old files in Downloads',
  'Delete the files in Downloads',
  'Delete the files in my Downloads',
  'Show me how to organize my Downloads folder',
  'Organize the files in my Downloads folder',
  'Rename the files in my Desktop folder',
  'Zip the files in my Documents folder',
  'Copy all files in Documents to my USB drive',
  'Show me the biggest PDF files in Documents',
  'List the files in my Downloads folder and delete the zips',
  'List the files in this folder. Then delete the old ones.',
  "What's in this folder, and which file should I send to Sam?",
  'How many files are in Downloads?',
  'Which files in Downloads are duplicates?',
  // Folder words used as ordinary words
  'List public holidays in Malaysia',
  'Show me photos of the Eiffel Tower',
  'Show my photos from Paris',
  'Show me how to play music',
  'Show my music taste as a chart',
  'What is in the public domain?',
  'List the applications of graphene',
  'List the best desktop monitors',
  "What's in my Documents about the lease?",
  // Settings and requests that name a system value
  'Set my computer name to Thush',
  'Change my computer name to Studio',
  'Email my IP address to Sam',
  'Turn on my wifi',
  'Turn off my wifi',
  'Forget my network and reconnect',
  'What is my wifi password?',
  'Is my wifi working?',
  'Which app is using my network?',
  'What is my network usage?',
  'Write a post for my network about my new job',
  'Draft a LinkedIn update telling my network I am hiring',
  'Is this IP address in the US: 8.8.8.8?',
  'Copy my IP address to the clipboard',
  'Remind me to charge my battery at 6pm',
  'Tell me when my battery level is below 20%',
  'Compare my free disk space with last week',
  'Delete whatever is using my storage',
  // General knowledge that shares words with a system lookup
  'What processor does the PS5 have?',
  'Which chip is in the iPhone 17?',
  'How many cores does the M5 Max have?',
  'Which macOS version introduced Dark Mode?',
  'Explain what a hostname is',
  'What is a hostname?',
  'What is an IP address?',
  'How much storage does an iPhone 17 have?',
  'How much memory does an elephant have?',
  'How much RAM do I need for Xcode?',
  'How much battery does Bluetooth use?',
  'What memory foam mattress is available?',
  'What open programs exist for students?',
  'What is running a marathon like?',
  'How much space do I have in my suitcase?',
  'Tell me about space usage in small kitchens',
  // Weather words
  'Write a haiku about rain',
  'Write a poem about a sunny day',
  'How hot is the sun?',
  'How warm is Mars?',
  'What does Purple Rain mean?',
  'Summarize the forecast in my report',
  'Remind me to bring an umbrella',
  'Will it rain tomorrow?',
  "What's the weather in London?",
  "What's the weather this weekend?",
  // Sums and dates inside a larger request
  'Add 15% of 2400 to my budget.csv',
  'Email Sam 20% of 500',
  'Create a python script that prints 15% of 240 and save it',
  'Is 15% of 240 a fair tip?',
  'Remind me 3 days from now to pay the rent',
  'Book a table 2 weeks from now',
  'I leave 10 days from now, what should I pack?',
  'Convert the 5 km in miles column in runs.csv',
  'I ran 5 km in minutes that felt like hours',
  'Text Sarah how many days until Christmas',
  'Message Tom that 30 minutes to hours is wrong',
  'The recipe needs 2 cups in ml, rewrite it for 6 people',
  // Folders the large-files report does not look at
  'What is the biggest file in this folder?',
  'Top files in this project',
  'Delete the largest files',
  'Move the biggest files to my USB drive',
  // Not English
  '我的 ip 地址是什么',
  'my ip адрес',
];

const PLAIN_QUESTIONS = [
  ['What is my IP address?', 'lookup:ip'],
  ['my ip', 'lookup:ip'],
  ["What’s my local IP address?", 'lookup:ip'],
  ['Can you tell me my IP address please?', 'lookup:ip'],
  ['Which macOS version do I have?', 'lookup:os_version'],
  ['what is my computer name', 'lookup:computer_name'],
  ['what network am i connected to', 'lookup:wifi'],
  ['Which wifi network am I on?', 'lookup:wifi'],
  ['how many cores does this Mac have', 'lookup:cpu'],
  ['What chip do I have?', 'lookup:cpu'],
  ['How much RAM is free?', 'status:memory'],
  ['How much storage do I have left?', 'status:disk'],
  ['How much space is left on my Mac?', 'status:disk'],
  ["What's my battery level?", 'status:battery'],
  ['How long has my Mac been up?', 'status:uptime'],
  ['How long has my computer been running?', 'status:uptime'],
  ['What apps are running right now?', 'status:processes'],
  ["What's using my memory?", 'status:top_memory'],
  ["What's the weather like today?", 'weather'],
  ['Is it raining?', 'weather'],
  ['How hot is it outside?', 'weather'],
  ['Do I need an umbrella today?', 'weather'],
  ["What's the temperature outside right now?", 'weather'],
  ['Show me my largest files', 'large-files'],
  ["What's taking up my storage?", 'large-files'],
  ["What's 18% of 2450?", 'fast:percentage'],
  ['How much is 15 percent of 80?', 'fast:percentage'],
  ['What is 5 km in miles?', 'fast:conversion'],
  ['How many cups are in 2 liters?', 'fast:conversion'],
  ['How many days until Christmas?', 'fast:date-math'],
  ['What date is 30 days from now?', 'fast:date-math'],
  ['What time is it?', 'fast:time'],
  ["What's in my Downloads?", 'home:Downloads'],
  ['Show my Desktop', 'home:Desktop'],
  ['List everything in Documents please', 'home:Documents'],
  ["What's in this folder?", 'here'],
  ['Show me the files in this folder', 'here'],
];

test('requests that are not a plain question reach the model', () => {
  const hijacked = NEEDS_THE_MODEL.map((message) => [message, shortcutFor(message)]).filter(([, hit]) => hit);
  assert.deepEqual(hijacked, []);
});

test('plain questions are still answered without the model', () => {
  const wrong = PLAIN_QUESTIONS.map(([message, want]) => [message, want, shortcutFor(message)]).filter(([, want, got]) => want !== got);
  assert.deepEqual(wrong, []);
});

test('a file request that names a home folder goes to the model, not to a listing', async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-plain-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  for (const userMessage of ['Move the files in my Downloads to Documents', 'Remind me 3 days from now to pay the rent']) {
    let modelCalls = 0;
    await runAgentTurn({
      session: { id: 'plain', messages: [] },
      userMessage,
      paths: getRuntimePaths(home),
      persistSession: false,
      providerConfig: { provider: 'ollama' },
      chatFn: async () => {
        modelCalls += 1;
        return { content: 'ok', toolCalls: [] };
      },
    });
    assert.equal(modelCalls, 1, userMessage);
  }
});
