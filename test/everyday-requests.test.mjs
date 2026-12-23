import test from 'node:test';
import assert from 'node:assert/strict';
import { selectToolsForTurn } from '../backend/agent/tool-selector.mjs';
import { TOOL_DEFINITIONS } from '../backend/tools/registry.mjs';

const toolsFor = (userMessage) =>
  selectToolsForTurn(TOOL_DEFINITIONS, { provider: 'ollama', userMessage }).map((tool) => tool.function.name);

/** What people ask a Mac assistant, by the tool the answer needs ("a+b" means both). */
const REQUESTS = {
  set_reminder: [
    'Remind me to call mum at 6pm',
    'Set a timer for 10 minutes',
    'Wake me up with an alarm at 7',
    'Nudge me in 20 minutes',
    "Don't let me forget to water the plants tonight",
    'Set an alarm for 6:30',
  ],
  open_app: [
    'Open Spotify',
    'Launch the calculator app',
    'Open WhatsApp',
    'Start Zoom',
    'Open Safari and Mail',
    'Open up Notes',
    'Fire up Spotify',
    'Bring up Calendar',
    'I need Photoshop open',
    'Open Photoshop',
  ],
  open_url: [
    'Open youtube.com',
    'Go to bbc.co.uk',
    'Open https://example.com',
    'Take me to gmail.com',
    'Visit wikipedia.org',
    'Pull up amazon.com',
    'Show me nytimes.com',
    'Open reddit.com',
  ],
  run_applescript: [
    'Play some music',
    'Pause the music',
    'Skip this song',
    'Next track please',
    'Turn on dark mode',
    'Turn the volume down',
    'Mute my Mac',
    'Unmute the sound',
    'Turn off bluetooth',
    'Lock my screen',
    'Quit Safari',
    'Close all my open apps',
    'Force quit Chrome',
    'Restart my Mac',
    'Put my Mac to sleep',
    'Shut down my computer',
    "Send an email to Sam saying I'll be late",
    "Text Sarah that I'm running late",
    'Send a message to Dad on iMessage',
    'Email the report to my boss',
    'Hide all the windows',
    'Empty the trash',
    "Stop the song that's playing",
    'Play my workout playlist',
    'Shuffle my library in Music',
    'Reboot the computer in a bit',
    'Exit all programs',
    "Drop Mum a message that I've landed",
    'Shoot Alex an email about Friday',
    'Turn my screen brightness up',
    'Minimise everything',
    'Turn it off and on again, the Mac I mean',
    "Can you let Priya know I'm on my way?",
    'Put on some jazz',
    'Turn up the sound a bit',
    "Reply to Jo's text saying yes",
    'Kill Photoshop, it froze',
    'Go back a song',
    'Forward the last email to Kim',
    'Turn on airplane mode',
    'Stop playing music',
    'Close Safari',
    'Send Mum a text to say happy birthday',
    'Turn the brightness down',
  ],
  run_command: [
    'Restart Finder, it is stuck',
    'Zip the reports folder',
    'Unzip archive.zip',
    'Extract photos.tar.gz',
    'Compress the PDFs in Documents',
    'Convert video.mov to mp4',
    'Find duplicate photos in my Pictures folder',
    'Check for macOS updates',
    'Read this out loud',
    'Say hello in a robot voice out loud',
    'Install ffmpeg',
    'Run the tests',
    'What time is it in Tokyo?',
    "What's my public IP?",
    'Is my wifi working?',
    'Fix my wifi',
    'Fix my grammar tool, it says command not found',
    'Eject my USB drive',
    'What version of macOS am I on?',
    'Which apps are open right now?',
    'Merge these two PDFs',
    'Delete old files in Downloads',
    'Make a zip of my thesis folder',
    'Combine these three PDFs into one',
    'Am I on the latest macOS?',
    'Read me this paragraph aloud',
    'Uninstall node',
    'Open the archive I downloaded',
    'Turn this recording into an mp3',
    'Is there an update for my Mac?',
    'Rotate this photo',
    'Check my Node version',
    'Ping google.com',
    'Convert this folder of HEIC photos to JPG',
    'What Python version do I have installed?',
    'Unzip the file in my Downloads',
    'How big is my Movies folder?',
    'Update Homebrew',
  ],
  speed_test: [
    'How fast is my internet?',
    'How fast is my wifi?',
    'Run a speed test',
    'Is my internet slow?',
    'Why is my wifi so slow?',
    'My internet feels slow today',
    'Test my connection speed',
    'What download speed am I getting?',
    'Check my wifi speed',
  ],
  system_stats: [
    'Why is my Mac so slow?',
    "What's my battery health?",
    'Which apps are using the most memory?',
    'My laptop is getting hot',
    'How much battery do I have left?',
    'Is my Mac overheating?',
    'Is my battery OK?',
  ],
  large_files: [
    "What's taking up space on my Mac?",
    'Find the biggest files on my Mac',
    'My disk is full',
    "I'm running out of storage",
    'What can I delete to free up space?',
    'Which folders are the largest?',
  ],
  list_schedule_items: [
    "What's on my calendar tomorrow?",
    'What do I have on today?',
    'Am I free on Thursday afternoon?',
    'Do I have anything on this weekend?',
    'When is my next meeting?',
    "What's my day looking like?",
    'Anything on tomorrow morning?',
    'Have I got plans tonight?',
    'What does my week look like?',
    "When's my dentist appointment?",
    'How busy am I next week?',
    'What have I got on Friday?',
    'Show my calendar for next week',
  ],
  add_schedule_item: [
    'Add lunch with Sam at 1pm on Friday',
    'Book a dentist appointment for Tuesday at 9am',
    'Put gym at 6pm tomorrow',
    'Block two hours tomorrow for writing',
    'Schedule a call with Priya on Monday',
    'Pencil in coffee with Mei on Wednesday',
    'I have a haircut at 4pm tomorrow, add it',
    'Lunch with Dan tomorrow at noon, put it in my calendar',
    'Add a meeting with Lee at 10am Monday',
  ],
  remove_schedule_item: ['Cancel my 3pm meeting', 'Remove the gym session on Friday', 'Take the dentist off my calendar'],
  manage_notes: [
    'What did I write in my notes about the trip?',
    'Make a note to buy milk',
    'Write a note about the garden plan',
    'Add milk to my shopping list',
    'Take a note: the door code changed',
    'Fix the typo in my notes',
    'Summarize my notes',
    'Jot down that the plumber comes on Monday',
    'Add eggs and bread to my grocery list',
    'Note down the wifi password for the cafe',
    "What's on my to-do list?",
    'Write down that my locker is 42',
    'Find my note about paint colours',
    'Start a packing list for Japan',
    'Create a new note called Ideas',
    'Show me my notes from last week',
  ],
  read_email: [
    'Did anyone email me about the invoice?',
    'Summarize my last email',
    'Clean up my email inbox',
    'Draft a reply to the last email from HR',
    'Summarize the message Sam sent me by email',
    'Have I got any new mail?',
    'What did my landlord email me yesterday?',
    'Any emails from the bank?',
    'Has Sam replied to my email?',
    'Do I have mail?',
    'What did the bank say in their email?',
    'Did I get a reply from HR?',
    'Show me emails from Amazon',
    'Is there anything important in my inbox?',
  ],
  search_web: [
    'Who won the cricket last night?',
    'How much is a flight to Tokyo?',
    "What's the exchange rate for USD to MYR?",
    'Convert 200 USD to MYR',
    'How much is 50 euros in dollars?',
    'Is Apple stock up today?',
    'Find me a good Thai restaurant nearby',
    'What are some good hotels in Penang?',
    'Compare the M4 and M5 MacBook Air',
    "What's the weather in London?",
    'Is it going to rain in Paris tomorrow?',
    'What time does the pharmacy close?',
    'Is the new iPhone worth buying?',
    'Best laptop for students under $1000',
    'What films are on at the cinema tonight?',
    'When is the next Liverpool match?',
    'Look up the opening hours of the zoo',
    'Search for cheap standing desks',
    "What's the bitcoin price?",
    'Cheapest flights to Bali in March',
    "What's a good dentist near me?",
    'Is it cold in Oslo right now?',
    '100 pounds in ringgit',
    'How is Tesla stock doing?',
    'Which phone has the best camera?',
    'Is the supermarket open on Sunday?',
    'Who is playing at Glastonbury this year?',
    'How much does a Tesla Model 3 cost?',
    "What's the latest version of Python?",
    "Who's the prime minister of Japan now?",
    'How do I get from KL to Penang by train?',
    "What's on Netflix this month?",
    'Reviews of the Sony XM6',
    "What's the score in the Arsenal game?",
    'Where can I buy durian in London?',
    'When does Ramadan start next year?',
    'Has Apple announced anything new?',
    "What's the weather in Tokyo this weekend?",
    'Find a cheap hotel in Rome',
    'How much is an iPhone 18?',
    'What time is the Grand Prix on Sunday?',
    'Who won the election?',
    'Find a recipe for banana bread online',
  ],
  daily_briefing: [
    'Will it rain today?',
    'Give me my morning briefing',
    "What's the weather like?",
    'Do I need a coat today?',
  ],
  world_news: ['Give me the news', "What's in the news today?", 'Any news today?'],
  fetch_url: ["Go to github.com and tell me what's trending", 'Summarize this article: https://example.com/post'],
  move_file: [
    'Clean up my downloads',
    'Rename all screenshots on my desktop by date',
    'Move the invoices into a folder',
    'Sort my photos by year',
    'Put all my screenshots in one folder',
    'Group my desktop files by type',
    'Move all PDFs from Downloads to Documents',
    'Organise my desktop',
  ],
  undo_file_moves: ['Undo the last move', 'Put the files back'],
  list_dir: [
    'Find duplicate files in my Documents',
    'What files are in my project folder?',
    'Zip the reports folder',
    'What did I download today?',
  ],
  read_document: [
    'Summarize this PDF',
    'Summarise the report on my desktop',
    'Open the contract.docx and list the dates',
    'Read contract.pdf and tell me the end date',
  ],
  spotlight_search: [
    'Find the PDF I downloaded yesterday',
    'Where is my resume?',
    'Find my tax return',
    'Find my passport scan',
    'Find the presentation about Q3 sales',
  ],
  write_file: [
    'Make a budget spreadsheet',
    'Create a chart of my monthly spending',
    'Build me a landing page',
    'Save this as a text file',
    'Save our chat to a file on my desktop',
    'Make a CSV of these names',
    'Write a python script that renames files',
  ],
  edit_file: ['Fix the bug in app.js', 'Change the title in index.html'],
  git_op: ['Commit my changes', 'Show me the git log'],
  inspect_media: ['Make this photo smaller', "What's on my screen?", 'Look at the photo I attached'],
  take_screenshot: [
    'Take a screenshot',
    'Screenshot my screen',
    'Take a picture of my screen',
    'Capture my screen',
    'Take a screenshot of this window',
  ],
  download_media: ['Download this YouTube video https://youtube.com/watch?v=abc'],
  copy_to_clipboard: ['Copy that to my clipboard'],
  calculate: [
    "What's 18% of 2450?",
    'Split 240 between 7 people',
    'What is 340 divided by 12?',
    'What is 15 times 23?',
    'What do we each pay if 180 is shared by 4?',
    "What's 45 plus 78?",
    'Square root of 529',
    'If I save 350 a month, how much in 3 years?',
    "What's a 20% tip on 64?",
    'What is 12 x 14?',
    'How much is 30% off 89?',
  ],
  verify_task: ['Double-check this answer before I send it'],
};

