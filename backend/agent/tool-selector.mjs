import { normaliseSpelling } from '../text-match.mjs';

const MEDIA_EXT_RE = /\.(?:png|jpe?g|webp|heic|gif|tiff?|bmp|mp4|mov|mkv|webm|m4v|avi)$/i;

// Actionable requests get a small tool core even when no domain pattern matched, so the
// local model can always act instead of replying that it cannot.
const MUTATING_TASK_RE = /\b(?:fix|edit|write|create|make|build|install|uninstall|clean|organize|sort|delete|remove|move|copy|rename|update|refactor|debug|implement|generate|convert|deploy|commit|test|run|execute|compile|repair|replace|set\s+up|configure)\b/i;
const READ_TASK_RE = /\b(?:list|show|find|read|open|check|search|look|browse|summarize|analy[sz]e|review|inspect|locate)\b/i;
const LOCAL_CONTEXT_RE =
  /\b(?:this|that|these|those|my|our|here|current|local|the)\s+(?:folder|directory|files?|project|repo|codebase|app|screen|mac|computer|machine|laptop|desktop|documents?|downloads?|notes?|calendar|images?|photos?|videos?|inbox|drive|battery|ram|cpu|disk|memory|storage|scripts?|modules?|components?|functions?)\b/i;

// A request to transform text the user just supplied (rewrite / humanize / summarize …) is a
// pure language task. Selecting tools drags their schemas into prefill — slowing the first
// token on a local model — and tempts it to call system_stats on a rewrite. Keep those turns
// tool-free unless the request points at a real file or folder to act on instead.
const TEXT_VERB_STRONG_RE =
  /\b(?:humaniz\w*|rewrite|reword|rephras\w*|paraphras\w*|summariz\w*|summaris\w*|condens\w*|shorten|tighten|polish|simplif\w*|proofread|translat\w*|restyle|restructur\w*|expand)\b/i;
const TEXT_VERB_WEAK_RE = /\b(?:make|fix|improv\w*|clean\s*up|tidy\s*up)\b/i;
const TEXT_NOUN_RE =
  /\b(?:text|paragraph|copy|prose|passage|content|answer|message|description|writing|note|sentence|grammar|spelling|typo\w*|tone|style|wording|email|letter|post|caption|intro|summary)\b/i;
const TEXT_ADJ_RE = /\b(?:concise|shorter|clearer|nicer|natural\w*|readable|professional|casual|formal|polished|simpler|fluid|smooth|friendl\w+|warmer|polite\w*|funn\w+)\b/i;
const LOCAL_FS_REF_RE =
  /(?:~\/|\.\/|\/Users\/|\b[\w-]+\.(?:m?js|tsx?|jsx?|py|go|rs|swift|html|css|json|txt|md|pdf|docx?|xlsx?|csv|png|jpe?g|mp4|mov)\b)|\b(?:my|the|this|that)\s+(?:folder|directory|documents?|project|repo|codebase|downloads?|desktop|inbox|drive|files?|code|script|app|component|function|module|page|website|class|method|variable|endpoint|button|view|screen|element|widget|api|database|table|form)\b/i;

// The user's own mail and notes are read with a tool; only a pasted copy is text to transform.
const STORED_TEXT_RE =
  /\bmy\s+(?:notes|inbox|e-?mails|(?:(?:last|latest|newest|recent|unread|new)\s+)+(?:e-?mail|note|message)|e-?mail\s+inbox)\b|\b(?:sent|wrote)\s+(?:to\s+)?me\b/i;
// "Fix my grammar tool" is about software, not about grammar.
const SOFTWARE_RE = /\b(?:tool|command|plugin|extension|program)\b/i;

const PIECE_OF_WRITING =
  '(?:poem|haiku|limerick|story|tale|essay|speech|toast|song|lyrics|joke|slogan|tagline|caption|tweet|bio|blog\\s+post|post|description|outline|thank[- ]you\\s+(?:note|card)|letter|e-?mail|message|paragraph|sentence|script\\s+for\\s+a|invitation|review|recipe)';