/** Conversation, writing and general knowledge: tools only slow these down. */
const CHAT = `Hello
Thanks, that helps
What can you do?
Tell me a joke
Explain recursion
What is a black hole?
How do I make pasta carbonara?
Translate good morning to Japanese
Write a poem about the sea
Write a haiku about rain in autumn
Write an email to my landlord about the broken heater
Draft a message to my neighbour about the noise
Improve my writing style in this email
Improve the tone of my cover letter
Give me ideas for a birthday present for my dad
Help me prepare for a job interview
What should I cook tonight?
Why is the sky blue?
Who was the first person on the moon?
How do airplanes stay in the air?
What is the difference between a virus and bacteria?
How does the stock market work?
What is inflation?
How do hotels set their prices?
Why do we dream?
What is the meaning of life?
Tell me about the history of music
How do I play the guitar?
How do I play chess?
What is a good way to close a letter?
How do I stop feeling tired?
Is coffee bad for you?
Compare Buddhism and Stoicism
What is the best way to study Spanish?
How do I ask for a raise?
Can you explain supply and demand?
What does "carpe diem" mean?
How far is the moon?
I feel sad today
What makes a good leader?
How do volcanoes form?
Give me three facts about penguins
Good morning
Write me a short story about a dragon
Create a slogan for my bakery
Make up a bedtime story
How do I remove a wine stain?
How do I sort an array in Python?
What is a stock split?
Draft a wedding speech for my brother
What should I say in an email asking for a refund?
Why do people play music when they study?
What makes a restaurant successful?
How do I find a mentor?
Compose a tweet about my new shop
What is the plot of Hamlet?
Who invented the telephone?
Is it normal to feel nervous before a flight?
What are the symptoms of a cold?
Explain how email works
How are you?
Write a thank-you note to my teacher
What is quantum computing?
Give me a name for my cat
Who wrote Pride and Prejudice?
How do I negotiate rent?
What rhymes with orange?
Make this sound friendlier: see you at the meeting
How many continents are there?
Tell me about the Roman Empire
What are the benefits of yoga?
Write a product description for a candle
Explain photosynthesis to a child
How should I start a speech?
What does an accountant do?
Why do cats purr?
Is a tomato a fruit?
Suggest a title for my essay
What happened in 1969?
How do vaccines work?
What is love?
Write a birthday message for my sister
How do I tie a tie?
Explain blockchain simply
What's a good name for a dog?
Who was Cleopatra?
Rewrite this to be shorter: the meeting ran long because everyone had questions
Give me a riddle
Why is the ocean salty?
How do I get over a breakup?
What should I wear to a wedding?
Tell me something interesting
Is it better to rent or buy?
What do you think about pineapple on pizza?
How do plants grow?`.split('\n');

test('everyday requests get the tool they need', () => {
  const missed = [];
  let total = 0;
  for (const [needed, requests] of Object.entries(REQUESTS)) {
    for (const request of requests) {
      total += 1;
      const tools = toolsFor(request);
      if (!tools.includes(needed)) missed.push(`${request} needs ${needed}, got ${tools.join(', ') || 'nothing'}`);
    }
  }
  const rate = (total - missed.length) / total;
  assert.ok(rate >= 0.95, `${total - missed.length} of ${total} (${Math.round(rate * 100)}%)\n${missed.join('\n')}`);
});

test('conversation, writing and general knowledge stay free of tools', () => {
  const loaded = CHAT.map((message) => [message, toolsFor(message)]).filter(([, tools]) => tools.length > 0);
  assert.deepEqual(loaded, []);
});

test('writing that must be looked up, sent or saved, and code named after writing, keeps its tools', () => {
  for (const [request, needed] of [
    ['Write an email to Sam about lunch and send it', 'run_applescript'],
    ['Write an essay about the latest iPhone news', 'search_web'],
    ['Write a cover letter and save it as letter.txt', 'write_file'],
    ['Write a speech based on my notes', 'manage_notes'],
    ['Create a message queue component', 'write_file'],
    ['Write an email validation function', 'write_file'],
    ['Can you play some music?', 'run_applescript'],
  ]) {
    assert.ok(toolsFor(request).includes(needed), `${request} -> ${toolsFor(request).join(', ') || 'nothing'}`);
  }
  assert.deepEqual(toolsFor('Shorten this program description: A twelve week course for new managers.'), []);
});

test('no everyday request loads more tools than a small model can choose from', () => {
  for (const request of Object.values(REQUESTS).flat()) {
    const tools = toolsFor(request);
    assert.ok(tools.length <= 14, `${request} -> ${tools.length}: ${tools.join(', ')}`);
  }
});