// "Write a poem", "Draft a message to my neighbour": the reply itself is the result.
const COMPOSITION_RE = new RegExp(
  `^\\s*(?:(?:please|can\\s+you|could\\s+you|help\\s+me)\\s+)*(?:write|draft|compose|create|make\\s+up|come\\s+up\\s+with)\\s+(?:me\\s+)?(?:an?|some|the|my)\\s+(?:[\\w-]+\\s+){0,3}?${PIECE_OF_WRITING}(?=\\s*(?:$|[.,:;!?]|(?:about|for|to|on|in|of|from|that|where|who|with|as|and|so|based|asking|saying|telling|explaining|thanking|inviting|describing|announcing|introducing|apologi[sz]ing)\\b))`,
  'i'
);
// …unless it has to be sent or saved somewhere, or built from something that must be looked up.
const NEEDS_LOOKUP_RE =
  /\b(?:send|save|files?|notes\s+app|clipboard|copy|desktop|documents?|folder|latest|recent|today'?s|news|search|online|web)\b|\.\w{2,4}\b|https?:/i;
const HOW_TO_RE = /^\s*(?:(?:show|tell|teach)\s+me\s+)?(?:how\s+(?:do|does|did|can|could|should|would|to)|why\s+(?:do|does|did|is|are)|what\s+(?:makes?|should|would))\b/i;

// "the text I copied" means the clipboard, unless the text itself follows a colon or newline.
const COPIED_REF_RE = /\bpasteboard\b|\bI(?:['’]ve| have| had)?(?:\s+just)?\s+copied\b/i;

function refersToCopiedText(msg) {
  const s = String(msg || '');
  const request = s.split(/[:\n]/)[0];
  return s.slice(request.length + 1).trim().length <= 4 && COPIED_REF_RE.test(request);
}

/** True when the request is purely to rewrite/summarize text the user pasted, not to act on files. */
function isPureTextTransform(msg) {
  const s = String(msg || '');
  // "Summarize this article: https://…" is a fetch, not a paste. The text lives on the
  // web, so the turn needs fetch_url instead of a tool-free rewrite prompt.
  if (/https?:\/\//i.test(s)) return false;
  // Only the request phrasing matters; anything pasted after a colon is data to transform.
  const request = s.split(/[:\n]/)[0].slice(0, 200);
  if (LOCAL_FS_REF_RE.test(request)) return false;
  // The clipboard has to be read (or written) with a tool.
  if (/\bclipboard\b/i.test(request) || refersToCopiedText(s)) return false;
  const pasted = s.slice(request.length + 1).trim().length > 4;
  if (!pasted && STORED_TEXT_RE.test(request)) return false;
  const strong = TEXT_VERB_STRONG_RE.test(request);
  const weak = TEXT_VERB_WEAK_RE.test(request);
  if (!strong && (!weak || SOFTWARE_RE.test(request))) return false;
  // An explicit text noun ("this paragraph", "my prose") is a provided-text transform.
  if (/\b(?:this|that|it|the|my)\b/i.test(request) && TEXT_NOUN_RE.test(request)) return true;
  // Bare "this/that/it" with a text adjective ("make this concise").
  if (/\b(?:this|that|it)\b/i.test(request) && TEXT_ADJ_RE.test(request)) return true;
  // Pasted content after a colon ("humanize this: …", "summarize: …") is a transform — unless
  // the "content" is really just a file reference ("summarize: README.md"), which needs tools.
  const content = s.split(/[:\n]/).slice(1).join(' ').trim();
  const contentIsFileRef = /^[\w./~-]+\.[a-z0-9]{1,5}$/i.test(content);
  return strong && /:\s*\S[\s\S]{4,}/.test(s) && !contentIsFileRef;
}

const TASK_FALLBACK_TOOLS = {
  read: ['list_dir', 'read_file', 'search_files'],
  mutating: ['list_dir', 'read_file', 'search_files', 'write_file', 'edit_file', 'run_command'],
};
// For an order, or a question about the user's own things, that no group above recognised.
// Without any tool the model can only say it has no access.
const LOOKUP_KIT = ['spotlight_search', 'list_dir', 'read_file'];
const GENERAL_KIT = [...LOOKUP_KIT, 'run_command'];
// People have endless words for "delete", but few for what is on a computer, so look for those.
const COMPUTER_THING_RE =
  /\b(?:files?|folders?|director(?:y|ies)|screen\s?shots?|photos?|pictures?|images?|videos?|clips?|recordings?|documents?|docs?|spreadsheets?|slides?|pdfs?|downloads?|installers?|attachments?|backups?|desktop|trash|disk|(?<!\bi\s)drive|usb|apps?|programs?|process(?:es)?|browsers?|tabs|terminal|printers?|screen|wallpaper|keyboard|mouse|trackpad|speakers?|headphones|macs?|macbook|laptop|computer|python|node|homebrew|brew|git|docker|port\s+\d+|localhost|server|logins?|sign(?:ed)?\s+(?:me\s+)?(?:in|out))\b/i;
// A request to change LocalGravity itself.
export const OWN_SOURCE_RE =
  /\blocal\s?gravity\b|\b(?:upgrade|reprogram|improve|update|modify|fix|change|extend)\s+(?:yourself|your\s+(?:own\s+)?(?:code|source|ui|interface|tools?))\b/i;
const ABOUT_THINGS_RE = /^\s*(?:explain|describe|define|compare|what(?:'s|\s+is|\s+are|\s+does)\s+(?:an?|the\s+(?:difference|point|best|history))\b|(?:recommend|suggest)\b)/i;
const ORDER_RE = /^\s*(?:(?:please|can\s+you|could\s+you|now)[,\s]+)*(?:get\s+rid|dig\s+(?:out|up)|fetch|print|swap|scan|install|uninstall|back\s*up)\b/im;
const OWN_THINGS_RE =
  /^\s*(?:what|which|where|when|is|are|do|does|did|have|has|how\s+(?:many|much|long|big|old))(?:'s)?\b.{0,80}\b(?:did\s+i|have\s+i|am\s+i|do\s+i\s+have|i\s+(?:\w{3,}ed|sent|wrote|made|took|got|bought)|my\s+(?!(?:rights?|options?|chances?|age|life|career|future)\b))/im;
// Once any of these investigative tools is selected, the request is already actionable.
const DISCOVERY_TOOLS = new Set([
  'list_dir',
  'read_file',
  'search_files',
  'inspect_media',
  'take_screenshot',
  'system_stats',
  'search_web',
  'fetch_url',
  'open_url',
  'read_email',
  'list_schedule_items',
  'git_op',
  'sqlite_query',
  'docker_op',
  'calculate',
]);

const CURRENCY =
  '(?:usd|eur|gbp|myr|sgd|jpy|aud|nzd|cad|inr|cny|chf|thb|idr|krw|hkd|dollars?|euros?|pounds?|ringgit|yen|rupees?|baht|yuan|won|rupiah|francs?)';
const PRODUCT =
  '(?:iphones?|ipads?|macbooks?|laptops?|phones?|tablets?|tvs?|headphones|earbuds|cameras?|cars?|tesla|playstation|ps5|xbox|airpods|monitors?|printers?)';
const PLACE =
  '(?:restaurants?|cafes?|coffee\\s+shops?|bars?|hotels?|hostels?|flights?|trains?|cinemas?|pharmac(?:y|ies)|dentists?|doctors?|gyms?|plumbers?|supermarkets?|shops?|stores?)';
const OUTING = '(?:films?|movies?|shows?|concerts?|gigs?|matches|match|games?|races?|fixtures?)';
const WHEN =
  '(?:at\\s+\\d|\\d{1,2}(?::\\d\\d)?\\s*(?:am|pm)\\b|(?:mon|tues|wednes|thurs|fri|satur|sun)day\\b|tomorrow\\b|tonight\\b|next\\s+week\\b)';
const ASIDE = '(?:(?:please|can\\s+you|could\\s+you|now)\\s+)*';

/** One case-insensitive pattern, with ^ at each line, from several regexes or pattern strings. */
const anyOf = (...parts) => new RegExp(parts.map((part) => part.source ?? part).join('|'), 'im');

const DOMAIN_TOOL_GROUPS = [
  {
    // Playback, power, windows and messages have no tool of their own: AppleScript does them.
    tools: ['run_applescript', 'run_command'],
    pattern: anyOf(
      /^(?!\s*(?:how|why|what|when|do|does|is|are)\b).*\b(?:play|pause|resume|stop|skip|shuffle|repeat)\b.{0,30}\b(?:music|songs?|tracks?|albums?|playlists?|podcasts?|radio)\b/,
      /\bput\s+on\s+(?:some|my)\b|\bturn\s+(?:up|down)\s+the\b|\bback\s+a\s+(?:song|track)\b/,
      /\b(?:next|previous)\s+(?:song|track)\b|\b(?:un)?mute\b|\bbrightness\b/,
      /\block\s+(?:my\s+|the\s+)?(?:screen|mac|computer|laptop)\b|\beject\b/,
      /\b(?:restart|reboot|shut\s*down|turn\s+off|log\s+out\s+of|sleep)\s+(?:my\s+|the\s+|this\s+)?(?:mac|macbook|computer|laptop|machine)\b|\b(?:mac|macbook|computer|laptop)\s+to\s+sleep\b/,
      `^\\s*${ASIDE}(?:close|quit|exit|kill|force[- ]quit|relaunch|restart|reopen|minimi[sz]e|hide)\\s+\\w+`,
      /\b(?:close|quit|hide|minimi[sz]e)\b.{0,20}\b(?:apps?|applications?|programs?|windows?|tabs?)\b/,
      /\b(?:send|shoot|drop|forward|reply\s+to|respond\s+to)\b.{0,40}\b(?:e-?mail|text|message|imessage|sms)\b|\bsend\s+it\b|\blet\s+(?!me\b|us\b|you\b)\w+\s+know\b/,
      `^\\s*${ASIDE}(?:text|message|e-?mail|imessage|call|facetime)\\s+(?!me\\b)\\w+\\s+\\w+`
    ),
  },
  {
    tools: ['run_command', 'list_dir'],
    pattern: anyOf(
      /\b(?:zip|unzip|untar|compress|decompress|unpack|unarchive)\b|\.(?:zip|tar|gz|tgz|rar|7z)\b|\bduplicates?\b/,
      /\b(?:merge|combine|join|split)\b.{0,30}\bpdfs?\b|\binto\s+an?\s+(?:mp3|mp4|wav|gif|pdf|png|jpe?g)\b/
    ),
  },
  {
    tools: ['run_command'],
    pattern: anyOf(
      /\b(?:latest|version\s+of|which)\s+macos\b|\bmacos\s+(?:version|updates?)\b|\b(?:software|system)\s+updates?\b|\bupdates?\s+for\s+my\s+mac\b|\buninstall\b|\bping\s/,
      /\b(?:read|say|speak)\b.{0,60}\b(?:out\s+loud|aloud)\b|\bapps?\s+(?:are\s+|is\s+)?(?:open|running)\b/
    ),
  },
  {
    tools: ['open_url', 'fetch_url'],
    pattern: anyOf(
      /\b(?:open|visit|go\s+to|take\s+me\s+to|pull\s+up|show\s+me|load|check)\s+(?:up\s+)?(?:www\.)?(?:[a-z0-9-]+\.)+(?:com|org|net|edu|gov|io|ai|dev|co|uk|us|ca|au|de|fr|in|my|sg|jp|tv|me|info)\b/
    ),
  },
  {
    tools: ['list_dir'],
    pattern:
      /\b(?:list|show)\b.{0,60}\b(?:files?|folders?|directories|paths|contents|entries)\b|\b(?:directory|folder)\s+(?:contents|listing|entries)\b|\bwhat(?:'s| is| are)\s+(?:in|inside|under|within)\s+(?:this|that|my|our|here|these|those)\b|\b(?:what|which)\s+(?:files?|folders?|directories|items|entries)\b|\b(?:contents?|entries)\s+(?:of|in|inside)\b/i,
  },
  {
    tools: ['read_file', 'search_files'],
    pattern: /\b(?:read|search|inspect|find|look\s+at)\b.{0,60}\b(?:files?|folders?|directories|paths|documents?|source|code)\b|\b(?:file|folder|directory|document|source\s+code)\b/i,
  },
  {
    tools: ['read_file', 'write_file', 'edit_file', 'search_files'],
    pattern:
      /\b(?:fix|debug|refactor|implement|edit|modify|rewrite|create|generate|update)\b.{0,80}\b(?:bug|issue|code|script|app|project|repo|file|component|function|module|website|page)\b|\b(?:bug|issue)\s+(?:in|with)\b|\bsave\b.{0,40}\b(?:as|to|in|into)\s+an?\s+(?:\w+\s+)?file\b|\b(?:[\w-]+\.(?:m?js|tsx?|jsx?|py|go|rs|swift|html|css|json|txt|md|pdf|docx?|xlsx?|csv|rtf|pages|numbers|key|log|sql|ya?ml|toml))\b/i,
  },
  {
    tools: ['move_file', 'undo_file_moves'],
    pattern:
      /\b(?:move|group|rename|relocate|reorganiz\w*|organize|tidy\s+up|declutter|clean\s+up|sort|undo|revert|put|place|restore)\b.{0,80}\b(?:files?|folders?|photos?|videos?|images?|documents?|downloads?|desktop|into|subfolders?|directory|folder|moves?|back|that|last|recent|organiz\w*|chang\w*)\b/i,
  },
  {
    tools: ['run_command'],
    pattern: /\b(?:run|execute|test|build|compile|install|npm|node|git|shell|terminal|command)\b/i,
  },
  {
    tools: ['git_op'],
    pattern: /\b(?:git|commit|push|pull|branch|checkout|diff|log|status|stage|repository|repo)\b/i,
  },
  {
    tools: ['sqlite_query'],
    pattern: /\b(?:sqlite|database|db|query|table|schema|sql)\b/i,
  },
  {
    tools: ['docker_op'],
    pattern: /\b(?:docker|container|images|ps|logs|stats|daemon)\b/i,
  },
  {
    tools: ['update_plan'],
    pattern:
      /\b(?:plan|roadmap|checklist|break\s+down|multi[- ]step|then\s+(?:run|check|verify|fix|edit|test))\b|\b(?:organize|clean\s+up|sort|tidy|declutter|reorganiz\w*|rename)\b.{0,60}\b(?:all|every|batch|bulk|multiple|entire|files?|folders?|photos?|videos?|downloads?|desktop|documents?|inbox|everything)\b/i,
  },
  {
    // Verification is its own intent — "double-check this answer before I ship it".
    tools: ['verify_task'],
    pattern:
      /\b(?:verify|double[- ]?check|sanity[- ]?check|cross[- ]?check|fact[- ]?check|independently\s+check|second\s+opinion)\b/i,
  },
  {
    tools: ['swarm_tasks'],
    pattern: /\b(?:swarm|fan[- ]?out|parallel\s+(?:agents?|sub-?tasks?|research)|multiple\s+angles)\b/i,
  },
  {
    tools: ['system_stats'],
    pattern:
      /\b(?:system\s+stats|system\s+monitor|cpu|memory\s+usage|ram|gpu|disk\s+space|top\s+processes|slow\s+mac|activity\s+monitor)\b|\b(?:battery|power|charge|charging|uptime|storage|free\s+(?:space|memory|ram)|slow|sluggish|overheat\w*|fans?|(?:cpu|gpu|core|system)\s+temperature)\b|\b(?:how(?:'s| is)\s+(?:my|the)|my|the|this)\s+(?:mac|computer|machine|laptop|system|pc)\b|\b(?:using|eating|hogging|draining|consuming|taking)\b.{0,40}\b(?:memory|cpu|battery)\b|\bmemory\s+(?:hogs?|pressure)\b/i,
  },
  {
    tools: ['network_usage', 'speed_test'],
    pattern:
      /\bhow\s+(?:fast|slow)\s+is\s+(?:my|the|our)\s+(?:internet|wi-?fi|connection|network|broadband)\b|\b(?:internet|wi-?fi|connection|network|broadband)\b.{0,20}\bslow\b|\b(?:data\s+usage|network\s+usage|internet\s+(?:speed|usage)|speed\s*test|bandwidth|how\s+much\s+data|data\s+consumption|monthly\s+(?:data|usage|bandwidth)|upload\s+(?:speed|usage|rate)|download\s+(?:speed|usage|rate)|which\s+app\w*.{0,24}(?:data|network|bandwidth)|\d+\s*mbps|megabits?|connection\s+speed|(?:wifi|wi-?fi)\s+(?:speed|data|usage)|top\s+talkers?)\b/i,
  },
  {
    // Inbox questions come in every shape: "my unread emails", "summarize the
    // inbox", "anything urgent in my mail today". A qualifier between the
    // possessive and the noun used to defeat the briefing pattern entirely, so
    // the model was handed file tools and correctly answered that it could not
    // read mail. Match the mail nouns directly instead.
    tools: ['read_email'],
    pattern:
      /\be-?mail(?:ed)?\s+me\b|\b(?:his|her|their)\s+e-?mail\b|\b(?:reply|e-?mails?)\s+from\b|\bsent\s+me\b.{0,20}\bby\s+e-?mail\b|\b(?:last|previous|any|have)\s+e?-?mails?\b|\b(?:unread|new|recent|latest|today'?s?|flagged|important|urgent)\s+(?:e-?mails?|inbox|mail)\b|\b(?:my|the)\s+(?:e-?mails?|inbox|mail)\b|\b(?:e-?mails?|inbox)\b.{0,40}\b(?:unread|urgent|important|summar\w*|digest|triage|flag\w*)\b|\b(?:check|read|open|summarize|triage)\s+(?:my\s+|the\s+)?(?:e-?mails?|inbox|mail)\b|\b(?:draft|compose|reply\s+to|respond\s+to)\b.{0,40}\b(?:e-?mail|mail|message)\b/i,
  },
  {
    // Weather is part of the daily briefing payload, and "weather" matched no group:
    // a plain "what's the weather like today" reached a model with no tools at all.
    tools: ['daily_briefing'],
    pattern:
      /\b(?:coat|jacket)\s+(?:today|tomorrow|tonight)\b|\b(?:weather|forecast|rain|rainy|umbrella|humidity|sunny|cloudy|snow|storm\w*|temperature\s+(?:outside|today|now)|how\s+(?:hot|cold|warm)\s+(?:is\s+)?it)\b|\b(?:will|is)\s+it\s+(?:rain|snow)\b/i,
  },
  {
    tools: ['run_command', 'run_applescript'],
    // System switches have no dedicated tool: the agent flips them through a shell or
    // AppleScript command. Without this group it answered from memory instead.
    pattern:
      /\b(?:ip\s+address|public\s+ip|wi-?fi|bluetooth|airdrop|do\s+not\s+disturb|focus\s+mode|airplane\s+mode|low\s+power\s+mode|volume|brightness|dark\s+mode|light\s+mode|night\s+shift|keyboard\s+backlight|empty\s+(?:the\s+|my\s+)?trash|emptying\s+(?:the\s+|my\s+)?trash|screen\s+resolution)\b/i,
  },
  {
    tools: ['daily_briefing', 'world_news', 'read_email'],
    pattern:
      /\b(?:the|any)\s+news\b|\b(?:daily\s+briefing|briefing|morning\s+(?:brief|summary|update)|summarize\s+my\s+(?:day|email|inbox|mail|messages)|world\s+news|(?:top|latest|today\w{0,6})\s+(?:\d+\s+)?(?:world\s+)?news|news\s+(?:today|summary|headlines|roundup|update)|what\w{0,10}\s+(?:is\s+)?happening\s+in\s+the\s+world|read\s+my\s+(?:email|inbox|mail|messages)|emails?\s+(?:today|this\s+morning|unread))\b/i,
  },
  {
    tools: ['large_files'],
    pattern:
      /\b(?:large|big|biggest|largest|huge|massive)\s+(?:files?|items?|documents?|videos?|photos?)\b|\b(?:what'?s|what is)\s+(?:taking|eating|using|hogging|filling)\s+(?:up\s+)?(?:my\s+)?(?:disk|storage|space|drive)\b|\b(?:disk|storage|drive)\s+(?:cleanup|clean\s?up|usage|full|clutter)\b|\bfree\s*up\s+(?:some\s+)?(?:disk|space|storage)\b|\b(?:files?|folders?)\s+are\s+(?:the\s+)?(?:biggest|largest)\b|\b(?:disk|storage|drive|mac)\s+is\s+(?:\w+\s+)?full\b|\b(?:out\s+of|low\s+on)\s+(?:disk|storage|space)\b/i,
  },
  {
    tools: ['take_screenshot'],
    // Screenshot capture is its own verb; a bare mention of "desktop" or "screen"
    // used to add the capture schema to every file-organization turn.
    pattern: /\b(?:take|grab|capture|snap)\b.{0,24}\b(?:screen\s?shot|screen\s+shot)\b|\bscreen\s?shot\s+(?:of|my|the)\b|\bcapture\s+(?:my|the)\s+screen\b|\b(?:picture|photo|image)\s+of\s+(?:my|the)\s+screen\b/i,
  },
  {
    tools: ['inspect_media', 'run_command'],
    pattern:
      /\b(?:photo|image|picture|video|clip|reel|frame|ffmpeg|magick|sips|crop|resize|thumbnail|color\s+grade|audio|png|jpe?g|mp4|mov|webp|heic)\b|\bwhat(?:'s| is)\s+on\s+(?:my\s+|the\s+)?(?:screen|display)\b/i,
  },
  {
    tools: ['download_media'],
    // Downloading media is its own verb; don't drag it into every "video"/"audio"
    // mention (inspect_media covers those). Require download intent or a media site.
    pattern:
      /\b(?:download|grab|rip|save|pull)\b.{0,50}\b(?:song|track|audio|music|video|movie|film|clip|album|playlist|mp3|mp4|media|episode|podcast)\b|\b(?:download|save|grab|rip)\b.{0,40}\b(?:soundcloud|youtube|youtu\.be|vimeo)\b/i,
  },
  {
    tools: ['spotlight_search'],
    pattern: /\b(?:spotlight|mdfind|find my|locate|where is my|pdfs?|keynote|pages|numbers|invoice|resume|receipt|downloads)\b/i,
  },
  {
    tools: ['read_document', 'read_file'],
    pattern:
      /\b(?:summarize|read|open|extract|parse|review|digest)\b.{0,60}\b(?:document|docx?|pdf|rtf|odt|word\s*doc|report|essay|paper|article|webarchive|manual)\b|\b(?:docx?|pdf|rtf|odt|webarchive)\b|\b(?:word\s*document|read\s+the\s+doc)\b/i,
  },
  {
    tools: ['list_schedule_items', 'add_schedule_item', 'remove_schedule_item'],
    // "today" and "daily" on their own are far too common to imply a timetable
    // question; a bare mention used to drag three schedule schemas into every
    // turn that said "today", slowing local prefill for no reason.
    pattern:
      /\b(?:schedule|timetable|agenda|calendar|meeting|appointment|class|workout|routine|timeblock|what'?s next|plan my day)\b|\b(?:do\s+i\s+have|have\s+i\s+got)\s+(?:on|planned|today|tomorrow|tonight)\b|\bwhat\s+am\s+i\s+doing\b|\b(?:am\s+i\s+(?:free|busy|available)|how\s+busy\s+am\s+i)\b|\b(?:do\s+i\s+have|have\s+i\s+got|is\s+there|^)\s*(?:anything|plans|something)\b.{0,12}\b(?:on|planned|today|tonight|tomorrow)\b|\bmy\s+(?:day|week|weekend)\s+look|\b(?:daily|weekly)\s+(?:plan|schedule|routine|agenda|review|standup)\b|\b(?:add|remove|delete|move|cancel|reschedule)\b.{0,40}\b(?:block|session)\b|\b(?:today|tomorrow)\b.{0,30}\b(?:schedule|plan|agenda|blocks?|timetable)\b|\b(?:schedule|plan|agenda|blocks?|timetable)\b.{0,30}\b(?:today|tomorrow)\b/im,
  },
  {
    tools: ['list_schedule_items', 'add_schedule_item'],
    pattern: anyOf(`\\b(?:add|book|put|block|arrange|pencil\\s+in)\\b.{0,60}\\b${WHEN}`, `\\b${WHEN}.{0,30}\\badd\\s+it\\b`),
  },
  {
    tools: ['manage_notes'],
    pattern: anyOf(
      /\b(?:make|take|write|jot|add|leave)\s+(?:me\s+)?(?:an?\s+)?(?:quick\s+)?notes?\b|\b(?:jot|note|write)\s+down\b/,
      /\b(?:shopping|grocery|groceries|to-?do|packing|reading|wish)\s+list\b/
    ),
  },
  {
    tools: ['copy_to_clipboard', 'paste_from_clipboard'],
    pattern: /\b(?:clipboard|copy|paste|pbcopy|pbpaste)\b/i,
  },
  {
    tools: ['show_notification', 'set_reminder'],
    pattern: /\b(?:notify|notification|alert|remind|reminder|timer|alarm|nudge|don'?t\s+let\s+me\s+forget|in \d+\s*(?:sec|second|min|minute|hour|hr)s?)\b/i,
  },
  {
    tools: ['open_app', 'run_shortcut', 'run_applescript', 'manage_notes'],
    // Bare "mail", "music" or "calendar" made every inbox question load app
    // automation tools; the explicit open/launch verb covers those requests.
    pattern:
      /\b(?:open|launch|start)\s+(?:up\s+)?(?:the\s+|my\s+)?(?:\w+\s+){0,2}(?:app|application)\b|\b(?:open|launch|start|fire\s+up|bring\s+up)\s+(?:up\s+)?(?:safari|mail|notes|music|calendar|finder|terminal|slack|whatsapp|discord|chrome|spotify|photos|messages|reminders|maps|preview|xcode|vs\s?code|figma|notion|obsidian|zoom|pages|numbers|keynote|system\s+settings)\b|\bmy\s+notes?\b|\bnotes?\s+app\b|\bapple\s+notes\b|\bnote\s+titled\b|\b(?:check|search|look\s+in|find)\b.{0,24}\bnotes\b|\b(?:shortcut|shortcuts|applescript|osascript|automate)\b|\b(?:save|create)\b.{0,20}\bnote\b/i,
  },
  {
    // Telling the app something to keep. Openings only: "why is the sky always blue" is a question.
    tools: ['save_knowledge'],
    pattern:
      /^\s*(?:(?:please|ok(?:ay)?|hey|also|and|no|actually)[,\s]+)*(?:always|never|don'?t\s+(?:ever|use|forget)|do\s+not\s+(?:ever|use|forget)|i\s+(?:prefer|like|hate|always|never)|i(?:'m|\s+am)\s+(?:allergic|vegetarian|vegan|a|an)|my\s+[\w' ]{2,40}?\s+(?:is|are)\s|call\s+me|forget|keep\s+in\s+mind|note\s+that|bear\s+in\s+mind|you\s+should\s+know|that(?:(?:'?s|\s+is)\s+(?:wrong|not\s+(?:right|true|correct))|\s+isn'?t\s+(?:right|true|correct)))\b|\b(?:from\s+now\s+on|for\s+future\s+reference|in\s+future|next\s+time|when\s+i\s+say|memori[sz]e)\b/im,
  },
  {
    tools: ['search_knowledge', 'read_knowledge', 'save_knowledge', 'read_skill', 'save_skill', 'self_improve'],
    pattern:
      /\b(?:knowledge|remember|preferences?|mistake|self[- ]?improve|reprogram|skills?)\b|\bteach\s+(?:you|yourself|the\s+(?:app|assistant))\b|\blearn\s+(?:this|that|from|my|how\s+(?:i|we)\b)|\b(?:my|saved|our)\s+(?:[\w-]+\s+)?guides?\b|\b(?:save|add|update|record)\s+(?:a\s+|this\s+)?(?:note|knowledge|memory|preference)\b|\binstall\s+(?:a\s+)?(?:skill|tool|capability|plugin)\b|\b(?:to|your|saved|persistent|long[- ]term)\s+memory\b/i,
  },
  {
    tools: ['run_command'],
    pattern:
      /\bwhat(?:'s| is)\s+the\s+time\b|\bwhat\s+time\s+is\s+it\b|\b(?:current|local)\s+time\b|\bwhat(?:'s| is)\s+(?:today'?s?\s+)?date\b/i,
  },
  {
    tools: ['calculate'],
    // Bare "percent"/"average" caught "set the volume to 30 percent", which then
    // handed the model a calculator schema for a system-setting request.
    pattern:
      /\b\d+\s*%\s*tip\b|\b\d+\s+(?:a|per)\s+(?:day|week|month|year)\b|\b(?:calculate|calc|compute|math|arithmetic|equation|sqrt|log)\b|\b(?:sum|average|mean|percent\w*|convert)\s+of\b|\bsquare\s+root\b|\b(?:split|shared?|divided?)\b.{0,12}\d.{0,20}\b(?:between|among|by)\b|\b(?:split|shared?|divided?)\s+(?:between|among|by)\s+\d|\d\s+(?:plus|minus|times|multiplied\s+by)\s+\d|\d+\s*%\s*(?:of|off)\b|\d+\s*[+\-*/^x×]\s*\d+/i,
  },
  {
    // Results, prices and office-holders change after a model is trained, so answering from
    // memory is a guess. "Most recent"/"last night" separate them from settled history.
    tools: ['search_web', 'fetch_url'],
    pattern:
      /\b(?:who|what|when|which|where)\b.{0,60}\b(?:most\s+recent|last\s+(?:night|week|weekend|month)|yesterday'?s|this\s+(?:season|year)|release\s+date|(?:current|live)\s+(?:price|score|standings|ceo|president|prime\s+minister|champion)|price\s+of|exchange\s+rate|stock\s+price)\b/i,
  },
  {
    // Prices, places, opening hours, fixtures and products: all different by the time you ask.
    tools: ['search_web', 'fetch_url'],
    pattern: anyOf(
      `\\b(?:find|best|good|cheap\\w*|recommend\\w*|book|compare)\\b.{0,40}\\b(?:${PLACE}|${PRODUCT})\\b`,
      `\\b${PRODUCT}\\b.{0,40}\\b(?:worth|best|better|vs|versus)\\b|\\b(?:near\\s+me|nearby|nearest)\\b`,
      /\bhow\s+much\s+(?:is|are)\s+(?:an?|the)\s|\bhow\s+much\s+(?:do|does)\b.{0,50}\bcost\b/,
      `\\b${CURRENCY}\\s+(?:to|in|into)\\s+${CURRENCY}\\b`,
      /\b(?:stocks?|shares?|bitcoin|ethereum|crypto|gold|petrol|oil|gas)\s+(?:prices?|up|down|doing|trading)\b/,
      /\b(?:weather|forecast)\s+(?:like\s+)?(?:in|for|at)\s+(?!the\b|today|tomorrow|this|my\b|an?\b)\w/,
      /\bit\b.{0,20}\b(?:rain|snow|hot|cold|warm|sunny|windy)\w*\s+in\s+(?!the\b|an?\b|my\b)\w/,
      /\bopening\s+(?:hours|times)\b|\bwhat\s+time\b.{0,40}\b(?:open|close|start|shut)s?\b/,
      `\\bis\\b.{0,30}\\bopen\\s+(?:now|today|tonight|tomorrow|late|on\\s+\\w+day)\\b`,
      `\\b${OUTING}\\b.{0,40}\\b(?:tonight|today|this\\s+(?:week|weekend|year))\\b|\\bnext\\b.{0,30}\\b${OUTING}\\b`,
      /\bwho(?:'s|\s+is)\s+(?:playing|performing)\b|\bsearch\s+for\b|\breviews\s+of\b|\bwhere\s+can\s+i\s+(?:buy|get|eat|watch)\b/,
      /^\s*(?:who|which|when|what)(?:'s|\s+is|\s+are|\s+does)\b.{0,50}\b(?:now|currently|this\s+month|next\s+(?:month|year)|score)\b/,
      /\bby\s+(?:train|bus|ferry)\b|\b(?:announced|released|launched)\b.{0,20}\bnew\b/
    ),
  },
  {
    tools: ['search_web', 'fetch_url', 'open_url'],
    pattern: /https?:\/\/|\b(?:search\s+the\s+web|web\s+search|google|internet|online|latest|news|look\s+up|lookup|fetch|url|website|webpage|web page|docs|github|article|link|scrape)\b/i,
  },
];

function generalKit(orders) {
  const lines = orders.split('\n');
  const aboutComputer = (line) => (COMPUTER_THING_RE.test(line) || OWN_SOURCE_RE.test(line)) && !ABOUT_THINGS_RE.test(line);
  if (lines.some((line) => ORDER_RE.test(line) || aboutComputer(line))) return GENERAL_KIT;
  // "What is my sister called?" may be answered in a file. Offered a command, a small model runs
  // one even when it already knows, and the user is asked to allow it.
  return lines.some((line) => OWN_THINGS_RE.test(line)) ? LOOKUP_KIT : [];
}

/**
 * Select the optimal set of tool definitions for the current turn.
 * Cloud providers receive the full catalog; local Ollama models receive only tools relevant
 * to the current request or already used in the session.
 */
export function selectToolsForTurn(
  allTools = [],
  { provider = 'ollama', userMessage = '', sessionMessages = [], attachments = [], mode = 'auto' } = {}
) {
  if (!Array.isArray(allTools) || allTools.length === 0) return [];
  if (provider !== 'ollama') return allTools;

  // Pure provided-text turns (rewrite / humanize / summarize a pasted block) need no tools:
  // keep them tool-free so the lean prompt runs and the first token lands sooner.
  if (isPureTextTransform(userMessage)) return [];
  if (COMPOSITION_RE.test(userMessage) && !NEEDS_LOOKUP_RE.test(userMessage) && !STORED_TEXT_RE.test(userMessage) && !refersToCopiedText(userMessage)) return [];

  const selected = new Set();

  if (mode === 'researcher') {
    for (const name of ['search_web', 'fetch_url', 'open_url']) selected.add(name);
  } else if (mode === 'macops') {
    for (const name of [
      'spotlight_search',
      'manage_notes',
      'open_app',
      'run_shortcut',
      'list_schedule_items',
      'add_schedule_item',
    ]) {
      selected.add(name);
    }
  } else if (mode === 'writer') {
    for (const name of ['copy_to_clipboard', 'paste_from_clipboard', 'manage_notes']) selected.add(name);
  }

  if (refersToCopiedText(userMessage)) {
    for (const name of ['copy_to_clipboard', 'paste_from_clipboard']) selected.add(name);
  }

  // Keep any tool already invoked in this session active for KV-cache & multi-turn continuity
  const recentTextParts = [String(userMessage || '')];
  const recentMessages = Array.isArray(sessionMessages) ? sessionMessages.slice(-8) : [];
  for (const msg of recentMessages) {
    if (!msg) continue;
    if (msg.role === 'user' && typeof msg.content === 'string') {
      recentTextParts.push(msg.content);
    }
    if (Array.isArray(msg.toolCalls)) {
      for (const tc of msg.toolCalls) {
        if (tc?.name) selected.add(tc.name);
      }
    }
  }

  if (Array.isArray(attachments) && attachments.some((p) => MEDIA_EXT_RE.test(String(p || '')))) {
    selected.add('inspect_media');
  }

  const combinedText = normaliseSpelling(recentTextParts.join('\n'));
  for (const group of DOMAIN_TOOL_GROUPS) {
    if (group.pattern.test(combinedText)) {
      for (const name of group.tools) selected.add(name);
    }
  }

  // "How do I make carbonara?" asks for an explanation; the verb is not an order.
  const orders = combinedText
    .split('\n')
    .filter((line) => !HOW_TO_RE.test(line))
    .join('\n');
  const isMutatingTask = MUTATING_TASK_RE.test(orders);
  const isTaskLike = isMutatingTask || READ_TASK_RE.test(orders) || LOCAL_CONTEXT_RE.test(combinedText);
  const hasDiscoveryTool = [...selected].some((name) => DISCOVERY_TOOLS.has(name));
  if (isMutatingTask) {
    for (const name of TASK_FALLBACK_TOOLS.mutating) selected.add(name);
  } else if (isTaskLike && !hasDiscoveryTool) {
    for (const name of TASK_FALLBACK_TOOLS.read) selected.add(name);
  } else if (selected.size === 0) {
    for (const name of generalKit(orders)) selected.add(name);
  }

  return allTools.filter((tool) => selected.has(tool?.function?.name));
}

/**
 * Return a compact copy of tool definitions tailored for local models with smaller context budgets.
 * Preserves every tool name, required field, and parameter type while trimming verbose prose.
 */
export function compactToolDefinitions(tools = []) {
  return tools.map((tool) => {
    const fn = tool?.function;
    if (!fn) return tool;
    const desc = String(fn.description || '').replace(/\s+/g, ' ').trim();
    const shortDesc = desc.length > 96 ? `${desc.slice(0, 93).trimEnd()}...` : desc;

    const params = fn.parameters;
    let compactParams = params;
    if (params && typeof params === 'object' && params.properties && typeof params.properties === 'object') {
      const nextProps = {};
      for (const [key, prop] of Object.entries(params.properties)) {
        if (!prop || typeof prop !== 'object') {
          nextProps[key] = prop;
          continue;
        }
        const clone = { ...prop };
        if (typeof clone.description === 'string' && clone.description.length > 56) {
          clone.description = `${clone.description.slice(0, 53).trimEnd()}...`;
        }
        nextProps[key] = clone;
      }
      compactParams = { ...params, properties: nextProps };
    }

    return {
      ...tool,
      function: {
        ...fn,
        description: shortDesc,
        parameters: compactParams,
      },
    };
  });
}
